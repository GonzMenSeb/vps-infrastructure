#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

live=
desired=
while [ $# -gt 0 ]; do
  case $1 in
    --live) live=$2; shift 2 ;;
    --desired) desired=$2; shift 2 ;;
    *) die "usage: diff-live.sh [--live FILE] [--desired FILE]" ;;
  esac
done

if [ -z "$live" ]; then
  token=$(api_token)
  read_live "$token" "$tmp/live.json" || die "cannot read the live policy"
  live=$tmp/live.json
fi
if [ -z "$desired" ]; then
  "$POLICY_DIR/scripts/render.sh" >"$tmp/desired.json"
  desired=$tmp/desired.json
fi
echo "PRIVATE: this diff compares the live policy with the desired one and contains real identifiers."
rc=0
"$PYTHON" "$POLICY_DIR/tools/diff_policy.py" "$live" "$desired" || rc=$?
[ "$rc" -le 1 ] || die "the diff could not be computed"
