#!/usr/bin/env bash
# Offline pre-merge bar for the tailnet reporting stage: unit tests, rendering of every template against
# synthetic variables, the alert rules (promtool check and unit tests, when docker is present), syntax,
# lint, read-only and label hygiene of the scripts, and public-repo hygiene. It needs no network. The
# Headscale lab (tests/tailnet-report-lab.sh) is the by-hand companion.
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
cd "$(dirname "$SELF")/.."
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3
GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export ANSIBLE_NOCOWS=1 NO_COLOR=1 PYTHONWARNINGS=ignore
ROLE=roles/tailscale
PLAYBOOKS=(playbook.yml w1-playbook.yml)
PT_IMAGE=$(sed -nE 's/^prometheus_image: "(.*)"/\1/p' group_vars/all.yml)
NE_IMAGE=${TAILNET_GATE_NODE_EXPORTER_IMAGE:-prom/node-exporter:v1.9.0}
FAILS=0
SKIPS=0
HAVE_DOCKER=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then HAVE_DOCKER=1; fi

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS + 1)); }
skip() { echo "SKIP $1"; SKIPS=$((SKIPS + 1)); }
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
run_docker_check() {
  local label=$1
  if [ "$HAVE_DOCKER" -eq 1 ]; then run_check "$@"; else skip "$label (no docker)"; fi
}

stage_tree() {
  local t=$GATE_TMP/tree d
  [ ! -d "$t" ] || return 0
  mkdir -p "$t"
  cp ansible.cfg inventory.yml app-switches.yml "${PLAYBOOKS[@]}" "$t/"
  for d in roles group_vars host_vars infra; do ln -s "$PWD/$d" "$t/$d"; done
  printf -- '---\nvault_main_vps_ip: gate\nvault_w1_ip: gate\nvault_jenkins_vps_ip: gate\n' >"$t/vault.yml"
}

tree_ansible() {
  stage_tree
  (cd "$GATE_TMP/tree" && ANSIBLE_VAULT_PASSWORD_FILE=$GATE_TMP/vault-pass ansible-playbook "$@")
}
echo unused >"$GATE_TMP/vault-pass"

check_unit_tests() {
  "$PY" -I tests/tailnet-report-test.py &&
    "$PY" -I tests/tailnet-report-peer-check-test.py
}

check_goldens_are_current() {
  cp -r tests/fixtures/tailnet/report "$GATE_TMP/golden-before"
  TAILNET_REPORT_UPDATE=1 "$PY" -I tests/tailnet-report-test.py >/dev/null 2>&1 || true
  if ! diff -r "$GATE_TMP/golden-before" tests/fixtures/tailnet/report >/dev/null; then
    rm -rf tests/fixtures/tailnet/report
    cp -r "$GATE_TMP/golden-before" tests/fixtures/tailnet/report
    echo "golden files differ from what the reporter renders"
    return 1
  fi
}

check_syntax() {
  tree_ansible -i 's1,' --syntax-check playbook.yml &&
    tree_ansible -i 'w1,' --syntax-check w1-playbook.yml
}

check_lint() {
  local out
  out=$(ansible-lint w1-playbook.yml "$ROLE" 2>&1 | sed 's/\x1b\[[0-9;]*[A-Za-z]//g') || true
  grep -qF 'Passed: 0 failure(s), 0 warning(s)' <<<"$out" || { tail -n 25 <<<"$out"; return 1; }
}

check_opt_in() {
  cat >"$GATE_TMP/tree-optin.yml" <<'EOF'
---
- name: Resolve the reporting variables a host gets
  hosts: s1,w1
  gather_facts: false
  vars_files:
    - vault.yml
  tasks:
    - name: Load the role defaults as the role does
      include_role:
        name: tailscale
        tasks_from: desired
        public: true
    - name: Assert only s1 opts in, with the documented defaults
      assert:
        that:
          - tailscale_reporting_enabled | bool == (inventory_hostname == 's1')
          - tailscale_reporting_record_enabled | bool == (inventory_hostname == 's1')
          - tailscale_reporting_interval | int == 300
          - tailscale_reporting_staleness | int == 900
          - tailscale_textfile_dir == '/var/lib/node_exporter/textfile'
          - tailscale_enabled | bool == (inventory_hostname == 's1')
          - tailscale_mode == 'observe'
          - tailscale_pin_node_id_sha256 == ''
        quiet: true
- name: A host outside the tailnet files stays out
  hosts: jenkins
  gather_facts: false
  vars_files:
    - vault.yml
  tasks:
    - name: Assert nothing about reporting reaches it
      assert:
        that:
          - tailscale_enabled is not defined
          - tailscale_reporting_enabled is not defined
        quiet: true
EOF
  stage_tree
  mv "$GATE_TMP/tree-optin.yml" "$GATE_TMP/tree/gate-optin.yml"
  tree_ansible -i 's1,w1,jenkins,' -c local -e ansible_become=false gate-optin.yml >"$GATE_TMP/optin.txt" 2>&1 || {
    tail -n 15 "$GATE_TMP/optin.txt"
    return 1
  }
}

