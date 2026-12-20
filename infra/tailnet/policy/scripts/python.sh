#!/usr/bin/env bash
set -euo pipefail

candidates=()
if ansible=$(command -v ansible-playbook 2>/dev/null) && [ -n "$ansible" ]; then
  shebang=$(head -n1 "$ansible" | sed 's/^#!//')
  [ -z "$shebang" ] || candidates+=("$shebang")
fi
candidates+=(python3)

for candidate in "${candidates[@]}"; do
  # shellcheck disable=SC2086
  if $candidate -c 'import yaml' >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    exec $candidate -I "$@"
  fi
done

echo "python.sh: no interpreter with PyYAML found (tried the ansible-playbook interpreter and python3)" >&2
exit 127
