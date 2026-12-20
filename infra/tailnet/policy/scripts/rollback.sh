#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
state=$(state_dir)
want=${1:-}
if [ -n "$want" ]; then
  dir=$state/history/$want
else
  dir=$(find "$state/history" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
fi
[ -n "$dir" ] && [ -f "$dir/live-policy.json" ] || die "no saved policy to roll back to under $state/history"
echo "rolling back to the policy that was live before the apply at: $(basename "$dir")"
exec "$POLICY_DIR/scripts/plan.sh" --rollback "$dir/live-policy.json"
