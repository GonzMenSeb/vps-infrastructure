#!/usr/bin/env bash
# Offline proof of roles/jenkins/files/docker-prune.sh against a fake docker and a fake df: it needs bash only.
#
#   bash tests/jenkins-prune-test.sh
#
# What it proves: on a disk below the limit it removes stopped containers, idle networks, dangling images and
# long-idle build cache and nothing else (no "-a", no "system prune", so the base images and the test image keep
# their layers); at or above the limit it also prunes every unused image and the week-old build cache; the limit
# and the filesystem can be overridden; a df that fails is read as 0 percent rather than as full.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)
SCRIPT=$ROOT/roles/jenkins/files/docker-prune.sh
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

pass=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$*"; }
die() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }

cat >"$TMP/docker" <<'EOF'
#!/bin/sh
echo "$*" >>"$FAKE_LOG"
EOF
cat >"$TMP/df" <<'EOF'
#!/bin/sh
[ "${FAKE_DF_FAIL:-0}" = 1 ] && exit 1
printf 'Use%%\n %s%%\n' "$FAKE_PCT"
EOF
chmod +x "$TMP/docker" "$TMP/df"

run() { # run <percent> [extra env...] -> output in $TMP/out, docker calls in $TMP/calls
  local pct=$1; shift
  : >"$TMP/calls"
  env FAKE_LOG="$TMP/calls" FAKE_PCT="$pct" JENKINS_PRUNE_DOCKER="$TMP/docker" JENKINS_PRUNE_DF="$TMP/df" "$@" bash "$SCRIPT" >"$TMP/out" 2>&1
}
called() { grep -qxF -- "$1" "$TMP/calls"; }
never() { ! grep -qE -- "$1" "$TMP/calls"; }

echo "== below the limit"
run 42
check "stopped containers older than a week go" called 'container prune -f --filter until=168h'
check "idle networks older than a week go" called 'network prune -f --filter until=168h'
check "dangling images older than a week go" called 'image prune -f --filter until=168h'
check "build cache idle for 30 days goes" called 'builder prune -f --filter unused-for=720h'
check "no image is pruned with -a" never 'image prune -af'
check "no build cache is pruned with -a" never 'builder prune -af'
check "docker system prune is never used" never 'system prune'
check "exactly four docker calls" [ "$(wc -l <"$TMP/calls")" = 4 ]
check "it reports the disk usage" grep -q 'disk 42% used (limit 80%)' "$TMP/out"

echo "== at the limit"
run 80
check "the week-old unused images go as well" called 'image prune -af --filter until=168h'
check "and the week-old build cache" called 'builder prune -af --filter unused-for=168h'
check "the always-on prunes still ran" called 'image prune -f --filter until=168h'
check "it says why" grep -q 'disk at 80%' "$TMP/out"
check "docker system prune is still never used" never 'system prune'

echo "== above the limit"
run 97
check "the images are pruned with -a" called 'image prune -af --filter until=168h'

echo "== the limit is configurable"
run 60 JENKINS_PRUNE_DISK_PCT=50
check "a lower limit triggers the full prune" called 'image prune -af --filter until=168h'
run 85 JENKINS_PRUNE_DISK_PCT=90
check "a higher limit does not" never 'image prune -af'

echo "== a df that fails reads as empty, not full"
run 99 FAKE_DF_FAIL=1
check "no -a prune when the disk cannot be read" never 'image prune -af'

echo "== no installed-binary assumptions"
check "the cron job calls the installed script, not docker directly" grep -q 'usr/local/sbin/jenkins-docker-prune' "$ROOT/roles/jenkins/tasks/main.yml"
check "the old unconditional system prune is gone from the role" bash -c "! grep -q 'system prune' '$ROOT/roles/jenkins/tasks/main.yml'"

printf '\n%s checks passed\n' "$pass"
