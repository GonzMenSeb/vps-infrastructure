#!/usr/bin/env bash
# Offline pre-merge bar for roles/tailscale and the tailnet desired state: syntax, lint, unit tests,
# the s1 observe-only guarantee, forbidden constructs, secret handling and public-repo hygiene. It needs
# no docker and no network. The Headscale lab (tests/tailscale-lab.sh) is the by-hand companion.
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
cd "$(dirname "$SELF")/.."
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3
GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export ANSIBLE_NOCOWS=1 NO_COLOR=1 PYTHONWARNINGS=ignore
ROLE=roles/tailscale
PLAYBOOKS=(playbook.yml w1-playbook.yml tailscale-enroll-playbook.yml)
W1_TESTS=(tests/w1-tailscale-preflight.yml tests/w1-tailscale-check.yml)
FAILS=0

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS + 1)); }
run_check() {
  local label=$1 out
  shift
  if out=$("$@" 2>&1); then
    pass "$label"
  else
    fail "$label"
    sed 's/^/    /' <<<"$out" | tail -n 25
  fi
}

stage_tree() {
  local t=$GATE_TMP/tree d
  [ ! -d "$t" ] || return 0
  mkdir -p "$t"
  cp ansible.cfg inventory.yml app-switches.yml "${PLAYBOOKS[@]}" "$t/"
  mkdir -p "$t/tests"
  cp "${W1_TESTS[@]}" "$t/tests/"
  for d in roles group_vars host_vars infra; do ln -s "$PWD/$d" "$t/$d"; done
  printf -- '---\nvault_main_vps_ip: gate\nvault_w1_ip: gate\nvault_jenkins_vps_ip: gate\n' >"$t/vault.yml"
}

tree_ansible() {
  stage_tree
  (cd "$GATE_TMP/tree" && ANSIBLE_VAULT_PASSWORD_FILE=$GATE_TMP/vault-pass ansible-playbook "$@")
}
echo unused >"$GATE_TMP/vault-pass"

check_syntax() {
  tree_ansible -i 's1,' --syntax-check playbook.yml &&
    tree_ansible -i 'w1,' --syntax-check w1-playbook.yml &&
    tree_ansible -i 'w1,' -e tailscale_enroll_hosts=w1 --syntax-check tailscale-enroll-playbook.yml &&
    tree_ansible -i 'w1,' --syntax-check tests/w1-tailscale-preflight.yml &&
    tree_ansible -i 'w1,' --syntax-check tests/w1-tailscale-check.yml
}

check_lint() {
  local out
  out=$(ansible-lint w1-playbook.yml tailscale-enroll-playbook.yml "${W1_TESTS[@]}" "$ROLE" 2>&1 | sed 's/\x1b\[[0-9;]*[A-Za-z]//g') || true
  grep -qF 'Passed: 0 failure(s), 0 warning(s)' <<<"$out" || { tail -n 25 <<<"$out"; return 1; }
}

check_unit_tests() {
  "$PY" -I tests/tailnet-observe-test.py &&
    "$PY" -I tests/tailnet-desired-check-test.py &&
    "$PY" -I tests/tailnet-desired-check.py &&
    "$PY" -I tests/tailnet-panel-edit-test.py
}

check_s1_observe_only() {
  cat >"$GATE_TMP/desired.yml" <<'EOF'
---
- name: Resolve the role variables a host gets
  hosts: all
  gather_facts: false
  vars_files:
    - vault.yml
  tasks:
    - name: Load the desired state as the role does
      include_role:
        name: tailscale
        tasks_from: desired
        public: true
    - name: Assert s1 only observes, w1 does nothing until enabled
      assert:
        that:
          - tailscale_enabled | bool == (inventory_hostname == 's1')
          - tailscale_mode == 'observe'
          - not (tailscale_install | bool)
          - not (tailscale_enroll | bool)
          - tailscale_unlocked_settings | length == 0
          - not (tailscale_strict | bool)
          - tailscale_pin_node_id_sha256 == ''
        quiet: true
EOF
  stage_tree
  mv "$GATE_TMP/desired.yml" "$GATE_TMP/tree/gate-desired.yml"
  tree_ansible -i 's1,w1,' -c local -e ansible_become=false gate-desired.yml >"$GATE_TMP/desired.txt" 2>&1 || {
    tail -n 15 "$GATE_TMP/desired.txt"
    return 1
  }
}

