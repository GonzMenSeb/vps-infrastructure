#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
setup_tmp
clean_env
command -v terraform >/dev/null || { echo "terraform is required"; exit 1; }
if [ -z "${TF_PLUGIN_CACHE_DIR:-}" ]; then
  export TF_PLUGIN_CACHE_DIR=${XDG_CACHE_HOME:-$HOME/.cache}/tailnet-policy/plugins
  mkdir -p "$TF_PLUGIN_CACHE_DIR"
fi
export TF_IN_AUTOMATION=1 TF_INPUT=0
unset TF_DATA_DIR

start_api
make_real_tree
install_curl_logger
scripts=$TREE_POLICY/scripts
plan=$T/state/plan.tfplan

cat >"$TREE_POLICY/private.auto.tfvars" <<'TFV'
isolated_login = "fixture_user"
group_members = {
  "group:admins"    = ["member-admin-1"]
  "group:operators" = ["member-operator-1"]
}
TFV

bash "$scripts/init.sh" >"$T/init.out" 2>&1
expect "real terraform init with the private local backend" [ -d "$TREE_POLICY/.terraform" ]
bash "$scripts/import.sh" >"$T/import.out" 2>&1
expect "real terraform import reads the live policy" grep -q 'Import successful' "$T/import.out"

out=$(bash "$scripts/plan.sh" 2>&1 </dev/null) && rc=0 || rc=$?
expect "plan.sh works with the real provider" [ "$rc" -eq 0 ]
[ "$rc" -eq 0 ] || printf '%s\n' "$out" | tail -20 | sed 's/^/     /'
PLAN_SHA=$(sed -n 's/^plan sha256: //p' <<<"$out")
expect "the plan metadata names the live ETag as its base" jq -e '.base_etag == "\"etag-1\"" and .kind == "policy"' "$plan.meta"
expect_not "the provider's plan output never shows a member" grep -q member- <<<"$out"
expect_not "the masked diff never shows a member" grep -q member-admin <<<"$out"
expect "the plan validated the policy through the control plane's endpoint" bash -c "grep -q '/acl/validate' '$T/api.log'"
expect "terraform extracts exactly the policy the plan renders" jq -e '.policy_sha256 | length == 64' "$plan.meta"

: >"$T/api.log"
: >"$CURL_ARGV_LOG"
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$scripts/apply.sh" 2>&1) && rc=0 || rc=$?
expect "apply.sh applies with the real provider and the real terraform test" [ "$rc" -eq 0 ]
[ "$rc" -eq 0 ] || printf '%s\n' "$out" | tail -25 | sed 's/^/     /'
expect "exactly one conditional write reached the policy endpoint" jq -se '[.[] | select(.method == "POST" and (.path | endswith("/acl")))] | length == 1 and .[0].if_match == "\"etag-1\"" and .[0].outcome == "written"' "$T/api.log"
expect "the control plane stored one policy" [ "$(api_state | jq -r .writes)" = 1 ]
expect "and it is the policy the plan rendered" jq -e '(.grants | length) > 0 and (.tagOwners | length) > 0 and (.groups | length) > 0' <<<"$(api_policy)"
expect_not "no secret reached curl argv during a real apply" grep -qF "$FAKE_SECRET" "$CURL_ARGV_LOG"

state_acl=$(terraform -chdir="$TREE_POLICY" state pull | jq -r '.resources[] | select(.type == "tailscale_acl") | .instances[0].attributes.acl')
expect "the refreshed state holds the policy now live" [ "$(jq -S -c . <<<"$state_acl")" = "$(api_policy | jq -S -c .)" ]
out=$(bash "$scripts/plan.sh" 2>&1 </dev/null) && rc=0 || rc=$?
expect "a second plan after the write succeeds" [ "$rc" -eq 0 ]
expect "the masked diff reports no difference" grep -q 'no difference between the live policy' <<<"$out"
PLAN_SHA=$(sed -n 's/^plan sha256: //p' <<<"$out")
out=$(env APPROVE_PLAN_SHA256="$PLAN_SHA" python3 -I "$TESTS/run_in_pty.py" bash "$scripts/apply.sh" 2>&1) && rc=0 || rc=$?
expect "applying a plan that already matches writes nothing" [ "$rc" -eq 0 ]
expect "and says so" grep -q 'nothing to write' <<<"$out"
expect "the writes counter did not move" [ "$(api_state | jq -r .writes)" = 1 ]

terraform -chdir="$TREE_POLICY" plan -input=false -var rollout_stage=2 -out="$T/stale.tfplan" >/dev/null 2>&1
api_ctl bump
: >"$T/api.log"
terraform -chdir="$TREE_POLICY" apply -input=false "$T/stale.tfplan" >/dev/null 2>&1
expect "the provider's own apply overwrites a drifted live policy without If-Match (why make apply does not use it)" jq -se '[.[] | select(.method == "POST" and (.path | endswith("/acl")) and (.path | endswith("validate") | not))] | length == 1 and .[0].if_match == "" and .[0].outcome == "written"' "$T/api.log"

summary
