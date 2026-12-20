#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
umask 077

stage=
policy_file=
members=
while [ $# -gt 0 ]; do
  case $1 in
    --stage) stage=$2; shift 2 ;;
    --policy-file) policy_file=$2; shift 2 ;;
    --python-members) members=$2; shift 2 ;;
    *) die "usage: preflight.sh [--stage 1|2] [--policy-file FILE | --python-members FILE]" ;;
  esac
done

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if [ -z "$policy_file" ]; then
  policy_file=$tmp/policy.json
  if [ -n "$members" ]; then
    "$PYTHON" "$POLICY_DIR/tools/render_policy.py" --stage "${stage:-1}" --members "$members" >"$policy_file"
  else
    render_args=()
    [ -z "$stage" ] || render_args+=(--stage "$stage")
    "$POLICY_DIR/scripts/render.sh" ${render_args[@]+"${render_args[@]}"} >"$policy_file"
  fi
fi
jq -e . "$policy_file" >/dev/null || die "the rendered policy is not valid JSON"

token=$(api_token)
code=$(api_call POST /acl/validate "$token" "$tmp/response.json" "$policy_file") || die "the API request failed"

case $code in
  2??) ;;
  *)
    echo "preflight: the control plane rejected the policy (HTTP $code)" >&2
    jq -r '(.message // empty), ((.data // [])[]? | (.errors // [])[]?)' "$tmp/response.json" >&2 2>/dev/null || true
    exit 1
    ;;
esac

if jq -e '(.message // "") != "" or ([(.data // [])[]? | (.errors // [])[]?] | length) > 0' "$tmp/response.json" >/dev/null 2>&1; then
  echo "preflight: the control plane reported problems with the policy" >&2
  jq -r '(.message // empty), ((.data // [])[]? | (.errors // [])[]?)' "$tmp/response.json" >&2
  exit 1
fi

echo "preflight: the control plane accepted the policy and its embedded tests ($(wc -c <"$policy_file" | tr -d ' ') bytes)"
