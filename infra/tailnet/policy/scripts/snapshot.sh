#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

load_env
state=$(state_dir)
umask 077

body=
etag=
sha=
while [ $# -gt 0 ]; do
  case $1 in
    --body) body=$2; shift 2 ;;
    --etag) etag=$2; shift 2 ;;
    --sha256) sha=$2; shift 2 ;;
    *) die "usage: snapshot.sh [--body FILE --etag ETAG --sha256 HASH]" ;;
  esac
done

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ -z "$body" ]; then
  token=$(api_token)
  read_live "$token" "$tmp/live.json" || die "no snapshot was taken"
  body=$tmp/live.json
  etag=$LIVE_ETAG
  sha=$LIVE_SHA256
fi

ts=$(date -u +%Y%m%dT%H%M%SZ)
dir=$state/history/$ts
n=0
while [ -e "$dir" ]; do
  n=$((n + 1))
  dir=$state/history/$ts-$n
done
mkdir -m 700 "$dir"
cp "$body" "$dir/live-policy.json"
tf_online state pull >"$dir/terraform.tfstate" || {
  rm -rf "$dir"
  die "could not read the state; no snapshot was taken"
}
jq -n --arg revision "$(git -C "$POLICY_DIR" rev-parse --short=7 HEAD)" \
  --arg access_sha256 "$(sha256_of "$ACCESS_FILE")" \
  --arg etag "$etag" --arg body_sha256 "$sha" \
  --argjson taken_at "$(date +%s)" \
  '{revision: $revision, access_sha256: $access_sha256, etag: $etag, body_sha256: $body_sha256, taken_at: $taken_at}' >"$dir/meta.json"
chmod 600 "$dir"/*
echo "snapshot: $dir"
