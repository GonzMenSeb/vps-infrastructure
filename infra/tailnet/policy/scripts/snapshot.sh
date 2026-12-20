#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

load_env
state=$(state_dir)
umask 077
ts=$(date -u +%Y%m%dT%H%M%SZ)
dir=$state/history/$ts
n=0
while [ -e "$dir" ]; do
  n=$((n + 1))
  dir=$state/history/$ts-$n
done
mkdir -m 700 "$dir"
token=$(api_token)
code=$(api_call GET /acl "$token" "$dir/live-policy.json")
if [ "$code" != 200 ]; then
  rm -rf "$dir"
  die "GET /acl returned HTTP $code; no snapshot was taken"
fi
jq -e . "$dir/live-policy.json" >/dev/null || {
  rm -rf "$dir"
  die "the live policy is not valid JSON; no snapshot was taken"
}
tf_online state pull >"$dir/terraform.tfstate" || {
  rm -rf "$dir"
  die "could not read the state; no snapshot was taken"
}
jq -n --arg revision "$(git -C "$POLICY_DIR" rev-parse --short=7 HEAD)" \
  --arg access_sha256 "$(sha256_of "$ACCESS_FILE")" \
  --argjson taken_at "$(date +%s)" \
  '{revision: $revision, access_sha256: $access_sha256, taken_at: $taken_at}' >"$dir/meta.json"
chmod 600 "$dir"/*
echo "snapshot: $dir"
