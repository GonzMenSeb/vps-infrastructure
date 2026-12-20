#!/usr/bin/env bash
# Proves roles/tailscale against a throwaway Headscale control server and real tailscaled daemons in
# containers. By hand, like the other labs: needs docker, ansible-playbook and python3, plus network
# access to pull the images and, for the install scenario, to pkgs.tailscale.com. It never touches a
# real tailnet or the host's own tailscaled: every daemon, state directory and socket lives in a
# container of its own on a private network.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO=$PWD
P=tslab-$$
NET=$P-net
HS=$P-hs
LAB=$(mktemp -d)
OUT=$LAB/out.txt
FILES=$REPO/tests/files/tailscale-lab
TS_IMAGE=${TAILSCALE_LAB_TS_IMAGE:-tailscale/tailscale:v1.104.7}
HS_IMAGE=${HEADSCALE_LAB_IMAGE:-headscale/headscale:v0.29.8}
NODE_IMAGE=${TAILSCALE_LAB_NODE_IMAGE:-tailscale-lab-node:local}
BARE_IMAGE=${TAILSCALE_LAB_BARE_IMAGE:-tailscale-lab-bare:local}
SYSTEMD_IMAGE=${TAILSCALE_LAB_SYSTEMD_IMAGE:-tailscale-lab-systemd:local}
FAILS=0
CONTAINERS=()

export ANSIBLE_NOCOWS=1 NO_COLOR=1 ANSIBLE_PIPELINING=1 PYTHONWARNINGS=ignore ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3

cleanup() {
  local c
  if [ -n "${TAILSCALE_LAB_KEEP:-}" ]; then echo "kept: prefix $P, work dir $LAB"; return 0; fi
  for c in "${CONTAINERS[@]}" "$HS"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker volume rm "$P-hs-data" "$P-hs-run" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$LAB"
}
trap cleanup EXIT

for tool in docker ansible-playbook python3; do command -v "$tool" >/dev/null || { echo "$tool is required"; exit 2; }; done

pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1${2:+ ($2)}"
  FAILS=$((FAILS + 1))
  if [ -n "${TAILSCALE_LAB_VERBOSE:-}" ] && [ -f "$OUT" ]; then grep -vE "Cryptography|from crypto|^$" "$OUT" | tail -n 25 | sed 's/^/    | /'; fi
}
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
nocheck() { local label=$1; shift; if "$@"; then fail "$label"; else pass "$label"; fi; }
section() { echo; echo "== $1"; }

