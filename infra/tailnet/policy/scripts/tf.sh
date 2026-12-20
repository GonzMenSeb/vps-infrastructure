#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state_dir >/dev/null
tf_online "$@"
