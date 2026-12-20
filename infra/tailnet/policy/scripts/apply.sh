#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state=$(state_dir)
plan=$state/plan.tfplan

"$POLICY_DIR/scripts/guard-apply.sh" "$plan"
kind=$(jq -r .kind "$plan.meta")
revision=$(jq -r .revision "$plan.meta")
access_sha256=$(jq -r .access_sha256 "$plan.meta")

tf_online apply -input=false "$plan"

if [ "$kind" = policy ]; then
  umask 077
  jq -n --arg revision "$(printf '%s' "$revision" | cut -c1-7)" --arg access_sha256 "$access_sha256" --argjson applied_at "$(date +%s)" \
    '{revision: $revision, access_sha256: $access_sha256, applied_at: $applied_at}' >"$state/last-applied.json"
  chmod 600 "$state/last-applied.json"
  echo "applied. Record it for the panel with: make record-applied"
else
  echo "rollback applied. The panel will keep showing the last recorded revision as not current until the next normal apply."
fi
rm -f "$plan" "$plan.meta"
