#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"

refuse_ci
load_env
state_dir >/dev/null
case "${1:-}" in
  apply)
    case " $* " in
      *" -refresh-only "*) ;;
      *) die "terraform apply is not allowed here: the provider writes the policy without If-Match. Use make apply." ;;
    esac
    ;;
  destroy) die "terraform destroy is not allowed here" ;;
esac
tf_online "$@"
