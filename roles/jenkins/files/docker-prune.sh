#!/bin/bash
# Weekly Docker housekeeping on the Jenkins host (cron job jenkins-docker-weekly-prune, roles/jenkins/tasks/main.yml).
#
# What it must not do is evict the layer cache the pipelines build from. "docker system prune -a --filter until=168h"
# removes every image that no container uses and that is older than the filter, and the filter reads the image's
# CREATION date, not its last use: the base images (node, python, bun) and the judicabot test image went every
# Sunday at 03:00 although a build used them that day, and the first build afterwards pulled and rebuilt them. A cold
# cache costs the first Test stage about 260 MB of downloads and 2 to 3 minutes (measured on the freshly rebuilt host,
# 20 Dec 2026: 1355 s against 1146 to 1233 s for the warm builds after it).
#
# Always: stopped containers, idle networks and dangling images older than a week, and BuildKit cache nobody has used
# for 30 days. Only when the disk is at JENKINS_PRUNE_DISK_PCT (80) percent or more: every unused image older than a
# week and BuildKit cache idle for a week, which is what the old job did unconditionally.
set -u

DOCKER=${JENKINS_PRUNE_DOCKER:-/usr/bin/docker}
DF=${JENKINS_PRUNE_DF:-df}
FS=${JENKINS_PRUNE_FS:-/var/lib/docker}
LIMIT=${JENKINS_PRUNE_DISK_PCT:-80}

used_pct() {
  local v
  v=$("$DF" --output=pcent "$FS" 2>/dev/null | tail -n 1 | tr -dc '0-9')
  [ -n "$v" ] || v=$("$DF" --output=pcent / 2>/dev/null | tail -n 1 | tr -dc '0-9')
  printf '%s' "${v:-0}"
}

echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) docker prune: disk $(used_pct)% used (limit $LIMIT%)"
"$DOCKER" container prune -f --filter "until=168h"
"$DOCKER" network prune -f --filter "until=168h"
"$DOCKER" image prune -f --filter "until=168h"
"$DOCKER" builder prune -f --filter "unused-for=720h"

pct=$(used_pct)
if [ "$pct" -ge "$LIMIT" ]; then
  echo "disk at $pct%: pruning every unused image older than 168h and build cache idle for 168h"
  "$DOCKER" image prune -af --filter "until=168h"
  "$DOCKER" builder prune -af --filter "unused-for=168h"
fi
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) docker prune done: disk $(used_pct)% used"
