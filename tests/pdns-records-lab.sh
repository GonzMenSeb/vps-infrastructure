#!/usr/bin/env bash
# Local proof that the roles keep PowerDNS records idempotent and restart Traefik only on a real change.
# By hand, like the other labs: it needs docker and ansible-playbook, never touches a real host, and uses
# a throwaway PowerDNS (the image pinned in group_vars/all.yml, pulled if missing), a stand-in container
# named traefik and a scratch directory. The roles hard-code the container names pdns and traefik, so
# the lab refuses to run where either already exists (never run it on the VPS).
#
#   bash tests/pdns-records-lab.sh
#
# The tasks under test are the real ones, extracted from roles/*/tasks: every task that runs
# pdns_ensure_a_script (the dns role's loop and each service role's A record) and the cloudflare_dns task
# that restarts Traefik. What it proves: a first run creates every record and restarts Traefik; an
# identical re-run changes nothing and leaves Traefik alone; a hand-edited record in a service role is
# put back without a Traefik restart; a changed record the dns role owns, or a changed host address, is
# put back and restarts Traefik; a record holding a second, stray address is replaced.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${LAB_PDNS_IMAGE:-$(sed -n 's/^pdns_image: "\(.*\)"$/\1/p' "$ROOT/group_vars/all.yml")}
ZONE=web.lab.invalid
export PYTHONWARNINGS=ignore ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
unset ANSIBLE_VAULT_PASSWORD_FILE

pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }

for tool in docker ansible-playbook; do command -v "$tool" >/dev/null || die "$tool is required"; done
[ -n "$IMAGE" ] || die "could not read pdns_image from group_vars/all.yml; set LAB_PDNS_IMAGE"
for name in pdns traefik; do
  ! docker inspect "$name" >/dev/null 2>&1 || die "a container named $name exists; the roles address it by name, so the lab will not run here"
done
PY=$(head -1 "$(command -v ansible-playbook)" | sed 's/^#! *//; s#^/usr/bin/env ##')
"$PY" -c 'import yaml' 2>/dev/null || die "the interpreter of ansible-playbook ($PY) has no yaml module"

