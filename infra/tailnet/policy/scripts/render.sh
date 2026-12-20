#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state_dir >/dev/null
args=()
while [ $# -gt 0 ]; do
  case $1 in
    --stage) args+=(-var "rollout_stage=$2"); shift 2 ;;
    --rollback) args+=(-var "rollback_policy_file=$2"); shift 2 ;;
    *) die "usage: render.sh [--stage N] [--rollback FILE]" ;;
  esac
done
printf '%s\n' 'nonsensitive(local.policy_json)' | tf_online console ${args[@]+"${args[@]}"} | jq -r .
