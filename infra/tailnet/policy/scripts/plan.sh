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

"$PYTHON" "$POLICY_DIR/tools/evaluate.py" || die "the offline policy evaluation fails"

plan=$state/plan.tfplan
rm -f "$plan" "$plan.meta"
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

stage=$(tf_online show -json "$plan" | jq -r '.variables.rollout_stage.value // 1')
meta=$(jq -n --arg revision "$(git -C "$POLICY_DIR" rev-parse HEAD)" \
  --arg access_sha256 "$(sha256_of "$ACCESS_FILE")" \
  --arg kind "$kind" --arg stage "$stage" \
  --arg rollback_source "$rollback_file" \
  --arg rollback_sha256 "$([ -z "$rollback_file" ] || sha256_of "$rollback_file")" \
  --argjson created_at "$(date +%s)" \
  '{revision: $revision, access_sha256: $access_sha256, kind: $kind, stage: ($stage | tonumber), rollback_source: $rollback_source, rollback_sha256: $rollback_sha256, created_at: $created_at}')
printf '%s\n' "$meta" >"$plan.meta"
chmod 600 "$plan.meta"

echo
echo "The plan above hides the policy because it carries group members. Review the masked diff below"
echo "against the LIVE policy. It contains real identifiers: keep it out of any public place."
echo
if [ "$kind" = policy ]; then
  "$POLICY_DIR/scripts/diff-live.sh" || echo "diff-live failed; run make diff to retry" >&2
fi
echo
echo "plan sha256: $(sha256_of "$plan")"
echo "To apply: make apply APPROVE_PLAN_SHA256=$(sha256_of "$plan")"
