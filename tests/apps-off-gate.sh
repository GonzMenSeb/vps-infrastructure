#!/usr/bin/env bash
# Offline bar for "an app turned off on purpose is off, not down" (the *_enabled switches in
# app-switches.yml, plus metabase_enabled and llm_inference_enabled in group_vars/all.yml). It renders the Alloy config, the Prometheus rules and the Jenkins casc.yml.j2 for
# every combination that matters and checks that an app that is off has no probe, no scrape, no alert and
# a disabled Jenkins job, that an app that is on has all of them, that each app role routes on its flag
# and that tests/health-check.yml skips an app that is off. promtool and `alloy fmt` run from the
# images pinned in group_vars/all.yml when docker is present. Needs ansible and PyYAML (the ansible
# venv has it); no network beyond the image pulls. By hand, like the other gates.
#   bash tests/apps-off-gate.sh
set -euo pipefail

cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/.."
PY=$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')
[ -x "$PY" ] || PY=python3
GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False PYTHONWARNINGS=ignore
PT_IMAGE=$(sed -nE 's/^prometheus_image: "(.*)"/\1/p' group_vars/all.yml)
ALLOY_IMAGE=$(sed -nE 's/^alloy_image: "(.*)"/\1/p' group_vars/all.yml)
HAVE_DOCKER=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then HAVE_DOCKER=1; fi

"$PY" -I - "$GATE_TMP" "$HAVE_DOCKER" "$PT_IMAGE" "$ALLOY_IMAGE" <<'PYEOF'
import json, os, pathlib, re, subprocess, sys
import yaml

tmp, have_docker, pt_image, alloy_image = pathlib.Path(sys.argv[1]), sys.argv[2] == "1", sys.argv[3], sys.argv[4]
root = pathlib.Path.cwd()
fails = []