check_render() {
  cat >"$GATE_TMP/hosts.yml" <<'EOF'
---
schema_version: 1
tailnet:
  magic_dns: true
hosts:
  s1:
    kind: managed
    role: production
    name: s1
    tags: [tag:server]
    apply: observe
    prefs:
      ssh:
        mode: tailscale
      accept_dns: true
    key:
      expiry: enabled
      warn_days: 21
      critical_days: 5
  w1:
    kind: managed
    role: agent
    name: w1
    tags: [tag:agent]
    apply: observe
    prefs:
      ssh:
        mode: openssh
    key:
      expiry: enabled
      warn_days: 30
      critical_days: 7
checks:
  - {id: s1-sees-w1, type: identity, source: s1, target: w1, schedule: timer, max_age: 900}
  - {id: s1-reaches-w1, type: reachability, source: s1, target: w1, schedule: timer, max_age: 600}
  - {id: s1-key, type: key_expiry, source: s1, schedule: timer, max_age: 900}
  - {id: w1-reaches-s1, type: reachability, source: w1, target: s1, schedule: timer, max_age: 900}
  - {id: s1-ssh-timer, type: ssh, source: s1, target: w1, user: ubuntu, schedule: timer, max_age: 900}
  - {id: operator-ssh-w1, type: ssh, source: operator, target: w1, user: ubuntu, schedule: manual, max_age: 86400}
  - {id: operator-sees-w1, type: identity, source: operator, target: w1, schedule: manual, max_age: 43200}
EOF
  cat >"$GATE_TMP/render.yml" <<'EOF'
---
- name: Render every reporting template
  hosts: all
  gather_facts: false
  vars_files:
    - vault.yml
  tasks:
    - name: Load the role as the reporting stage does
      include_role:
        name: tailscale
        tasks_from: desired
        public: true
    - name: Render the templates
      template:
        src: "{{ playbook_dir }}/roles/tailscale/templates/{{ item.src }}"
        dest: "{{ render_out }}/{{ inventory_hostname }}.{{ item.dest }}"
        mode: "0644"
      loop:
        - {src: desired.json.j2, dest: desired.json}
        - {src: check-ids.j2, dest: check-ids}
        - {src: tailnet-report.service.j2, dest: service}
        - {src: tailnet-report.timer.j2, dest: timer}
        - {src: tailnet-check-record.sudoers.j2, dest: sudoers}
EOF
  stage_tree
  mkdir -p "$GATE_TMP/rendered"
  mv "$GATE_TMP/render.yml" "$GATE_TMP/tree/gate-render.yml"
  local s1_sha w1_sha tn_sha
  s1_sha=$(printf s1id | sha256sum | cut -d' ' -f1)
  w1_sha=$(printf w1id | sha256sum | cut -d' ' -f1)
  tn_sha=$(printf tailnet | sha256sum | cut -d' ' -f1)
  tree_ansible -i 's1,w1,' -c local -e ansible_become=false -e tailscale_hosts_file="$GATE_TMP/hosts.yml" -e render_out="$GATE_TMP/rendered" \
    -e tailscale_reporting_record_user=ubuntu -e tailscale_reporting_interval=120 \
    -e vault_tailscale_s1_node_id_sha256="$s1_sha" -e vault_tailscale_w1_node_id_sha256="$w1_sha" -e vault_tailscale_tailnet_sha256="$tn_sha" \
    gate-render.yml >"$GATE_TMP/render.txt" 2>&1 || {
    tail -n 20 "$GATE_TMP/render.txt"
    return 1
  }
  "$PY" -I - "$GATE_TMP/rendered" "$s1_sha" "$w1_sha" "$tn_sha" <<'EOF'
import json
import pathlib
import sys

out = pathlib.Path(sys.argv[1])
s1_sha, w1_sha, tn_sha = sys.argv[2:5]
bad = []


def need(condition, message):
    if not condition:
        bad.append(message)


for host in ("s1", "w1"):
    raw = (out / (host + ".desired.json")).read_text()
    doc = json.loads(raw)
    for secret in (s1_sha, w1_sha, tn_sha):
        need(secret not in raw and secret[:16] not in raw, host + ": a full hash is in desired.json")
    need(doc["pins"]["hosts"] == {"s1": s1_sha[:8], "w1": w1_sha[:8]}, host + ": pins are not the 8-hex fingerprints")
    need(doc["pins"]["tailnet"] == tn_sha[:8], host + ": tailnet pin is not a fingerprint")
    need(doc["host"] == host and doc["names"] == {"s1": "s1", "w1": "w1"}, host + ": host or names")
    need(doc["desired"]["name"] == host, host + ": the desired entry is not this host's")
    need(doc["schema"] == 1 and doc["staleness_seconds"] == 900, host + ": schema or staleness")
    need(json.dumps(doc, sort_keys=True).count("tskey") == 0, host + ": a key")
    ids = sorted(check["id"] for check in doc["checks"])
    need(ids == (["s1-key", "s1-reaches-w1", "s1-sees-w1"] if host == "s1" else ["w1-reaches-s1"]), host + ": timer checks are " + str(ids))
    need(raw.endswith("\n"), host + ": no trailing newline")
    allow = (out / (host + ".check-ids")).read_text().splitlines()
    need(allow == ["operator-sees-w1 identity w1 43200", "operator-ssh-w1 ssh w1 86400"], host + ": allowlist is " + str(allow))
    timer = (out / (host + ".timer")).read_text()
    for line in ("OnUnitActiveSec=120s", "Persistent=false", "RandomizedDelaySec=10s", "OnBootSec=60s", "WantedBy=timers.target"):
        need(line in timer.splitlines(), host + ": timer lacks " + line)
    service = (out / (host + ".service")).read_text()
    need("ExecStart=/usr/bin/python3 -I /usr/local/lib/tailnet/tailnet_report.py --desired /etc/tailnet/desired.json --textfile-dir /var/lib/node_exporter/textfile" in service.splitlines(), host + ": ExecStart")
    need("Type=oneshot" in service and "ReadWritePaths=/var/lib/node_exporter/textfile" in service and "NoNewPrivileges=true" in service, host + ": service hardening")
    sudoers = (out / (host + ".sudoers")).read_text()
    need(sudoers == 'ubuntu ALL=(root) NOPASSWD: /usr/local/sbin/tailnet-check-record ""\n', host + ": sudoers is " + repr(sudoers))
    need(len([line for line in sudoers.splitlines() if line.strip()]) == 1, host + ": sudoers has more than one rule")
s1 = json.loads((out / "s1.desired.json").read_text())
need(s1["desired"]["key"]["warn_days"] == 21 and s1["desired"]["key"]["critical_days"] == 5, "per-host key policy is not carried")
for line in bad:
    print(line)
raise SystemExit(1 if bad else 0)
EOF
}

