#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
setup_tmp
clean_env
start_api
make_tree

guard=$TREE_POLICY/scripts/guard-apply.sh
plan=$T/state/plan.tfplan

history_count() {
  find "$T/state/history" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' '
}

refuses() {
  local label=$1 message=$2
  shift 2
  local out rc=0 before
  before=$(history_count)
  out=$(env "$@" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] && grep -qF -- "$message" <<<"$out" && [ "$(history_count)" -eq "$before" ] && ! grep -q ' apply ' "$FAKE_TF_LOG"; then
    ok "refuses: $label"
  else
    bad "refuses: $label (exit $rc, history $before -> $(history_count))"
    printf '%s\n' "$out" | sed 's/^/     /'
  fi
}

rm -rf "$T/state/history"
fresh_plan
for v in CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS; do
  refuses "$v is set" "$v is set" "$v=1" APPROVE_PLAN_SHA256="$PLAN_SHA"
done
refuses "CI is set but empty" "CI is set" CI= APPROVE_PLAN_SHA256="$PLAN_SHA"

out=$(APPROVE_PLAN_SHA256=$PLAN_SHA bash "$guard" "$plan" </dev/null 2>&1) && rc=0 || rc=$?
expect "refuses without a terminal on stdin and stdout" bash -c "[ $rc -ne 0 ]"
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

rm "$T/state/plan.tfplan.meta"
refuses "plan metadata is missing" "no metadata" APPROVE_PLAN_SHA256="$PLAN_SHA"
rm "$plan"
refuses "no saved plan" "no saved plan" APPROVE_PLAN_SHA256="$PLAN_SHA"

fresh_plan
echo "# changed after the plan" >>"$REPO/infra/tailnet/access.yml"
refuses "access.yml changed after the plan" "access.yml changed" APPROVE_PLAN_SHA256="$PLAN_SHA"
printf '  - {id: leak, src: ["*"], dst: [tag:agent], proto: tcp, ports: [22]}\n' >"$T/leak.txt"
python3 - "$REPO/infra/tailnet/access.yml" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace("grants:\n", "grants:\n  - {id: leak, src: [\"*\"], dst: [tag:agent], proto: tcp, ports: [22]}\n", 1)
open(p, "w").write(s)
PY
fresh_plan
refuses "the offline evaluation fails" "offline policy evaluation" APPROVE_PLAN_SHA256="$PLAN_SHA"
cp "$POLICY/../access.yml" "$REPO/infra/tailnet/access.yml"

fresh_plan
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) && rc=0 || rc=$?
expect "passes when every check holds" [ "$rc" -eq 0 ]
grep -qF 'guard: all checks passed' <<<"$out" && ok "says the checks passed" || { bad "says the checks passed"; printf '%s\n' "$out" | sed 's/^/     /'; }
expect "took exactly one snapshot" [ "$(history_count)" -eq 1 ]
snap=$(find "$T/state/history" -mindepth 1 -maxdepth 1 -type d | head -n 1)
expect "the snapshot holds the live policy" cmp -s "$snap/live-policy.json" "$T/live-policy.json"
expect "the snapshot dir is mode 0700" [ "$(stat -c %a "$snap")" = 700 ]
expect "snapshot files are mode 0600" bash -c "[ \"\$(stat -c %a \"$snap\"/* | sort -u)\" = 600 ]"
expect "the state dir is mode 0700" [ "$(stat -c %a "$T/state")" = 700 ]
expect_not "the guard itself never applies" grep -q '^apply' "$FAKE_TF_LOG"

rm -rf "$T/state/history"
fresh_plan
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$TREE_POLICY/scripts/apply.sh" 2>&1) && rc=0 || rc=$?
expect "apply.sh applies after the guard" [ "$rc" -eq 0 ]
expect "terraform apply ran exactly once on the saved plan" bash -c "[ \"\$(grep -c '^-chdir=.* apply -input=false $plan\$' \"$FAKE_TF_LOG\")\" = 1 ]"
snap=$(find "$T/state/history" -mindepth 1 -maxdepth 1 -type d | head -n 1)
expect "the snapshot kept a copy of the state" jq -e '.serial == 7' "$snap/terraform.tfstate"
expect "the apply is recorded locally" jq -e '.revision == "1111111" and (.applied_at | type == "number")' "$T/state/last-applied.json"
expect "the local record is mode 0600" [ "$(stat -c %a "$T/state/last-applied.json")" = 600 ]
expect "the plan is single use" bash -c "[ ! -e '$plan' ] && [ ! -e '$plan.meta' ]"

