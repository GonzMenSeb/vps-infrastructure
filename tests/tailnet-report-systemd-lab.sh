#!/usr/bin/env bash
# Proves what the container labs cannot: the reporting service runs under real systemd with its sandboxing
# (ProtectSystem=strict, NoNewPrivileges, PrivateTmp) and can still talk to tailscaled and write the textfile,
# the timer is enabled and fires on its own, and a second role run is changed=0 with systemd live. By hand,
# needs docker and ansible-playbook; one privileged systemd container and a throwaway Headscale, nothing real.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO=$PWD
P=tsrs-$$
NET=$P-net
HS=$P-hs
SD=$P-sd1
LAB=$(mktemp -d)
OUT=$LAB/out.txt
FILES=$REPO/tests/files/tailscale-lab
TS_IMAGE=${TAILSCALE_LAB_TS_IMAGE:-tailscale/tailscale:v1.104.7}
HS_IMAGE=${HEADSCALE_LAB_IMAGE:-headscale/headscale:v0.29.8}
SYSTEMD_IMAGE=${TAILSCALE_LAB_SYSTEMD_IMAGE:-tailscale-lab-systemd:local}
FAILS=0
export ANSIBLE_NOCOWS=1 NO_COLOR=1 ANSIBLE_PIPELINING=1 PYTHONWARNINGS=ignore ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3

cleanup() {
  docker rm -f "$SD" "$HS" >/dev/null 2>&1 || true
  docker volume rm "$P-hs-data" "$P-hs-run" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$LAB"
}
trap cleanup EXIT

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS + 1)); [ ! -f "$OUT" ] || grep -vE "Cryptography|from crypto|^$" "$OUT" | tail -n 15 | sed 's/^/    | /'; }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
hs() { docker exec "$HS" headscale "$@"; }
sd() { docker exec "$SD" "$@"; }

docker build -q --build-arg TS_IMAGE="$TS_IMAGE" -t "$SYSTEMD_IMAGE" -f "$FILES/Dockerfile.systemd" "$FILES" >/dev/null
docker network create "$NET" >/dev/null
mkdir -p "$LAB/hs"
cp "$FILES/headscale-config.yaml" "$LAB/hs/config.yaml"
cp "$FILES/headscale-derp.yaml" "$LAB/hs/derp.yaml"
cp "$FILES/headscale-policy.hujson" "$LAB/hs/policy.hujson"
docker run -d --name "$HS" --network "$NET" --network-alias headscale -v "$LAB/hs:/etc/headscale:ro" -v "$P-hs-data:/var/lib/headscale" -v "$P-hs-run:/var/run/headscale" "$HS_IMAGE" serve >/dev/null
for _ in $(seq 1 30); do hs users create lab >/dev/null 2>&1 && break; sleep 1; done
docker run -d --name "$SD" --hostname sd1 --network "$NET" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$SYSTEMD_IMAGE" >/dev/null
for _ in $(seq 1 60); do sd tailscale status --json >/dev/null 2>&1 && break; sleep 1; done
sd id ubuntu >/dev/null
KEY=$(hs preauthkeys create --user 1 --tags tag:production --expiration 20m -o json | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["key"])')
printf '%s' "$KEY" | docker exec -i "$SD" tailscale up --auth-key=file:/dev/stdin --login-server=http://headscale:8080 --hostname=sd1 --timeout=60s >/dev/null

mkdir -p "$LAB/tree/infra/tailnet"
ln -s "$REPO/roles" "$LAB/tree/roles"
printf -- '---\nvault_lab: gate\n' >"$LAB/tree/vault.yml"
cat >"$LAB/tree/ansible.cfg" <<EOF
[defaults]
inventory = inventory.yml
roles_path = roles
host_key_checking = False
gathering = smart
fact_caching = memory
[privilege_escalation]
become = False
EOF
cat >"$LAB/tree/inventory.yml" <<EOF
---
all:
  hosts:
    sd1:
      ansible_connection: community.docker.docker
      ansible_host: $SD
      ansible_user: root
      ansible_python_interpreter: /usr/bin/python3
EOF
cat >"$LAB/tree/lab-playbook.yml" <<'EOF'
---
- name: Reporting on a real systemd host
  hosts: sd1
  vars_files:
    - vault.yml
  roles:
    - { role: tailscale, tags: [tailscale] }
