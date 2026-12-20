#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state=$(state_dir)
[ -n "${TAILNET_RECORD_CMD:-}" ] || die "TAILNET_RECORD_CMD is not set (see README: recording an apply)"
[ -f "$state/last-applied.json" ] || die "no apply is recorded locally; run make apply first"

record=$(jq -c '{schema: 1, kind: "policy_applied", revision: .revision, applied_at: .applied_at, access_sha256: .access_sha256}' "$state/last-applied.json")
printf '%s\n' "$record" | bash -c "$TAILNET_RECORD_CMD"
echo "recorded revision $(jq -r .revision "$state/last-applied.json")"
