#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state=$(state_dir)
umask 077

rollback_file=
while [ $# -gt 0 ]; do
  case $1 in
    --rollback) rollback_file=$2; shift 2 ;;
    *) die "usage: plan.sh [--rollback POLICY_JSON]" ;;
  esac
done

plan=$state/plan.tfplan
tmp=$(mktemp -d)
cleanup() {
  local rc=$?
  rm -rf "$tmp"
  if [ "$rc" -ne 0 ]; then
    rm -f "$plan" "$plan.meta" "$plan.guard"
    echo "plan failed: no plan was kept and no hash was printed" >&2
  fi
}
trap cleanup EXIT
rm -f "$plan" "$plan.meta" "$plan.guard"

"$PYTHON" "$POLICY_DIR/tools/evaluate.py" || die "the offline policy evaluation fails"

token=$(api_token)
read_live "$token" "$tmp/base.json" || die "cannot read the live policy, so there is no base to plan against"
base_etag=$LIVE_ETAG
base_sha256=$LIVE_SHA256

args=(-input=false -out="$plan")
kind=policy
if [ -n "$rollback_file" ]; then
  [ -f "$rollback_file" ] || die "$rollback_file does not exist"
  jq -e . "$rollback_file" >/dev/null || die "$rollback_file is not valid JSON"
  args+=(-var "rollback_policy_file=$rollback_file")
  kind=rollback
fi
tf_online plan "${args[@]}"
chmod 600 "$plan"

plan_policy "$plan" "$tmp/policy.json" || die "the saved plan does not carry a valid policy"
policy_sha256=$(sha256_of "$tmp/policy.json")
stage=$(tf_online show -json "$plan" | jq -r '.variables.rollout_stage.value // 1')

echo
echo "The plan above hides the policy because it carries group members. Review the masked diff below"
echo "against the live policy as it is right now. It contains real identifiers: keep it out of any public place."
echo
"$POLICY_DIR/scripts/diff-live.sh" --live "$tmp/base.json" --desired "$tmp/policy.json"

token=$(api_token)
read_live "$token" "$tmp/recheck.json" || die "cannot re-read the live policy"
if [ "$LIVE_ETAG" != "$base_etag" ] || [ "$LIVE_SHA256" != "$base_sha256" ]; then
  die "the live policy changed while planning; run make plan again"
fi

jq -n --arg revision "$(git -C "$POLICY_DIR" rev-parse HEAD)" \
  --arg access_sha256 "$(sha256_of "$ACCESS_FILE")" \
  --arg kind "$kind" --arg stage "$stage" \
  --arg rollback_source "$rollback_file" \
  --arg rollback_sha256 "$([ -z "$rollback_file" ] || sha256_of "$rollback_file")" \
  --arg base_etag "$base_etag" --arg base_sha256 "$base_sha256" --arg policy_sha256 "$policy_sha256" \
  --argjson created_at "$(date +%s)" \
  '{revision: $revision, access_sha256: $access_sha256, kind: $kind, stage: ($stage | tonumber), rollback_source: $rollback_source, rollback_sha256: $rollback_sha256, base_etag: $base_etag, base_sha256: $base_sha256, policy_sha256: $policy_sha256, created_at: $created_at}' >"$plan.meta"
chmod 600 "$plan.meta"

echo
echo "base: live policy ETag $base_etag"
echo "plan sha256: $(sha256_of "$plan")"
echo "To apply: make apply APPROVE_PLAN_SHA256=$(sha256_of "$plan")"