check_stage_tags() {
  local mine others
  mine=$(tree_ansible -i 'w1,' w1-playbook.yml --tags tailscale --list-tasks 2>&1 | sed 's/\t.*//')
  grep -qE '^ *tailscale : Observe the Tailscale state' <<<"$mine" || grep -qE '^ *tailscale : Run the read-only observer' <<<"$mine" || { echo "no tailscale task under --tags tailscale"; return 1; }
  if grep -qE '^ *(agent_host|host_agent) : ' <<<"$mine"; then echo "an agent_host or host_agent task runs under --tags tailscale"; return 1; fi
  others=$(tree_ansible -i 'w1,' w1-playbook.yml --tags agent_host --list-tasks 2>&1 | sed 's/\t.*//')
  if grep -qE '^ *tailscale : ' <<<"$others"; then echo "a tailscale task runs under --tags agent_host"; return 1; fi
  mine=$(tree_ansible -i 's1,' playbook.yml --tags tailscale --list-tasks 2>&1 | sed 's/\t.*//' | grep -E '^ *[a-z_]+ : ' | grep -vE '^ *tailscale : ' || true)
  [ -z "$mine" ] || { echo "another role runs under --tags tailscale on s1:"; echo "$mine"; return 1; }
  "$PY" -I - <<'EOF'
import re
order = [m.group(1) for m in re.finditer(r"role: (\w+)", open("playbook.yml").read())]
assert order.index("tailscale") == order.index("base") + 1, order
EOF
}

check_forbidden() {
  local bad=0 out
  out=$(grep -rInE 'tailscale +(logout|down)\b|--force-reauth|--reset\b|tailscale +login|--accept-risk|node-key|nodekey|tailscale +debug +(restore|set)' "$ROLE" || true)
  [ -z "$out" ] || { echo "a destructive Tailscale command:"; echo "$out"; bad=1; }
  "$PY" -I - <<'EOF2' || bad=1
import glob
import yaml


def walk(items):
    for task in items or []:
        if isinstance(task, dict):
            yield task
            for key in ("block", "rescue", "always"):
                yield from walk(task.get(key))


bad = 0
for path in sorted(glob.glob("roles/tailscale/tasks/*.yml")):
    for task in walk(yaml.safe_load(open(path))):
        for key, value in task.items():
            if key in ("service", "systemd", "systemd_service", "apt", "package") and isinstance(value, dict):
                name = str(value.get("name", ""))
                state = value.get("state")
                if "tailscale" in name and state not in ("started", "present"):
                    print(f"{path}: {key} {name} state {state}")
                    bad = 1
raise SystemExit(bad)
EOF2
  out=$(grep -rnE 'systemctl +(restart|stop|disable|mask)[^|]*tailscaled' "$ROLE" || true)
  [ -z "$out" ] || { echo "the role restarts or stops the daemon:"; echo "$out"; bad=1; }
  out=$(grep -rnE 'state: *latest|upgrade:|dist-upgrade' "$ROLE/tasks" || true)
  [ -z "$out" ] || { echo "the role upgrades the package:"; echo "$out"; bad=1; }
  out=$(grep -rnE '^\s*(argv|command|shell):.*tailscale (up|login)|tailscale, *up|\[.tailscale., *.up.' "$ROLE/tasks" | grep -v "$ROLE/tasks/enroll.yml" || true)
  [ -z "$out" ] || { echo "tailscale up outside enroll.yml:"; echo "$out"; bad=1; }
  out=$(grep -rnE "'tailscale', *'up'|\[tailscale, *up|tailscale up" "$ROLE/tasks" | grep -v "$ROLE/tasks/enroll.yml" || true)
  [ -z "$out" ] || { echo "tailscale up outside enroll.yml:"; echo "$out"; bad=1; }
  out=$(grep -rnE 'tailscale, *set|tailscale set' "$ROLE/tasks" "$ROLE/files" | grep -vE "$ROLE/tasks/configure.yml|$ROLE/files/tailscale-prefs-rollback.sh" || true)
  [ -z "$out" ] || { echo "tailscale set outside configure.yml and the rollback script:"; echo "$out"; bad=1; }
  out=$(grep -rnE 'tskey-|ts\.net|api\.tailscale\.com|oauth|OAUTH' "$ROLE" playbook.yml w1-playbook.yml || true)
  [ -z "$out" ] || { echo "a key, tailnet name or API client inside the role or routine playbooks:"; echo "$out"; bad=1; }
  out=$(grep -rnE '^\s*(handlers:|notify:|flush_handlers|force_handlers|reset_connection)' "$ROLE" || true)
  [ -z "$out" ] || { echo "handler machinery in the role:"; echo "$out"; bad=1; }
  out=$(grep -rn 'ansible\.builtin\.' "$ROLE" || true)
  [ -z "$out" ] || { echo "FQCN module name in the role:"; echo "$out"; bad=1; }
  out=$(grep -rnE '^\s*(#|\{#)' "$ROLE" | grep -vE ':1:#!' || true)
  [ -z "$out" ] || { echo "comment line in the role:"; echo "$out"; bad=1; }
  return "$bad"
}