check_rules() {
  local variant
  for variant in true false; do
    mkdir -p "$GATE_TMP/rules-$variant"
    ANSIBLE_VAULT_PASSWORD_FILE=$GATE_TMP/vault-pass ansible localhost -i localhost, -c local -m template \
      -a "src=$PWD/roles/monitoring/templates/prometheus-rules.yml.j2 dest=$GATE_TMP/rules-$variant/alerts.yml mode=0644" \
      -e @app-switches.yml -e llm_inference_enabled=$variant -e ansible_become=false -e ansible_python_interpreter="$PY" >/dev/null 2>&1 || { echo "rendering the rules failed"; return 1; }
    cp tests/fixtures/tailnet/rules-test.yml "$GATE_TMP/rules-$variant/rules-test.yml"
    chmod -R a+rX "$GATE_TMP/rules-$variant"
    docker run --rm -v "$GATE_TMP/rules-$variant:/rules:ro" --entrypoint promtool "$PT_IMAGE" check rules /rules/alerts.yml || return 1
    docker run --rm -v "$GATE_TMP/rules-$variant:/rules:ro" --entrypoint promtool "$PT_IMAGE" test rules /rules/rules-test.yml || return 1
  done
  grep -q 'name: tailnet' "$GATE_TMP/rules-true/alerts.yml" || return 1
  for alert in TailnetKeyExpiring TailnetKeyExpiryCritical TailnetNodeNotHealthy TailnetIdentityMismatch TailnetObservationStale TailnetCheckFailing TailnetCheckStale; do
    grep -q "alert: $alert\$" "$GATE_TMP/rules-true/alerts.yml" || { echo "missing alert $alert"; return 1; }
    grep -q "alertname: $alert\$" tests/fixtures/tailnet/rules-test.yml || { echo "no unit test for $alert"; return 1; }
  done
}

