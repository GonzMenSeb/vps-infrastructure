#!/bin/sh
set -eu
file=/var/lib/tailscale-iac/rollback.flags
if [ ! -f "$file" ]; then
  echo "tailscale-prefs-rollback: nothing recorded, nothing to roll back"
  exit 0
fi
while IFS= read -r flag; do
  case $flag in
    --[a-z-]*=*) ;;
    *) echo "tailscale-prefs-rollback: refusing an unexpected line" >&2; exit 1 ;;
  esac
  tailscale set "$flag"
done <"$file"
rm -f "$file"
echo "tailscale-prefs-rollback: restored the recorded preferences"