check_secret_handling() {
  "$PY" -I - <<'EOF'
import yaml

tasks = yaml.safe_load(open("roles/tailscale/tasks/enroll.yml"))
bad = []
found = False
for task in tasks:
    command = task.get("command")
    if not isinstance(command, dict) or "stdin" not in command:
        continue
    found = True
    argv = str((task.get("vars") or {}).get("tailscale_enroll_argv", command.get("argv")))
    if task.get("no_log") is not True:
        bad.append("the enrollment command is not no_log")
    if "--auth-key=file:/dev/stdin" not in argv:
        bad.append("the key is not read from stdin")
    if "tailscale_enroll_auth_key" in argv or "tskey" in argv:
        bad.append("the key is in argv")
    if command["stdin"] != "{{ tailscale_enroll_auth_key }}":
        bad.append("stdin is not the key variable")
if not found:
    bad.append("no enrollment command found")
for task in tasks:
    if "tailscale_enroll_auth_key" in str(task) and task.get("no_log") is not True and "command" in task:
        bad.append("a task carrying the key is not no_log")
playbook = open("tailscale-enroll-playbook.yml").read()
if playbook.count("no_log: true") < 2:
    bad.append("the enrollment playbook does not hide every secret-bearing task")
for line in bad:
    print(line)
raise SystemExit(1 if bad else 0)
EOF
}

check_routine_cannot_enroll() {
  local out
  out=$(grep -rnE 'tailscale_enroll|tailscale_install|tailscale_mode' playbook.yml w1-playbook.yml host_vars group_vars Jenkinsfile infra/jenkins roles/jenkins roles/panel 2>/dev/null || true)
  [ -z "$out" ] || { echo "a routine path sets an enrollment, install or mode switch:"; echo "$out"; return 1; }
  out=$(grep -rnP 'mint_key|tailscale-enroll-playbook|infra/tailnet(?!/(hosts|access)\.yml)' Jenkinsfile infra/jenkins roles/jenkins 2>/dev/null || true)
  [ -z "$out" ] || { echo "CI references enrollment or the tailnet tooling (only the desired-state files hosts.yml and access.yml may be named):"; echo "$out"; return 1; }
}

check_playbook_references() {
  local f path bad=0
  for f in "${PLAYBOOKS[@]}" "${W1_TESTS[@]}"; do
    while IFS= read -r path; do
      [ -e "$path" ] || { echo "$f references $path, which does not exist"; bad=1; }
    done < <(grep -oE '\{\{ *playbook_dir *\}\}/[A-Za-z0-9_./-]+' "$f" | sed -E 's#^\{\{ *playbook_dir *\}\}/##' | sort -u)
  done
  return "$bad"
}

check_enroll_controller_play() {
  local key=$GATE_TMP/key out
  stage_tree
  (umask 077 && printf 'synthetic-single-use-key-for-the-gate' >"$key")
  out=$(tree_ansible -i 'w1,localhost,' -c local -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e "tailscale_enroll_key_file=$key" --limit localhost tailscale-enroll-playbook.yml --check 2>&1) || { echo "$out" | tail -n 15; return 1; }
  grep -qF synthetic-single-use-key "$GATE_TMP/tree/tailscale-enroll-playbook.yml" && { echo "key in the playbook"; return 1; }
  ! grep -qF synthetic-single-use-key <<<"$out" || { echo "the key reached the output"; return 1; }
  chmod 644 "$key"
  ! tree_ansible -i 'w1,localhost,' -c local -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e "tailscale_enroll_key_file=$key" --limit localhost tailscale-enroll-playbook.yml --check >/dev/null 2>&1 || { echo "a world-readable key file was accepted"; return 1; }
  ! tree_ansible -i 'w1,localhost,' -c local -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll other'" -e "tailscale_enroll_key_file=$key" --limit localhost tailscale-enroll-playbook.yml --check >/dev/null 2>&1 || { echo "a wrong confirmation was accepted"; return 1; }
}

check_peer_confirmation_order() {
  "$PY" -I - <<'EOF2'
import yaml

tasks = yaml.safe_load(open("roles/tailscale/tasks/configure.yml"))
block = next(t for t in tasks if "block" in t)
names = [t.get("name", "") for t in block["block"]]
probe = next(i for i, n in enumerate(names) if n.startswith("Ask an authorized peer"))
disarm = next(i for i, n in enumerate(names) if n.startswith("Disarm the dead-man rollback"))
arm = next(i for i, n in enumerate(names) if n.startswith("Arm a dead-man"))
apply = next(i for i, n in enumerate(names) if n.startswith("Apply each owned"))
assert arm < apply < probe < disarm, names
task = block["block"][probe]
assert task.get("delegate_to") and task["command"]["argv"][0] == "python3", task
assert any(t.get("name", "").startswith("Refuse a lockout-prone change") for t in tasks), "no up-front refusal"
EOF2
}

