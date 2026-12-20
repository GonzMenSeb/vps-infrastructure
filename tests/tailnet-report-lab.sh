#!/usr/bin/env bash
# Proves the tailnet reporting stage of roles/tailscale and infra/tailnet/peer-check.py against a throwaway
# Headscale control server and real tailscaled daemons in containers. By hand, like the other labs: needs
# docker, ansible-playbook and python3, plus network access to pull the images. It never touches a real
# tailnet or the host's own tailscaled: every daemon, state directory and socket lives in a container of its
# own on a private network, and the systemd timer is not exercised (no systemd in the containers): the role
# runs with --skip-tags tailscale_live and the report script is run directly in the container.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO=$PWD
P=tnrep-$$
NET=$P-net
HS=$P-hs
LAB=$(mktemp -d)
OUT=$LAB/out.txt
FILES=$REPO/tests/files/tailnet-report-lab
LABFILES=$REPO/tests/files/tailscale-lab
TS_IMAGE=${TAILNET_LAB_TS_IMAGE:-tailscale/tailscale:v1.104.7}
HS_IMAGE=${HEADSCALE_LAB_IMAGE:-headscale/headscale:v0.29.8}
NODE_IMAGE=${TAILNET_LAB_NODE_IMAGE:-tailnet-report-lab-node:local}
NE_IMAGE=${TAILNET_LAB_NODE_EXPORTER_IMAGE:-prom/node-exporter:v1.9.0}
PT_IMAGE=${TAILNET_LAB_PROMTOOL_IMAGE:-prom/prometheus:v3.11.2}
TF=/var/lib/node_exporter/textfile
FAILS=0
CONTAINERS=()

export ANSIBLE_NOCOWS=1 NO_COLOR=1 ANSIBLE_PIPELINING=1 PYTHONWARNINGS=ignore ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3

cleanup() {
  local c
  if [ -n "${TAILNET_LAB_KEEP:-}" ]; then echo "kept: prefix $P, work dir $LAB"; return 0; fi
  for c in "${CONTAINERS[@]}" "$HS" "$P-ne"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker volume rm "$P-hs-data" "$P-hs-run" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$LAB"
}
trap cleanup EXIT

for tool in docker ansible-playbook python3 curl; do command -v "$tool" >/dev/null || { echo "$tool is required"; exit 2; }; done

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1${2:+ ($2)}"; FAILS=$((FAILS + 1)); }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
nocheck() { local label=$1; shift; if "$@"; then fail "$label"; else pass "$label"; fi; }
section() { echo; echo "== $1"; }

