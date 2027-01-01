#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
setup_tmp
clean_env
export TF_VAR_isolated_login=fixture_user
install_curl_logger
start_api

members=$FIXTURES/members-access.json

validate_had_bearer() {
  [[ $(grep '/acl/validate' "$T/api.log") == *'"bearer": true'* ]]
}

validate_was_json() {
  [[ $(grep '/acl/validate' "$T/api.log") == *'"content_type": "application/json"'* ]]
}

refused_for() {
  [ "$2" -ne 0 ] && grep -qF -- "$1" <<<"$3"
}
pre=$POLICY/scripts/preflight.sh
rendered=$("$POLICY/scripts/python.sh" "$POLICY/tools/render_policy.py" --stage 1 --members "$members" | sha256sum | cut -d' ' -f1)

out=$("$pre" --python-members "$members" 2>&1)
rc=$?
expect "accepts a valid policy" [ "$rc" -eq 0 ]
expect "reports acceptance" grep -q 'accepted the policy' <<<"$out"
expect "validated exactly the rendered policy" grep -q "\"body_sha256\": \"$rendered\"" "$T/api.log"
expect "posted JSON to the validate endpoint" validate_was_json
expect "the validate call carried the bearer token" validate_had_bearer
expect "requested the read scope only" grep -q '"scope": "policy_file:read"' "$T/api.log"
expect "token request sent the client fields in the body" grep -q '"fields": \["client_id", "client_secret", "grant_type", "scope"\]' "$T/api.log"
expect_not "no query string carries a secret" grep -q '"query": "[^"]' "$T/api.log"
expect_not "the secret never reached curl argv" grep -qF "$FAKE_SECRET" "$CURL_ARGV_LOG"
expect_not "the token never reached curl argv" grep -qF "$FAKE_TOKEN" "$CURL_ARGV_LOG"
expect "curl read its config from stdin" grep -qx -- '--config' "$CURL_ARGV_LOG"
expect_not "no secret or token is printed" grep -qE "$FAKE_SECRET|$FAKE_TOKEN" <<<"$out"

: >"$T/api.log"
"$pre" --policy-file "$FIXTURES/rollback-policy.json" >/dev/null 2>&1
expect "validates an explicit policy file" validate_had_bearer

stop_api
start_api --reject-validate
out=$("$pre" --python-members "$members" 2>&1)
rc=$?
expect "fails when the control plane rejects the policy" [ "$rc" -eq 1 ]
expect "shows the control plane's reason" grep -q 'synthetic test failure' <<<"$out"
expect_not "does not print the token on rejection" grep -qF "$FAKE_TOKEN" <<<"$out"

stop_api
start_api
out=$(TAILSCALE_OAUTH_CLIENT_SECRET=wrong-secret "$pre" --python-members "$members" 2>&1)
rc=$?
expect "fails on bad credentials" [ "$rc" -ne 0 ]
expect_not "a bad secret is not echoed" grep -qF 'wrong-secret' <<<"$out"

out=$(env -u TAILSCALE_OAUTH_CLIENT_SECRET "$pre" --python-members "$members" 2>&1)
rc=$?
expect "fails when a credential is missing" [ "$rc" -ne 0 ]
expect "names the missing variable" grep -q 'TAILSCALE_OAUTH_CLIENT_SECRET is not set' <<<"$out"

stop_api
SPECIAL='sp"ec\ial'
rm -f "$T/api.port"
python3 -I "$TESTS/fake_api.py" --port-file "$T/api.port" --log "$T/api.log" --client-id fake-client-id \
  --client-secret "$SPECIAL" --live-policy "$T/live-policy.json" &
API_PID=$!
for _ in $(seq 1 50); do [ -s "$T/api.port" ] && break; sleep 0.1; done
export TAILSCALE_BASE_URL=http://127.0.0.1:$(cat "$T/api.port")
out=$(TAILSCALE_OAUTH_CLIENT_SECRET=$SPECIAL "$pre" --python-members "$members" 2>&1)
rc=$?
expect "quotes and backslashes in a secret survive the curl config" [ "$rc" -eq 0 ]
stop_api

start_api
: >"$T/api.log"
for v in CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS; do
  out=$(env "$v=1" "$pre" --python-members "$members" 2>&1)
  rc=$?
  expect "refuses to run with $v set" refused_for "$v" "$rc" "$out"
done
expect_not "a refused run never contacted the API" test -s "$T/api.log"

printf 'TAILSCALE_OAUTH_CLIENT_ID=fake-client-id\nTAILSCALE_OAUTH_CLIENT_SECRET=%s\n' "$FAKE_SECRET" >"$T/policy.env"
chmod 644 "$T/policy.env"
out=$(env -u TAILSCALE_OAUTH_CLIENT_ID -u TAILSCALE_OAUTH_CLIENT_SECRET TAILNET_POLICY_ENV="$T/policy.env" "$pre" --python-members "$members" 2>&1)
rc=$?
expect "refuses an environment file that others can read" refused_for "must be mode 0600" "$rc" "$out"
chmod 600 "$T/policy.env"
out=$(env -u TAILSCALE_OAUTH_CLIENT_ID -u TAILSCALE_OAUTH_CLIENT_SECRET TAILNET_POLICY_ENV="$T/policy.env" "$pre" --python-members "$members" 2>&1)
rc=$?
expect "reads credentials from a private environment file" [ "$rc" -eq 0 ]

summary
