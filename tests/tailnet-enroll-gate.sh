#!/usr/bin/env bash
# Offline pre-merge bar for infra/tailnet/enroll (key minting and host replacement): unit tests against fake APIs
# and fake hosts, syntax and lint of its playbooks, standard-library-only tools, secret handling and isolation from
# every routine path. It needs no docker, no network and no credential. The Headscale rehearsal
# (tests/tailnet-replace-lab.sh) is the by-hand companion. tests/tailnet-gate.sh runs this when it exists.
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
cd "$(dirname "$SELF")/.."
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3
GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export ANSIBLE_NOCOWS=1 NO_COLOR=1 PYTHONWARNINGS=ignore
ENROLL=infra/tailnet/enroll
TOOLS=("$ENROLL/tailnet_api.py" "$ENROLL/mint_key.py" "$ENROLL/replace.py" "$ENROLL/replace_drivers.py" "$ENROLL/replace_hosts.py" "$ENROLL/replace_state.py")
PLAYBOOKS=(tailscale-enroll-playbook.yml "$ENROLL/promote-playbook.yml")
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

check_unit_tests() {
  local out
  out=$("$PY" -I tests/tailnet-enroll-api-test.py 2>&1) || { tail -n 25 <<<"$out"; return 1; }
  tail -n 1 <<<"$out" | grep -q '^OK' || { tail -n 25 <<<"$out"; return 1; }
  echo "api and mint_key: $(grep -E '^Ran ' <<<"$out")"
  out=$("$PY" -I tests/tailnet-enroll-replace-test.py 2>&1) || { tail -n 25 <<<"$out"; return 1; }
  tail -n 1 <<<"$out" | grep -q '^OK' || { tail -n 25 <<<"$out"; return 1; }
  echo "replace: $(grep -E '^Ran ' <<<"$out")"
}

check_compile() {
  "$PY" -I - "${TOOLS[@]}" tests/tailnet-enroll-*.py <<'EOF'
import sys

for path in sys.argv[1:]:
    compile(open(path).read(), path, "exec")
EOF
  bash -n tests/tailnet-enroll-gate.sh && bash -n tests/tailnet-replace-lab.sh
}

