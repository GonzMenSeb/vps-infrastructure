#!/usr/bin/env bash
# Local proof of what the five app roles (miplata, categorizer, decabot, brujula, huella) do while their
# *_enabled flag is false, against real Docker. By hand, like the other labs: it needs docker (with
# compose), ansible-playbook and python3, uses a throwaway directory and an alpine image, never touches
# a real host or the real vault, and removes everything it created.
#
#   bash tests/apps-off-lab.sh          # about 1 minute
#
# What it proves:
#   1. a host that never had the app: the role changes nothing (no directory, no file, no container);
#   2. a host that has the project files but no containers (what s1 has): the role changes nothing;
#   3. a host where the project still runs (switched from on to off): the role stops and removes the
#      containers and the project network, keeps the named volume and the bind-mounted data, the .env and
#      compose files, and a second run changes nothing;
#   4. turned back on, "docker compose up -d" finds the data again, and the role of an app that is on takes
#      its deploy path (its first task creates the directory) instead of the off path;
#   5. when the Alloy config changes, the monitoring role's "restart alloy" handler restarts Alloy alone
#      (the other service of the project keeps running) and Alloy sees the replaced file, which a
#      single-file bind mount does not do until the container restarts.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)
APPS=(miplata categorizer decabot brujula huella)
export PYTHONWARNINGS=ignore ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }
step() { say ""; say "== $*"; }
for tool in docker ansible-playbook python3; do command -v "$tool" >/dev/null || die "$tool is required"; done
docker compose version >/dev/null 2>&1 || die "docker compose is required"

LAB=$(mktemp -d)
PREFIX=appsofflab$$
cleanup() {
  for app in "${APPS[@]}" monitoring; do
    [ ! -f "$LAB/$PREFIX-$app/docker-compose.yml" ] || docker compose --project-directory "$LAB/$PREFIX-$app" down -v --remove-orphans >/dev/null 2>&1 || true
  done
  rm -rf "$LAB"
}
trap cleanup EXIT

printf '%s\n' '---' 'vault_domain: lab.example.test' 'vault_main_vps_ip: 192.0.2.10' >"$LAB/vault.yml"
python3 - "$ROOT" "$LAB" <<'PY'
import json, re, sys, pathlib
root, lab = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
names = set(re.findall(r"\bvault_[a-z0-9_]+", (root / "group_vars/all.yml").read_text()))
for app in ["miplata", "categorizer", "decabot", "brujula", "huella"]:
    for f in (root / "roles" / app).rglob("*"):
        if f.is_file():
            names |= set(re.findall(r"\bvault_[a-z0-9_]+", f.read_text()))
stubs = {n: f"stub-{n}" for n in names}
stubs.update({"vault_domain": "lab.example.test", "vault_main_vps_ip": "192.0.2.10"})
(lab / "stubs.json").write_text(json.dumps(stubs))
play = [{"hosts": "localhost", "connection": "local", "gather_facts": False,
         "vars_files": [str(root / "group_vars/all.yml"), str(root / "app-switches.yml"), str(lab / "stubs.json")],
         "roles": [{"role": a} for a in ["miplata", "categorizer", "decabot", "brujula", "huella"]]}]
(lab / "play.json").write_text(json.dumps(play))
PY
printf '[defaults]\nroles_path = %s/roles\nlocalhost_warning = False\n' "$ROOT" >"$LAB/ansible.cfg"

