#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state=$(state_dir)
umask 077
token=$(api_token)
tmp=$(mktemp "$state/.live-policy.XXXXXX")
trap 'rm -f "$tmp"' EXIT
code=$(api_call GET /acl "$token" "$tmp") || die "the API request failed"
[ "$code" = 200 ] || die "GET /acl returned HTTP $code"
jq -e . "$tmp" >/dev/null || die "the live policy is not valid JSON"
chmod 600 "$tmp"
mv "$tmp" "$state/live-policy.json"
trap - EXIT
echo "live policy saved to $state/live-policy.json (mode 0600, $(wc -c <"$state/live-policy.json" | tr -d ' ') bytes, sha256 $(sha256_of "$state/live-policy.json"))"
echo "This file holds real identifiers. Keep it private and out of the repository."