def check(label, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails.append(label)
        if detail:
            print("    " + detail.replace("\n", "\n    ")[:900])

ROLES = ["traefik", "dns", "vaultwarden", "monitoring", "zot", "miplata", "metabase", "llm_inference", "categorizer", "decabot", "brujula", "huella", "judicabot", "forgejo", "panel"]
APPS = {
    "miplata": {"instances": ["miplata-web", "miplata-api", "miplata-tls"], "scrapes": ["postgres_exporter", "redis_exporter", "miplata_api"], "alerts": [], "job": "miplata-deploy", "host": "miplata.web.example.test"},
    "categorizer": {"instances": ["categorizer-healthz", "categorizer-tls"], "scrapes": ["categorizer_api", "blackbox_categorizer_healthz"],
                    "alerts": ["CategorizerDown", "CategorizerRejectSpike", "CategorizerLatencyHigh", "CategorizerEmbeddingSlow", "CategorizerHealthzFailing"], "job": "categorizer-deploy", "host": "categorizer.web.example.test"},
    "decabot": {"instances": ["decabot", "decabot-tls"], "scrapes": [], "alerts": [], "job": "decabot-deploy", "host": "decabot.web.example.test"},
    "brujula": {"instances": ["brujula", "brujula-tls"], "scrapes": [], "alerts": [], "job": "brujula-deploy", "host": "brujula.web.example.test"},
    "huella": {"instances": ["huella", "huella-tls"], "scrapes": [], "alerts": [], "job": "huella-deploy", "host": "huella.web.example.test"},
}
NEVER_OFF = ["vaultwarden", "dns-admin", "grafana", "zot-registry", "traefik-dashboard", "jenkins", "panel", "forgejo"]

names = set()
for f in ["group_vars/all.yml", "host_vars/s1.yml", "host_vars/jenkins.yml", "roles/jenkins/templates/casc.yml.j2", "roles/monitoring/templates/blackbox.yml.j2", "roles/monitoring/templates/alloy-config.alloy.j2"]:
    names |= set(re.findall(r"\bvault_[a-z0-9_]+", (root / f).read_text()))
stubs = {n: f"stub-{n}" for n in names}
stubs.update({"vault_domain": "example.test", "vault_main_vps_ip": "192.0.2.10", "vault_jenkins_vps_ip": "192.0.2.11"})
(tmp / "stubs.json").write_text(json.dumps(stubs))
(tmp / "ansible.cfg").write_text("[defaults]\nlocalhost_warning = False\n")

def render(variant, extra):
    out = tmp / variant
    out.mkdir()
    (out / "extra.json").write_text(json.dumps(extra))
    mon = [str(root / f) for f in ["group_vars/all.yml", "app-switches.yml", "host_vars/s1.yml"] + [f"roles/{r}/defaults/main.yml" for r in ROLES]] + [str(tmp / "stubs.json")]
    jen = [str(root / f) for f in ["group_vars/all.yml", "app-switches.yml", "host_vars/jenkins.yml", "roles/jenkins/defaults/main.yml"]] + [str(tmp / "stubs.json")]
    def play(vars_files, tpls):
        return {"hosts": "localhost", "connection": "local", "gather_facts": False, "vars_files": vars_files,
                "tasks": [{"ansible.builtin.template": {"src": str(root / src), "dest": str(out / dest)}} for dest, src in tpls]}
    (out / "play.json").write_text(json.dumps([
        play(mon, [("alloy.alloy", "roles/monitoring/templates/alloy-config.alloy.j2"), ("rules.yml", "roles/monitoring/templates/prometheus-rules.yml.j2")]),
        play(jen, [("casc.yml", "roles/jenkins/templates/casc.yml.j2")]),
    ]))
    r = subprocess.run(["ansible-playbook", "-e", f"@{out/'extra.json'}", str(out / "play.json")], cwd=tmp, env=dict(os.environ, ANSIBLE_CONFIG=str(tmp / "ansible.cfg")), capture_output=True, text=True)
    if r.returncode:
        check(f"render {variant}", False, (r.stdout + r.stderr)[-900:])
        return None
    return {k: (out / k).read_text() for k in ["alloy.alloy", "rules.yml", "casc.yml"]}

def jobs_of(casc):
    scripts = [j["script"] for j in yaml.safe_load(casc)["jobs"]]
    return {m.group(1): s for s in scripts for m in [re.search(r"pipelineJob\('([^']+)'\)", s)] if m}

group = yaml.safe_load((root / "group_vars/all.yml").read_text())
switches = yaml.safe_load((root / "app-switches.yml").read_text())
for app in APPS:
    check(f"app-switches.yml defines {app}_enabled as false, and group_vars/all.yml does not define it", switches.get(f"{app}_enabled") is False and f"{app}_enabled" not in group)
check("app-switches.yml holds the five switches and nothing else", sorted(switches) == sorted(f"{a}_enabled" for a in APPS))
for pb, entry in (("playbook.yml", "app-switches.yml"), ("jenkins-playbook.yml", "app-switches.yml"), ("jenkins-config-playbook.yml", "app-switches.yml"), ("tests/health-check.yml", "../app-switches.yml")):
    check(f"{pb} loads app-switches.yml", entry in (yaml.safe_load((root / pb).read_text())[0].get("vars_files") or []))

variants = {"all-off": {}, "all-on": {f"{a}_enabled": True for a in APPS},
            "llm-and-metabase-on": {"llm_inference_enabled": True, "metabase_enabled": True}}
variants.update({f"only-{a}": {f"{a}_enabled": True} for a in APPS})
rendered = {}
for variant, extra in variants.items():
    rendered[variant] = render(variant, extra)

for variant, extra in variants.items():
    docs = rendered[variant]
    if docs is None:
        continue
    alloy, rules, casc = docs["alloy.alloy"], docs["rules.yml"], docs["casc.yml"]
    alerts = re.findall(r"^\s+- alert: (\w+)$", rules, re.M)
    groups = re.findall(r"^  - name: (\w+)$", rules, re.M)
    jobs = jobs_of(casc)
    for app, spec in APPS.items():
        on = bool(extra.get(f"{app}_enabled"))
        have_instances = [i for i in spec["instances"] if f'"instance" = "{i}"' in alloy]
        have_scrapes = [s for s in spec["scrapes"] if f'prometheus.scrape "{s}"' in alloy]
        have_alerts = [a for a in spec["alerts"] if a in alerts]
        mentions = spec["host"] in alloy or spec["host"] in rules
        job = jobs.get(spec["job"], "")
        disabled = re.search(r"^\s*disabled\((true|false)\)", job, re.M)
        if on:
            check(f"{variant}: {app} is on, so it has its probes, scrapes and alerts", have_instances == spec["instances"] and have_scrapes == spec["scrapes"] and have_alerts == spec["alerts"],
                  f"{have_instances} {have_scrapes} {have_alerts}")
            check(f"{variant}: {app} is on, so its Jenkins job is enabled", bool(job) and disabled is not None and disabled.group(1) == "false")
        else:
            check(f"{variant}: {app} is off, so it has no probe, scrape, alert or hostname in the monitoring config", not have_instances and not have_scrapes and not have_alerts and not mentions,
                  f"{have_instances} {have_scrapes} {have_alerts} mentions={mentions}")
            check(f"{variant}: {app} is off, so its Jenkins job is still defined but disabled", bool(job) and disabled is not None and disabled.group(1) == "true")
    check(f"{variant}: the services that are never off keep their probes", all(f'"instance" = "{i}"' in alloy for i in NEVER_OFF))
    check(f"{variant}: no other Jenkins job is disabled", all("disabled(" not in s for n, s in jobs.items() if n not in {a["job"] for a in APPS.values()}))
    check(f"{variant}: no rule group is empty", all(re.search(rf"^  - name: {g}\n    interval: \S+\n    rules:\n      - alert:", rules, re.M) for g in groups), "\n".join(groups))
    if variant == "all-off":
        check("all-off: the categorizer rule group is gone, not left empty", "categorizer" not in groups)
    if variant == "llm-and-metabase-on":
        check("llm-and-metabase-on: the llama alerts and the metabase TLS probe render while the five apps are off",
              {"LlamaServerDown", "LlamaServerHealthFailing"} <= set(alerts) and '"instance" = "metabase-tls"' in alloy and "CategorizerDown" not in alerts)

if rendered["all-off"] and rendered["all-on"]:
    check("all-on has strictly more probes, alerts and jobs enabled than all-off",
          rendered["all-on"]["alloy.alloy"].count('"instance" =') > rendered["all-off"]["alloy.alloy"].count('"instance" =')
          and len(re.findall(r"- alert:", rendered["all-on"]["rules.yml"])) - len(re.findall(r"- alert:", rendered["all-off"]["rules.yml"])) == 5)

for app in APPS:
    tasks = root / "roles" / app / "tasks"
    main = (tasks / "main.yml").read_text()
    check(f"role {app}: main.yml routes on {app}_enabled to deploy.yml and disable.yml",
          re.search(rf"import_tasks: deploy.yml\n  when: {app}_enabled \| bool", main) is not None and re.search(rf"import_tasks: disable.yml\n  when: not \({app}_enabled \| bool\)", main) is not None)
    disable = (tasks / "disable.yml").read_text()
    check(f"role {app}: disable.yml stops the project with state absent, keeps volumes and changes nothing else",
          "state: absent" in disable and "remove_volumes" not in disable and "docker_login" not in disable and "template:" not in disable and "docker exec" not in disable
          and f"{app}_compose_present.stat.exists" in disable)
    check(f"role {app}: deploy.yml does not know about the switch", f"{app}_enabled" not in (tasks / "deploy.yml").read_text())

hc = (root / "tests/health-check.yml").read_text()
for app in APPS:
    reg = f"{app}_image_check"
    bad = [l.strip() for l in hc.splitlines() if reg + ".stdout | length > 0" in l and f"{app}_enabled | bool and" not in l]
    check(f"health-check: every {app} assertion is skipped while {app} is off", not bad, "\n".join(bad))
check("health-check: it says which services are off", "Report the services that are turned off on purpose" in hc)

# The report task is the one task in tests/health-check.yml that no render, lint or syntax check evaluates (the
# play needs s1), and it failed every s1-deploy after the deploy (#91, 20 Dec 2026). Run the task itself, as written
# in the file, under ansible-playbook on localhost for every switch combination, and read what it printed.
report_task = next((t for play in yaml.safe_load(hc) for t in play.get("tasks", []) if t.get("name", "").startswith("Report the services that are turned off on purpose")), None)
check("health-check: the report task is found", report_task is not None)
HC_SWITCHES = {"Miplata": "miplata_enabled", "Categorizer": "categorizer_enabled", "DecaBot": "decabot_enabled", "Brújula": "brujula_enabled",
               "Huella": "huella_enabled", "Metabase": "metabase_enabled", "LLM inference": "llm_inference_enabled"}
HC_FILES = {flag: ("app-switches.yml" if flag.split("_")[0] in APPS else "group_vars/all.yml") for flag in HC_SWITCHES.values()}
if report_task is not None:
    for variant, extra in {**variants, "everything-on": {**{f"{a}_enabled": True for a in APPS}, "llm_inference_enabled": True, "metabase_enabled": True}}.items():
        out = tmp / f"report-{variant}"
        out.mkdir()
        (out / "extra.json").write_text(json.dumps(extra))
        (out / "play.json").write_text(json.dumps([{
            "hosts": "localhost", "connection": "local", "gather_facts": False,
            "vars": {"ansible_python_interpreter": "{{ ansible_playbook_python }}"},
            "vars_files": [str(root / "group_vars/all.yml"), str(root / "app-switches.yml")],
            "tasks": [{**report_task, "register": "report"},
                      {"ansible.builtin.copy": {"dest": str(out / "said.json"), "content": "{{ report.results | rejectattr('skipped', 'defined') | map(attribute='msg') | list | to_json }}"}}],
        }]))
        r = subprocess.run(["ansible-playbook", "-e", f"@{out/'extra.json'}", str(out / "play.json")], cwd=tmp, env=dict(os.environ, ANSIBLE_CONFIG=str(tmp / "ansible.cfg")), capture_output=True, text=True)
        if r.returncode:
            check(f"health-check report task runs under ansible-playbook ({variant})", False, (r.stdout + r.stderr)[-900:])
            continue
        said = json.loads((out / "said.json").read_text())
        want = {n: f for n, f in HC_SWITCHES.items() if not extra.get(f)}
        got = {m.split(" is turned off on purpose")[0] for m in said}
        check(f"health-check report task ({variant}): says exactly the services that are off", got == set(want) and len(said) == len(want), f"said {sorted(got)}, expected {sorted(want)}")
        check(f"health-check report task ({variant}): names the file each switch lives in",
              all(f"({HC_SWITCHES[m.split(' is turned off on purpose')[0]]}: false in {HC_FILES[HC_SWITCHES[m.split(' is turned off on purpose')[0]]]})" in m for m in said), "\n".join(said))

# YAML 1.1, which is what Ansible's loader and PyYAML implement, reads a bare on, off, yes or no as a boolean, so a
# mapping KEY spelled that way is True or False and `item.on` does not exist. tests/health-check.yml's report loop
# used `on:` and failed every s1-deploy after the deploy (#91, 20 Dec 2026), which no render or syntax check sees.
# A key that is not a string is the symptom; the panel's own YAML (YAML 1.2, read by Bun) is not Ansible's.
def non_string_keys(node, where=""):
    if isinstance(node, dict):
        for k, v in node.items():
            if isinstance(k, bool):
                yield f"{where or '/'}: the key {'on/yes' if k else 'off/no'} is read as {k}"
            yield from non_string_keys(v, f"{where}/{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from non_string_keys(v, f"{where}[{i}]")

bad_keys, unread = [], []
for path in sorted(root.rglob("*.y*ml")):
    rel = path.relative_to(root).as_posix()
    if path.suffix not in (".yml", ".yaml") or rel.startswith(("panel/", ".git/", ".understand-anything/", "infra/terraform/")) or "node_modules" in rel or rel == "vault.yml":
        continue
    try:
        docs = list(yaml.safe_load_all(path.read_text()))
    except yaml.YAMLError as e:
        unread.append(f"{rel}: {str(e).splitlines()[0]}")
        continue
    bad_keys += [f"{rel} {m}" for d in docs for m in non_string_keys(d)]
check("no Ansible YAML file has a mapping key that YAML 1.1 reads as a boolean (on:, off:, yes:, no:)", not bad_keys, "\n".join(bad_keys))
check("every YAML file outside panel/ parses for that check", not unread, "\n".join(unread))

if have_docker:
    for variant, docs in rendered.items():
        if docs is None:
            continue
        d = tmp / variant
        os.chmod(d, 0o755)
        for f in ("rules.yml", "alloy.alloy"):
            os.chmod(d / f, 0o644)
        r = subprocess.run(["docker", "run", "--rm", "-v", f"{d}:/r:ro", "--entrypoint", "promtool", pt_image, "check", "rules", "/r/rules.yml"], capture_output=True, text=True)
        check(f"promtool accepts the rules of {variant}", r.returncode == 0, r.stdout + r.stderr)
        r = subprocess.run(["docker", "run", "--rm", "-v", f"{d}/alloy.alloy:/c.alloy:ro", alloy_image, "fmt", "/c.alloy"], capture_output=True, text=True)
        check(f"alloy fmt accepts the config of {variant}", r.returncode == 0, r.stdout + r.stderr)
else:
    print("SKIP promtool and alloy fmt (no docker)")

print(f"\n{len(fails)} failed" if fails else "\nall checks passed")
sys.exit(1 if fails else 0)
PYEOF