check_exposition() {
  local f port dir=$GATE_TMP/tf name=tnrep-gate-$$
  mkdir -p "$dir"
  for f in tests/fixtures/tailnet/report/*.prom; do
    docker run --rm -i --entrypoint promtool "$PT_IMAGE" check metrics <"$f" >/dev/null || { echo "promtool rejects $f"; return 1; }
  done
  cp tests/fixtures/tailnet/report/healthy.prom "$dir/tailnet.prom"
  printf 'operator-ssh-w1 ssh w1 86400\n' >"$GATE_TMP/check-ids"
  "$PY" -I - "$GATE_TMP/check-ids" "$dir" <<'EOF'
import importlib.util
import pathlib
import sys

root = pathlib.Path("roles/tailscale/files")
sys.path.insert(0, str(root))
spec = importlib.util.spec_from_file_location("rec", root / "tailnet-check-record.py")
rec = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rec)
body = b'{"schema": 1, "kind": "check", "check": "operator-ssh-w1", "type": "ssh", "target": "w1", "ok": true, "reason": "ok", "ran_at": 1800000000}'
rec.record(body, sys.argv[1], sys.argv[2], now=1800000000)
policy = b'{"schema": 1, "kind": "policy_applied", "revision": "41e7e9d", "applied_at": 1800000000, "access_sha256": "' + b"0123456789abcdef" * 4 + b'"}'
rec.record(policy, sys.argv[1], sys.argv[2], now=1800000000)
EOF
  docker run --rm -i --entrypoint promtool "$PT_IMAGE" check metrics <"$dir/tailnet_recorded.prom" >/dev/null || { echo "promtool rejects the recorded file"; return 1; }
  chmod -R a+rX "$dir"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -p 127.0.0.1::9100 -v "$dir:/tf:ro" "$NE_IMAGE" --collector.disable-defaults --collector.textfile --collector.textfile.directory=/tf >/dev/null
  port=$(docker port "$name" 9100/tcp | head -n 1 | sed 's/.*://')
  local ok=1 i
  for i in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:$port/metrics" >"$GATE_TMP/ne.txt" 2>/dev/null; then ok=0; break; fi
    sleep 1
  done
  docker rm -f "$name" >/dev/null 2>&1 || true
  [ "$ok" -eq 0 ] || { echo "node_exporter did not answer"; return 1; }
  grep -qx 'node_textfile_scrape_error 0' "$GATE_TMP/ne.txt" || { echo "the textfile collector reports a scrape error"; return 1; }
  grep -qF 'tailnet_check_ok{check="s1-sees-w1",target="w1",type="identity"} 1' "$GATE_TMP/ne.txt" || { echo "timer series not served"; return 1; }
  grep -qF 'tailnet_check_ok{check="operator-ssh-w1",source="operator",target="w1",type="ssh"} 1' "$GATE_TMP/ne.txt" || { echo "recorded series not served beside them"; return 1; }
  grep -qF 'tailnet_policy_applied_info{access_sha256="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",revision="41e7e9d"} 1' "$GATE_TMP/ne.txt" || { echo "policy_applied info series not served beside them"; return 1; }
  grep -qx 'tailnet_policy_applied_timestamp_seconds 1.8e+09' "$GATE_TMP/ne.txt" || { echo "policy_applied timestamp series not served"; return 1; }
}

check_read_only_code() {
  "$PY" -I - <<'EOF'
import ast
import pathlib

root = pathlib.Path("roles/tailscale/files")
bad = []
ALLOWED_TAILSCALE = {"version", "status", "debug", "ping"}
ALLOWED_LABELS = {"state", "backend", "version", "ssh_mode", "node_id_fp", "pinned", "setting", "desired", "observed", "kind", "action", "check", "target", "type", "reason", "source", "revision", "access_sha256"}
for name in ("tailnet_report.py", "tailnet_prom.py", "tailnet-check-record.py", "tailnet_observe.py"):
    tree = ast.parse((root / name).read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in {"socket", "urllib", "http", "requests", "ftplib", "smtplib", "ssl"}:
                    bad.append("%s imports %s" % (name, alias.name))
        if isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[0] in {"socket", "urllib", "http", "requests", "ssl"}:
            bad.append("%s imports %s" % (name, node.module))
        if isinstance(node, ast.Call):
            func = node.func
            label = ast.unparse(func)
            if label in {"os.system", "os.popen", "eval", "exec", "os.execv", "os.execvp"}:
                bad.append("%s calls %s" % (name, label))
            if label.endswith("labels") and name != "tailnet_observe.py":
                for keyword in node.keywords:
                    if keyword.arg is not None and keyword.arg not in ALLOWED_LABELS:
                        bad.append("%s uses the label %s" % (name, keyword.arg))
            if label == "subprocess.run" and name in ("tailnet_report.py", "tailnet_observe.py"):
                argv = node.args[0] if node.args else None
                if isinstance(argv, ast.List) and len(argv.elts) > 1:
                    second = argv.elts[1]
                    if isinstance(second, ast.Constant) and argv.elts[0].__class__ is ast.Name and argv.elts[0].id == "binary" and second.value not in ALLOWED_TAILSCALE | {"is-active"}:
                        bad.append("%s runs tailscale %s" % (name, second.value))
record = ast.parse((root / "tailnet-check-record.py").read_text())
for node in ast.walk(record):
    if isinstance(node, ast.Import) and any(alias.name == "subprocess" for alias in node.names):
        bad.append("the record wrapper imports subprocess")
text = (root / "tailnet-check-record.py").read_text()
if "PROM_NAME = \"tailnet_recorded.prom\"" not in text:
    bad.append("the record wrapper does not pin its output name")
if text.count("write_atomic(") != 1:
    bad.append("the record wrapper writes in more than one place")
report = (root / "tailnet_report.py").read_text()
for word in ("\"up\"", "\"down\"", "\"set\"", "\"login\"", "\"logout\"", "\"lock\"", "\"serve\"", "\"funnel\"", "\"cert\"", "\"file\"", "\"ssh\""):
    if word in report:
        bad.append("tailnet_report.py mentions the subcommand " + word)
for line in bad:
    print(line)
raise SystemExit(1 if bad else 0)
EOF
}

check_wiring() {
  "$PY" -I - <<'EOF'
import yaml

tasks = yaml.safe_load(open("roles/tailscale/tasks/reporting.yml"))
main = yaml.safe_load(open("roles/tailscale/tasks/main.yml"))
bad = []
imports = [task for task in main if task.get("import_tasks") == "reporting.yml"]
if len(imports) != 1:
    bad.append("main.yml must import reporting.yml exactly once")
else:
    entry = imports[0]
    if entry.get("tags") != ["tailscale_reporting"]:
        bad.append("the import is not tagged tailscale_reporting")
    if "tailscale_reporting_enabled | bool" not in entry.get("when", []):
        bad.append("the import is not gated by tailscale_reporting_enabled")
    if main.index(entry) < next(index for index, task in enumerate(main) if task.get("import_tasks") == "verify.yml"):
        bad.append("reporting.yml runs before verify.yml")
names = [task.get("name", "") for task in tasks]
live = [task for task in tasks if "tailscale_live" in (task.get("tags") or [])]
if len(live) < 3:
    bad.append("the systemd and run-once tasks are not tagged tailscale_live")
for task in live:
    if not any(key in task for key in ("systemd", "wait_for")):
        bad.append("a tailscale_live task is not a systemd or wait task: " + task.get("name", ""))


def walk(items):
    for task in items or []:
        if isinstance(task, dict):
            yield task
            for key in ("block", "rescue", "always"):
                yield from walk(task.get(key))


sudoers = [task for task in walk(tasks) if isinstance(task.get("template"), dict) and "sudoers" in str(task["template"].get("dest", ""))]
if len(sudoers) != 1:
    bad.append("expected exactly one sudoers task")
else:
    spec = sudoers[0]["template"]
    if spec.get("mode") != "0440" or "visudo -cf %s" not in str(spec.get("validate")):
        bad.append("the sudoers drop-in is not 0440 and validated by visudo -cf")
    block = [task for task in tasks if "block" in task and sudoers[0] in task["block"]]
    if not block or "tailscale_reporting_record_enabled" not in str(block[0].get("when")):
        bad.append("the sudoers drop-in is not gated by tailscale_reporting_record_enabled")
for task in walk(tasks):
    if "systemd" in task:
        state = (task["systemd"] or {}).get("state", "")
        if "tailscaled" in str(task["systemd"].get("name", "")):
            bad.append("the reporting stage touches tailscaled")
for line in bad:
    print(line)
raise SystemExit(1 if bad else 0)
EOF
}

check_hygiene() {
  "$PY" -I - <<'EOF'
import ipaddress
import pathlib
import re
import subprocess

files = subprocess.run(["git", "ls-files", "--others", "--cached", "--exclude-standard", "--", "infra/tailnet", "roles/tailscale", "tests"], capture_output=True, text=True, check=True).stdout.split()
mine = [path for path in files if re.search(r"tailnet-report|tailnet_(prom|report)|tailnet-check-record|peer-check|MONITORING\.md|fixtures/tailnet|tailnet-report-lab|templates/(desired|check-ids|tailnet)", path)]
ipv4 = re.compile(r"(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])")
email = re.compile(r"[A-Za-z0-9._+-]+@(?!(?:openssh\.com|libssh\.org)(?![A-Za-z0-9.-]))[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
nets = [ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "127.0.0.0/8", "0.0.0.0/8")]
bad = []
for path in mine:
    text = pathlib.Path(path).read_text(errors="ignore")
    for match in ipv4.findall(text):
        try:
            addr = ipaddress.ip_address(match)
        except ValueError:
            continue
        if not any(addr in net for net in nets) and addr not in ipaddress.ip_network("172.16.0.0/12") and str(addr) != "100.64.0.0":
            if not re.search(r"1\.[0-9]+\.[0-9]+\.[0-9]+", match):
                bad.append("%s: %s" % (path, match))
    if email.search(text):
        bad.append(path + ": an email address")
    if re.search(r"tskey-[a-z]+-|[a-z0-9-]+\.ts\.net|\.beta\.tailscale\.net", text) and "example.ts.net" not in text:
        bad.append(path + ": a tailnet name or key")
print("\n".join(bad))
raise SystemExit(1 if bad else 0)
EOF
}

check_helpers() {
  bash -n tests/tailnet-report-lab.sh &&
    bash -n tests/tailnet-report-gate.sh &&
    "$PY" -I -c 'import sys
for p in sys.argv[1:]:
    compile(open(p).read(), p, "exec")' tests/tailnet-report-test.py tests/tailnet-report-peer-check-test.py infra/tailnet/peer-check.py "$ROLE/files/tailnet_report.py" "$ROLE/files/tailnet_prom.py" "$ROLE/files/tailnet-check-record.py"
}

run_check "reporter, record wrapper, peer-check and their negative cases pass" check_unit_tests
run_check "golden files are what the reporter renders now" check_goldens_are_current
run_check "playbooks pass --syntax-check" check_syntax
run_check "ansible-lint reports 0 failures and 0 warnings" check_lint
run_check "only s1 opts in, and only s1 gets the record wrapper" check_opt_in
run_check "templates render: fingerprints only, per-host checks, allowlist, timer, sudoers" check_render
run_check "the stage is wired: tagged, gated, validated sudoers, systemd tasks tagged tailscale_live" check_wiring
run_check "scripts are read-only toward Tailscale, have no network or exec escape, and use closed label names" check_read_only_code
run_docker_check "alert rules render, pass promtool check and every alert passes its unit tests" check_rules
run_docker_check "the textfile collector and promtool accept the goldens and the recorded file together" check_exposition
run_check "public-repo hygiene of the reporting files" check_hygiene
run_check "helper scripts parse" check_helpers

echo
echo "tailnet report gate: $FAILS failure(s), $SKIPS skipped"
[ "$FAILS" -eq 0 ]
