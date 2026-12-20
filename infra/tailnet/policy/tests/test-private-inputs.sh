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

make_real_tree

cat >"$TREE_POLICY/private.auto.tfvars" <<'TFV'
group_members = {
  "group:admins"    = ["member-admin-1"]
  "group:operators" = ["member-operator-1"]
}
tailnet                  = "example.invalid"
rollout_stage            = 2
adopted_live_policy_file = "../../../tests/fixtures/tailnet-policy/adoption-policy.json"
TFV

export TF_DATA_DIR=$TREE_POLICY/.terraform-offline
terraform -chdir="$TREE_POLICY" init -backend=false -input=false >"$T/init.out" 2>&1
expect "offline init works in the tree that holds private inputs" [ -d "$TF_DATA_DIR" ]

terraform -chdir="$TREE_POLICY" test >"$T/test.out" 2>&1 && rc=0 || rc=$?
expect "terraform test passes with a private.auto.tfvars that adopts a live policy and sets stage 2" [ "$rc" -eq 0 ]
[ "$rc" -eq 0 ] || tail -25 "$T/test.out" | sed 's/^/     /'

rm -f "$TREE_POLICY/private.auto.tfvars"
terraform -chdir="$TREE_POLICY" test >"$T/test-clean.out" 2>&1 && rc=0 || rc=$?
expect "terraform test passes without private inputs too" [ "$rc" -eq 0 ]

summary