W=$(mktemp -d)
cleanup() {
  docker rm -f pdns traefik >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT
printf '[defaults]\n' >"$W/ansible.cfg"
export ANSIBLE_CONFIG=$W/ansible.cfg

say "pdns records lab: $IMAGE, $(ansible-playbook --version | head -1)"
check "no role calls pdnsutil replace-rrset directly" bash -c "! grep -rn 'pdnsutil replace-rrset' '$ROOT/roles'"
check "no role still reads the rrset output as a change signal" bash -c "! grep -rn \"New rrset\" '$ROOT/roles'"

"$PY" - "$ROOT" "$W/tasks.yml" <<'PYEOF'
import glob, sys, yaml
root, out = sys.argv[1:3]
dns, roles, restart = [], [], None
for f in sorted(glob.glob(root + "/roles/*/tasks/*.yml")):
    for t in yaml.safe_load(open(f)) or []:
        cmd = t.get("command")
        argv = cmd.get("argv") if isinstance(cmd, dict) else None
        if argv and any("pdns_ensure_a_script" in str(a) for a in argv):
            (dns if "/roles/dns/" in f else roles).append(t)
        if f.endswith("/roles/cloudflare_dns/tasks/main.yml") and str(t.get("name", "")).startswith("Restart traefik"):
            restart = t
assert len(dns) == 1 and restart and roles, (len(dns), restart, len(roles))
yaml.safe_dump(dns + [restart] + roles, open(out, "w"), sort_keys=False)
open(out + ".count", "w").write(str(len(roles)))
PYEOF
ROLE_TASKS=$(cat "$W/tasks.yml.count")
check "the lab found the dns loop, the Traefik restart and $ROLE_TASKS service-role A record tasks" test "$ROLE_TASKS" -ge 10

cat >"$W/lab-vars.yml" <<EOF
vault_domain: lab.invalid
vault_main_vps_ip: 203.0.113.10
vault_jenkins_vps_ip: 203.0.113.11
cf_glue: [{ content: "{{ vps_public_ip }}" }]
cf_ns: [{ name: delegated }]
EOF
cat >"$W/play.yml" <<EOF
- hosts: localhost
  connection: local
  gather_facts: false
  vars_files:
    - $ROOT/group_vars/all.yml
    - $ROOT/host_vars/vps.yml
    - $ROOT/roles/dns/defaults/main.yml
    - $ROOT/vault.yml.example
    - $W/lab-vars.yml
  tasks:
    - ansible.builtin.import_tasks: $W/tasks.yml
EOF

docker run -d --name pdns "$IMAGE" >/dev/null
docker run -d --init --name traefik --entrypoint sleep "$IMAGE" 3600 >/dev/null
for _ in $(seq 1 30); do docker exec pdns pdnsutil list-all-zones >/dev/null 2>&1 && break; sleep 1; done
docker exec pdns pdnsutil create-zone "$ZONE" ns1.lab.invalid. >/dev/null 2>&1 || die "could not create the lab zone"

started() { docker inspect -f '{{.State.StartedAt}}' traefik; }
a_records() { docker exec pdns pdnsutil list-zone "$ZONE" | awk -F'\t' '$4 == "A"' | wc -l | tr -d ' '; }
changed=0 skipped=0
run() {
  local out
  out=$(cd "$W" && ansible-playbook play.yml "$@" 2>&1) || { say "$out" >&2; die "the play failed"; }
  changed=$(printf '%s\n' "$out" | sed -n 's/^localhost *:.* changed=\([0-9]*\) .*/\1/p')
  skipped=$(printf '%s\n' "$out" | sed -n 's/^localhost *:.* skipped=\([0-9]*\) .*/\1/p')
}

EXPECTED_A=$(( $("$PY" -c 'import sys,yaml;print(len(yaml.safe_load(open(sys.argv[1]))["dns_a_records"]))' "$ROOT/roles/dns/defaults/main.yml") + ROLE_TASKS ))
ALL=$(( ROLE_TASKS + 1 ))

say "first run: every record is created and Traefik is restarted"
t0=$(started)
run
check "the dns loop task, every service-role task and the restart changed ($((ALL + 1)) tasks)" test "$changed" -eq $((ALL + 1))
check "Traefik was restarted once" test "$(started)" != "$t0"
check "the zone holds $EXPECTED_A A records" test "$(a_records)" -eq "$EXPECTED_A"

say "identical re-run: nothing changes and Traefik is left alone"
t1=$(started)
run
check "changed=0" test "$changed" -eq 0
check "the Traefik restart was skipped" test "$skipped" -eq 1
check "Traefik was not restarted" test "$(started)" = "$t1"
run
check "a third run is still changed=0 and Traefik still untouched" bash -c "[ $changed -eq 0 ] && [ '$(started)' = '$t1' ]"

say "a service role's record edited by hand is put back, without a Traefik restart"
docker exec pdns pdnsutil replace-rrset "$ZONE" panel A 3600 203.0.113.99 >/dev/null
run
check "only the panel task changed" test "$changed" -eq 1
check "the record is the host address again" bash -c "docker exec pdns pdnsutil list-zone $ZONE | grep -q $'^panel.$ZONE\t3600\tIN\tA\t203.0.113.10$'"
check "Traefik was not restarted" test "$(started)" = "$t1"

say "a stray second address in a service role's record is removed"
docker exec pdns pdnsutil add-record "$ZONE" zot A 3600 203.0.113.55 >/dev/null
run
check "only the zot task changed" test "$changed" -eq 1
check "zot is back to one address" test "$(docker exec pdns pdnsutil list-zone "$ZONE" | awk -F'\t' '$1 == "zot.'$ZONE'" && $4 == "A"' | wc -l | tr -d ' ')" -eq 1

say "a record the dns role owns, edited by hand, is put back and Traefik is restarted"
docker exec pdns pdnsutil replace-rrset "$ZONE" vault A 3600 203.0.113.98 >/dev/null
run
check "the dns task and the restart changed" test "$changed" -eq 2
check "Traefik was restarted" test "$(started)" != "$t1"
t2=$(started)
run
check "and the next run is changed=0 with Traefik untouched" bash -c "[ $changed -eq 0 ] && [ '$(started)' = '$t2' ]"

say "a changed host address rewrites every record on it and restarts Traefik"
run -e vault_main_vps_ip=203.0.113.20
check "the dns task, the restart and every service role changed ($((ALL + 1)) tasks)" test "$changed" -eq $((ALL + 1))
check "Traefik was restarted" test "$(started)" != "$t2"
check "the zone holds the new address" bash -c "docker exec pdns pdnsutil list-zone $ZONE | grep -q $'^panel.$ZONE\t3600\tIN\tA\t203.0.113.20$'"

say "${pass} checks passed"