check_stdlib_only() {
  "$PY" -I - "${TOOLS[@]}" <<'EOF'
import ast
import sys

local = {"tailnet_api", "replace_drivers", "replace_hosts", "replace_state", "replace", "mint_key"}
bad = []
for path in sys.argv[1:]:
    for node in ast.walk(ast.parse(open(path).read())):
        names = []
        if isinstance(node, ast.Import):
            names = [alias.name.split(".")[0] for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names = [node.module.split(".")[0]]
        for name in names:
            if name not in sys.stdlib_module_names and name not in local:
                bad.append("%s imports %s, which is not in the standard library" % (path, name))
print("\n".join(bad))
raise SystemExit(1 if bad else 0)
EOF
}

check_executable() {
  local f
  for f in "$ENROLL/mint_key.py" "$ENROLL/replace.py"; do
    [ -x "$f" ] || { echo "$f is not executable"; return 1; }
    [ "$(head -n 1 "$f")" = '#!/usr/bin/env python3' ] || { echo "$f has no env python3 shebang"; return 1; }
  done
}

stage_tree() {
  local t=$GATE_TMP/tree d
  [ ! -d "$t" ] || return 0
  mkdir -p "$t"
  cp ansible.cfg inventory.yml tailscale-enroll-playbook.yml "$t/"
  for d in roles group_vars host_vars infra; do ln -s "$PWD/$d" "$t/$d"; done
  printf -- '---\nvault_main_vps_ip: gate\nvault_w1_ip: gate\nvault_jenkins_vps_ip: gate\n' >"$t/vault.yml"
  echo unused >"$GATE_TMP/vault-pass"
}

tree_ansible() {
  stage_tree
  (cd "$GATE_TMP/tree" && ANSIBLE_VAULT_PASSWORD_FILE=$GATE_TMP/vault-pass ansible-playbook "$@")
}

check_syntax() {
  tree_ansible -i 'w1,' -e tailscale_enroll_hosts=w1 -e tailscale_enroll_key_tag=tag:agent --syntax-check tailscale-enroll-playbook.yml &&
    tree_ansible -i 'w1,' -e tailscale_enroll_hosts=w1 -e tailscale_enroll_key_file=/dev/null --syntax-check tailscale-enroll-playbook.yml &&
    tree_ansible -i 'w1,' -e tailscale_promote_host=w1 -e "tailscale_vault_file=$GATE_TMP/tree/vault.yml" --syntax-check infra/tailnet/enroll/promote-playbook.yml
}

check_lint() {
  local out
  out=$(ansible-lint "${PLAYBOOKS[@]}" 2>&1 | sed 's/\x1b\[[0-9;]*[A-Za-z]//g') || true
  grep -qF 'Passed: 0 failure(s), 0 warning(s)' <<<"$out" || { tail -n 25 <<<"$out"; return 1; }
}

check_enroll_playbook_minting() {
  "$PY" -I - <<'EOF'
import yaml

play = yaml.safe_load(open("tailscale-enroll-playbook.yml"))[0]
tasks = play["tasks"]
bad = []
mint = [t for t in tasks if "command" in t and "mint_key.py" in str(t["command"])]
if len(mint) != 1:
    bad.append("the first play must have exactly one task that runs mint_key.py")
else:
    task = mint[0]
    for key in ("no_log", "check_mode"):
        if key not in task:
            bad.append("the minting task has no %s" % key)
    if task.get("no_log") is not True or task.get("check_mode") is not False:
        bad.append("the minting task must be no_log: true and check_mode: false")
    if "ansible_check_mode" not in str(task.get("when")):
        bad.append("the minting task is not skipped in check mode")
    argv = [str(item) for item in task["command"]["argv"]]
    if "--tag" not in argv or "--expiry-seconds" not in argv:
        bad.append("the minting task does not pass --tag and --expiry-seconds")
    if any("secret" in item.lower() or "tskey" in item for item in argv):
        bad.append("the minting task carries a secret in argv")
vars_ = play.get("vars") or {}
if vars_.get("tailscale_enroll_key_ttl") != 600:
    bad.append("tailscale_enroll_key_ttl must default to 600")
if "tailscale_enroll_key_tag" in vars_:
    bad.append("tailscale_enroll_key_tag must have no default")
if vars_.get("tailscale_enroll_key_file") != "":
    bad.append("tailscale_enroll_key_file must default to empty so the file path stays optional")
text = open("tailscale-enroll-playbook.yml").read()
if "<= 3600" not in text:
    bad.append("the lifetime is not bounded to 3600 seconds in the playbook")
if text.count("no_log: true") < 3:
    bad.append("the key-carrying tasks are not all no_log")
print("\n".join(bad))
raise SystemExit(1 if bad else 0)
EOF
}

check_secret_handling() {
  local bad=0 out
  out=$(grep -nE 'print\(.*(secret|token|key)|write\(.*(secret|token)|--client-secret|client_secret *=' "${TOOLS[@]}" | grep -vE 'tailnet_api.py:.*"client_secret": self._secret|key_file|made\["key"\]|mint_key.py:.*out.write\(made' || true)
  [ -z "$out" ] || { echo "a secret may reach output or argv:"; echo "$out"; bad=1; }
  out=$(grep -nE 'environ\[|getenv' "${TOOLS[@]}" | grep -vE 'XDG_STATE_HOME|XDG_RUNTIME_DIR|TAILNET_|os.environ.get|os.environ if env is None' || true)
  [ -z "$out" ] || { echo "an unexpected environment read:"; echo "$out"; bad=1; }
  out=$(grep -nE '(subprocess|os)\.(system|popen)|shell=True|\beval\(|\bexec\(' "${TOOLS[@]}" || true)
  [ -z "$out" ] || { echo "a shell-out that is not an argv list:"; echo "$out"; bad=1; }
  out=$(grep -nE 'tailscale +(logout|up|down|set)\b|--force-reauth|node-key|nodekey' "${TOOLS[@]}" "${PLAYBOOKS[1]}" || true)
  [ -z "$out" ] || { echo "a destructive or host-changing Tailscale command in the tools:"; echo "$out"; bad=1; }
  [ "$(grep -c 'ctx.driver.delete(' "$ENROLL/replace.py")" = 1 ] || { echo "delete must be called from exactly one place (abort, on the unmodified candidate)"; bad=1; }
  grep -q 'abort' <<<"$(grep -B12 'ctx.driver.delete(' "$ENROLL/replace.py")" || { echo "delete is not inside abort"; bad=1; }
  return "$bad"
}

check_isolation() {
  local out
  out=$(grep -rnE 'infra/tailnet/enroll|mint_key|replace\.py|tailnet_api|promote-playbook|tailscale-enroll-playbook' Jenkinsfile infra/jenkins infra/terraform panel playbook.yml w1-playbook.yml w1-reboot-playbook.yml jenkins-playbook.yml jenkins-config-playbook.yml host_vars group_vars roles/jenkins roles/panel roles/agent_host roles/host_agent roles/base 2>/dev/null || true)
  [ -z "$out" ] || { echo "a CI, panel or routine path references the enrollment tooling:"; echo "$out"; return 1; }
  out=$(grep -rnE 'infra/tailnet/enroll|mint_key|replace\.py|tailnet_api|TAILNET_ENROLL' roles | grep -vE '^roles/tailscale/' || true)
  [ -z "$out" ] || { echo "a role other than tailscale references the enrollment tooling:"; echo "$out"; return 1; }
  out=$(grep -rnE 'TAILNET_ENROLL|tailnet_api|infra/tailnet/enroll/(mint_key|replace)' roles/tailscale/tasks roles/tailscale/defaults roles/tailscale/files || true)
  [ -z "$out" ] || { echo "the role runs or reads the enrollment tooling:"; echo "$out"; return 1; }
  out=$(grep -rnE 'ci_markers|operator_refusal' "$ENROLL/mint_key.py" "$ENROLL/replace.py" | wc -l)
  [ "$out" -ge 2 ] || { echo "the entry points do not call the CI and terminal guard"; return 1; }
  grep -q 'CI_VARS = ("CI", "JENKINS_URL", "BUILD_ID", "GITHUB_ACTIONS")' "$ENROLL/tailnet_api.py" || { echo "the CI markers changed"; return 1; }
}

check_readme() {
  local f=$ENROLL/README.md term
  for term in "For the runbook" "auth_keys" "devices:core:read" "devices:core" "tag:candidate" "tag:retired" "TAILNET_ENROLL_CLIENT_SECRET_FILE" "What the lab proves" "recover" "abort" "lost" "90 days" "TAILNET_PRIVATE_INVENTORY" "tailnet_peer_probe" "--peer-probe-host"; do
    grep -qF -- "$term" "$f" || { echo "README.md does not mention: $term"; return 1; }
  done
  if grep -nE 'policy_file' "$f" | grep -viE 'never|not|no |without|separate'; then
    echo "README.md lists policy_file outside a prohibition"
    return 1
  fi
}

check_no_private_values() {
  local out
  out=$(grep -rnE '[A-Za-z0-9-]+\.ts\.net|@gmail|@[a-z0-9-]+\.(com|org|net|io)\b' "$ENROLL" tests/tailnet-enroll-*.py tests/tailnet-replace-lab.sh tests/files/tailnet-replace-lab | grep -vE 'example\.ts\.net|tail-synthetic' || true)
  [ -z "$out" ] || { echo "a tailnet name or an account in the enrollment files:"; echo "$out"; return 1; }
}

run_check "api client, mint_key and replace unit tests pass" check_unit_tests
run_check "tools, tests and scripts compile and parse" check_compile
run_check "the tools use the standard library only" check_stdlib_only
run_check "mint_key.py and replace.py are executable scripts" check_executable
run_check "the enrollment and promote playbooks pass --syntax-check" check_syntax
run_check "ansible-lint reports 0 failures and 0 warnings on both playbooks" check_lint
run_check "the enrollment playbook mints through mint_key.py under no_log, bounded and optional" check_enroll_playbook_minting
run_check "secrets stay out of argv and output, nothing logs out, delete lives only in abort" check_secret_handling
run_check "no CI, panel, routine playbook or other role knows the tooling" check_isolation
run_check "the README carries the scopes, the procedure and the runbook text" check_readme
run_check "no tailnet name or account in the enrollment files" check_no_private_values

echo
echo "tailnet enroll gate: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]
