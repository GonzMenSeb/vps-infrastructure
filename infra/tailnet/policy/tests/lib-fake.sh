#!/usr/bin/env bash

POLICY=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
FIXTURES=$(cd "$POLICY/../../../tests/fixtures/tailnet-policy" && pwd)
TESTS=$POLICY/tests
FAKE_SECRET='fake-secret-value-123'
FAKE_TOKEN=fake-access-token-0001

PASS=0
FAILS=0

ok() {
  PASS=$((PASS + 1))
  echo "PASS $*"
}

bad() {
  FAILS=$((FAILS + 1))
  echo "FAIL $*"
}

expect() {
  local label=$1
  shift
  if "$@" >/dev/null 2>&1; then ok "$label"; else bad "$label"; fi
}

expect_not() {
  local label=$1
  shift
  if "$@" >/dev/null 2>&1; then bad "$label"; else ok "$label"; fi
}

summary() {
  echo "$PASS passed, $FAILS failed"
  [ "$FAILS" -eq 0 ]
}

clean_env() {
  unset CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS TAILNET_RECORD_CMD TAILNET_OAUTH_SCOPE
  export TAILNET_POLICY_ENV=$T/absent.env
  export TAILNET_STATE_DIR=$T/state
  export TAILSCALE_OAUTH_CLIENT_ID=fake-client-id
  export TAILSCALE_OAUTH_CLIENT_SECRET=$FAKE_SECRET
  export TAILSCALE_TAILNET=-
}

start_api() {
  local extra=("$@")
  : >"$T/api.log"
  rm -f "$T/api.port"
  python3 -I "$TESTS/fake_api.py" --port-file "$T/api.port" --log "$T/api.log" \
    --client-id fake-client-id --client-secret "$FAKE_SECRET" --live-policy "$T/live-policy.json" \
    ${extra[@]+"${extra[@]}"} &
  API_PID=$!
  local i
  for i in $(seq 1 50); do
    [ -s "$T/api.port" ] && break
    sleep 0.1
  done
  [ -s "$T/api.port" ] || { echo "fake API did not start"; exit 1; }
  export TAILSCALE_BASE_URL=http://127.0.0.1:$(cat "$T/api.port")
}

stop_api() {
  if [ -n "${API_PID:-}" ]; then
    kill "$API_PID" 2>/dev/null || true
    wait "$API_PID" 2>/dev/null || true
    API_PID=
  fi
}

install_curl_logger() {
  mkdir -p "$T/curlbin"
  REAL_CURL=$(command -v curl)
  export REAL_CURL CURL_ARGV_LOG=$T/curl-argv.log
  : >"$CURL_ARGV_LOG"
  cat >"$T/curlbin/curl" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$@" >>"$CURL_ARGV_LOG"
exec "$REAL_CURL" "$@"
SH
  chmod +x "$T/curlbin/curl"
  export PATH=$T/curlbin:$PATH
}

setup_tmp() {
  T=$(mktemp -d)
  trap 'stop_api; rm -rf "$T"' EXIT
  printf '{"acls":[{"action":"accept","src":["*"],"dst":["*:*"]}]}\n' >"$T/live-policy.json"
}

make_tree() {
  REPO=$T/repo
  TREE_POLICY=$REPO/infra/tailnet/policy
  mkdir -p "$TREE_POLICY" "$T/fakebin" "$T/state"
  cp "$POLICY/../access.yml" "$REPO/infra/tailnet/access.yml"
  cp -R "$POLICY/scripts" "$POLICY/tools" "$TREE_POLICY/"
  export FAKE_REPO=$REPO
  export FAKE_TF_LOG=$T/terraform.log
  : >"$FAKE_TF_LOG"
  export FAKE_GIT_HEAD=1111111111111111111111111111111111111111
  export FAKE_GIT_MAIN=$FAKE_GIT_HEAD
  unset FAKE_GIT_STATUS FAKE_GIT_FETCH_FAIL FAKE_TF_TEST_FAIL
  cat >"$T/fakebin/git" <<'SH'
#!/usr/bin/env bash
while [ "${1:-}" = -C ]; do shift 2; done
case "${1:-}" in
  rev-parse)
    case "${2:-}" in
      --show-toplevel) echo "$FAKE_REPO" ;;
      --short=7) printf '%s\n' "${FAKE_GIT_HEAD:0:7}" ;;
      HEAD) echo "$FAKE_GIT_HEAD" ;;
      origin/main) echo "$FAKE_GIT_MAIN" ;;
      *) exit 1 ;;
    esac
    ;;
  status) printf '%s' "${FAKE_GIT_STATUS:-}" ;;
  fetch) [ -z "${FAKE_GIT_FETCH_FAIL:-}" ] ;;
  *) echo "fake git: $*" >&2; exit 1 ;;
esac
SH
  cat >"$T/fakebin/terraform" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_TF_LOG"
while [[ "${1:-}" == -chdir=* ]]; do shift; done
case "${1:-}" in
  init) exit 0 ;;
  test) [ -z "${FAKE_TF_TEST_FAIL:-}" ] ;;
  show) cat "${FAKE_TF_SHOW:-$FAKE_TF_SHOW_OK}" ;;
  plan)
    for a in "$@"; do
      case $a in -out=*) printf 'fake-plan-%s' "$RANDOM$RANDOM" >"${a#-out=}" ;; esac
    done
    echo "fake plan output (acl is a sensitive value)"
    ;;
  console) cat >/dev/null; echo '"{\"acls\":[]}"' ;;
  state)
    if [ "${2:-}" = pull ]; then echo '{"version":4,"serial":7}'; else echo "${FAKE_TF_STATE_LIST:-}"; fi
    ;;
  apply|import) exit 0 ;;
  *) echo "fake terraform: $*" >&2; exit 1 ;;
esac
SH
  chmod +x "$T/fakebin/git" "$T/fakebin/terraform"
  FAKE_TF_SHOW_OK=$T/show-ok.json
  FAKE_TF_SHOW_DELETE=$T/show-delete.json
  FAKE_TF_SHOW_REPLACE=$T/show-replace.json
  export FAKE_TF_SHOW_OK
  echo '{"variables":{"rollout_stage":{"value":1}},"resource_changes":[{"type":"tailscale_acl","change":{"actions":["update"]}}]}' >"$FAKE_TF_SHOW_OK"
  echo '{"resource_changes":[{"type":"tailscale_acl","change":{"actions":["delete"]}}]}' >"$FAKE_TF_SHOW_DELETE"
  echo '{"resource_changes":[{"type":"tailscale_acl","change":{"actions":["create","delete"]}}]}' >"$FAKE_TF_SHOW_REPLACE"
  export PATH=$T/fakebin:$PATH
}

in_pty() {
  python3 -I "$TESTS/run_in_pty.py" "$@"
}

fresh_plan() {
  mkdir -p "$T/state"
  chmod 700 "$T/state"
  printf 'plan-bytes-%s' "$RANDOM$RANDOM" >"$T/state/plan.tfplan"
  PLAN_SHA=$(sha256_file "$T/state/plan.tfplan")
  jq -n --arg r "$FAKE_GIT_HEAD" --arg a "$(sha256_file "$REPO/infra/tailnet/access.yml")" \
    '{revision: $r, access_sha256: $a, kind: "policy", stage: 1, rollback_source: "", rollback_sha256: "", created_at: 0}' \
    >"$T/state/plan.tfplan.meta"
}

sha256_file() {
  sha256sum "$1" | cut -d' ' -f1
}
