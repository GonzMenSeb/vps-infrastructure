#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
setup_tmp
clean_env
install_curl_logger
start_api
make_tree

guard=$TREE_POLICY/scripts/guard-apply.sh
apply=$TREE_POLICY/scripts/apply.sh
plan=$T/state/plan.tfplan
meta=$plan.meta

history_count() {
  find "$T/state/history" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' '
}

plain_apply_logged() {
  [[ -n $(grep ' apply ' "$FAKE_TF_LOG" | grep -v refresh-only) ]]
}

writes() {
  api_state | jq -r .writes
}

posts_to_acl() {
  jq -s '[.[] | select(.method == "POST" and (.path | endswith("/acl")))] | length' "$T/api.log"
}

refuses() {
  local label=$1 message=$2
  shift 2
  local out rc=0 before w
  before=$(history_count)
  w=$(writes)
  out=$(env "$@" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] && grep -qF -- "$message" <<<"$out" && [ "$(history_count)" -eq "$before" ] && [ "$(writes)" = "$w" ] && ! plain_apply_logged; then
    ok "refuses: $label"
  else
    bad "refuses: $label (exit $rc, history $before -> $(history_count))"
    printf '%s\n' "$out" | sed 's/^/     /'
  fi
}

rm -rf "$T/state/history"
fresh_plan || exit 1
expect "plan.sh recorded the base ETag of the live policy" jq -e '.base_etag == "\"etag-1\""' "$meta"
expect "plan.sh recorded the normalized body hash of the live policy" jq -e --arg h "$(jq -S -c . "$T/live-policy.json" | sha256sum | cut -d' ' -f1)" '.base_sha256 == $h' "$meta"
expect "plan.sh recorded the hash of the policy to write" jq -e --arg h "$(sha256_file /dev/stdin <<<"$(cat "$FAKE_POLICY")")" '.policy_sha256 | length == 64' "$meta"
expect_not "plan output never carries a group member" grep -q member-leak <<<"$PLAN_OUT"
expect "plan output shows the masked group instead" grep -q '2 members' <<<"$PLAN_OUT"

for v in CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS; do
  refuses "$v is set" "$v is set" "$v=1" APPROVE_PLAN_SHA256="$PLAN_SHA"
done
refuses "CI is set but empty" "CI is set" CI= APPROVE_PLAN_SHA256="$PLAN_SHA"

out=$(APPROVE_PLAN_SHA256=$PLAN_SHA bash "$guard" "$plan" </dev/null 2>&1) && rc=0 || rc=$?
expect "refuses without a terminal on stdin and stdout" [ "$rc" -ne 0 ]
grep -qF 'interactive terminal' <<<"$out" && ok "says why: no terminal" || bad "says why: no terminal"
out=$(APPROVE_PLAN_SHA256=$PLAN_SHA python3 -I "$TESTS/run_in_pty.py" bash -c "bash '$guard' '$plan' | cat" 2>&1) && rc=0 || rc=$?
grep -qF 'interactive terminal' <<<"$out" && ok "refuses when only stdout is piped" || bad "refuses when only stdout is piped"

refuses "dirty git tree" "not clean" FAKE_GIT_STATUS=" M somefile" APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "git fetch fails" "git fetch" FAKE_GIT_FETCH_FAIL=1 APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "HEAD is not origin/main" "HEAD is not origin/main" FAKE_GIT_MAIN=2222222222222222222222222222222222222222 APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "no approval hash" "APPROVE_PLAN_SHA256 is not set"
refuses "wrong approval hash" "does not match" APPROVE_PLAN_SHA256=0000000000000000000000000000000000000000000000000000000000000000
refuses "plan made at another revision" "different revision" FAKE_GIT_HEAD=3333333333333333333333333333333333333333 FAKE_GIT_MAIN=3333333333333333333333333333333333333333 APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "terraform test fails" "terraform test fails" FAKE_TF_TEST_FAIL=1 APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "plan deletes the acl" "destroys or replaces" FAKE_TF_SHOW="$FAKE_TF_SHOW_DELETE" APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "plan replaces the acl" "destroys or replaces" FAKE_TF_SHOW="$FAKE_TF_SHOW_REPLACE" APPROVE_PLAN_SHA256="$PLAN_SHA"
refuses "the plan carries no valid policy" "valid policy" FAKE_TF_SHOW="$FAKE_TF_SHOW_BAD" APPROVE_PLAN_SHA256="$PLAN_SHA"

