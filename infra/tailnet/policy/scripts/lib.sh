#!/usr/bin/env bash

POLICY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ACCESS_FILE=$POLICY_DIR/../access.yml
PYTHON=$POLICY_DIR/scripts/python.sh
CI_VARS=(CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS)

die() {
  echo "${0##*/}: $*" >&2
  exit 1
}

refuse_ci() {
  local v
  for v in "${CI_VARS[@]}"; do
    if [ -n "${!v+x}" ]; then
      die "refusing to run: $v is set, so this looks like a CI environment. The policy root is applied by hand from the controller."
    fi
  done
}

file_mode() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

file_owner() {
  stat -c %u "$1" 2>/dev/null || stat -f %u "$1"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

repo_root() {
  git -C "$POLICY_DIR" rev-parse --show-toplevel
}

state_dir() {
  local d=${TAILNET_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/tailnet-policy} root real
  (umask 077 && mkdir -p "$d/history")
  chmod 700 "$d" "$d/history"
  real=$(cd "$d" && pwd -P)
  root=$(cd "$(repo_root)" && pwd -P)
  case "$real/" in
    "$root"/*)
      rmdir "$d/history" "$d" 2>/dev/null || true
      die "the state directory $real is inside the working tree; keep state outside it"
      ;;
  esac
  printf '%s\n' "$real"
}

load_env() {
  local f=${TAILNET_POLICY_ENV:-$HOME/.config/tailnet/policy.env} mode
  [ -f "$f" ] || return 0
  mode=$(file_mode "$f")
  [ "$mode" = 600 ] || [ "$mode" = 400 ] || die "$f must be mode 0600"
  [ "$(file_owner "$f")" = "$(id -u)" ] || die "$f must be owned by the current user"
  set -a
  # shellcheck disable=SC1090
  . "$f"
  set +a
}

require_env() {
  local v
  for v in "$@"; do
    [ -n "${!v:-}" ] || die "$v is not set; put it in the private environment file (see README)"
  done
}

curl_quote() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

api_base() {
  printf '%s' "${TAILSCALE_BASE_URL:-https://api.tailscale.com}"
}

api_tailnet() {
  printf '%s' "${TAILSCALE_TAILNET:--}"
}

api_token() {
  local scope=${1-${TAILNET_OAUTH_SCOPE-policy_file:read}} resp token
  require_env TAILSCALE_OAUTH_CLIENT_ID TAILSCALE_OAUTH_CLIENT_SECRET
  resp=$(
    {
      printf 'url = "%s"\n' "$(curl_quote "$(api_base)/api/v2/oauth/token")"
      printf 'data-urlencode = "client_id=%s"\n' "$(curl_quote "$TAILSCALE_OAUTH_CLIENT_ID")"
      printf 'data-urlencode = "client_secret=%s"\n' "$(curl_quote "$TAILSCALE_OAUTH_CLIENT_SECRET")"
      printf 'data = "grant_type=client_credentials"\n'
      [ -z "$scope" ] || printf 'data-urlencode = "scope=%s"\n' "$(curl_quote "$scope")"
    } | curl --config - --silent --show-error --max-time 30
  ) || die "the OAuth token request failed"
  token=$(printf '%s' "$resp" | jq -er '.access_token') || die "the OAuth token request was refused"
  printf '%s' "$token"
}

api_call() {
  local method=$1 path=$2 token=$3 out=$4 body=${5:-} headers_out=${6:-} if_match=${7:-} code
  code=$(
    {
      printf 'url = "%s"\n' "$(curl_quote "$(api_base)/api/v2/tailnet/$(api_tailnet)$path")"
      printf 'request = "%s"\n' "$method"
      printf 'header = "Authorization: Bearer %s"\n' "$(curl_quote "$token")"
      printf 'header = "Accept: application/json"\n'
      if [ -n "$body" ]; then
        if jq -e . "$body" >/dev/null 2>&1; then
          printf 'header = "Content-Type: application/json"\n'
        else
          printf 'header = "Content-Type: application/hujson"\n'
        fi
        printf 'data-binary = "@%s"\n' "$(curl_quote "$body")"
      fi
      [ -z "$if_match" ] || printf 'header = "If-Match: %s"\n' "$(curl_quote "$if_match")"
      [ -z "$headers_out" ] || printf 'dump-header = "%s"\n' "$(curl_quote "$headers_out")"
      printf 'output = "%s"\n' "$(curl_quote "$out")"
      printf 'write-out = "%%{http_code}"\n'
    } | curl --config - --silent --show-error --max-time 60
  ) || return 1
  printf '%s' "$code"
}

header_value() {
  tr -d '\r' <"$2" | awk -v name="$1" 'BEGIN { name = tolower(name) } { i = index($0, ":"); if (i > 0 && tolower(substr($0, 1, i - 1)) == name) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v); last = v } } END { print last }'
}

sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

normalized_sha256() {
  jq -S -c . "$1" | sha256_stdin
}

LIVE_ETAG=
LIVE_SHA256=

read_live() {
  local token=$1 out=$2 headers code
  LIVE_ETAG=
  LIVE_SHA256=
  headers=$(mktemp "${TMPDIR:-/tmp}/tailnet-headers.XXXXXX")
  code=$(api_call GET /acl "$token" "$out" "" "$headers") || { rm -f "$headers"; echo "the live policy could not be read (request failed)" >&2; return 1; }
  if [ "$code" != 200 ]; then
    rm -f "$headers"
    echo "the live policy could not be read (HTTP $code)" >&2
    return 1
  fi
  LIVE_ETAG=$(header_value etag "$headers")
  rm -f "$headers"
  if [ -z "$LIVE_ETAG" ]; then
    echo "the live policy was read without an ETag" >&2
    return 1
  fi
  if ! jq -e . "$out" >/dev/null 2>&1; then
    echo "the live policy is not valid JSON" >&2
    return 1
  fi
  LIVE_SHA256=$(normalized_sha256 "$out")
}

plan_policy() {
  local plan=$1 out=$2
  tf_online show -json "$plan" | jq -ej '[.resource_changes[]? | select(.type == "tailscale_acl")][0].change.after.acl' >"$out" || return 1
  [ -s "$out" ] || return 1
  jq -e . "$out" >/dev/null 2>&1
}

tf_online() {
  (umask 077 && exec terraform -chdir="$POLICY_DIR" "$@")
}
