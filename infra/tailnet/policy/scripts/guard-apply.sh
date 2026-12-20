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

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tf_online show -json "$plan" >"$tmp/plan.json" || die "refusing to apply: the saved plan cannot be read"
changes=$(jq -r '[.resource_changes[]? | select(.type == "tailscale_acl") | select(.change.actions | index("delete"))] | length' "$tmp/plan.json")
[ "$changes" = 0 ] || die "refusing to apply: the plan destroys or replaces the tailscale_acl resource"

plan_policy "$plan" "$tmp/policy.json" || die "refusing to apply: the saved plan does not carry a valid policy"
[ "$(sha256_of "$tmp/policy.json")" = "$(jq -r .policy_sha256 "$meta")" ] || die "refusing to apply: the policy in the plan differs from the one recorded when it was made"

token=$(api_token)
read_live "$token" "$tmp/live.json" || die "refusing to apply: cannot read the live policy, so its state is unknown (run make plan again)"
if [ "$LIVE_ETAG" != "$(jq -r .base_etag "$meta")" ] || [ "$LIVE_SHA256" != "$(jq -r .base_sha256 "$meta")" ]; then
  die "refusing to apply: the live policy changed since the plan was made. Run make plan again and re-review the diff."
fi

snapshot=$("$POLICY_DIR/scripts/snapshot.sh" --body "$tmp/live.json" --etag "$LIVE_ETAG" --sha256 "$LIVE_SHA256" | sed -n 's/^snapshot: //p')
[ -n "$snapshot" ] || die "refusing to apply: the snapshot failed"
jq -n --arg etag "$LIVE_ETAG" --arg snapshot "$snapshot" '{etag: $etag, snapshot: $snapshot}' >"$plan.guard"
chmod 600 "$plan.guard"
echo "snapshot: $snapshot"
echo "guard: all checks passed"