dir_of() { printf '%s/%s-%s' "$LAB" "$PREFIX" "$1"; }
vars_for() { local a out=(); for a in "${APPS[@]}"; do out+=(-e "${a}_dir=$(dir_of "$a")"); done; printf '%s\n' "${out[@]}"; }
play() { # play <log> [extra ansible args]; real run, become off
  local log=$1; shift
  mapfile -t dirs < <(vars_for)
  ANSIBLE_CONFIG=$LAB/ansible.cfg ansible-playbook -i localhost, "${dirs[@]}" -e ansible_become=false -e ansible_python_interpreter="$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')" "$@" "$LAB/play.json" >"$log" 2>&1 || { tail -n 30 "$log" >&2; return 1; }
}
tree_hash() { (cd "$LAB" && find . -path ./play.json -prune -o -path ./stubs.json -prune -o -path ./ansible.cfg -prune -o -path ./vault.yml -prune -o -path './*.log' -prune -o -type f -print0 | sort -z | xargs -0 sha256sum 2>/dev/null | sha256sum); }
containers() { docker ps -a --filter "label=com.docker.compose.project" --format '{{.Names}}' | grep -c "^$PREFIX" || true; }
changed_of() { grep -E '^localhost +:' "$1" | sed -E 's/.*changed=([0-9]+).*/\1/'; }

step "1. the host never had these apps: the roles change nothing"
before=$(tree_hash)
play "$LAB/run1.log" || die "the play failed"
check "the play changed nothing" [ "$(changed_of "$LAB/run1.log")" = 0 ]
check "no directory or file was created" [ "$(tree_hash)" = "$before" ]
check "no container exists" [ "$(containers)" = 0 ]
for app in "${APPS[@]}"; do check "$app says it is turned off on purpose" grep -q "is turned off on purpose (${app}_enabled: false in group_vars/all.yml)" "$LAB/run1.log"; done

step "2. the project files exist but no container does (what s1 has): the roles change nothing"
for app in "${APPS[@]}"; do
  d=$(dir_of "$app"); mkdir -p "$d/data"
  printf 'LAB=1\n' >"$d/.env"
  cat >"$d/docker-compose.yml" <<'EOF'
services:
  svc:
    image: alpine:3.20
    command: ["sleep", "3600"]
    env_file: .env
    volumes:
      - vol:/vol
      - ./data:/data
    networks: [internal]
volumes:
  vol:
networks:
  internal:
EOF
done
docker pull -q alpine:3.20 >/dev/null
before=$(tree_hash)
play "$LAB/run2.log" || die "the play failed"
check "the play changed nothing" [ "$(changed_of "$LAB/run2.log")" = 0 ]
check "the compose files, .env files and data are untouched" [ "$(tree_hash)" = "$before" ]
check "no container exists" [ "$(containers)" = 0 ]

step "3. the projects run (switched from on to off): the roles stop them and keep the data"
for app in "${APPS[@]}"; do
  d=$(dir_of "$app")
  docker compose --project-directory "$d" up -d >/dev/null 2>&1
  docker compose --project-directory "$d" exec -T svc sh -c 'echo kept-volume > /vol/marker; echo kept-bind > /data/marker' >/dev/null
done
check "all five projects run" [ "$(containers)" = 5 ]
before=$(tree_hash)
play "$LAB/run3.log" || die "the play failed"
check "the play changed five things, one per running project" [ "$(changed_of "$LAB/run3.log")" = 5 ]
check "no container is left" [ "$(containers)" = 0 ]
check "the project networks are removed" [ "$(docker network ls --format '{{.Name}}' | grep -c "^$PREFIX" || true)" = 0 ]
for app in "${APPS[@]}"; do
  d=$(dir_of "$app")
  vol=$(basename "$d")_vol
  check "$app: the named volume is still there with its data" [ "$(docker run --rm -v "$vol":/v alpine:3.20 cat /v/marker)" = kept-volume ]
  check "$app: the bind-mounted data is still there" [ "$(cat "$d/data/marker")" = kept-bind ]
done
check "the compose files, .env files and bind-mounted data are byte-identical" [ "$(tree_hash)" = "$before" ]
play "$LAB/run3b.log" || die "the second play failed"
check "a second run changes nothing" [ "$(changed_of "$LAB/run3b.log")" = 0 ]