cp "$meta" "$T/meta.good"
jq '.policy_sha256 = "0000000000000000000000000000000000000000000000000000000000000000"' "$T/meta.good" >"$meta"
refuses "the policy in the plan differs from the recorded hash" "policy in the plan differs" APPROVE_PLAN_SHA256="$PLAN_SHA"
cp "$T/meta.good" "$meta"

api_ctl fail-gets on
refuses "the live policy cannot be read at apply time" "cannot read the live policy" APPROVE_PLAN_SHA256="$PLAN_SHA"
api_ctl fail-gets off

api_ctl bump
refuses "the live policy changed since the plan (ETag and body differ)" "live policy changed since the plan" APPROVE_PLAN_SHA256="$PLAN_SHA"
fresh_plan
api_ctl touch
refuses "only the ETag changed, the body is identical" "live policy changed since the plan" APPROVE_PLAN_SHA256="$PLAN_SHA"
fresh_plan

rm "$meta"
refuses "plan metadata is missing" "no metadata" APPROVE_PLAN_SHA256="$PLAN_SHA"
rm "$plan"
refuses "no saved plan" "no saved plan" APPROVE_PLAN_SHA256="$PLAN_SHA"

fresh_plan
echo "# changed after the plan" >>"$REPO/infra/tailnet/access.yml"
refuses "access.yml changed after the plan" "access.yml changed" APPROVE_PLAN_SHA256="$PLAN_SHA"
python3 - "$REPO/infra/tailnet/access.yml" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace("grants:\n", "grants:\n  - {id: leak, src: [\"*\"], dst: [tag:agent], proto: tcp, ports: [22]}\n", 1)
open(p, "w").write(s)
PY
jq --arg a "$(sha256_file "$REPO/infra/tailnet/access.yml")" '.access_sha256 = $a' "$meta" >"$T/meta.new" && cp "$T/meta.new" "$meta"
refuses "the offline evaluation fails" "offline policy evaluation" APPROVE_PLAN_SHA256="$PLAN_SHA"
cp "$POLICY/../access.yml" "$REPO/infra/tailnet/access.yml"

fresh_plan
: >"$T/api.log"
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) && rc=0 || rc=$?
expect "the guard passes when every check holds" [ "$rc" -eq 0 ]
grep -qF 'guard: all checks passed' <<<"$out" && ok "says the checks passed" || { bad "says the checks passed"; printf '%s\n' "$out" | sed 's/^/     /'; }
expect "took exactly one snapshot" [ "$(history_count)" -eq 1 ]
snap=$(find "$T/state/history" -mindepth 1 -maxdepth 1 -type d | head -n 1)
expect "the snapshot holds the live policy as the guard read it" jq -e '.marker == "bumped"' "$snap/live-policy.json"
expect "the snapshot records the ETag it saw" jq -e --arg e "$(jq -r .base_etag "$meta")" '.etag == $e' "$snap/meta.json"
expect "the snapshot records the body hash it saw" jq -e --arg h "$(jq -r .base_sha256 "$meta")" '.body_sha256 == $h' "$snap/meta.json"
expect "the snapshot dir is mode 0700" [ "$(stat -c %a "$snap")" = 700 ]
expect "snapshot files are mode 0600" bash -c "[ \"\$(stat -c %a \"$snap\"/* | sort -u)\" = 600 ]"
expect "the state dir is mode 0700" [ "$(stat -c %a "$T/state")" = 700 ]
expect "the guard read the live policy once" bash -c "[ \"\$(jq -s '[.[] | select(.method == \"GET\")] | length' \"$T/api.log\")\" = 1 ]"
expect_not "the guard itself never writes" test "$(posts_to_acl)" -gt 0
expect_not "the guard never applies" grep -q ' apply ' "$FAKE_TF_LOG"