check_hygiene() {
  local base added hits=0 ipv4 email
  base=$(git merge-base HEAD origin/main 2>/dev/null || git rev-list --max-parents=0 HEAD | tail -n 1)
  ipv4='(?<![0-9.])(?!(?:127\.0\.0\.[0-9]{1,3}|0\.0\.0\.0|192\.0\.2\.[0-9]{1,3}|198\.51\.100\.[0-9]{1,3}|203\.0\.113\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.0\.0|100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3})(?![0-9.]))(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])'
  email='[A-Za-z0-9._+-]+@(?!(?:openssh\.com|libssh\.org|example\.(?:com|org|net))(?![A-Za-z0-9.-]))[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
  added=$(git diff -U0 "$base" -- . ':!tests/tailnet-gate.sh' | grep '^+' | grep -v '^+++' || true)
  grep -nP "$ipv4" <<<"$added" | grep -vE '1\.[0-9]+\.[0-9]+(\.[0-9]+)?-|[0-9]\.[0-9]+\.[0-9]+\.[0-9]+(/|-)[0-9a-f]{7}' && hits=1 || true
  grep -nP "$email" <<<"$added" && hits=1 || true
  grep -nE 'tskey-[a-z]+-|[a-z0-9-]+\.ts\.net|\.beta\.tailscale\.net' <<<"$added" | grep -vE 'example\.ts\.net|tail-synthetic' && hits=1 || true
  [ "$hits" -eq 0 ] || { echo "identifier hygiene hits in added lines"; return 1; }
  if git ls-files | grep -E '\.(tfstate|tfvars)$|private\.|\.private\.' | grep -vE '\.example$' | grep -vE '^infra/terraform/terraform\.tfvars$'; then
    echo "a state or private input file is tracked"
    return 1
  fi
}

check_helpers() {
  local f
  while IFS= read -r f; do bash -n "$f" || return 1; done < <(ls tests/tailnet-*.sh tests/tailscale-*.sh tests/w1-tailscale-*.sh 2>/dev/null)
  "$PY" -I -c 'import sys
for p in sys.argv[1:]:
    compile(open(p).read(), p, "exec")' tests/tailnet-*.py "$ROLE/files/tailnet_observe.py" infra/jenkins/panel_tailnet_edit.py
  bash -n "$ROLE/files/tailscale-prefs-rollback.sh"
  sh -n "$ROLE/files/tailscale-prefs-rollback.sh"
}

check_panel_python_tests() {
  local out skipped
  command -v bun >/dev/null || { echo "bun is not installed: the panel-deploy image skips these tests, so they run nowhere else"; return 1; }
  [ -d panel/node_modules ] || { echo "panel/node_modules is missing: run bun install --frozen-lockfile in panel/"; return 1; }
  out=$(cd panel && bun test tests/tailnet-edit-parity.test.ts tests/panel-tailnet-job.test.ts 2>&1) || { tail -n 25 <<<"$out"; return 1; }
  skipped=$(grep -c '^(skip)' <<<"$out" || true)
  [ "$skipped" -eq 0 ] || { echo "$skipped panel test(s) skipped: they need the interpreter of ansible-playbook or python3 with PyYAML, plus git, bash and dash"; return 1; }
}

run_check "playbooks pass --syntax-check" check_syntax
run_check "ansible-lint reports 0 failures and 0 warnings" check_lint
run_check "classifier, desired-state checker and their negative cases pass" check_unit_tests
run_check "s1 observes only and w1 stays off until enabled" check_s1_observe_only
run_check "the tailscale tag selects the role and the stage order holds" check_stage_tags
run_check "no destructive command, restart, upgrade or comment in the role" check_forbidden
run_check "the enrollment key only travels on stdin under no_log" check_secret_handling
run_check "no routine path can enroll, install, or switch mode, and CI does not know the tooling" check_routine_cannot_enroll
run_check "every file the playbooks point at exists" check_playbook_references
run_check "the enrollment controller play reads a private key file and nothing else" check_enroll_controller_play
run_check "the dead-man timer is disarmed only after the peer check" check_peer_confirmation_order
run_check "public-repo hygiene of the added lines" check_hygiene
run_check "helper scripts parse" check_helpers
run_check "the panel tests the panel-deploy image skips for want of Python run here, and none is skipped" check_panel_python_tests
[ ! -f tests/tailnet-enroll-gate.sh ] || run_check "enrollment and replacement tooling gate" bash tests/tailnet-enroll-gate.sh
[ ! -f tests/tailnet-report-gate.sh ] || run_check "tailnet monitoring: reporter, record wrapper, peer-check, alert rules and templates" bash tests/tailnet-report-gate.sh

echo
echo "tailnet gate: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