hs() { docker exec "$HS" headscale "$@"; }
nodes_json() { hs nodes list -o json; }
node_count() { nodes_json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin) or []))'; }
node_id_of() { nodes_json | "$PY" -c 'import json,sys; print([n["id"] for n in json.load(sys.stdin) if n["given_name"] == sys.argv[1]][0])' "$1"; }
mkkey() {
  hs preauthkeys create --user 1 --tags "$1" --expiration 20m -o json | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["key"])'
}
dx() { local c=$1; shift; docker exec "$P-$c" "$@"; }
dx_i() { local c=$1; shift; docker exec -i "$P-$c" "$@"; }
dxu() { local c=$1; shift; docker exec -u ubuntu "$P-$c" "$@"; }
dxu_i() { local c=$1; shift; docker exec -i -u ubuntu "$P-$c" "$@"; }
status_json() { dx "$1" tailscale status --json; }
prefs_json() { dx "$1" tailscale debug prefs; }
field() { "$PY" -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1"; }
ident() { status_json "$1" | field 'd["Self"]["ID"] + "|" + ",".join(d["TailscaleIPs"]) + "|" + d["Self"]["PublicKey"]'; }
ip_of() { status_json "$1" | field 'd["TailscaleIPs"][0]'; }
id_sha() { status_json "$1" | field '__import__("hashlib").sha256(d["Self"]["ID"].encode()).hexdigest()'; }
suffix_sha() { status_json "$1" | field '__import__("hashlib").sha256(d["CurrentTailnet"]["MagicDNSSuffix"].rstrip(".").lower().encode()).hexdigest()'; }
suffix_of() { status_json "$1" | field 'd["CurrentTailnet"]["MagicDNSSuffix"]'; }
daemon_start_time() { dx "$1" sh -c 'ps -o lstart= -p "$(pgrep -x tailscaled)"'; }
prefs_digest() { prefs_json "$1" | "$PY" -c 'import json,sys,hashlib; d=json.load(sys.stdin); d.pop("Config",None); print(hashlib.sha256(json.dumps(d,sort_keys=True).encode()).hexdigest())'; }

new_node() {
  local name=$1 host=${2:-$1}
  CONTAINERS+=("$P-$name")
  docker run -d --name "$P-$name" --hostname "$host" --network "$NET" --cap-add NET_ADMIN --device /dev/net/tun "$NODE_IMAGE" >/dev/null
}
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
wait_state() {
  local name=$1 want=$2 i
  for i in $(seq 1 40); do
    [ "$(status_json "$name" 2>/dev/null | field 'd["BackendState"] + ("/online" if d.get("Self",{}).get("Online") else "/offline")' 2>/dev/null)" = "$want" ] && return 0
    sleep 1
  done
  return 1
}
start_sshd() {
  dx "$1" sh -c 'mkdir -p /run/sshd && ssh-keygen -A >/dev/null && rm -f /tmp/lab-lose-sessions'
  docker exec -d "$P-$1" /usr/sbin/sshd -D -e
  local i
  for i in $(seq 1 20); do
    dx "$1" sh -c 'nc -z 127.0.0.1 22' >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
reload_sshd() { dx "$1" sh -c 'kill -HUP "$(pgrep -o -x sshd)"'; sleep 1; }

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
      accept_routes: false
      advertise_routes: []
      advertise_exit_node: false
      exit_node: ""
      shields_up: false
    key:
      expiry: {parts.get('expiry', 'disabled')}
      warn_days: 30
      critical_days: 7
""")
checks = """checks:
  - id: s1-sees-w1
    type: identity
    source: s1
    target: w1
    schedule: timer
    max_age: 900
  - id: s1-reaches-w1
    type: reachability
    source: s1
    target: w1
    schedule: timer
    max_age: 900
  - id: s1-key
    type: key_expiry
    source: s1
    schedule: timer
    max_age: 900
  - id: operator-ssh-w1
    type: ssh
    source: operator
    target: w1
    user: ubuntu
    schedule: manual
    max_age: 86400
  - id: operator-session-w1
    type: session
    source: operator
    target: w1
    user: ubuntu
    schedule: manual
    max_age: 86400
  - id: operator-sees-w1
    type: identity
    source: operator
    target: w1
    schedule: manual
    max_age: 86400
"""
open(path, "w").write("---\nschema_version: 1\ntailnet:\n  magic_dns: true\nhosts:\n" + "".join(entries) + checks)
PYEOF
}

write_tree() {
  local t=$LAB/tree
  rm -rf "$t"
  mkdir -p "$t/infra/tailnet"
  ln -s "$REPO/roles" "$t/roles"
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
  (cd "$LAB/tree" && ansible-playbook "$file" -e tailscale_hosts_file="$LAB/hosts.yml" -e tailscale_enabled=true -e tailscale_observe_retry_delay=1 --skip-tags tailscale_live "$@") >"$OUT" 2>&1 || RC=$?
}
role() { pb lab-playbook.yml "$@"; }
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
state_line() { grep -oE 'state=[a-z_]+ reason=[a-z0-9_,]+' "$OUT" | head -n 1; }
state_is() { [ "$(state_line)" = "state=$1 reason=$2" ]; }
eq() { [ "$1" = "$2" ]; }

report() { dx "$1" python3 -I /usr/local/lib/tailnet/tailnet_report.py; }
prom_of() { dx "$1" cat "$TF/tailnet.prom"; }
recorded_of() { dx "$1" cat "$TF/tailnet_recorded.prom" 2>/dev/null || true; }
PROM=
refresh() { report "$1"; PROM=$(prom_of "$1"); }
pm() { grep -qxF -- "$1" <<<"$PROM"; }
pm_has() { grep -qF -- "$1" <<<"$PROM"; }
pm_absent() { ! grep -qF -- "$1" <<<"$PROM"; }
state_set() { pm "tailnet_observed_state{state=\"$1\"} 1" && [ "$(grep -c '^tailnet_observed_state{.*} 1$' <<<"$PROM")" = 1 ]; }
chk() { pm "tailnet_check_ok{check=\"$1\",target=\"$2\",type=\"$3\"} $4" && pm "tailnet_check_info{check=\"$1\",target=\"$2\",type=\"$3\",reason=\"$5\"} 1"; }
no_leak() {
  local who=$1 nid ips key suffix item
  IFS='|' read -r nid ips key <<<"$(ident "$who")"
  suffix=$(suffix_of "$who")
  for item in ${ips//,/ } "$key" "$suffix" "$(id_sha "$who")"; do
    [ -z "$item" ] && continue
    ! grep -qF -- "$item" <<<"$PROM" || { echo "leaked: ${item:0:6}..."; return 1; }
  done
  [ "${#nid}" -lt 8 ] || ! grep -qF -- "$nid" <<<"$PROM" || { echo "leaked the node ID"; return 1; }
  ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|lab\.test|nodekey|mkey:' <<<"$PROM"
}

section "images, control server and nodes"
docker build -q --build-arg TS_IMAGE="$TS_IMAGE" -t "$NODE_IMAGE" "$FILES" >/dev/null
docker network create "$NET" >/dev/null
mkdir -p "$LAB/hs"
cp "$LABFILES/headscale-config.yaml" "$LAB/hs/config.yaml"
cp "$LABFILES/headscale-derp.yaml" "$LAB/hs/derp.yaml"
cp "$LABFILES/headscale-policy.hujson" "$LAB/hs/policy.hujson"
docker run -d --name "$HS" --network "$NET" --network-alias headscale -v "$LAB/hs:/etc/headscale:ro" -v "$P-hs-data:/var/lib/headscale" -v "$P-hs-run:/var/run/headscale" "$HS_IMAGE" serve >/dev/null
for _ in $(seq 1 30); do hs users create lab >/dev/null 2>&1 && break; sleep 1; done
check "headscale answers and has its user" test "$(hs users list -o json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin)))')" = 1

for n in s1 w1 op fresh k1 d1 imp; do new_node "$n" "$n"; done
new_node dup s1
for n in s1 w1 op fresh k1 d1 imp dup; do start_daemon "$n"; done
write_tree s1=s1 w1=w1 fresh=fresh k1=k1 dup=dup d1=d1
HOSTS_ALL=("host=s1;tags=tag:production" "host=w1;role=agent;tags=tag:agent" "host=k1;role=agent;tags=tag:agent" "host=fresh;role=agent;tags=tag:agent" "host=dup;name=s1;role=agent;tags=tag:agent" "host=d1;role=agent;tags=tag:agent;ssh=tailscale")
write_hosts "${HOSTS_ALL[@]}"

manual_up s1 s1 tag:production --ssh=false
manual_up w1 w1 tag:agent
manual_up op op tag:candidate
manual_up k1 k1 tag:agent
manual_up dup s1 tag:agent
manual_up d1 d1 tag:agent
wait_state s1 Running/online
wait_state w1 Running/online
S1_IDENT=$(ident s1)
W1_IDENT=$(ident w1)
S1_SHA=$(id_sha s1)
W1_SHA=$(id_sha w1)
TN_SHA=$(suffix_sha s1)
COUNT0=$(node_count)
check "six nodes enrolled by hand and the fresh one left alone" eq "$COUNT0" 6
PINS_S1=(-e tailscale_pin_node_id_sha256="$S1_SHA" -e tailscale_pin_tailnet_sha256="$TN_SHA" -e vault_tailscale_w1_node_id_sha256="$W1_SHA")
REPORT=(-e tailscale_reporting_enabled=true)

section "reporting is opt-in: a host that does not opt in is unchanged"
MARK=$(dx w1 date +%s)
role -l w1
check "without the switch the role observes and changes nothing" recap_is w1 changed=0 failed=0
check "no tailnet directories, units, wrapper or sudoers file exist" dx w1 sh -c 'test ! -e /etc/tailnet && test ! -e /usr/local/lib/tailnet && test ! -e /usr/local/sbin/tailnet-check-record && test ! -e /etc/sudoers.d/tailnet-check-record && ! ls /etc/systemd/system/tailnet-report.* >/dev/null 2>&1 && test ! -e /var/lib/node_exporter'
check "nothing was written outside tailscaled's own state" test -z "$(dx w1 sh -c "find /etc /usr /opt /root /home /var/lib -xdev -newermt @$MARK -not -path '/var/lib/tailscale/*' -not -path '/var/lib/dpkg/*' 2>/dev/null | head")"
role -l w1 -e tailscale_reporting_enabled=false
check "an explicit false is the same" recap_is w1 changed=0 failed=0

section "reporting on a pinned host: install, idempotence, files"
S1_START=$(daemon_start_time s1)
S1_PREFS=$(prefs_digest s1)
W1_START=$(daemon_start_time w1)
role -l s1 "${REPORT[@]}" "${PINS_S1[@]}" --check
check "check mode on a fresh host fails nothing" recap_is s1 failed=0
check "check mode installed nothing" dx s1 test ! -e /etc/tailnet
role -l s1 "${REPORT[@]}" "${PINS_S1[@]}"
check "the real run succeeds" recap_is s1 failed=0
check "the first run changed things" test "$(recap s1 changed | cut -d= -f2)" -ge 5
check "state is healthy and pinned" out_has "device=${S1_SHA:0:8}"
check "scripts are root-owned 0755" test "$(dx s1 sh -c 'stat -c "%a %U" /usr/local/lib/tailnet/tailnet_report.py /usr/local/lib/tailnet/tailnet_observe.py /usr/local/lib/tailnet/tailnet_prom.py /usr/local/sbin/tailnet-check-record | sort -u')" = "755 root"
check "the desired file is root 0644" eq "$(dx s1 stat -c '%a %U' /etc/tailnet/desired.json)" "644 root"
check "the installed observer is the role's observer byte for byte" eq "$(dx s1 sha256sum /usr/local/lib/tailnet/tailnet_observe.py | cut -d' ' -f1)" "$(sha256sum "$REPO/roles/tailscale/files/tailnet_observe.py" | cut -d' ' -f1)"
check "the desired file is valid JSON for s1 with the timer checks only" test "$(dx s1 python3 -c 'import json; d=json.load(open("/etc/tailnet/desired.json")); print(d["host"], sorted(c["id"] for c in d["checks"]))')" = "s1 ['s1-key', 's1-reaches-w1', 's1-sees-w1']"
check "the pins are fingerprints only" test "$(dx s1 python3 -c 'import json; d=json.load(open("/etc/tailnet/desired.json")); print(sorted(d["pins"]["hosts"].values())==sorted([d["pins"]["hosts"]["s1"], d["pins"]["hosts"]["w1"]]), len(d["pins"]["hosts"]["w1"]), len(d["pins"]["tailnet"]))')" = "True 8 8"
check "w1's fingerprint is the first 8 hex of its pin" eq "$(dx s1 python3 -c 'import json; print(json.load(open("/etc/tailnet/desired.json"))["pins"]["hosts"]["w1"])')" "${W1_SHA:0:8}"
nocheck "no full hash and no key is in the desired file" dx s1 sh -c "grep -qE '$S1_SHA|$W1_SHA|$TN_SHA|tskey|authkey' /etc/tailnet/desired.json"
check "the allowlist holds the operator checks only, with type, target and max age" eq "$(dx s1 cat /etc/tailnet/check-ids | tr '\n' ';')" "operator-sees-w1 identity w1 86400;operator-session-w1 session w1 86400;operator-ssh-w1 ssh w1 86400;"
check "the timer runs every 300 seconds, with a small random delay and no persistence" test "$(dx s1 sh -c 'grep -cE "^(OnUnitActiveSec=300s|RandomizedDelaySec=10s|Persistent=false|OnBootSec=60s)$" /etc/systemd/system/tailnet-report.timer')" = 4
check "the service runs the isolated reporter as a oneshot" dx s1 sh -c 'grep -qx "Type=oneshot" /etc/systemd/system/tailnet-report.service && grep -qE "^ExecStart=/usr/bin/python3 -I /usr/local/lib/tailnet/tailnet_report.py --desired /etc/tailnet/desired.json --textfile-dir /var/lib/node_exporter/textfile$" /etc/systemd/system/tailnet-report.service'
check "the textfile directory exists" dx s1 test -d "$TF"
role -l s1 "${REPORT[@]}" "${PINS_S1[@]}"
check "with reporting on and nothing changed a second run is changed=0" recap_is s1 changed=0 failed=0
role -l s1 "${REPORT[@]}" "${PINS_S1[@]}" --check
check "and so is check mode" recap_is s1 changed=0 failed=0
check "reporting restarted nothing: same daemon" eq "$(daemon_start_time s1)" "$S1_START"
check "reporting changed no preference" eq "$(prefs_digest s1)" "$S1_PREFS"
check "reporting kept the device identity" eq "$(ident s1)" "$S1_IDENT"

section "the observation: a healthy pinned host"
refresh s1
check "state healthy, one-hot" state_set healthy
check "the next action is none" pm 'tailnet_next_action_info{action="none"} 1'
check "pinned identity matches" pm "tailnet_identity_ok 1"
check "the fingerprint is the first 8 hex of the pinned hash" pm "tailnet_identity_info{node_id_fp=\"${S1_SHA:0:8}\",pinned=\"1\"} 1"
check "no key expiry series for a host whose key does not expire" pm_absent "tailnet_key_expiry_seconds"
check "the key policy is exported as thresholds" pm "tailnet_key_expiry_warn_seconds 2592000"
check "owned settings are all ok" test "$(grep -c '^tailnet_setting_ok{.*} 1$' <<<"$PROM")" = 10
check "every setting has an info series" test "$(grep -c '^tailnet_setting_info{' <<<"$PROM")" = 10
check "the node info carries version, backend and ssh mode" pm_has 'tailnet_node_info{backend="Running",version="'
check "the visible peers are counted, never named" grep -qE '^tailnet_peers\{kind="visible"\} [0-9]+$' <<<"$PROM"
check "the identity check against w1 passes" chk s1-sees-w1 w1 identity 1 ok
check "the reachability check against w1 passes" chk s1-reaches-w1 w1 reachability 1 ok
check "the key check passes for a key without expiry" chk s1-key s1 key_expiry 1 ok
check "every check carries its last run, last ok and max age" test "$(grep -cE '^tailnet_check_(last_run_timestamp_seconds|last_ok_timestamp_seconds|max_age_seconds)\{' <<<"$PROM")" = 9
check "no address, name, key, node ID or hash is in the file" no_leak s1
check "the file is world-readable root-owned" eq "$(dx s1 stat -c '%a %U' "$TF/tailnet.prom")" "644 root"
check "no temp file is left in the textfile directory" test "$(dx s1 sh -c "ls -A $TF" | tr '\n' ' ')" = "tailnet.prom "
S1_OBSERVED=$(grep '^tailnet_observed_timestamp_seconds ' <<<"$PROM" | cut -d' ' -f2)
check "the observed timestamp is current" test "$(( $(dx s1 date +%s) - S1_OBSERVED ))" -lt 30
sleep 2
refresh s1
check "a later run advances the timestamp and keeps the last ok" test "$(grep '^tailnet_observed_timestamp_seconds ' <<<"$PROM" | cut -d' ' -f2)" -gt "$S1_OBSERVED"
check "the reporter never restarted tailscaled" eq "$(daemon_start_time s1)" "$S1_START"

section "states of real daemons"
role -l d1 "${REPORT[@]}"
check "d1: the role applies and reports in observe mode" recap_is d1 failed=0
refresh d1
check "d1: drift is its own state" state_set drift
check "d1: the drifted setting is 0 and the others stay 1" pm 'tailnet_setting_ok{setting="ssh_mode"} 0'
check "d1: the unrelated settings are 1" pm 'tailnet_setting_ok{setting="accept_dns"} 1'
check "d1: the desired and observed values are shown" pm 'tailnet_setting_info{setting="ssh_mode",desired="tailscale",observed="openssh"} 1'
check "d1: an unpinned host has no identity_ok" pm_absent "tailnet_identity_ok"
check "d1: but its fingerprint is shown as unpinned" pm_has 'pinned="0"} 1'
check "d1: the next action is fix_drift" pm 'tailnet_next_action_info{action="fix_drift"} 1'
check "d1: it has no timer checks" pm_absent "tailnet_check_ok"

role -l fresh "${REPORT[@]}"
refresh fresh
check "fresh: a new host is its own state" state_set new_host
check "fresh: the next action is to enroll" pm 'tailnet_next_action_info{action="enroll_new_host"} 1'
check "fresh: no identity, no peers and no settings are claimed" test -z "$(grep -E '^tailnet_(identity_ok|peers|setting_ok)' <<<"$PROM")"
check "fresh: the fingerprint is none" pm_has 'tailnet_identity_info{node_id_fp="none",pinned="0"} 1'

K1_ID=$(node_id_of k1)
hs nodes expire -i "$K1_ID" >/dev/null
for _ in $(seq 1 20); do [ "$(status_json k1 | field 'd["BackendState"]')" = NeedsLogin ] && break; sleep 1; done
role -l k1 "${REPORT[@]}"
refresh k1
check "k1: an expired key is its own state" state_set key_expired
check "k1: the next action is to reauthenticate" pm 'tailnet_next_action_info{action="reauthenticate_expired_key"} 1'
check "k1: the expiry series is negative" grep -qE '^tailnet_key_expiry_seconds -[0-9]+$' <<<"$PROM"
check "k1: the thresholds are still exported for the alert" pm "tailnet_key_expiry_critical_seconds 604800"

role -l dup "${REPORT[@]}"
refresh dup
check "dup: a taken name is its own state" state_set name_conflict
check "dup: the hostname setting is 0 and shows the suffixed short name" pm 'tailnet_setting_info{setting="hostname",desired="s1",observed="s1-1"} 1'
check "dup: the hostname setting reads 0" pm 'tailnet_setting_ok{setting="hostname"} 0'
check "dup: no identifier leaks" no_leak dup

role -l s1 "${REPORT[@]}" -e tailscale_pin_node_id_sha256="$(printf other | sha256sum | cut -d' ' -f1)" -e tailscale_pin_tailnet_sha256="$TN_SHA" -e vault_tailscale_w1_node_id_sha256="$W1_SHA"
check "a wrong pin makes the full role refuse" rc_is 2
check "the refusal left the installed desired file untouched" eq "$(dx s1 python3 -c 'import json; print(json.load(open("/etc/tailnet/desired.json"))["pins"]["hosts"]["s1"])')" "${S1_SHA:0:8}"
role -l s1 "${REPORT[@]}" --tags tailscale_reporting -e tailscale_pin_node_id_sha256="$(printf other | sha256sum | cut -d' ' -f1)" -e tailscale_pin_tailnet_sha256="$TN_SHA" -e vault_tailscale_w1_node_id_sha256="$W1_SHA"
check "the reporting stage alone can be re-applied by its tag" recap_is s1 failed=0
refresh s1
check "a wrong pin is the identity_mismatch state" state_set identity_mismatch
check "and identity_ok is 0" pm "tailnet_identity_ok 0"
check "the next action is to investigate" pm 'tailnet_next_action_info{action="investigate_identity"} 1'
check "every check is skipped, not failed with another reason" chk s1-sees-w1 w1 identity 0 skipped
check "the reachability check is skipped too" chk s1-reaches-w1 w1 reachability 0 skipped
check "a mismatch leaves no setting series" pm_absent "tailnet_setting_ok"
check "the mismatch still leaks nothing" no_leak s1
role -l s1 "${REPORT[@]}" --tags tailscale_reporting "${PINS_S1[@]}"
refresh s1
check "restoring the pin brings the host back to healthy" state_set healthy
check "and the skipped checks pass again with their last ok kept or renewed" chk s1-sees-w1 w1 identity 1 ok
check "device and daemon are still the same after all of it" eq "$(ident s1)|$(daemon_start_time s1)" "$S1_IDENT|$S1_START"

section "peer checks from the timer: a second device takes the name, the target goes quiet"
IMP_KEY=$(mkkey tag:candidate)
W1_NODE=$(node_id_of w1)
hs nodes rename w1-old -i "$W1_NODE" >/dev/null
dx_i imp tailscale up --auth-key=file:/dev/stdin --login-server=http://headscale:8080 --hostname=w1 --timeout=60s <<<"$IMP_KEY" >/dev/null
wait_state imp Running/online
check "the impostor holds the canonical name" test "$(status_json imp | field 'd["Self"]["DNSName"].split(".")[0]')" = w1
for _ in $(seq 1 30); do
  refresh s1
  chk s1-sees-w1 w1 identity 0 identity_mismatch && break
  sleep 1
done
check "the identity check reports an unexpected identity" chk s1-sees-w1 w1 identity 0 identity_mismatch
check "the host itself stays healthy: only the check fails" state_set healthy
for _ in $(seq 1 15); do
  chk s1-reaches-w1 w1 reachability 1 ok && break
  sleep 2
  refresh s1
done
check "reachability alone would not have noticed (the impostor answers)" chk s1-reaches-w1 w1 reachability 1 ok
check "the failed check keeps its last ok from before" pm_has 'tailnet_check_last_ok_timestamp_seconds{check="s1-sees-w1",target="w1",type="identity"} '
check "no identifier of either device leaks" no_leak s1
IMP_ID=$(node_id_of w1)

section "the operator client: peer-check.py over the tailnet"
ssh-keygen -q -t ed25519 -N '' -f "$LAB/id_lab" -C lab
for n in s1 w1; do
  dx_i "$n" sh -c 'cat > /home/ubuntu/.ssh/authorized_keys && chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys && chmod 600 /home/ubuntu/.ssh/authorized_keys' <"$LAB/id_lab.pub"
  start_sshd "$n"
done
W1_IP=$(ip_of w1)
S1_IP=$(ip_of s1)
dx op sh -c 'mkdir -p /root/.ssh && chmod 700 /root/.ssh'
docker cp "$LAB/id_lab" "$P-op:/root/.ssh/id_lab"
dx op chmod 600 /root/.ssh/id_lab
wait_tcp() {
  local from=$1 ip=$2 port=$3 i
  for i in $(seq 1 120); do
    dx "$from" sh -c "nc -z -w 2 $ip $port" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}
wait_tcp op "$W1_IP" 22 && wait_tcp op "$S1_IP" 22 && pass "the operator reaches w1's and s1's sshd across the tailnet (a fresh relay path can take minutes to carry TCP)" || { fail "the operator cannot reach the sshd of w1 and s1"; exit 1; }
dx op sh -c "rm -f /root/.ssh/known_hosts; for ip in $W1_IP $S1_IP; do for i in 1 2 3 4 5; do ssh-keyscan -T 5 \$ip 2>/dev/null | grep -v '^#' >> /root/.ssh/known_hosts; grep -q \"^\$ip \" /root/.ssh/known_hosts && break; sleep 1; done; done; grep -c . /root/.ssh/known_hosts"
check "both host keys were learned, and they differ" test "$(dx op sh -c "ssh-keygen -lf /root/.ssh/known_hosts | grep ED25519 | awk '{print \$2}' | sort -u | wc -l")" = 2
write_ssh_config() {
  cat >"$LAB/ssh_config" <<EOF
Host w1
  HostName $1
  IdentityFile /root/.ssh/id_lab
  IdentitiesOnly yes
  UserKnownHostsFile /root/.ssh/known_hosts
Host s1
  HostName $S1_IP
  IdentityFile /root/.ssh/id_lab
  IdentitiesOnly yes
  UserKnownHostsFile /root/.ssh/known_hosts
EOF
  docker cp "$LAB/ssh_config" "$P-op:/root/.ssh/config"
}
docker cp "$REPO/infra/tailnet/peer-check.py" "$P-op:/opt/peer-check.py"
docker cp "$LAB/hosts.yml" "$P-op:/opt/hosts.yml"
peer() { RC=0; PEER_OUT=$(dx op python3 -I /opt/peer-check.py --hosts /opt/hosts.yml --ssh-config /root/.ssh/config --session-wait 3 "$@" 2>"$LAB/peer.err") || RC=$?; }
pj() { "$PY" -c 'import json,sys
rows=[json.loads(l) for l in sys.stdin if l.startswith("{")]
print(eval(sys.argv[1]))' "$1" <<<"$PEER_OUT"; }
FP_W1=${W1_SHA:0:8}

write_ssh_config "$W1_IP"
peer --check operator-sees-w1 --pin "w1=$FP_W1" --record ssh://ubuntu@s1
check "client-side identity: the name now resolves to another device" test "$(pj 'rows[0]["reason"]')" = identity_mismatch
check "the tool exits 1 for a failed check" rc_is 1
check "the failed result was recorded" grep -qF 'tailnet_check_info{check="operator-sees-w1",target="w1",type="identity",reason="identity_mismatch",source="operator"} 1' <<<"$(recorded_of s1)"
peer_quiet() { ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|BatchMode|ssh-ed25519|ConnectTimeout' <<<"$PEER_OUT$(cat "$LAB/peer.err")"; }
check "peer-check printed no address, key or ssh option" peer_quiet

hs nodes delete -i "$IMP_ID" --force >/dev/null
hs nodes rename w1 -i "$W1_NODE" >/dev/null
write_ssh_config "$W1_IP"
for _ in $(seq 1 30); do
  refresh s1
  chk s1-sees-w1 w1 identity 1 ok && break
  sleep 1
done
check "with the impostor gone and the name back, the identity check recovers" chk s1-sees-w1 w1 identity 1 ok
peer --check operator-sees-w1 --pin "w1=$FP_W1" --record ssh://ubuntu@s1
check "client-side identity passes for the pinned device" test "$(pj 'rows[0]["ok"]')" = True
peer --check operator-sees-w1
check "client-side identity without a pin is skipped, never ok" test "$(pj 'rows[0]["reason"]')" = skipped

peer --check operator-ssh-w1 --check operator-session-w1 --record ssh://ubuntu@s1
check "ssh and session pass, recorded" test "$RC|$(pj '[r["reason"] for r in rows]')" = "0|['ok', 'ok']"
REC=$(recorded_of s1)
check "the recorded series carry source operator and the max age" grep -qF 'tailnet_check_max_age_seconds{check="operator-ssh-w1",target="w1",type="ssh",source="operator"} 86400' <<<"$REC"
check "both results are ok in the file the panel reads" test "$(grep -cE '^tailnet_check_ok\{check="operator-(ssh|session)-w1",.*source="operator"\} 1$' <<<"$REC")" = 2
check "the session check left no tmux session behind" test -z "$(dx w1 sh -c 'tmux ls 2>/dev/null | grep tailnet-check || true')"
check "the identity result recorded earlier is still there (results merge)" grep -qF 'check="operator-sees-w1"' <<<"$REC"

dx w1 sh -c 'touch /tmp/lab-lose-sessions'
peer --check operator-session-w1 --record ssh://ubuntu@s1
check "a session that does not survive the disconnect is session_lost" test "$(pj 'rows[0]["reason"]')" = session_lost
dx w1 sh -c 'rm -f /tmp/lab-lose-sessions; tmux kill-server >/dev/null 2>&1 || true'

dx w1 sh -c "sed -i 's/^PermitRootLogin no/PermitRootLogin yes/' /etc/ssh/sshd_config.d/10-lab.conf; mkdir -p /root/.ssh; cp /home/ubuntu/.ssh/authorized_keys /root/.ssh/authorized_keys"
reload_sshd w1
peer --check operator-ssh-w1 --record ssh://ubuntu@s1
check "a host that accepts root is root_allowed" test "$(pj 'rows[0]["reason"]')" = root_allowed
check "and it is recorded as a failure" grep -qF 'tailnet_check_info{check="operator-ssh-w1",target="w1",type="ssh",reason="root_allowed",source="operator"} 1' <<<"$(recorded_of s1)"
dx w1 sh -c "sed -i 's/^PermitRootLogin yes/PermitRootLogin no/' /etc/ssh/sshd_config.d/10-lab.conf; rm -f /root/.ssh/authorized_keys"
reload_sshd w1
peer --check operator-ssh-w1 --record ssh://ubuntu@s1
check "with root refused again the check passes" test "$(pj 'rows[0]["reason"]')" = ok
check "the last ok timestamp survived the failure and was renewed" grep -qE '^tailnet_check_last_ok_timestamp_seconds\{check="operator-ssh-w1",.*source="operator"\} [0-9]+$' <<<"$(recorded_of s1)"

docker pause "$P-w1" >/dev/null
for _ in $(seq 1 3); do
  refresh s1
  chk s1-reaches-w1 w1 reachability 0 unreachable && break
  sleep 2
done
check "a target that stopped answering is unreachable for the timer check" chk s1-reaches-w1 w1 reachability 0 unreachable
check "its identity check still passes from the netmap" chk s1-sees-w1 w1 identity 1 ok
peer --check operator-ssh-w1 --record ssh://ubuntu@s1
check "the operator ssh check against it times out" test "$(pj 'rows[0]["reason"]')" = timeout
check "a failed check was still recorded" grep -qF 'reason="timeout",source="operator"} 1' <<<"$(recorded_of s1)"
docker unpause "$P-w1" >/dev/null
for _ in $(seq 1 20); do refresh s1; chk s1-reaches-w1 w1 reachability 1 ok && break; sleep 2; done
check "after it answers again the check recovers" chk s1-reaches-w1 w1 reachability 1 ok
check "a failed run earlier did not erase the last ok" pm_has 'tailnet_check_last_ok_timestamp_seconds{check="s1-reaches-w1",target="w1",type="reachability"} '

section "the record wrapper behind sudo: one command, no argument"
WRAP=/usr/local/sbin/tailnet-check-record
refused() { ! dxu s1 sudo -n "$@" >/dev/null 2>&1; }
body() { printf '{"schema": 1, "kind": "check", "check": "operator-ssh-w1", "type": "ssh", "target": "w1", "ok": %s, "reason": "%s", "ran_at": %s}' "$1" "$2" "$3"; }
check "the drop-in is root 0440" eq "$(dx s1 stat -c '%a %U' /etc/sudoers.d/tailnet-check-record)" "440 root"
check "the drop-in is exactly the one allowed command with no argument" eq "$(dx s1 cat /etc/sudoers.d/tailnet-check-record)" "ubuntu ALL=(root) NOPASSWD: $WRAP \"\""
check "visudo accepts the whole configuration" dx s1 visudo -c
check "ubuntu may run exactly one command" test "$(dx s1 sudo -l -U ubuntu | grep -c '^ *(.*) ')" = 1
check "and it is the wrapper, with the empty argument list" test "$(dx s1 sudo -l -U ubuntu | grep -c "NOPASSWD: $WRAP \"\"\$")" = 1
check "ubuntu has no other sudo rights: id is refused" refused id
check "reading a root file is refused" refused cat /etc/shadow
check "a shell is refused" refused sh -c true
check "a root shell is refused" refused -s
check "running as another user is refused" refused -u nobody "$WRAP"
check "the wrapper with an argument is refused by sudo" refused "$WRAP" x
check "the wrapper with an option is refused by sudo" refused "$WRAP" --help
check "the wrapper with an empty argument is refused by sudo" refused "$WRAP" ""
check "the wrapper through a path trick is refused" refused /usr/local/sbin/../sbin/tailnet-check-record
check "a copy of the wrapper is refused" refused sh -c "cp $WRAP /tmp/x"
nocheck "ubuntu cannot write the textfile directory" dxu s1 sh -c "touch $TF/evil.prom"
nocheck "ubuntu cannot edit the recorded file" dxu s1 sh -c "echo evil 1 >> $TF/tailnet_recorded.prom"

BEFORE=$(dx s1 sh -c "cd $TF && sha256sum *.prom | sort")
NOW_S1=$(dx s1 date +%s)
direct_wrapper() { printf '%s' "$(body true ok "$NOW_S1")" | docker exec -i -u ubuntu "$P-s1" "$WRAP" >/dev/null 2>&1; }
nocheck "ubuntu cannot run the wrapper without sudo" direct_wrapper
rejected() { local want=$1; shift; RC=0; REJ=$(printf '%s' "$1" | dxu_i s1 sudo -n "$WRAP" 2>&1) || RC=$?; [ "$RC" = "$want" ]; }
check "a valid record is accepted" test "$(printf '%s' "$(body true ok "$NOW_S1")" | dxu_i s1 sudo -n "$WRAP")" = recorded
AFTER=$(dx s1 sh -c "cd $TF && sha256sum *.prom | sort")
check "only tailnet_recorded.prom changed" test "$(diff <(echo "$BEFORE") <(echo "$AFTER") | grep -c '^>')" = 1
check "tailnet.prom is untouched by the wrapper" eq "$(grep ' tailnet.prom$' <<<"$BEFORE")" "$(grep ' tailnet.prom$' <<<"$AFTER")"
HOLD=$(dx s1 sha256sum "$TF/tailnet_recorded.prom")
check "malformed JSON is rejected with status 2" rejected 2 'not json'
check "an unknown check id is rejected" rejected 2 '{"schema": 1, "kind": "check", "check": "s1-sees-w1", "type": "identity", "target": "w1", "ok": true, "reason": "ok", "ran_at": '"$NOW_S1"'}'
check "a mismatching type is rejected" rejected 2 "$(body true ok "$NOW_S1" | sed 's/"type": "ssh"/"type": "session"/')"
check "a reason that disagrees with ok is rejected" rejected 2 "$(body true root_allowed "$NOW_S1")"
check "a result from the future is rejected" rejected 2 "$(body true ok "$((NOW_S1 + 400))")"
check "an extra field is rejected" rejected 2 "$(body true ok "$NOW_S1" | sed 's/}$/, "extra": 1}/')"
check "an input over 2 KiB is rejected" rejected 2 "$(python3 -c 'print("x" * 3000)')"
check "a record older than the recorded one is rejected" rejected 2 "$(body true ok "$((NOW_S1 - 100))")"
check "every rejection left the recorded file byte for byte" eq "$(dx s1 sha256sum "$TF/tailnet_recorded.prom")" "$HOLD"
check "no temp file is left behind" test "$(dx s1 sh -c "ls -A $TF" | tr '\n' ' ')" = "tailnet.prom tailnet_recorded.prom "

SHA64=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
pbody() { printf '{"schema": 1, "kind": "policy_applied", "revision": "%s", "applied_at": %s, "access_sha256": "%s"}' "$1" "$2" "$3"; }
BEFORE=$(dx s1 sh -c "cd $TF && sha256sum *.prom | sort")
check "a valid policy_applied record is accepted" test "$(printf '%s' "$(pbody 41e7e9d "$NOW_S1" "$SHA64")" | dxu_i s1 sudo -n "$WRAP")" = recorded
AFTER=$(dx s1 sh -c "cd $TF && sha256sum *.prom | sort")
check "it changed only tailnet_recorded.prom" test "$(diff <(echo "$BEFORE") <(echo "$AFTER") | grep -c '^>')" = 1
check "tailnet.prom is untouched by the policy record" eq "$(grep ' tailnet.prom$' <<<"$BEFORE")" "$(grep ' tailnet.prom$' <<<"$AFTER")"
check "the recorded file now holds both the check and the apply" test "$(dx s1 grep -c -E '^(tailnet_check_ok\{check="operator-ssh-w1"|tailnet_policy_applied_info\{)' "$TF/tailnet_recorded.prom")" = 2
check "recording the same apply twice is accepted and changes nothing" test "$(printf '%s' "$(pbody 41e7e9d "$NOW_S1" "$SHA64")" | dxu_i s1 sudo -n "$WRAP")" = recorded
check "and left the file byte for byte" eq "$(dx s1 sha256sum "$TF/tailnet_recorded.prom" | cut -d' ' -f1)" "$(echo "$AFTER" | grep ' tailnet_recorded.prom$' | cut -d' ' -f1)"
HOLD=$(dx s1 sha256sum "$TF/tailnet_recorded.prom")
check "a revision that is not hex is rejected" rejected 2 "$(pbody 41e7e9g "$NOW_S1" "$SHA64")"
check "a short revision is rejected" rejected 2 "$(pbody 41e7e9 "$NOW_S1" "$SHA64")"
check "a hash of the wrong length is rejected" rejected 2 "$(pbody 41e7e9d "$NOW_S1" "${SHA64}0")"
check "an apply from the future is rejected" rejected 2 "$(pbody 41e7e9d "$((NOW_S1 + 400))" "$SHA64")"
check "an apply older than the recorded one is rejected" rejected 2 "$(pbody 41e7e9d "$((NOW_S1 - 100))" "$SHA64")"
check "another apply at the same time is rejected" rejected 2 "$(pbody 1111111 "$NOW_S1" "$SHA64")"
check "an extra field is rejected" rejected 2 "$(pbody 41e7e9d "$NOW_S1" "$SHA64" | sed 's/}$/, "extra": 1}/')"
check "every policy rejection left the recorded file byte for byte" eq "$(dx s1 sha256sum "$TF/tailnet_recorded.prom")" "$HOLD"
check "a newer apply replaces the older one" test "$(printf '%s' "$(pbody 2222222 "$((NOW_S1 + 5))" "$SHA64")" | dxu_i s1 sudo -n "$WRAP")" = recorded
check "and leaves a single apply series" test "$(dx s1 grep -c '^tailnet_policy_applied_info{' "$TF/tailnet_recorded.prom")" = 1

section "node_exporter's textfile collector takes both files"
mkdir -p "$LAB/tf"
docker cp "$P-s1:$TF/." "$LAB/tf/"
chmod -R a+rX "$LAB/tf"
docker run -d --name "$P-ne" -p 127.0.0.1::9100 -v "$LAB/tf:/tf:ro" "$NE_IMAGE" --collector.disable-defaults --collector.textfile --collector.textfile.directory=/tf >/dev/null
NE_PORT=$(docker port "$P-ne" 9100/tcp | head -n 1 | sed 's/.*://')
for _ in $(seq 1 20); do curl -fsS "http://127.0.0.1:$NE_PORT/metrics" >"$LAB/ne.txt" 2>/dev/null && break; sleep 1; done
check "the collector reads both files without a scrape error" grep -qx 'node_textfile_scrape_error 0' "$LAB/ne.txt"
check "the timer series are served" grep -qF 'tailnet_check_ok{check="s1-sees-w1",target="w1",type="identity"}' "$LAB/ne.txt"
check "the recorded series are served in the same families" grep -qF 'tailnet_check_ok{check="operator-ssh-w1",source="operator",target="w1",type="ssh"} 1' "$LAB/ne.txt"
check "the state series are served" grep -qF 'tailnet_observed_state{state="healthy"} 1' "$LAB/ne.txt"
check "the policy_applied series are served" grep -qF 'tailnet_policy_applied_info{access_sha256="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",revision="2222222"} 1' "$LAB/ne.txt"
for f in tailnet.prom tailnet_recorded.prom; do
  check "promtool accepts $f" docker run --rm -i --entrypoint promtool "$PT_IMAGE" check metrics <"$LAB/tf/$f"
done

section "after all of it"
check "no tailscaled was restarted on s1 or w1" test "$(daemon_start_time s1)|$(daemon_start_time w1)" = "$S1_START|$W1_START"
check "s1 and w1 kept their identities" test "$(ident s1)|$(ident w1)" = "$S1_IDENT|$W1_IDENT"
check "s1 kept its preferences" eq "$(prefs_digest s1)" "$S1_PREFS"
check "the lab removed only the impostor it created" eq "$(node_count)" "$COUNT0"

echo
echo "tailnet report lab: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