rm -rf "$T/state/history"
fresh_plan
cp "$meta" "$T/meta.copy"
: >"$T/api.log"
: >"$FAKE_TF_LOG"
: >"$CURL_ARGV_LOG"
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$apply" 2>&1) && rc=0 || rc=$?
expect "apply.sh applies after the guard" [ "$rc" -eq 0 ]
expect "the policy was written exactly once" [ "$(writes)" = 1 ]
expect "exactly one POST reached the policy endpoint" [ "$(posts_to_acl)" = 1 ]
expect "the write carried If-Match with the plan's base ETag" jq -se --arg e "$(jq -r .base_etag "$T/meta.copy")" '[.[] | select(.method == "POST" and (.path | endswith("/acl")))][0] | .if_match == $e and .outcome == "written"' "$T/api.log"
expect "the write used the write-scope token" jq -se '[.[] | select(.method == "POST" and (.path | endswith("/acl")))][0].write_token == true' "$T/api.log"
expect "the body written is exactly the policy the plan renders" jq -se --arg h "$(jq -r .policy_sha256 "$T/meta.copy")" '[.[] | select(.method == "POST" and (.path | endswith("/acl")))][0].body_sha256 == $h' "$T/api.log"
expect "the write was a JSON POST" jq -se '[.[] | select(.method == "POST" and (.path | endswith("/acl")))][0].content_type == "application/json"' "$T/api.log"
snap=$(find "$T/state/history" -mindepth 1 -maxdepth 1 -type d | head -n 1)
expect "the history snapshot records the replaced ETag" jq -e --arg e "$(jq -r .base_etag "$T/meta.copy")" '.etag == $e' "$snap/meta.json"
expect "the snapshot kept a copy of the state" jq -e '.serial == 7' "$snap/terraform.tfstate"
expect "the apply is recorded locally with the new ETag" jq -e --arg e "$(api_state | jq -r .etag)" '.revision == "1111111" and .etag == $e and (.applied_at | type == "number")' "$T/state/last-applied.json"
expect "the local record is mode 0600" [ "$(stat -c %a "$T/state/last-applied.json")" = 600 ]
expect "the plan, its metadata and the guard file are single use" bash -c "[ ! -e '$plan' ] && [ ! -e '$plan.meta' ] && [ ! -e '$plan.guard' ]"
expect "terraform only refreshed the state afterwards" grep -q ' apply -refresh-only -auto-approve -input=false' "$FAKE_TF_LOG"
expect_not "terraform never applied a plan itself" plain_apply_logged
expect_not "the secret never reached curl argv" grep -qF "$FAKE_SECRET" "$CURL_ARGV_LOG"
expect_not "no token reached curl argv" grep -qF "$FAKE_TOKEN" "$CURL_ARGV_LOG"
expect_not "no token or secret is printed" grep -qE "$FAKE_SECRET|$FAKE_TOKEN" <<<"$out"

api_ctl bump
fresh_plan
: >"$T/api.log"
api_ctl drift-after-next-get
w=$(writes)
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$apply" 2>&1) && rc=0 || rc=$?
expect "a drift between the guard and the write makes apply exit non-zero" [ "$rc" -ne 0 ]
expect "the control plane answered 412 to the conditional write" jq -se '[.[] | select(.method == "POST" and (.path | endswith("/acl")))][0].outcome == "precondition-failed"' "$T/api.log"
expect "nothing was written" [ "$(writes)" = "$w" ]
grep -qF 'Nothing was written' <<<"$out" && ok "says nothing was written" || bad "says nothing was written"
grep -qF 'make plan again' <<<"$out" && ok "tells the operator to plan again" || bad "tells the operator to plan again"
expect "the stale plan is removed" bash -c "[ ! -e '$plan' ] && [ ! -e '$plan.meta' ]"
expect_not "a refused write is not recorded as applied" bash -c "jq -e --arg e \"\$(api_state | jq -r .etag)\" '.etag == \$e' '$T/state/last-applied.json'"

stop_api
start_api --write-status 500
fresh_plan
w=$(writes)
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$apply" 2>&1) && rc=0 || rc=$?
expect "any non-2xx on the write is a hard failure" [ "$rc" -ne 0 ]
grep -qF 'HTTP 500' <<<"$out" && ok "says which status came back" || bad "says which status came back"
expect "and the live policy is untouched" [ "$(writes)" = "$w" ]
stop_api
start_api