hs() { docker exec "$HS" headscale "$@"; }
nodes_json() { hs nodes list -o json; }
node_count() { nodes_json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin) or []))'; }
mkkey() {
  hs preauthkeys create --user 1 --tags "$1" --expiration 20m -o json | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["key"])'
}
dx() { local c=$1; shift; docker exec "$P-$c" "$@"; }
status_json() { dx "$1" tailscale status --json; }
prefs_json() { dx "$1" tailscale debug prefs; }
field() { "$PY" -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1"; }

ident() {
  status_json "$1" | field 'd["Self"]["ID"] + "|" + ",".join(d["TailscaleIPs"]) + "|" + d["Self"]["PublicKey"]'
}
daemon_start_time() { dx "$1" sh -c 'ps -o lstart= -p "$(pgrep -x tailscaled)"'; }
prefs_digest() { prefs_json "$1" | "$PY" -c 'import json,sys,hashlib; d=json.load(sys.stdin); d.pop("Config",None); print(hashlib.sha256(json.dumps(d,sort_keys=True).encode()).hexdigest())'; }

new_node() {
  local name=$1 host=${2:-$1} image=${3:-$NODE_IMAGE}
  CONTAINERS+=("$P-$name")
  docker run -d --name "$P-$name" --hostname "$host" --network "$NET" --cap-add NET_ADMIN --device /dev/net/tun "$image" >/dev/null
}
new_systemd_node() {
  local name=$1
  CONTAINERS+=("$P-$name")
  docker run -d --name "$P-$name" --hostname "$name" --network "$NET" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$SYSTEMD_IMAGE" >/dev/null
  local i
  for i in $(seq 1 60); do
    dx "$name" tailscale status --json >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
listen_on() {
  docker exec -d "$P-$1" sh -c "while true; do nc -l $2 </dev/null >/dev/null; done"
}
unit_state() { dx "$1" systemctl is-active "$2" 2>/dev/null || true; }
start_daemon() {
  dx "$1" sh -c 'mkdir -p /run/tailscale /var/lib/tailscale'
  docker exec -d "$P-$1" tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock
  local i
  for i in $(seq 1 30); do
    dx "$1" tailscale status --json >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
manual_up() {
  local name=$1 host=$2 tag=$3
  shift 3
  mkkey "$tag" | dx_i "$name" tailscale up --auth-key=file:/dev/stdin --login-server=http://headscale:8080 --hostname="$host" --timeout=60s "$@" >/dev/null
}
dx_i() { local c=$1; shift; docker exec -i "$P-$c" "$@"; }
wait_state() {
  local name=$1 want=$2 i
  for i in $(seq 1 40); do
    [ "$(status_json "$name" 2>/dev/null | field 'd["BackendState"] + ("/online" if d.get("Self",{}).get("Online") else "/offline")' 2>/dev/null)" = "$want" ] && return 0
    sleep 1
  done
  return 1
}

write_hosts() {
  "$PY" - "$LAB/hosts.yml" "$@" <<'PYEOF'
import sys
path = sys.argv[1]
entries = []
for spec in sys.argv[2:]:
    parts = dict(item.split("=", 1) for item in spec.split(";"))
    host = parts["host"]
    entries.append(f"""  {host}:
    kind: managed
    role: {parts.get('role', 'production')}
    name: {parts.get('name', host)}
    tags: [{parts.get('tags', 'tag:production')}]
    apply: {parts.get('apply', 'observe')}
    prefs:
      ssh:
        mode: {parts.get('ssh', 'openssh')}
      accept_dns: {parts.get('accept_dns', 'true')}
      accept_routes: {parts.get('accept_routes', 'false')}
      advertise_routes: [{parts.get('routes', '')}]
      advertise_exit_node: false
      exit_node: ""
      shields_up: false
    key:
      expiry: {parts.get('expiry', 'disabled')}
      warn_days: 30
      critical_days: 7
""")
open(path, "w").write("---\nschema_version: 1\ntailnet:\n  magic_dns: true\nhosts:\n" + "".join(entries) + "checks: []\n")
PYEOF
}

write_tree() {
  local t=$LAB/tree
  rm -rf "$t"
  mkdir -p "$t/infra/tailnet"
  ln -s "$REPO/roles" "$t/roles"
  cp "$REPO/tailscale-enroll-playbook.yml" "$t/"
  printf -- '---\nvault_lab: gate\n' >"$t/vault.yml"
  cat >"$t/ansible.cfg" <<EOF
[defaults]
inventory = inventory.yml
roles_path = roles
host_key_checking = False
retry_files_enabled = False
gathering = smart
fact_caching = memory
[privilege_escalation]
become = False
EOF
  cat >"$t/lab-playbook.yml" <<'EOF'
---
- name: Tailscale role in the lab
  hosts: "{{ lab_hosts | default('all') }}"
  vars_files:
    - vault.yml
  roles:
    - { role: tailscale, tags: [tailscale] }
EOF
  {
    echo "---"
    echo "all:"
    echo "  hosts:"
    local entry
    for entry in "$@"; do
      echo "    ${entry%%=*}:"
      echo "      ansible_connection: community.docker.docker"
      echo "      ansible_host: $P-${entry#*=}"
      echo "      ansible_user: root"
      echo "      ansible_python_interpreter: /usr/bin/python3"
    done
  } >"$t/inventory.yml"
}

pb() {
  local file=$1
  shift
  RC=0
  local skip=(--skip-tags tailscale_live)
  [ -z "${LIVE:-}" ] || skip=()
  (cd "$LAB/tree" && ansible-playbook "$file" -e tailscale_hosts_file="$LAB/hosts.yml" -e tailscale_enabled=true -e tailscale_observe_retry_delay=1 ${skip[@]+"${skip[@]}"} "$@") >"$OUT" 2>&1 || RC=$?
}
role() { pb lab-playbook.yml "$@"; }
role_live() { LIVE=1 pb lab-playbook.yml "$@"; }
recap() { sed -nE "s/^$1 +: .*[[:space:]]$2=([0-9]+).*/$2=\\1/p" "$OUT" | tail -n 1; }
recap_is() {
  local host=$1 pair
  shift
  for pair in "$@"; do
    [ "$(recap "$host" "${pair%%=*}")" = "$pair" ] || return 1
  done
}
rc_is() { [ "$RC" = "$1" ]; }
out_has() { grep -qF -- "$1" "$OUT"; }
out_lacks() { ! grep -qF -- "$1" "$OUT"; }
state_line() { grep -oE 'state=[a-z_]+ reason=[a-z0-9_,]+' "$OUT" | head -n 1; }
state_is() { [ "$(state_line)" = "state=$1 reason=$2" ]; }
eq() { [ "$1" = "$2" ]; }

section "images, control server and nodes"
docker build -q --build-arg TS_IMAGE="$TS_IMAGE" -t "$NODE_IMAGE" -f "$FILES/Dockerfile" "$FILES" >/dev/null
docker build -q -t "$BARE_IMAGE" -f "$FILES/Dockerfile.bare" "$FILES" >/dev/null
docker build -q --build-arg TS_IMAGE="$TS_IMAGE" -t "$SYSTEMD_IMAGE" -f "$FILES/Dockerfile.systemd" "$FILES" >/dev/null
docker network create "$NET" >/dev/null
mkdir -p "$LAB/hs"
cp "$FILES/headscale-config.yaml" "$LAB/hs/config.yaml"
cp "$FILES/headscale-derp.yaml" "$LAB/hs/derp.yaml"
cp "$FILES/headscale-policy.hujson" "$LAB/hs/policy.hujson"
docker run -d --name "$HS" --network "$NET" --network-alias headscale -v "$LAB/hs:/etc/headscale:ro" -v "$P-hs-data:/var/lib/headscale" -v "$P-hs-run:/var/run/headscale" "$HS_IMAGE" serve >/dev/null
for _ in $(seq 1 30); do hs users create lab >/dev/null 2>&1 && break; sleep 1; done
check "headscale answers and has its user" test "$(hs users list -o json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin)))')" = 1

new_node s1 s1
new_node w1 w1
new_node fresh fresh
new_node bare bare "$BARE_IMAGE"
new_node k1 k1
new_node dup s1
new_node d1 d1
start_daemon s1
start_daemon w1
start_daemon fresh
start_daemon k1
start_daemon dup
start_daemon d1
new_systemd_node sd1
write_tree s1=s1 w1=w1 fresh=fresh bare=bare k1=k1 dup=dup d1=d1 sd1=sd1

section "adopting an enrollment made by hand (the s1 case)"
manual_up s1 s1 tag:production --ssh=false
manual_up w1 w1 tag:agent
S1_IDENT=$(ident s1)
S1_START=$(daemon_start_time s1)
S1_PREFS=$(prefs_digest s1)
COUNT0=$(node_count)
check "two nodes enrolled by hand" eq "$COUNT0" 2
W1_IP=$(status_json w1 | field 'd["TailscaleIPs"][0]')
dx s1 sh -c 'rm -f /tmp/ff; mkfifo /tmp/ff'
for _ in $(seq 1 30); do dx s1 tailscale ping --c 1 --timeout 3s "$W1_IP" >/dev/null 2>&1 && break; sleep 1; done
for _ in 1 2 3; do
  dx w1 sh -c 'pkill -x nc; rm -f /tmp/recv.txt; true'
  dx s1 sh -c 'pkill -x nc; true'
  docker exec -d "$P-w1" sh -c 'nc -l 9000 >/tmp/recv.txt'
  docker exec -d "$P-s1" sh -c "exec 3<>/tmp/ff; exec nc $W1_IP 9000 <&3"
  for _ in $(seq 1 15); do dx w1 sh -c 'ss -Htn state established "( sport = :9000 )" | grep -q .' && break 2; sleep 1; done
done
dx s1 sh -c 'echo before-role >/tmp/ff'
for _ in $(seq 1 15); do dx w1 grep -q before-role /tmp/recv.txt && break; sleep 1; done
check "a live TCP session crosses the tailnet before the role runs" dx w1 grep -q before-role /tmp/recv.txt

write_hosts "host=s1;tags=tag:production;ssh=openssh"
MARK=$(dx s1 sh -c 'date +%s')
role -l s1
check "observe mode on an adoptable host: state healthy" state_is healthy ok
check "observe mode reports no change" recap_is s1 changed=0 failed=0
check "observe mode wrote nothing outside tailscaled's own state" test -z "$(dx s1 sh -c "find /etc /usr /opt /root /home /var/lib -xdev -newermt @$MARK -not -path '/var/lib/tailscale/*' -not -path '/var/lib/dpkg/*' 2>/dev/null | head")"
check "no state directory was created in observe mode" dx s1 test ! -e /var/lib/tailscale-iac
role -l s1 --check
check "check mode reports no change on a healthy host" recap_is s1 changed=0 failed=0

write_hosts "host=s1;tags=tag:production;ssh=openssh;apply=adopt"
role -l s1 --check
check "adopt in check mode: changed=0 on an adopted host" recap_is s1 changed=0 failed=0
role -l s1
check "adopt: first real run is changed=0" recap_is s1 changed=0 failed=0
role -l s1
check "adopt: second real run is changed=0" recap_is s1 changed=0 failed=0
check "adoption kept device ID, addresses and node key" eq "$(ident s1)" "$S1_IDENT"
check "adoption did not restart tailscaled" eq "$(daemon_start_time s1)" "$S1_START"
check "adoption left every preference alone" eq "$(prefs_digest s1)" "$S1_PREFS"
check "adoption created no duplicate device" eq "$(node_count)" "$COUNT0"
dx s1 sh -c 'echo after-role >/tmp/ff'
for _ in $(seq 1 15); do dx w1 grep -q after-role /tmp/recv.txt && break; sleep 1; done
check "the TCP session survived the role runs" dx w1 grep -q after-role /tmp/recv.txt

S1_SHA=$(dx s1 tailscale status --json | field '__import__("hashlib").sha256(d["Self"]["ID"].encode()).hexdigest()')
role -l s1 -e tailscale_pin_node_id_sha256="$S1_SHA"
check "a matching pin keeps the host healthy" recap_is s1 changed=0 failed=0
check "the observation says pinned" out_has "device=${S1_SHA:0:8}"
role -l s1 -e tailscale_pin_node_id_sha256="$(printf other | sha256sum | cut -d' ' -f1)"
check "a wrong pin refuses: the play fails" rc_is 2
check "a wrong pin is reported as an identity mismatch" out_has "identity mismatch"
check "a wrong pin changed nothing" eq "$(prefs_digest s1)" "$S1_PREFS"
role -l s1 -e tailscale_pin_node_id_sha256="$(printf other | sha256sum | cut -d' ' -f1)" -e tailscale_mode=adopt -e tailscale_enroll=true -e "tailscale_enroll_confirm='enroll s1'" -e tailscale_enroll_auth_key=x
check "a wrong pin also stops adopt and enroll" rc_is 2
check "the identity survived the refused runs" eq "$(ident s1)" "$S1_IDENT"

section "owned preferences: observe, check mode, held back, unlocked, rolled back"
write_hosts "host=s1;tags=tag:production;ssh=tailscale;accept_routes=true;apply=adopt"
S1_PREFS=$(prefs_digest s1)
S1_IP=$(status_json s1 | field 'd["TailscaleIPs"][0]')
listen_on s1 9100
S1_PEER=(-e tailscale_peer_probe_host=w1 -e tailscale_peer_probe_target="$S1_IP" -e tailscale_peer_probe_port=9100)
role -l s1 -e tailscale_mode=observe
check "observe mode names the drift" state_is drift ssh_mode,accept_routes
check "observe mode changes nothing" recap_is s1 changed=0 failed=0
check "observe mode left the preferences alone" eq "$(prefs_digest s1)" "$S1_PREFS"
role -l s1 --check
check "check mode lists the planned tailscale set" out_has "--accept-routes=true"
check "check mode did not apply it" eq "$(prefs_digest s1)" "$S1_PREFS"
role -l s1
check "a lockout-prone setting is held back without the unlock" out_has "Held back, lockout-prone and not unlocked: ['ssh_mode']"
check "the free setting was applied" test "$(prefs_json s1 | field 'd["RouteAll"]')" = True
check "ssh did not change" test "$(prefs_json s1 | field 'd["RunSSH"]')" = False
check "the apply run reported changes" test "$(recap s1 changed | cut -d= -f2)" -ge 1
role -l s1
check "a repeat run with only a held-back setting changes nothing" recap_is s1 changed=0 failed=0
role -l s1 -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "an unlocked lockout-prone change without an authorized peer is refused" rc_is 2
role -l s1 "${S1_PEER[@]}" -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "with the unlock and a peer the lockout-prone setting is applied" test "$(prefs_json s1 | field 'd["RunSSH"]')" = True
check "the host ends healthy" out_has "tailscale final: state=healthy"
role -l s1 -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "after convergence the next run is healthy" state_is healthy ok
check "after convergence nothing changes" recap_is s1 changed=0 failed=0
check "the apply never restarted tailscaled" eq "$(daemon_start_time s1)" "$S1_START"
check "the device identity is unchanged" eq "$(ident s1)" "$S1_IDENT"
check "no rollback record is left behind" dx s1 test ! -e /var/lib/tailscale-iac/rollback.flags
check "the rollback script was installed" dx s1 test -x /usr/local/sbin/tailscale-prefs-rollback

BEFORE=$(prefs_digest s1)
write_hosts "host=s1;tags=tag:production;ssh=tailscale;accept_routes=false;routes=not-a-cidr;apply=adopt"
role -l s1 -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "a failing apply fails the play" rc_is 2
check "a failing apply says the preferences were restored" out_has "recorded preferences"
check "the earlier change in the same run was rolled back" eq "$(prefs_digest s1)" "$BEFORE"
check "the identity is still unchanged after the rollback" eq "$(ident s1)" "$S1_IDENT"
write_hosts "host=s1;tags=tag:production;ssh=tailscale;accept_routes=true;apply=adopt"

section "the dead-man rollback on a real systemd host: disarmed only after an authorized peer confirms"
manual_up sd1 sd1 tag:production --ssh=false
SD_IDENT=$(ident sd1)
SD_IP=$(status_json sd1 | field 'd["TailscaleIPs"][0]')
listen_on sd1 9100
for _ in $(seq 1 30); do dx w1 tailscale ping --c 1 --timeout 3s "$SD_IP" >/dev/null 2>&1 && break; sleep 1; done
SD_PEER=(-e tailscale_peer_probe_host=w1 -e tailscale_peer_probe_target="$SD_IP" -e tailscale_peer_probe_port=9100 -e tailscale_peer_probe_retries=2 -e tailscale_peer_probe_delay=2 -e tailscale_peer_probe_timeout=6)
SD_UNLOCK=(-e '{"tailscale_unlocked_settings": ["ssh_mode"]}')
SD_PREFS=$(prefs_digest sd1)
check "tailscaled runs as a real systemd unit" test "$(unit_state sd1 tailscaled)" = active
write_hosts "host=sd1;tags=tag:production;ssh=tailscale;apply=adopt"

role_live -l sd1 "${SD_UNLOCK[@]}"
check "a lockout-prone change with no peer to confirm it is refused up front" rc_is 2
check "the refusal says an authorized peer is needed" out_has "authorized tailnet peer"
check "the refusal changed nothing" eq "$(prefs_digest sd1)" "$SD_PREFS"
check "the refusal armed no timer and left no record" test "$(unit_state sd1 tailscale-prefs-rollback.timer)" = inactive
check "no state directory exists after the refusal" dx sd1 test ! -e /var/lib/tailscale-iac/rollback.flags

role_live -l sd1 "${SD_PEER[@]}" "${SD_UNLOCK[@]}"
check "with a peer that can reach it the change is applied" rc_is 0
check "the lockout-prone setting changed" test "$(prefs_json sd1 | field 'd["RunSSH"]')" = True
check "the peer was asked before the timer was disarmed" test "$(grep -n 'Ask an authorized peer' "$OUT" | head -n1 | cut -d: -f1)" -lt "$(grep -n 'Disarm the dead-man rollback only now' "$OUT" | head -n1 | cut -d: -f1)"
check "the timer is gone after the peer confirmed" test "$(unit_state sd1 tailscale-prefs-rollback.timer)" = inactive
check "the identity is unchanged" eq "$(ident sd1)" "$SD_IDENT"
role_live -l sd1 "${SD_PEER[@]}" "${SD_UNLOCK[@]}"
check "the next run is changed=0" recap_is sd1 changed=0 failed=0

write_hosts "host=sd1;tags=tag:production;ssh=openssh;apply=adopt"
SD_PREFS=$(prefs_digest sd1)
role_live -l sd1 -e tailscale_peer_probe_host=w1 -e tailscale_peer_probe_target="$SD_IP" -e tailscale_peer_probe_port=9999 -e tailscale_peer_probe_retries=1 -e tailscale_peer_probe_delay=1 -e tailscale_peer_probe_timeout=3 "${SD_UNLOCK[@]}"
check "a peer that cannot reach the host fails the play" rc_is 2
check "the preferences were restored at once" eq "$(prefs_digest sd1)" "$SD_PREFS"
check "the failure says the preferences were restored" out_has "recorded preferences were restored"
check "the timer is disarmed after the rollback" test "$(unit_state sd1 tailscale-prefs-rollback.timer)" = inactive
check "the record is consumed" dx sd1 test ! -e /var/lib/tailscale-iac/rollback.flags

dx w1 iptables -I OUTPUT -d "$SD_IP" -p tcp --dport 9100 -j DROP
(cd "$LAB/tree" && exec setsid ansible-playbook lab-playbook.yml -e tailscale_hosts_file="$LAB/hosts.yml" -e tailscale_enabled=true -e tailscale_observe_retry_delay=1 -l sd1 \
  -e tailscale_peer_probe_host=w1 -e tailscale_peer_probe_target="$SD_IP" -e tailscale_peer_probe_port=9100 -e tailscale_peer_probe_timeout=300 -e tailscale_peer_probe_retries=1 \
  -e tailscale_rollback_delay_seconds=25 "${SD_UNLOCK[@]}") >"$LAB/hang.txt" 2>&1 &
HANG_PID=$!
for _ in $(seq 1 60); do [ "$(prefs_json sd1 | field 'd["RunSSH"]')" = False ] && break; sleep 1; done
check "the change was applied while the peer never answered" test "$(prefs_json sd1 | field 'd["RunSSH"]')" = False
check "the dead-man timer is armed while the peer check is pending" test "$(unit_state sd1 tailscale-prefs-rollback.timer)" = active
kill -9 -- "-$HANG_PID" 2>/dev/null || kill -9 "$HANG_PID" 2>/dev/null || true
for _ in $(seq 1 90); do [ "$(prefs_json sd1 | field 'd["RunSSH"]')" = True ] && break; sleep 1; done
check "the timer fired and restored the preferences after the controller died" test "$(prefs_json sd1 | field 'd["RunSSH"]')" = True
check "the preferences equal what they were before the change" eq "$(prefs_digest sd1)" "$SD_PREFS"
check "the rollback service ran the script" dx sd1 sh -c "journalctl -u tailscale-prefs-rollback --no-pager | grep -q 'restored the recorded preferences'"
check "the timer is gone after it fired" test "$(unit_state sd1 tailscale-prefs-rollback.timer)" = inactive
check "the record is consumed after the timer fired" dx sd1 test ! -e /var/lib/tailscale-iac/rollback.flags
dx w1 iptables -D OUTPUT -d "$SD_IP" -p tcp --dport 9100 -j DROP
check "the device identity survived the whole sequence" eq "$(ident sd1)" "$SD_IDENT"
COUNT0=$(node_count)

section "tags are verified, never applied"
write_hosts "host=s1;tags=tag:agent;ssh=tailscale;accept_routes=true;apply=adopt"
role -l s1 -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "a tag difference is reported as drift" state_is drift tags
check "the role made no change for it" recap_is s1 changed=0 failed=0
check "the device still carries its tag" test "$(status_json s1 | field 'd["Self"]["Tags"]')" = "['tag:production']"
write_hosts "host=s1;tags=tag:production;ssh=tailscale;accept_routes=true;apply=adopt"

section "a new host: refused until explicitly enrolled"
write_hosts "host=fresh;tags=tag:agent;ssh=openssh;apply=adopt"
role -l fresh
check "a new host is its own state" state_is new_host no_node_key
check "observing a new host changes nothing" recap_is fresh changed=0 failed=0
role -l fresh -e tailscale_mode=adopt
check "adopt alone does not enroll" recap_is fresh changed=0 failed=0
check "the new host is still not enrolled" test "$(status_json fresh | field 'd["BackendState"]')" = NeedsLogin
role -l fresh -e tailscale_enroll=true -e tailscale_enroll_auth_key=unused
check "enrollment without the typed confirmation is refused" rc_is 2
check "the refusal changed nothing" test "$(node_count)" = "$COUNT0"
umask 077
printf '%s' "$(mkkey tag:agent)" >"$LAB/key"
KEY=$(cat "$LAB/key")
umask 022
ENROLL=(-e tailscale_enroll_hosts=fresh -e "tailscale_enroll_confirm='enroll fresh'" -e tailscale_enroll_key_file="$LAB/key" -e tailscale_control_url=http://headscale:8080)
pb tailscale-enroll-playbook.yml "${ENROLL[@]}" --check
check "the real enrollment playbook in check mode: failed=0" recap_is fresh failed=0
check "check mode says it would enroll" out_has "Would enroll fresh"
check "check mode enrolled nothing" test "$(node_count)" = "$COUNT0"
pb tailscale-enroll-playbook.yml "${ENROLL[@]}"
check "the real enrollment playbook enrolls the new host" recap_is fresh failed=0
check "the new device appeared once" test "$(node_count)" = "$((COUNT0 + 1))"
check "the new host is healthy and carries the key's tag" test "$(status_json fresh | field 'd["BackendState"] + str(d["Self"]["Tags"])')" = "Running['tag:agent']"
check "the enrollment key never appears in the output" out_lacks "$KEY"
check "the pin to record is printed as hashes" out_has "pin node_id_sha256="
FRESH_IDENT=$(ident fresh)
pb tailscale-enroll-playbook.yml "${ENROLL[@]}"
check "enrolling an enrolled host does nothing: changed=0" recap_is fresh changed=0 failed=0
check "enrolling again created no duplicate" test "$(node_count)" = "$((COUNT0 + 1))"
check "enrolling again kept the identity" eq "$(ident fresh)" "$FRESH_IDENT"
nocheck "the enrollment key is not in the process list of the host" dx fresh sh -c "grep -l '[${KEY:0:1}]${KEY:1}' /proc/[0-9]*/cmdline 2>/dev/null"

section "distinct states with real daemons"
write_hosts "host=s1;tags=tag:production;ssh=tailscale;accept_routes=true;apply=adopt" "host=k1;tags=tag:agent;apply=adopt" "host=dup;name=s1;tags=tag:agent;apply=adopt" "host=d1;tags=tag:agent;apply=adopt"
manual_up k1 k1 tag:agent
manual_up dup s1 tag:agent
manual_up d1 d1 tag:agent
D1_IDENT=$(ident d1)
COUNT1=$(node_count)

dx s1 pkill tailscaled
docker pause "$HS" >/dev/null
start_daemon s1
role -l s1 -e tailscale_observe_retries=1
check "control plane down: a transient outage" test "$(state_line | cut -d' ' -f1)" = state=transient_outage
check "a transient outage changes nothing" recap_is s1 changed=0 failed=0
docker unpause "$HS" >/dev/null
check "the node recovers on its own" wait_state s1 Running/online
role -l s1 -e '{"tailscale_unlocked_settings": ["ssh_mode"]}'
check "after the outage the host is healthy again" state_is healthy ok
check "and it is the same device" eq "$(ident s1)" "$S1_IDENT"
check "a daemon restart needed no new device and no new login" test "$(node_count)" = "$COUNT1"

K1_ID=$(nodes_json | "$PY" -c 'import json,sys; print([n["id"] for n in json.load(sys.stdin) if n["given_name"] == "k1"][0])')
wait_state k1 Running/online
hs nodes expire -i "$K1_ID" >/dev/null
for _ in $(seq 1 20); do [ "$(status_json k1 | field 'd["BackendState"]')" = NeedsLogin ] && break; sleep 1; done
role -l k1
check "an expired key is its own state" state_is key_expired expired
check "an expired key is not an error in observe mode" recap_is k1 changed=0 failed=0
role -l k1 -e tailscale_enroll=true -e "tailscale_enroll_confirm='enroll k1'" -e tailscale_enroll_auth_key=unused
check "adopt and enroll refuse an expired key" rc_is 2
check "the refusal names the next safe action" out_has "reauthenticate_expired_key"
check "an expired key never creates a second device" test "$(node_count)" = "$COUNT1"
check "an expired host was not logged out" test "$(prefs_json k1 | field 'd["LoggedOut"]')" = False

role -l dup
check "a taken name is its own state" state_is name_conflict suffixed_name
check "a name conflict changes nothing" recap_is dup changed=0 failed=0
role -l dup -e tailscale_mode=adopt
check "adopt does not rename or re-enroll a conflicting host" recap_is dup changed=0 failed=0
check "the conflicting device kept its suffixed name" test "$(status_json dup | field 'd["Self"]["DNSName"].split(".")[0]')" = s1-1

dx d1 pkill tailscaled
sleep 1
role -l d1
check "a stopped daemon is its own state" state_is daemon_down exit_1
check "a stopped daemon changes nothing" recap_is d1 changed=0 failed=0
start_daemon d1
wait_state d1 Running/online
check "the daemon comes back with the same identity" eq "$(ident d1)" "$D1_IDENT"
dx d1 tailscale down
role -l d1
check "a switched-off node is its own state" state_is stopped stopped
role -l d1 -e tailscale_mode=adopt
check "adopt does not switch it back on" recap_is d1 changed=0 failed=0
check "a switched-off node stays switched off" test "$(status_json d1 | field 'd["BackendState"]')" = Stopped
check "its identity record is untouched" test "$(prefs_json d1 | field 'd["LoggedOut"]')" = False
check "nothing in this lab ever removed a device" test "$(node_count)" -ge "$((COUNT0 + 1))"

section "the package: absent, then installed from the vendor repository"
write_hosts "host=bare;tags=tag:agent;apply=adopt"
role -l bare
check "no package: its own state" state_is not_installed no_binary
check "observe mode installs nothing" recap_is bare changed=0 failed=0
role -l bare -e tailscale_mode=adopt
check "adopt without the install switch installs nothing" recap_is bare changed=0 failed=0
nocheck "the binary is still absent" dx bare sh -c 'command -v tailscale'
role -l bare -e tailscale_mode=adopt -e tailscale_install=true --check
check "check mode of the install: failed=0" recap_is bare failed=0
nocheck "check mode installed nothing" dx bare sh -c 'command -v tailscale'
role -l bare -e tailscale_mode=adopt -e tailscale_install=true
check "the install run succeeds" recap_is bare failed=0
check "the binary is there" dx bare sh -c 'command -v tailscale'
check "the keyring and source are the vendor's, pinned by checksum" dx bare sh -c "sha256sum /usr/share/keyrings/tailscale-archive-keyring.gpg | grep -q 3e03dacf222698c60b8e2f990b809ca1b3e104de127767864284e6c228f1fb39"
role -l bare -e tailscale_mode=adopt -e tailscale_install=true
check "installing again changes nothing" recap_is bare changed=0 failed=0

echo
echo "tailscale lab: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
