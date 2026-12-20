#!/usr/bin/env bash
# Rehearses infra/tailnet/enroll/replace.py against a throwaway Headscale control server and real tailscaled
# daemons in containers: a reachable replacement (and a regret after it), a lost-source replacement, a failed
# cutover with recover, and abort before retire. By hand, like the other labs: needs docker, ansible-playbook
# (with community.docker) and python3, and network access to pull the images. It never touches a real tailnet
# or the host's own tailscaled: every daemon, state directory and socket lives in a container of its own on a
# private network, and the CI environment markers are removed from every replace.py call.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO=$PWD
P=trlab-$$
NET=$P-net
HS=$P-hs
LAB=$(mktemp -d)
OUT=$LAB/out.txt
ERR=$LAB/err.txt
FILES=$REPO/tests/files/tailnet-replace-lab
TS_IMAGE=${TAILSCALE_LAB_TS_IMAGE:-tailscale/tailscale:v1.104.7}
HS_IMAGE=${HEADSCALE_LAB_IMAGE:-headscale/headscale:v0.29.8}
NODE_IMAGE=${TAILNET_REPLACE_LAB_NODE_IMAGE:-tailnet-replace-lab-node:local}
FAILS=0
CONTAINERS=()
ENROLL=$REPO/infra/tailnet/enroll

export ANSIBLE_NOCOWS=1 NO_COLOR=1 ANSIBLE_PIPELINING=1 PYTHONWARNINGS=ignore ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3

API_PID=
cleanup() {
  local c
  if [ -n "$API_PID" ]; then kill "$API_PID" >/dev/null 2>&1 || true; fi
  if [ -n "${TAILNET_REPLACE_LAB_KEEP:-}" ]; then echo "kept: prefix $P, work dir $LAB"; return 0; fi
  for c in "${CONTAINERS[@]}" "$HS"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker volume rm "$P-hs-data" "$P-hs-run" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$LAB"
}
trap cleanup EXIT

for tool in docker ansible-playbook python3; do command -v "$tool" >/dev/null || { echo "$tool is required"; exit 2; }; done

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1${2:+ ($2)}"; FAILS=$((FAILS + 1)); }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
nocheck() { local label=$1; shift; if "$@"; then fail "$label"; else pass "$label"; fi; }
section() { echo; echo "== $1"; }
eq() { [ "$1" = "$2" ]; }

hs() { docker exec "$HS" headscale "$@"; }
nodes_json() { hs nodes list -o json; }
node_count() { nodes_json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin) or []))'; }
nf() { nodes_json | "$PY" -c 'import json,sys; n=[x for x in json.load(sys.stdin) if x.get("given_name")==sys.argv[1]]; print(eval(sys.argv[2], {}, {"n": n[0] if n else None}))' "$1" "$2"; }
node_id() { nf "$1" 'n["id"] if n else ""'; }
node_tags() { nf "$1" 'sorted(n.get("tags") or []) if n else None'; }
node_by_id() { nodes_json | "$PY" -c 'import json,sys; n=[x for x in json.load(sys.stdin) if str(x["id"])==sys.argv[1]]; print(eval(sys.argv[2], {}, {"n": n[0] if n else None}))' "$1" "$2"; }
mkkey() {
  hs preauthkeys create --user 1 --tags "$1" --expiration 20m -o json | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["key"])'
}
dx() { local c=$1; shift; docker exec "$P-$c" "$@"; }
dx_i() { local c=$1; shift; docker exec -i "$P-$c" "$@"; }
status_json() { dx "$1" tailscale status --json; }
field() { "$PY" -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1"; }
ident() { status_json "$1" | field 'd["Self"]["ID"] + "|" + ",".join(d["TailscaleIPs"]) + "|" + d["Self"]["PublicKey"]'; }
self_id() { status_json "$1" | field 'd["Self"]["ID"]'; }
daemon_start_time() { dx "$1" sh -c 'ps -o lstart= -p "$(pgrep -x tailscaled)"'; }
state_digest() { dx "$1" sh -c 'sha256sum /var/lib/tailscale/tailscaled.state | cut -d" " -f1'; }
sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
fp() { sha "$1" | cut -c1-8; }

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
  mkkey "$tag" | dx_i "$name" tailscale up --auth-key=file:/dev/stdin --login-server=http://headscale:8080 --hostname="$host" --timeout=60s --ssh=false >/dev/null
}
wait_state() {
  local name=$1 want=$2 i
  for i in $(seq 1 40); do
    [ "$(status_json "$name" 2>/dev/null | field 'd["BackendState"] + ("/online" if d.get("Self",{}).get("Online") else "/offline")' 2>/dev/null)" = "$want" ] && return 0
    sleep 1
  done
  return 1
}
wait_offline() {
  local id=$1 i
  for i in $(seq 1 40); do
    [ "$(node_by_id "$id" 'bool(n.get("online"))')" = False ] && return 0
    sleep 1
  done
  return 1
}
peer_ip() { dx w1 tailscale ip -4 "$1" 2>/dev/null; }
peer_whois_id() { dx w1 tailscale whois --json "$1" | field 'd["Node"]["StableID"]'; }
peer_whois_tags() { dx w1 tailscale whois --json "$1" | field 'sorted(d["Node"].get("Tags") or [])'; }
peer_resolves_to() { local name=$1 want=$2 ip; for _ in $(seq 1 30); do ip=$(peer_ip "$name") && [ "$(peer_whois_id "$ip")" = "$want" ] && return 0; sleep 1; done; return 1; }
peer_name_free() { for _ in $(seq 1 30); do peer_ip "$1" >/dev/null || return 0; sleep 1; done; return 1; }

