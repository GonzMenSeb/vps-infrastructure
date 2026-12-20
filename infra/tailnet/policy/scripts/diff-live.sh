#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

token=$(api_token)
code=$(api_call GET /acl "$token" "$tmp/live.json")
[ "$code" = 200 ] || die "GET /acl returned HTTP $code"
"$POLICY_DIR/scripts/render.sh" "$@" >"$tmp/desired.json"
echo "PRIVATE: this diff compares the live policy with the desired one and contains real identifiers."
"$PYTHON" "$POLICY_DIR/tools/diff_policy.py" "$tmp/live.json" "$tmp/desired.json" || [ $? -eq 1 ]
