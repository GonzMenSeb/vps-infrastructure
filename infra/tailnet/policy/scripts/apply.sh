#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state=$(state_dir)
plan=$state/plan.tfplan
umask 077

"$POLICY_DIR/scripts/guard-apply.sh" "$plan"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
meta=$plan.meta
kind=$(jq -r .kind "$meta")
revision=$(jq -r .revision "$meta")
access_sha256=$(jq -r .access_sha256 "$meta")
base_etag=$(jq -r .base_etag "$meta")
policy_sha256=$(jq -r .policy_sha256 "$meta")
guard_etag=$(jq -r .etag "$plan.guard")
[ "$guard_etag" = "$base_etag" ] || die "the guard and the plan disagree about the base; run make plan again"

plan_policy "$plan" "$tmp/policy.json" || die "the saved plan does not carry a valid policy"
[ "$(sha256_of "$tmp/policy.json")" = "$policy_sha256" ] || die "the policy in the plan differs from the one recorded when it was made"

new_etag=$base_etag
if [ "$(normalized_sha256 "$tmp/policy.json")" = "$(jq -r .base_sha256 "$meta")" ]; then
  echo "the live policy already matches the plan; nothing to write"
else
  token=$(api_token policy_file)
  code=$(api_call POST /acl "$token" "$tmp/write.json" "$tmp/policy.json" "$tmp/write.headers" "$base_etag") || {
    rm -f "$plan" "$plan.meta" "$plan.guard"
    die "the write failed and its outcome is unknown. Run make plan: if the live policy now matches, the plan will say there is nothing to do"
  }
  case $code in
    2??) ;;
    412)
      rm -f "$plan" "$plan.meta" "$plan.guard"
      die "the control plane refused the write (HTTP 412): the live policy changed after the guard read it. Nothing was written. Run make plan again and re-review."
      ;;
    *)
      rm -f "$plan" "$plan.meta" "$plan.guard"
      jq -r '(.message // empty), ((.data // [])[]? | (.errors // [])[]?)' "$tmp/write.json" >&2 2>/dev/null || true
      die "the control plane refused the write (HTTP $code). The live policy is untouched. Run make plan again."
      ;;
  esac
  new_etag=$(header_value etag "$tmp/write.headers")
fi

if [ "$kind" = policy ]; then
  jq -n --arg revision "$(printf '%s' "$revision" | cut -c1-7)" --arg access_sha256 "$access_sha256" \
    --arg etag "$new_etag" --arg policy_sha256 "$policy_sha256" --argjson applied_at "$(date +%s)" \
    '{revision: $revision, access_sha256: $access_sha256, etag: $etag, policy_sha256: $policy_sha256, applied_at: $applied_at}' >"$state/last-applied.json"
  chmod 600 "$state/last-applied.json"
fi
rm -f "$plan" "$plan.meta" "$plan.guard"

if ! tf_online apply -refresh-only -auto-approve -input=false >/dev/null; then
  echo "warning: the policy was written but the Terraform state could not be refreshed; the next make plan refreshes it" >&2
fi

if [ "$kind" = policy ]; then
  echo "applied. Record it for the panel with: make record-applied"
else
  echo "rollback applied. The panel keeps showing the last recorded revision as not current until the next normal apply."
fi