write_hosts() {
  local file=${HOSTS_OUT:-$LAB/hosts.yml} entries="" spec n tag
  for spec in "$@"; do
    n=${spec%%=*}
    tag=tag:production
    case "$spec" in *=*) tag=${spec#*=} ;; esac
    entries+="  $n:
    kind: managed
    role: production
    name: $n
    tags: [$tag]
    apply: observe
    prefs:
      ssh:
        mode: openssh
      accept_dns: true
      accept_routes: false
      advertise_routes: []
      advertise_exit_node: false
      exit_node: \"\"
      shields_up: false
    key:
      expiry: disabled
      warn_days: 30
      critical_days: 7
"
  done
  printf -- '---\nschema_version: 1\ntailnet:\n  magic_dns: true\nhosts:\n%schecks: []\n' "$entries" >"$file"
}

write_tree() {
  local t=$LAB/tree n
  mkdir -p "$t/infra/tailnet/enroll"
  ln -s "$REPO/roles" "$t/roles"
  cp "$REPO/tailscale-enroll-playbook.yml" "$t/"
  cp "$ENROLL/promote-playbook.yml" "$t/infra/tailnet/enroll/"
  for n in mint_key.py tailnet_api.py allowed-tags; do ln -s "$ENROLL/$n" "$t/infra/tailnet/enroll/$n"; done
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
  {
    echo "---"
    echo "all:"
    echo "  hosts:"
    for n in "$@"; do
      echo "    $n:"
      echo "      ansible_connection: community.docker.docker"
      echo "      ansible_host: $P-$n"
      echo "      ansible_user: root"
      echo "      ansible_python_interpreter: /usr/bin/python3"
    done
  } >"$t/inventory.yml"
}

