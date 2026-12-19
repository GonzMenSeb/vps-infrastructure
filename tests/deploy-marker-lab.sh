#!/usr/bin/env bash
# Local proof that the deploy marker carries the real time of each run, whatever the fact cache holds.
# By hand, like the other labs under tests/. It needs only ansible-playbook (no docker, no root, no network)
# and never touches a real host: the marker task of each playbook is extracted from the repository, pointed
# at a scratch file on localhost and run twice with the cache settings of ansible.cfg.
#
#   bash tests/deploy-marker-lab.sh
#
# What it proves: a control task written the old way (ansible_date_time.epoch) writes the same timestamp on
# two consecutive runs, which is the defect; the real marker task of playbook.yml, jenkins-playbook.yml and
# w1-playbook.yml writes a different timestamp each run, within a few seconds of the clock, in the format the
# fleet dashboard's "deploys" annotation reads (metric name, labels, three-line shape); and no playbook
# reads ansible_date_time any more.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
export PYTHONWARNINGS=ignore ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
unset ANSIBLE_VAULT_PASSWORD_FILE
PLAYBOOKS=(playbook.yml jenkins-playbook.yml w1-playbook.yml)
TASK='Write Ansible deploy marker (textfile collector)'

pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }

command -v ansible-playbook >/dev/null || die "ansible-playbook is required"
PY=$(head -1 "$(command -v ansible-playbook)" | sed 's/^#! *//; s#^/usr/bin/env ##')
"$PY" -c 'import yaml' 2>/dev/null || die "the interpreter of ansible-playbook ($PY) has no yaml module"

W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
cat >"$W/ansible.cfg" <<EOF
[defaults]
gathering = smart
fact_caching = jsonfile
fact_caching_connection = $W/facts
fact_caching_timeout = 3600
EOF
export ANSIBLE_CONFIG=$W/ansible.cfg

say "deploy marker lab: $(ansible-playbook --version | head -1)"
check "no playbook reads ansible_date_time outside a comment" bash -c "! grep -nE '^[^#]*ansible_date_time' $(printf "'$ROOT/%s' " "${PLAYBOOKS[@]}")"

"$PY" - "$ROOT" "$W" "$TASK" "${PLAYBOOKS[@]}" <<'PYEOF'
import sys, yaml
root, work, name, *playbooks = sys.argv[1:]
for pb in playbooks:
    found = [t for play in yaml.safe_load(open(f"{root}/{pb}")) for t in play.get("post_tasks", []) if t.get("name") == name]
    assert len(found) == 1, (pb, len(found))
    task = found[0]
    copy = task["ansible.builtin.copy"]
    copy["dest"] = f"{work}/marker.prom"
    copy.pop("owner", None)
    copy.pop("group", None)
    yaml.safe_dump([{"hosts": "localhost", "connection": "local", "gather_facts": True, "post_tasks": [task]}], open(f"{work}/{pb}.lab.yml", "w"), sort_keys=False)
    if pb == playbooks[0]:
        control = {"name": "control: the old way", "ansible.builtin.copy": {"dest": f"{work}/marker.prom", "content": "t={{ ansible_date_time.epoch }}\n"}}
        yaml.safe_dump([{"hosts": "localhost", "connection": "local", "gather_facts": True, "post_tasks": [control]}], open(f"{work}/control.lab.yml", "w"), sort_keys=False)
PYEOF

run() { (cd "$W" && ansible-playbook "$1" >"$W/out.txt" 2>&1) || { cat "$W/out.txt" >&2; die "the play $1 failed"; }; }
stamp() { sed -n 's/.*[ =]\([0-9]\{10\}\)$/\1/p' "$W/marker.prom" | tail -1; }

say "control: the old form under a one-hour fact cache"
rm -rf "$W/facts"
run control.lab.yml
first=$(stamp)
sleep 2
run control.lab.yml
second=$(stamp)
check "two consecutive runs write the same timestamp ($first)" test -n "$first" -a "$first" = "$second"

for pb in "${PLAYBOOKS[@]}"; do
  say "$pb"
  rm -rf "$W/facts" "$W/marker.prom"
  before=$(date +%s)
  run "$pb.lab.yml"
  first=$(stamp)
  after=$(date +%s)
  check "the first run writes the current time" test -n "$first" -a "$first" -ge "$before" -a "$first" -le "$((after + 1))"
  check "the file is the three-line gauge the dashboard reads" bash -c "[ \$(wc -l <'$W/marker.prom') -eq 3 ] \
    && sed -n 1p '$W/marker.prom' | grep -qx '# HELP vps_last_deploy_timestamp_seconds Unix timestamp of the last successful Ansible deploy.' \
    && sed -n 2p '$W/marker.prom' | grep -qx '# TYPE vps_last_deploy_timestamp_seconds gauge' \
    && sed -n 3p '$W/marker.prom' | grep -Eqx 'vps_last_deploy_timestamp_seconds\{playbook=\"$pb\",host=\"localhost\"\} [0-9]{10}'"
  sleep 2
  run "$pb.lab.yml"
  second=$(stamp)
  check "a second run, on the cached facts, writes a later timestamp ($((second - first)) s after the first)" test "$second" -gt "$first" -a "$second" -le "$(( $(date +%s) + 1 ))"
  check "and the task reported changed" grep -q 'changed=1' "$W/out.txt"
done

say "${pass} checks passed"