step "4. turned back on"
for app in "${APPS[@]}"; do
  d=$(dir_of "$app")
  docker compose --project-directory "$d" up -d >/dev/null 2>&1
  check "$app: after up -d the volume still holds the data from before it was turned off" [ "$(docker compose --project-directory "$d" exec -T svc cat /vol/marker)" = kept-volume ]
done
for app in "${APPS[@]}"; do docker compose --project-directory "$(dir_of "$app")" down >/dev/null 2>&1; done
mapfile -t dirs < <(vars_for)
for app in "${APPS[@]}"; do
  ANSIBLE_CONFIG=$LAB/ansible.cfg ansible-playbook -i localhost, --check "${dirs[@]}" -e "${app}_enabled=true" -e ansible_become=false -e ansible_python_interpreter="$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')" "$LAB/play.json" >"$LAB/on-$app.log" 2>&1 || true
  check "$app: with its flag true the role takes the deploy path (its first task creates the directory)" grep -qi "TASK \[$app : Create $app directory\]" "$LAB/on-$app.log"
  check "$app: and not the off path" bash -c "! grep -q 'TASK \[$app : Say that' '$LAB/on-$app.log'"
done

step "5. the Alloy config changes (a probe is removed): only Alloy restarts, and it sees the new file"
M=$LAB/$PREFIX-monitoring
mkdir -p "$M"
printf 'v1\n' >"$M/alloy-config.alloy"
cat >"$M/docker-compose.yml" <<'EOF'
services:
  alloy:
    image: alpine:3.20
    command: ["sleep", "3600"]
    volumes:
      - ./alloy-config.alloy:/etc/alloy/config.alloy:ro
  prometheus:
    image: alpine:3.20
    command: ["sleep", "3600"]
EOF
docker compose --project-directory "$M" up -d >/dev/null 2>&1
started() { docker inspect -f '{{.State.StartedAt}}' "$(docker compose --project-directory "$M" ps -q "$1")"; }
alloy0=$(started alloy); prom0=$(started prometheus)
printf 'v2\n' >"$M/alloy-config.alloy.new" && mv "$M/alloy-config.alloy.new" "$M/alloy-config.alloy"
check "the template's atomic replace leaves the container reading the old file (so a reload would not help)" [ "$(docker compose --project-directory "$M" exec -T alloy cat /etc/alloy/config.alloy)" = v1 ]
sleep 1
python3 - "$LAB" "$ROOT" <<'PY'
import json, sys
lab, root = sys.argv[1:3]
play = [{"hosts": "localhost", "connection": "local", "gather_facts": False,
         "tasks": [{"name": "the Alloy config changed", "command": "true", "changed_when": True, "notify": "restart alloy"}],
         "handlers": [{"import_tasks": f"{root}/roles/monitoring/handlers/main.yml"}]}]
open(f"{lab}/handler.json", "w").write(json.dumps(play))
PY
ANSIBLE_CONFIG=$LAB/ansible.cfg ansible-playbook -i localhost, -e "monitoring_dir=$M" -e ansible_become=false -e ansible_python_interpreter="$(head -n1 "$(command -v ansible-playbook)" | sed 's/^#!//')" "$LAB/handler.json" >"$LAB/handler.log" 2>&1 || { tail -n 20 "$LAB/handler.log" >&2; die "the handler play failed"; }
check "the run restarted exactly the restart alloy handler" bash -c "grep -q 'RUNNING HANDLER \[restart alloy\]' '$LAB/handler.log' && ! grep -q 'RUNNING HANDLER \[restart monitoring\]' '$LAB/handler.log'"
check "Alloy was restarted" [ "$(started alloy)" != "$alloy0" ]
check "Alloy now reads the new file" [ "$(docker compose --project-directory "$M" exec -T alloy cat /etc/alloy/config.alloy)" = v2 ]
check "the other service of the project was not restarted" [ "$(started prometheus)" = "$prom0" ]

say ""
say "apps-off lab: $pass checks passed"