: >"$FAKE_TF_LOG"
rm -rf "$T/state/history"
out=$(env APPROVE_PLAN_SHA256=bad python3 -I "$TESTS/run_in_pty.py" bash "$TREE_POLICY/scripts/apply.sh" 2>&1) && rc=0 || rc=$?
expect "apply.sh refuses without a valid plan" [ "$rc" -ne 0 ]
expect_not "and never runs terraform apply" grep -q ' apply ' "$FAKE_TF_LOG"

rm -rf "$T/state/history"
env APPROVE_PLAN_SHA256= bash "$TREE_POLICY/scripts/plan.sh" >"$T/plan-out.txt" 2>&1 </dev/null
expect "plan.sh writes a plan and prints the hash to type" bash -c "grep -q '^plan sha256: ' '$T/plan-out.txt' && grep -q 'make apply APPROVE_PLAN_SHA256=' '$T/plan-out.txt'"
expect "plan metadata names the revision and access hash" jq -e --arg a "$(sha256_file "$REPO/infra/tailnet/access.yml")" '.revision == "'"$FAKE_GIT_HEAD"'" and .access_sha256 == $a and .kind == "policy" and .stage == 1' "$plan.meta"
expect "the plan file is mode 0600" [ "$(stat -c %a "$plan")" = 600 ]
shown=$(sed -n 's/^plan sha256: //p' "$T/plan-out.txt")
expect "the printed hash is the plan's sha256" [ "$shown" = "$(sha256_file "$plan")" ]
expect "plan.sh prints the privacy warning" grep -q 'real identifiers' "$T/plan-out.txt"

rm -rf "$T/state/history"
mkdir -p "$T/state/history/20200101T000000Z" "$T/state/history/20300101T000000Z"
echo '{"acls":[],"marker":"older"}' >"$T/state/history/20200101T000000Z/live-policy.json"
echo '{"acls":[],"marker":"newer"}' >"$T/state/history/20300101T000000Z/live-policy.json"
env bash "$TREE_POLICY/scripts/rollback.sh" >"$T/rollback-out.txt" 2>&1 </dev/null
expect "rollback plans the newest saved policy" jq -e '.kind == "rollback" and (.rollback_source | endswith("20300101T000000Z/live-policy.json"))' "$plan.meta"
expect "the rollback plan carries the source hash" jq -e --arg h "$(sha256_file "$T/state/history/20300101T000000Z/live-policy.json")" '.rollback_sha256 == $h' "$plan.meta"
expect "terraform was asked to plan with that policy file" grep -q -- "-var rollback_policy_file=$T/state/history/20300101T000000Z/live-policy.json" "$FAKE_TF_LOG"
expect "rollback prints the hash to type" grep -q 'make apply APPROVE_PLAN_SHA256=' "$T/rollback-out.txt"
env bash "$TREE_POLICY/scripts/rollback.sh" 20200101T000000Z >/dev/null 2>&1 </dev/null
expect "rollback can name an older entry" jq -e '.rollback_source | endswith("20200101T000000Z/live-policy.json")' "$plan.meta"
rm -rf "$T/state/history/2020"* "$T/state/history/2030"*
expect_not "rollback to a missing entry fails" bash "$TREE_POLICY/scripts/rollback.sh" 19990101T000000Z

mkdir -p "$T/state/history/20300101T000000Z"
echo '{"acls":[],"marker":"newer"}' >"$T/state/history/20300101T000000Z/live-policy.json"
bash "$TREE_POLICY/scripts/rollback.sh" >/dev/null 2>&1 </dev/null
PLAN_SHA=$(sha256_file "$plan")
before=$(history_count)
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$guard" "$plan" 2>&1) && rc=0 || rc=$?
expect "a rollback plan passes the same guard" [ "$rc" -eq 0 ]
expect "and snapshots the live policy first" [ "$(history_count)" -eq $((before + 1)) ]
echo '{"acls":[],"marker":"tampered"}' >"$T/state/history/20300101T000000Z/live-policy.json"
refuses "the rollback source changed after the plan" "rollback source" APPROVE_PLAN_SHA256="$PLAN_SHA"
rm "$T/state/history/20300101T000000Z/live-policy.json"
refuses "the rollback source is gone" "rollback source" APPROVE_PLAN_SHA256="$PLAN_SHA"

summary