CLEAN_ENV=(env -u CI -u JENKINS_URL -u BUILD_ID -u GITHUB_ACTIONS -u TAILNET_OPERATOR_ACK -u TAILNET_API_BASE -u TAILNET_ENROLL_CLIENT_ID -u TAILNET_ENROLL_CLIENT_SECRET_FILE -u TAILNET_ENROLL_CLIENT_SECRET_FD)
EXTRA_ENV=()
rep() {
  RC=0
  "${CLEAN_ENV[@]}" ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"} XDG_STATE_HOME="$LAB/state" TAILNET_PRIVATE_INVENTORY="$LAB/consumers.txt" python3 "$ENROLL/replace.py" "$@" >"$OUT" 2>"$ERR" || RC=$?
}
RUN=
DRV=(--driver headscale --headscale-container "$HS" --control-url http://headscale:8080 --ansible-dir "$LAB/tree" --yes-i-am-the-operator --wait-seconds 90 --peer-probe-host w1 --peer-probe-port 9000)
DRV_API=(--driver tailscale --control-url http://headscale:8080 --ansible-dir "$LAB/tree" --yes-i-am-the-operator --wait-seconds 90 --peer-probe-host w1 --peer-probe-port 9000)
DRVX=("${DRV[@]}")
do_plan() {
  local host=$1 cand=$2 mode=$3 oldid=$4
  shift 4
  rep plan --host "$host" --mode "$mode" --candidate-host "$cand" --old-fingerprint "$(fp "$oldid")" --hosts-file "$LAB/hosts.yml" --peer "docker://$P-w1" --old-runner "docker://$P-$host" --candidate-runner "docker://$P-$cand" "${DRVX[@]}" "$@"
  RUN=$(sed -n 's/.*--run-id \([a-z0-9-]*\).*/\1/p' "$OUT" | head -n 1)
}
step() {
  local sub=$1 phrase=${2:-}
  shift 2 || shift
  if [ -n "$phrase" ]; then rep "$sub" --run-id "$RUN" "${DRVX[@]}" --confirm "$phrase" "$@"; else rep "$sub" --run-id "$RUN" "${DRVX[@]}" "$@"; fi
}
rc_is() { [ "$RC" = "$1" ]; }
out_has() { grep -qF -- "$1" "$OUT"; }
err_has() { grep -qF -- "$1" "$ERR"; }
no_keys_anywhere() { ! grep -rqE 'hskey-|tskey-|lab-client-secret' "$OUT" "$ERR" "$LAB/state" "$LAB/api.log" 2>/dev/null; }
mode_is() { [ "$(stat -c %a "$1")" = "$2" ]; }
journal_lacks() { ! "$PY" -c 'import json,sys; j=json.load(open(sys.argv[1]))["journal"]; sys.exit(0 if any(e["action"] in sys.argv[2:] for e in j) else 1)' "$LAB/state/tailnet-replace/$RUN.json" "$@"; }
journal_has() { ! journal_lacks "$@"; }

section "images, control server, peer and the ansible tree"
docker build -q --build-arg TS_IMAGE="$TS_IMAGE" -t "$NODE_IMAGE" -f "$FILES/Dockerfile" "$FILES" >/dev/null
docker network create "$NET" >/dev/null
mkdir -p "$LAB/hs"
cp "$FILES/headscale-config.yaml" "$LAB/hs/config.yaml"
cp "$FILES/headscale-derp.yaml" "$LAB/hs/derp.yaml"
cp "$FILES/headscale-policy.hujson" "$LAB/hs/policy.hujson"
docker run -d --name "$HS" --network "$NET" --network-alias headscale -v "$LAB/hs:/etc/headscale:ro" -v "$P-hs-data:/var/lib/headscale" -v "$P-hs-run:/var/run/headscale" "$HS_IMAGE" serve >/dev/null
for _ in $(seq 1 30); do hs users create lab >/dev/null 2>&1 && break; sleep 1; done
check "headscale answers and has its user" test "$(hs users list -o json | "$PY" -c 'import json,sys; print(len(json.load(sys.stdin)))')" = 1
write_hosts s1 s2 s3 s4 s5
write_tree s1 s2 s3 s4 s5 n1 n2 n3 n4 n5 m1 w1
umask 077
printf '%s\n' "lab-client-secret-$$-synthetic" >"$LAB/client-secret"
umask 022
: >"$LAB/api.log"
"$PY" "$FILES/lab-api.py" --hs-container "$HS" --client-id lab-client --secret-file "$LAB/client-secret" --portfile "$LAB/api.port" --log "$LAB/api.log" &
API_PID=$!
for _ in $(seq 1 30); do [ -s "$LAB/api.port" ] && break; sleep 0.5; done
API_BASE=http://127.0.0.1:$(cat "$LAB/api.port")
API_ENV=(TAILNET_ENROLL_CLIENT_ID=lab-client TAILNET_ENROLL_CLIENT_SECRET_FILE="$LAB/client-secret" TAILNET_API_BASE="$API_BASE")
check "the stand-in API answers on loopback" test -n "$(cat "$LAB/api.port")"
printf '# private inventory of fixed-IP consumers (synthetic)\nbackup-job: 203.0.113.9 detail-that-must-not-print\nmonitor|198.51.100.4\n' >"$LAB/consumers.txt"
new_node w1 w1
start_daemon w1
manual_up w1 w1 tag:agent
check "the peer is enrolled as an agent" eq "$(node_tags w1)" "['tag:agent']"

new_pair() {
  local n=$1
  new_node "s$n" "s$n"
  new_node "n$n" "n$n"
  start_daemon "s$n"
  start_daemon "n$n"
  docker exec -d "$P-n$n" sh -c 'while true; do nc -l 9000 >/dev/null 2>&1; done'
  manual_up "s$n" "s$n" tag:production
  wait_state "s$n" Running/online
  peer_resolves_to "s$n" "$(self_id "s$n")"
}

section "reachable replacement: plan, candidate, verify, retire, abort refused, promote, verify, then regret"
new_pair 1
OLD1=$(self_id s1)
OLD1_IDENT=$(ident s1)
OLD1_START=$(daemon_start_time s1)
OLD1_STATE=$(state_digest s1)
COUNT=$(node_count)
check "three nodes: peer, old s1, and nothing else yet" eq "$COUNT" 2
rep plan --host s1 --mode reachable --candidate-host n1 --old-fingerprint deadbeef --hosts-file "$LAB/hosts.yml" --peer "docker://$P-w1" --old-runner "docker://$P-s1" --candidate-runner "docker://$P-n1" "${DRV[@]}"
check "a wrong pinned fingerprint is refused" rc_is 3
check "the refusal names the identity problem" err_has "different identity"
check "the refused plan saved nothing" test -z "$(ls "$LAB/state/tailnet-replace" 2>/dev/null)"
rep plan --host s1 --mode lost --candidate-host n1 --old-fingerprint "$(fp "$OLD1")" --hosts-file "$LAB/hosts.yml" --peer "docker://$P-w1" --old-runner "docker://$P-s1" --candidate-runner "docker://$P-n1" "${DRV[@]}"
check "lost mode refuses a source that is running" rc_is 3
check "the refusal says a flapping device is never lost" err_has "never lost"
do_plan s1 n1 reachable "$OLD1"
check "plan succeeds for a healthy old host" rc_is 0
check "plan tells the operator the state is private" out_has "PRIVATE"
check "plan counts the fixed-IP consumers and prints only labels" out_has "2 (backup-job, monitor)"
nocheck "plan never prints the consumers' addresses or details" grep -qE '203\.0\.113\.9|detail-that-must-not-print|198\.51\.100\.4' "$OUT"
check "plan reminds that the new device gets a new address" out_has "NEW tailnet address"
check "the state directory is 0700" mode_is "$LAB/state/tailnet-replace" 700
check "the state file is 0600" mode_is "$LAB/state/tailnet-replace/$RUN.json" 600
check "plan changed nothing in the tailnet" eq "$(node_count)" "$COUNT"

step candidate "" --dry-run
check "candidate --dry-run prints the exact playbook command" out_has "ansible-playbook tailscale-enroll-playbook.yml"
check "candidate --dry-run enrolled nothing" eq "$(node_count)" "$COUNT"
step candidate "enroll s1"
check "a wrong typed confirmation is refused" rc_is 3
step candidate "enroll s1-candidate"
check "candidate enrolls through the real playbook" rc_is 0
CAND1_NAME=$(sed -n 's/.*enrolled as \([a-z0-9-]*\) .*/\1/p' "$OUT" | head -n 1)
check "the candidate has the temporary name" test -n "$CAND1_NAME"
check "exactly one device was added" eq "$(node_count)" "$((COUNT + 1))"
CAND1=$(node_id "$CAND1_NAME")
check "the candidate carries only the candidate tag" eq "$(node_tags "$CAND1_NAME")" "['tag:candidate']"
nocheck "the candidate is a new identity (not the old device ID)" eq "$CAND1" "$OLD1"
nocheck "no node state was cloned: the candidate's node key differs" eq "$(ident n1 | cut -d'|' -f3)" "$(ident s1 | cut -d'|' -f3)"
nocheck "no node state was cloned: the state files differ" eq "$(state_digest n1)" "$OLD1_STATE"
check "the old identity is untouched by candidate enrollment" eq "$(ident s1)" "$OLD1_IDENT"
check "no key reached the output or the state" no_keys_anywhere
nocheck "the enrollment key is not on the candidate's process list" dx n1 sh -c "grep -l '[h]skey' /proc/[0-9]*/cmdline 2>/dev/null"
step candidate "enroll s1-candidate"
check "running candidate again is a checked no-op" rc_is 0
check "no duplicate device was created" eq "$(node_count)" "$((COUNT + 1))"

step verify-candidate ""
check "verify-candidate passes from the peer" rc_is 0
check "the old device is still production and named s1" eq "$(node_tags s1)" "['tag:production']"
check "the peer still resolves s1 to the old device" peer_resolves_to s1 "$OLD1"
check "the peer resolves the candidate name to the new device" peer_resolves_to "$CAND1_NAME" "$CAND1"

step retire "retire s1" --dry-run
check "retire --dry-run prints the changes and the confirmation" out_has "required confirmation: retire s1"
check "retire --dry-run changed nothing" eq "$(node_tags s1)" "['tag:production']"
step retire "retire s2"
check "retire with the wrong phrase is refused" rc_is 3
check "a refused retire changed nothing" eq "$(node_tags s1)" "['tag:production']"
step retire "retire s1"
check "retire succeeds" rc_is 0
check "the old device is tagged retired" eq "$(node_by_id "$OLD1" 'sorted(n["tags"])')" "['tag:retired']"
check "the old device is renamed to the retired name" eq "$(node_by_id "$OLD1" 'n["given_name"]')" "s1-retired-$(date -u +%Y%m%d)"
check "the canonical name is free in the control plane" eq "$(nf s1 'n is None')" True
check "the canonical name is free for the peer" peer_name_free s1
check "the old device was not deleted" eq "$(node_count)" "$((COUNT + 1))"
check "the old device was not expired or logged out (control plane)" eq "$(node_by_id "$OLD1" 'n.get("expiry")')" None
check "the old host still runs the same daemon" eq "$(daemon_start_time s1)" "$OLD1_START"
check "the old host kept its identity and node key" eq "$(ident s1)" "$OLD1_IDENT"
check "the old host is not logged out" eq "$(dx s1 tailscale debug prefs | field 'd["LoggedOut"]')" False
check "no step expired, logged out or deleted the old device" journal_lacks expire delete logout
step abort "abort s1"
check "abort is refused after retire" rc_is 3
check "the refusal points to recover" err_has "recover"
check "the refused abort deleted nothing" eq "$(node_count)" "$((COUNT + 1))"

step promote "promote s1" --dry-run
check "promote --dry-run prints the role command" out_has "promote-playbook.yml"
check "promote --dry-run unlocks only the hostname" out_has '"tailscale_unlocked_settings": ["hostname"]'
check "promote --dry-run names the peer that must confirm" out_has '"tailscale_peer_probe_host": "w1"'
step promote "promote s1"
check "promote succeeds" rc_is 0
check "the candidate now carries the production tag" eq "$(node_tags s1)" "['tag:production']"
check "the canonical name is the candidate's device ID" eq "$(node_id s1)" "$CAND1"
step verify-canonical ""
check "verify-canonical passes" rc_is 0
check "from the peer, s1 resolves to the NEW device ID" peer_resolves_to s1 "$CAND1"
check "the peer sees the new device with the production tag" eq "$(peer_whois_tags "$(peer_ip s1)")" "['tag:production']"
check "the new pin is printed as a hash" out_has "vault_tailscale_s1_node_id_sha256 to $(sha "$CAND1")"
check "the new host is healthy and named s1 by its own daemon" eq "$(status_json n1 | field 'd["Self"]["DNSName"].split(".")[0]')" s1
check "the old ID answers to no production name or tag" eq "$(node_by_id "$OLD1" 'sorted(n["tags"])')" "['tag:retired']"
check "the device count is old + new + peer, nothing deleted" eq "$(node_count)" "$((COUNT + 1))"
check "the old identity is still intact on its host (kept for recovery)" eq "$(ident s1)" "$OLD1_IDENT"
check "no key reached the output or the state" no_keys_anywhere
step promote "promote s1"
check "promote is idempotent once done" rc_is 0
step status ""
check "status prints the run without secrets" rc_is 0
check "status reports the run as verified" out_has "phase verified"

step recover "recover s1" --dry-run
check "a verified cutover can still be regretted: dry run lists the restore" out_has "set_name"
step recover "recover s1"
check "recover after a verified cutover succeeds" rc_is 0
check "the canonical name resolves to the OLD device again" peer_resolves_to s1 "$OLD1"
check "the old device has its original tags" eq "$(node_by_id "$OLD1" 'sorted(n["tags"])')" "['tag:production']"
check "the old device has its original name" eq "$(node_by_id "$OLD1" 'n["given_name"]')" s1
check "the candidate is retired under a failed name" eq "$(node_by_id "$CAND1" 'sorted(n["tags"])')" "['tag:retired']"
check "recover deleted nothing" eq "$(node_count)" "$((COUNT + 1))"
check "the old host never changed identity or restarted" eq "$(ident s1)|$(daemon_start_time s1)" "$OLD1_IDENT|$OLD1_START"
check "the old host is healthy per the role's observer again" "$PY" -c "
import json,subprocess,sys
obs = subprocess.run(['docker','exec','-i','$P-s1','python3','-I','-c',open('$REPO/roles/tailscale/files/tailnet_observe.py').read()], input=json.dumps({'desired': {'name': 's1', 'tags': ['tag:production']}, 'pins': {}}), capture_output=True, text=True).stdout
sys.exit(0 if json.loads(obs)['state'] == 'healthy' else 1)"
check "no step deleted or logged out anything" journal_lacks expire delete logout
docker rm -f "$P-s1" "$P-n1" >/dev/null

section "lost source: the old machine is gone"
new_pair 2
OLD2=$(self_id s2)
COUNT=$(node_count)
do_plan s2 n2 lost "$OLD2"
check "lost mode refuses while the host answers" rc_is 3
docker stop "$P-s2" >/dev/null
wait_offline "$OLD2"
do_plan s2 n2 lost "$OLD2"
check "lost mode refuses a device quiet for less than the window" rc_is 3
check "the refusal names the quiet window" err_has "quiet window"
do_plan s2 n2 lost "$OLD2" --lost-quiet-seconds 0
check "lost mode plans once the host is silent" rc_is 0
check "plan says the old host is not answering" out_has "not answering"
step candidate "enroll s2-candidate"
check "lost: candidate enrolls" rc_is 0
CAND2_NAME=$(sed -n 's/.*enrolled as \([a-z0-9-]*\) .*/\1/p' "$OUT" | head -n 1)
CAND2=$(node_id "$CAND2_NAME")
step verify-candidate ""
check "lost: verify-candidate passes with the old host still gone" rc_is 0
step retire "retire s2"
check "lost: retire works through the control plane only" rc_is 0
check "lost: the old device is tagged retired" eq "$(node_by_id "$OLD2" 'sorted(n["tags"])')" "['tag:retired']"
check "lost: the old device's key is expired" eq "$(node_by_id "$OLD2" 'bool(n.get("expiry"))')" True
check "lost: the old device is kept, not deleted" eq "$(node_count)" "$((COUNT + 1))"
check "lost: the old device was never deleted by a step" journal_lacks delete
step recover "recover s2"
check "lost: recover is refused and says the old identity is gone" err_has "old identity is gone"
step promote "promote s2"
check "lost: promote succeeds" rc_is 0
step verify-canonical ""
check "lost: verify-canonical passes" rc_is 0
check "lost: from the peer, s2 resolves to the NEW device" peer_resolves_to s2 "$CAND2"
check "lost: the old ID carries no production tag" eq "$(node_by_id "$OLD2" 'sorted(n["tags"])')" "['tag:retired']"
check "lost: the pin to record is printed" out_has "vault_tailscale_s2_node_id_sha256 to $(sha "$CAND2")"
check "lost: no key reached the output or the state" no_keys_anywhere
docker rm -f "$P-s2" "$P-n2" >/dev/null

section "failed cutover: promote fails, recover restores the old host"
new_pair 3
OLD3=$(self_id s3)
OLD3_IDENT=$(ident s3)
OLD3_START=$(daemon_start_time s3)
COUNT=$(node_count)
do_plan s3 n3 reachable "$OLD3"
step candidate "enroll s3-candidate"
CAND3_NAME=$(sed -n 's/.*enrolled as \([a-z0-9-]*\) .*/\1/p' "$OUT" | head -n 1)
CAND3=$(node_id "$CAND3_NAME")
step verify-candidate ""
step retire "retire s3"
check "failed cutover: retire done" rc_is 0
docker pause "$P-n3" >/dev/null
step promote "promote s3" --wait-seconds 8
check "failed cutover: promote fails when the candidate host stops answering" rc_is 1
check "failed cutover: the failure says the step is safe to re-run" err_has "safe to re-run"
docker unpause "$P-n3" >/dev/null
step status ""
check "failed cutover: status says what to run next" out_has "next: re-run"
step abort "abort s3"
check "failed cutover: abort is refused" rc_is 3
step recover "recover s3"
check "failed cutover: recover succeeds" rc_is 0
check "failed cutover: s3 resolves to the OLD device again" peer_resolves_to s3 "$OLD3"
check "failed cutover: the old tags are back" eq "$(node_tags s3)" "['tag:production']"
check "failed cutover: the candidate is retired as failed" eq "$(node_by_id "$CAND3" 'sorted(n["tags"]) == ["tag:retired"] and "-failed-" in n["given_name"]')" True
check "failed cutover: nothing was deleted" eq "$(node_count)" "$((COUNT + 1))"
check "failed cutover: the old host kept identity and daemon" eq "$(ident s3)|$(daemon_start_time s3)" "$OLD3_IDENT|$OLD3_START"
step recover "recover s3"
check "failed cutover: recover is idempotent" rc_is 0
step promote "promote s3"
check "failed cutover: a recovered run cannot be promoted" rc_is 3
check "failed cutover: no key reached the output or the state" no_keys_anywhere
docker rm -f "$P-s3" "$P-n3" >/dev/null

section "abort before retire"
new_pair 4
OLD4=$(self_id s4)
OLD4_IDENT=$(ident s4)
COUNT=$(node_count)
do_plan s4 n4 reachable "$OLD4"
step candidate "enroll s4-candidate"
CAND4_NAME=$(sed -n 's/.*enrolled as \([a-z0-9-]*\) .*/\1/p' "$OUT" | head -n 1)
step verify-candidate ""
check "abort: the candidate exists before the abort" eq "$(node_count)" "$((COUNT + 1))"
step recover "recover s4"
check "abort: recover is refused while the old device is untouched" rc_is 3
step abort "abort s4" --dry-run
check "abort --dry-run changed nothing" eq "$(node_count)" "$((COUNT + 1))"
step abort "abort s4"
check "abort succeeds before retire" rc_is 0
check "abort removed only the candidate device" eq "$(node_count)" "$COUNT"
check "abort left the old device untouched" eq "$(node_tags s4)" "['tag:production']"
check "abort left the old host's identity alone" eq "$(ident s4)" "$OLD4_IDENT"
check "the peer still resolves s4 to the old device" peer_resolves_to s4 "$OLD4"
step candidate "enroll s4-candidate"
check "abort: a finished run cannot continue" rc_is 3
do_plan s4 n4 reachable "$OLD4"
check "abort: the used candidate machine is refused until it is wiped (it holds a dead node key)" rc_is 3
check "abort: the refusal says it must be a new host" err_has "new_host"
new_node fresh4 fresh4
start_daemon fresh4
do_plan s4 n4 reachable "$OLD4" --candidate-runner "docker://$P-fresh4"
check "abort: a fresh plan with a clean candidate machine is possible afterwards" rc_is 0
docker rm -f "$P-s4" "$P-n4" >/dev/null

section "enrollment through mint_key.py: the playbook mints a key from the stand-in API"
new_node m1 m1
start_daemon m1
HOSTS_OUT=$LAB/hosts-m1.yml write_hosts m1=tag:agent
COUNT=$(node_count)
pbe() {
  RC=0
  (cd "$LAB/tree" && "${CLEAN_ENV[@]}" TAILNET_OPERATOR_ACK=1 "${API_ENV[@]}" ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=m1 -e "tailscale_enroll_confirm='enroll m1'" -e tailscale_hosts_file="$LAB/hosts-m1.yml" -e tailscale_control_url=http://headscale:8080 "$@") >"$OUT" 2>&1 || RC=$?
}
api_requests() { grep -c "$1" "$LAB/api.log" || true; }
: >"$LAB/api.log"
pbe -e tailscale_enroll_key_tag=tag:agent --check
check "check mode with a tag succeeds" rc_is 0
check "check mode says it mints nothing" out_has "no key is minted"
check "check mode made no API request" test ! -s "$LAB/api.log"
check "check mode enrolled nothing" eq "$(node_count)" "$COUNT"
pbe -e tailscale_enroll_key_tag=tag:server
check "a tag outside the allow-list stops the playbook" test "$RC" != 0
pbe -e tailscale_enroll_key_tag=tag:agent -e tailscale_enroll_key_ttl=7200
check "a lifetime above an hour is refused by the playbook" test "$RC" != 0
pbe -e tailscale_enroll_key_ttl=600
check "no tag and no key file is refused by the playbook" test "$RC" != 0
check "none of the refusals reached the key endpoint" eq "$(api_requests 'POST /api/v2/tailnet/-/keys')" 0
RC=0
(cd "$LAB/tree" && "${CLEAN_ENV[@]}" CI=true TAILNET_OPERATOR_ACK=1 "${API_ENV[@]}" ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=m1 -e "tailscale_enroll_confirm='enroll m1'" -e tailscale_hosts_file="$LAB/hosts-m1.yml" -e tailscale_control_url=http://headscale:8080 -e tailscale_enroll_key_tag=tag:agent) >"$OUT" 2>&1 || RC=$?
check "a CI environment is refused even with the operator acknowledgement" test "$RC" != 0
check "the CI refusal reached no endpoint" eq "$(api_requests 'POST /api/v2/tailnet/-/keys')" 0
pbe -e tailscale_enroll_key_tag=tag:agent
check "the playbook mints a key and enrolls the host" rc_is 0
check "exactly one device was added" eq "$(node_count)" "$((COUNT + 1))"
check "the new device carries the minted key's tag" eq "$(node_tags m1)" "['tag:agent']"
check "the host is running" eq "$(status_json m1 | field 'd["BackendState"]')" Running
check "one key was minted, for one tag, for 600 seconds" eq "$(grep -c 'key minted tag=tag:agent ttl=600' "$LAB/api.log")" 1
check "the token was narrowed to the key scope" grep -q 'oauth/token 200 scopes=auth_keys' "$LAB/api.log"
check "the minted key is not in the output" no_keys_anywhere
nocheck "the client secret is not in the output" grep -q 'lab-client-secret' "$OUT"
pbe -e tailscale_enroll_key_tag=tag:agent
check "enrolling an enrolled host changes nothing on it" rc_is 0
check "no second device appeared" eq "$(node_count)" "$((COUNT + 1))"
docker rm -f "$P-m1" >/dev/null

section "the whole replacement through the Tailscale API driver, tailnet_api.py and mint_key.py"
new_pair 5
OLD5=$(self_id s5)
OLD5_IDENT=$(ident s5)
COUNT=$(node_count)
EXTRA_ENV=("${API_ENV[@]}")
DRVX=("${DRV_API[@]}")
: >"$LAB/api.log"
do_plan s5 n5 reachable "$OLD5"
check "api driver: plan reads the devices through the API" rc_is 0
check "api driver: plan used a read-only token" grep -q 'oauth/token 200 scopes=devices:core:read' "$LAB/api.log"
nocheck "api driver: plan asked for no write scope" grep -q 'scopes=devices:core$' "$LAB/api.log"
step candidate "enroll s5-candidate"
check "api driver: candidate enrolls with a key minted by mint_key.py" rc_is 0
CAND5_NAME=$(sed -n 's/.*enrolled as \([a-z0-9-]*\) .*/\1/p' "$OUT" | head -n 1)
CAND5=$(node_id "$CAND5_NAME")
check "api driver: exactly one key was minted, for the candidate tag" eq "$(grep -c 'key minted tag=tag:candidate ttl=600' "$LAB/api.log")" 1
check "api driver: the candidate carries only the candidate tag" eq "$(node_tags "$CAND5_NAME")" "['tag:candidate']"
step verify-candidate ""
check "api driver: verify-candidate passes" rc_is 0
step retire "retire s5"
check "api driver: retire goes through the API" rc_is 0
check "api driver: retire used the write scope" grep -q 'scopes=devices:core$' "$LAB/api.log"
check "api driver: the old device is retired and kept" eq "$(node_by_id "$OLD5" 'sorted(n["tags"])')|$(node_count)" "['tag:retired']|$((COUNT + 1))"
step promote "promote s5"
check "api driver: promote succeeds" rc_is 0
step verify-canonical ""
check "api driver: verify-canonical passes" rc_is 0
check "api driver: from the peer s5 resolves to the NEW device ID" peer_resolves_to s5 "$CAND5"
check "api driver: the old host kept its identity" eq "$(ident s5)" "$OLD5_IDENT"
check "api driver: no delete or expire call reached the API in a reachable replacement" test "$(grep -cE '^(DELETE /api/v2/device|POST /api/v2/device/[^ ]*/expire)' "$LAB/api.log" || true)" = 0
check "api driver: the client secret, tokens and keys are nowhere in outputs, state or the API log" no_keys_anywhere
nocheck "api driver: the client secret is not on any process list of the lab nodes" dx n5 sh -c "grep -l '[l]ab-client-secret' /proc/[0-9]*/cmdline 2>/dev/null"
step recover "recover s5"
check "api driver: recover works through the API too" rc_is 0
check "api driver: s5 resolves to the OLD device again" peer_resolves_to s5 "$OLD5"
EXTRA_ENV=()
DRVX=("${DRV[@]}")
docker rm -f "$P-s5" "$P-n5" >/dev/null

echo
echo "tailnet replace lab: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