EOF
cat >"$LAB/hosts.yml" <<'EOF'
---
schema_version: 1
tailnet:
  magic_dns: true
hosts:
  sd1:
    kind: managed
    role: production
    name: sd1
    tags: [tag:production]
    apply: observe
    prefs:
      ssh:
        mode: openssh
      accept_dns: true
      accept_routes: false
      advertise_routes: []
      advertise_exit_node: false
      exit_node: ""
      shields_up: false
    key:
      expiry: disabled
      warn_days: 30
      critical_days: 7
checks:
  - id: sd1-key
    type: key_expiry
    source: sd1
    target: sd1
    schedule: timer
    max_age: 900
EOF
role() {
  RC=0
  (cd "$LAB/tree" && ansible-playbook lab-playbook.yml -e tailscale_hosts_file="$LAB/hosts.yml" -e tailscale_enabled=true -e tailscale_reporting_enabled=true \
    -e tailscale_reporting_record_host=sd1 -e tailscale_reporting_interval=60 "$@") >"$OUT" 2>&1 || RC=$?
}
recap_is() { local pair; for pair in "$@"; do grep -qE "^sd1 +: .*[[:space:]]${pair%%=*}=${pair#*=}([[:space:]]|$)" "$OUT" || return 1; done; }
unit() { sd systemctl "$@" 2>/dev/null || true; }
prom_file=/var/lib/node_exporter/textfile/tailnet.prom

role
check "the role with reporting enabled succeeds on real systemd" test "$RC" = 0
check "the reporting timer is enabled" test "$(unit is-enabled tailnet-report.timer)" = enabled
check "the reporting timer is active" test "$(unit is-active tailnet-report.timer)" = active
check "the first run wrote the textfile" sd test -s "$prom_file"
check "the service ran to success under its sandboxing" test "$(unit show tailnet-report.service -p Result --value)" = success
check "the sandbox is really on" test "$(unit show tailnet-report.service -p ProtectSystem --value) $(unit show tailnet-report.service -p NoNewPrivileges --value) $(unit show tailnet-report.service -p PrivateTmp --value)" = "strict yes yes"
check "the observed state is healthy" sd grep -q 'tailnet_observed_state{state="healthy"} 1' "$prom_file"
check "the timer check ran" sd grep -q 'tailnet_check_ok{check="sd1-key"' "$prom_file"
check "the key-expiry check names no identifier" sh -c "! docker exec $SD grep -E '100\\.[0-9]+\\.[0-9]+\\.[0-9]+|ts\\.net|nodekey' $prom_file"
check "the record wrapper and its sudoers drop-in are in place" sd sh -c 'test -x /usr/local/sbin/tailnet-check-record && visudo -cf /etc/sudoers.d/tailnet-check-record'
check "the wrapper refuses an unknown check id through sudo" sh -c "! echo '{\"schema\":1,\"kind\":\"check\",\"check\":\"nope\",\"type\":\"ssh\",\"target\":\"sd1\",\"ok\":true,\"reason\":\"ok\",\"ran_at\":$(date +%s)}' | docker exec -i $SD su ubuntu -c 'sudo -n /usr/local/sbin/tailnet-check-record' >/dev/null 2>&1"
check "sudo allows nothing but the wrapper" sh -c "! docker exec $SD su ubuntu -c 'sudo -n /bin/true' >/dev/null 2>&1"

role
check "a second run with systemd live is changed=0" recap_is changed=0 failed=0

BEFORE=$(sd stat -c %Y "$prom_file")
for _ in $(seq 1 150); do
  [ "$(sd stat -c %Y "$prom_file")" != "$BEFORE" ] && break
  sleep 1
done
check "the timer fired by itself and rewrote the textfile" test "$(sd stat -c %Y "$prom_file")" != "$BEFORE"
check "the timer scheduled its next run" sh -c "docker exec $SD systemctl list-timers tailnet-report.timer --no-pager | grep -q tailnet-report"
check "tailscaled was never restarted by any of it" test "$(unit show tailscaled -p NRestarts --value)" = 0

echo
echo "tailnet reporting on systemd: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