api_policy >"$T/current-live.json"
show_json '["update"]' "$(cat "$T/current-live.json")" >"$FAKE_TF_SHOW_NOOP"
FAKE_TF_SHOW=$FAKE_TF_SHOW_NOOP fresh_plan
: >"$FAKE_TF_LOG"
w=$(writes)
out=$(env FAKE_TF_SHOW="$FAKE_TF_SHOW_NOOP" APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$apply" 2>&1) && rc=0 || rc=$?
expect "a plan that matches the live policy succeeds without writing" [ "$rc" -eq 0 ]
grep -qF 'nothing to write' <<<"$out" && ok "says there was nothing to write" || bad "says there was nothing to write"
expect "and does not write" [ "$(writes)" = "$w" ]

rm -rf "$T/state/history"
mkdir -p "$T/state/history/20200101T000000Z" "$T/state/history/20300101T000000Z"
echo '{"acls":[],"marker":"older"}' >"$T/state/history/20200101T000000Z/live-policy.json"
echo '{"acls":[],"marker":"newer"}' >"$T/state/history/20300101T000000Z/live-policy.json"
out=$(env bash "$TREE_POLICY/scripts/rollback.sh" 2>&1 </dev/null)
expect "rollback plans the newest saved policy" jq -e '.kind == "rollback" and (.rollback_source | endswith("20300101T000000Z/live-policy.json"))' "$meta"
expect "the rollback plan carries the source hash" jq -e --arg h "$(sha256_file "$T/state/history/20300101T000000Z/live-policy.json")" '.rollback_sha256 == $h' "$meta"
expect "the rollback plan is bound to the live base too" jq -e --arg e "$(api_state | jq -r .etag)" '.base_etag == $e' "$meta"
expect "terraform was asked to plan with that policy file" grep -q -- "-var rollback_policy_file=$T/state/history/20300101T000000Z/live-policy.json" "$FAKE_TF_LOG"
expect "rollback prints the hash to type" grep -q 'make apply APPROVE_PLAN_SHA256=' <<<"$out"
env bash "$TREE_POLICY/scripts/rollback.sh" 20200101T000000Z >/dev/null 2>&1 </dev/null
expect "rollback can name an older entry" jq -e '.rollback_source | endswith("20200101T000000Z/live-policy.json")' "$meta"
expect_not "rollback to a missing entry fails" bash "$TREE_POLICY/scripts/rollback.sh" 19990101T000000Z

rm -rf "$T/state/history/2020"*
bash "$TREE_POLICY/scripts/rollback.sh" >/dev/null 2>&1 </dev/null
PLAN_SHA=$(sha256_file "$plan")
api_ctl bump
refuses "a rollback plan whose base drifted" "live policy changed since the plan" APPROVE_PLAN_SHA256="$PLAN_SHA"
bash "$TREE_POLICY/scripts/rollback.sh" >/dev/null 2>&1 </dev/null
PLAN_SHA=$(sha256_file "$plan")
before=$(history_count)
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) && rc=0 || rc=$?
expect "a fresh rollback plan passes the same guard" [ "$rc" -eq 0 ]
expect "and snapshots the live policy first" [ "$(history_count)" -eq $((before + 1)) ]
echo '{"acls":[],"marker":"tampered"}' >"$T/state/history/20300101T000000Z/live-policy.json"
refuses "the rollback source changed after the plan" "rollback source" APPROVE_PLAN_SHA256="$PLAN_SHA"
rm "$T/state/history/20300101T000000Z/live-policy.json"
refuses "the rollback source is gone" "rollback source" APPROVE_PLAN_SHA256="$PLAN_SHA"

stop_api
fail_plan() {
  local label=$1 message=$2 out rc=0
  shift 2
  out=$(env "$@" bash "$TREE_POLICY/scripts/plan.sh" 2>&1 </dev/null) || rc=$?
  if [ "$rc" -ne 0 ] && grep -qF -- "$message" <<<"$out" && [ ! -e "$plan" ] && [ ! -e "$meta" ] && ! grep -q '^plan sha256' <<<"$out"; then
    ok "plan fails closed: $label"
  else
    bad "plan fails closed: $label (exit $rc)"
    printf '%s\n' "$out" | sed 's/^/     /'
  fi
}

rm -f "$plan" "$meta"
start_api --fail-gets
fail_plan "the live policy cannot be read (HTTP 500)" "cannot read the live policy"
stop_api
start_api --acl-status 404
fail_plan "the live policy answers 404" "cannot read the live policy"
stop_api
start_api --acl-status 500 --error-with-etag
fail_plan "an error response that still carries an ETag" "HTTP 500"
stop_api
start_api --no-etag
fail_plan "the response carries no ETag" "without an ETag"
stop_api
start_api --garbage-body
fail_plan "the live policy is not parsable" "not valid JSON"
stop_api
start_api
fail_plan "the saved plan carries no valid policy" "valid policy" FAKE_TF_SHOW="$FAKE_TF_SHOW_BAD"
cp "$TREE_POLICY/tools/diff_policy.py" "$T/diff_policy.good"
printf '#!/usr/bin/env python3\nimport sys\nsys.exit(2)\n' >"$TREE_POLICY/tools/diff_policy.py"
fail_plan "the diff cannot be computed" "diff could not be computed"
cp "$T/diff_policy.good" "$TREE_POLICY/tools/diff_policy.py"
api_ctl drift-after-next-get
fail_plan "the live policy changes while planning" "changed while planning"
fail_plan_ok=$(bash "$TREE_POLICY/scripts/plan.sh" 2>&1 </dev/null) && ok "a plan after the drift succeeds" || bad "a plan after the drift succeeds"

summary
