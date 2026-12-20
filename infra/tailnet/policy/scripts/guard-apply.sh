#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

plan=${1:-}
[ -n "$plan" ] || die "usage: guard-apply.sh PLAN_FILE"
meta=$plan.meta

refuse_ci
if [ ! -t 0 ] || [ ! -t 1 ]; then
  die "refusing to run: stdin and stdout must both be an interactive terminal"
fi

root=$(repo_root)
if [ -n "$(git -C "$root" status --porcelain --untracked-files=normal)" ]; then
  die "refusing to apply: the git working tree is not clean"
fi
git -C "$root" fetch --quiet origin main || die "refusing to apply: git fetch origin main failed"
head=$(git -C "$root" rev-parse HEAD)
main=$(git -C "$root" rev-parse origin/main)
[ "$head" = "$main" ] || die "refusing to apply: HEAD is not origin/main (merge and pull first)"

[ -f "$plan" ] || die "refusing to apply: there is no saved plan at $plan (run make plan)"
[ -f "$meta" ] || die "refusing to apply: the plan has no metadata file (run make plan again)"
actual=$(sha256_of "$plan")
[ -n "${APPROVE_PLAN_SHA256:-}" ] || die "refusing to apply: APPROVE_PLAN_SHA256 is not set (make plan printed the value to type)"
[ "$actual" = "$APPROVE_PLAN_SHA256" ] || die "refusing to apply: the plan sha256 does not match APPROVE_PLAN_SHA256"

[ "$(jq -r .revision "$meta")" = "$head" ] || die "refusing to apply: the plan was made at a different revision (run make plan again)"
[ "$(jq -r .access_sha256 "$meta")" = "$(sha256_of "$ACCESS_FILE")" ] || die "refusing to apply: access.yml changed since the plan was made"
if [ "$(jq -r .kind "$meta")" = rollback ]; then
  source_file=$(jq -r .rollback_source "$meta")
  [ -f "$source_file" ] || die "refusing to apply: the rollback source $source_file is missing"
  [ "$(sha256_of "$source_file")" = "$(jq -r .rollback_sha256 "$meta")" ] || die "refusing to apply: the rollback source changed since the plan was made"
fi

"$PYTHON" "$POLICY_DIR/tools/evaluate.py" >/dev/null || die "refusing to apply: the offline policy evaluation fails (run make evaluate)"
(
  export TF_DATA_DIR=$POLICY_DIR/.terraform-offline
  terraform -chdir="$POLICY_DIR" init -backend=false -input=false >/dev/null
  terraform -chdir="$POLICY_DIR" test >/dev/null
) || die "refusing to apply: terraform test fails (run make test)"

changes=$(tf_online show -json "$plan" | jq -r '[.resource_changes[]? | select(.type == "tailscale_acl") | select(.change.actions | index("delete"))] | length')
[ "$changes" = 0 ] || die "refusing to apply: the plan destroys or replaces the tailscale_acl resource"

"$POLICY_DIR/scripts/snapshot.sh"
echo "guard: all checks passed"
