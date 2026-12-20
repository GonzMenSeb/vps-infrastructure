#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state_dir >/dev/null
listed=$(tf_online state list 2>/dev/null || true)
if grep -qx 'tailscale_acl.this' <<<"$listed"; then
  die "tailscale_acl.this is already in the state; nothing to import"
fi
tf_online import -input=false tailscale_acl.this acl
cat <<'TEXT'

Imported. Next, privately:
  1. make plan        review the masked diff against the live policy; keep this output private
  2. make preflight   ask the control plane to validate the rendered policy and its tests
  3. make apply       only after the review, with the typed plan hash

Stage 0: before narrowing anything, run make export-current and point adopted_live_policy_file in
private.auto.tfvars at the saved file, so the first apply keeps every live rule.
TEXT
