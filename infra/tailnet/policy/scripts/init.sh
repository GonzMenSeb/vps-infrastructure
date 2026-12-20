#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

state=$(state_dir)
load_env
args=(-input=false)
if [ -f "$POLICY_DIR/backend_override.tf" ]; then
  echo "backend: remote backend from backend_override.tf (plans and history stay in $state)"
else
  args+=(-backend-config="path=$state/terraform.tfstate")
  echo "backend: local state in $state (mode 0700, outside the working tree)"
fi
tf_online init "${args[@]}"
