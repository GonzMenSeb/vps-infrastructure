#!/usr/bin/env bash
# Local proof that roles/panel never installs a services manifest the panel image rejects, and
# never restarts the panel on one. By hand, like the judicabot and w1 labs: it needs docker (with
# compose), ansible-playbook and either root or passwordless sudo, and it never touches a real
# host. Everything runs against a scratch directory, a throwaway registry and a container called
# `panel` (the role's restart task hardcodes that name, so the lab refuses to run if one exists).
#
#   bash tests/panel-manifest-guard-lab.sh
#
# It builds the real panel image from panel/ and runs the role's real tasks (roles/panel/tasks/
# manifest.yml and its templates) over the real group_vars. It runs under whatever ansible-playbook
# is first on PATH, so the same lab proves the role on each ansible-core the Jenkins image could
# have (the image installs an unpinned `ansible`). What it proves:
#   1. first bootstrap (no image anywhere): the play succeeds, installs the manifest unchecked
#      and starts nothing;
#   2. the normal first deploy pulls, checks, installs and starts, and a converged re-run changes
#      nothing and never restarts the panel; a manifest installed by the pre-change template task
#      is byte-identical to what the role installs (changed=0, no restart on the first deploy);
#   3. a good change is checked, installed and picked up by a restart;
#   4. the 2026-12-19 incident (a bare `label: Off`, which YAML 1.1 renders as false) fails the
#      play with the panel's own parser error BEFORE the file is installed or the panel touched,
#      in a real run and in --check (the vps-deploy Dry Run stage), and the panel keeps serving the
#      previous manifest;
#   5. control: the pre-change tasks (render, then `docker restart panel`) on the same manifest
#      put the panel in a crash loop with exactly that error, and the guarded role recovers it;
#   6. a newer image than the one the host runs (panel-deploy shipped it) is the one the manifest
#      is checked against, so a manifest it rejects stops before `up` recreates the container;
#   7. an image that predates the validator fails closed, naming the missing module;
#   8. a failed pull does not switch the check off while a local image exists.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=${LAB_REGISTRY_PORT:-5055}
REG=localhost:$PORT
NAME=panel-lab
IMAGE=$REG/$NAME/panel:latest
export PYTHONWARNINGS=ignore ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
unset ANSIBLE_VAULT_PASSWORD_FILE

pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }

for tool in docker ansible-playbook; do command -v "$tool" >/dev/null || die "$tool is required"; done
docker compose version >/dev/null 2>&1 || die "docker compose is required"
if [ "$(id -u)" = 0 ]; then
  as_root() { "$@"; }
  BECOME=()
else
  sudo -n true 2>/dev/null || die "root or passwordless sudo is required (the role writes root-owned files)"
  as_root() { sudo -n "$@"; }
  BECOME=(--become)
fi
docker inspect panel >/dev/null 2>&1 && die "a container named panel exists; the role restarts it by that name, so this lab will not run beside it"
docker inspect "$NAME-registry" >/dev/null 2>&1 && die "$NAME-registry exists; remove it first"

W=$(mktemp -d)
J=$W/panel
mkdir -p "$J"
printf '[defaults]\nroles_path = %s/roles\n' "$ROOT" >"$W/ansible.cfg"
export ANSIBLE_CONFIG=$W/ansible.cfg
cd "$W"
cleanup() {
  docker rm -f panel "$NAME-registry" >/dev/null 2>&1 || true
  if [ -f "$J/docker-compose.yml" ]; then docker compose -f "$J/docker-compose.yml" down --remove-orphans >/dev/null 2>&1 || true; fi
  docker rmi -f "$IMAGE" "$REG/$NAME/panel:good" "$REG/$NAME/panel:strict" "$REG/$NAME/panel:old" >/dev/null 2>&1 || true
  as_root rm -rf "$W"
}
trap cleanup EXIT

say "panel manifest guard lab: $(docker compose version --short 2>/dev/null | sed 's/^/compose /'), $(ansible-playbook --version | head -1)"

context() {
  mkdir -p "$1"
  tar -C "$ROOT/panel" --exclude=node_modules -cf - . | tar -C "$1" -xf -
}
build() { docker build -q -t "$REG/$NAME/panel:$1" "$2" >/dev/null || die "docker build $1 failed"; }

say "building the panel image from this checkout, a newer one whose schema rejects the current manifest, and one that predates the validator"
context "$W/good"
build good "$W/good"
context "$W/strict"
sed -i 's/^  name: z.string().min(1),$/  name: z.string().min(40),/' "$W/strict/src/manifest.ts"
grep -qx '  name: z.string().min(40),' "$W/strict/src/manifest.ts" || die "could not patch the strict image's schema"
build strict "$W/strict"
context "$W/old"
rm "$W/old/src/validate-manifest.ts"
build old "$W/old"

docker run -d --name "$NAME-registry" -p "127.0.0.1:$PORT:5000" registry:2 >/dev/null || die "could not start the throwaway registry on port $PORT"
for _ in $(seq 1 30); do curl -fsS "http://$REG/v2/" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://$REG/v2/" >/dev/null 2>&1 || die "the throwaway registry never answered"
ship() { docker tag "$REG/$NAME/panel:$1" "$IMAGE" && docker push -q "$IMAGE" >/dev/null || die "could not push $1 as latest"; }

play_head() {
  echo '---'
  echo '- hosts: localhost'
  echo '  connection: local'
  echo '  gather_facts: false'
  echo '  vars_files:'
  for r in $(sed -n 's/.*{ role: \([a-z_0-9]*\),.*/\1/p' "$ROOT/playbook.yml"); do
    for f in "$ROOT/roles/$r/defaults/main.yml" "$ROOT"/roles/"$r"/defaults/main/*.yml; do
      if [ -f "$f" ]; then echo "    - $f"; fi
    done
  done
  echo '    - "{{ lab_group_vars }}"'
  echo "    - $ROOT/host_vars/vps.yml"
  echo "    - $ROOT/vault.yml.example"
  echo '  tasks:'
}
{
  play_head
  cat <<'EOF'
    - name: lab directory
      file: { path: "{{ panel_dir }}", state: directory, mode: "0755" }
    - name: the role's manifest tasks (real tasks and templates)
      include_role: { name: panel, tasks_from: manifest.yml }
EOF
} >"$W/lab.yml"
{
  play_head
  cat <<'EOF'
    - name: pre-change task 1, render the manifest
      tags: [render]
      template: { src: "{{ role_templates }}/services.json.j2", dest: "{{ panel_dir }}/services.json", owner: root, group: "{{ ssh_allowed_users }}", mode: "0644" }
    - name: pre-change task 2, restart the panel
      tags: [restart]
      command: docker restart panel
EOF
} >"$W/control.yml"
cat >"$W/lab-vars.yml" <<EOF
panel_dir: $J
panel_image: $IMAGE
ssh_allowed_users: "$(id -gn)"
role_templates: $ROOT/roles/panel/templates
EOF
cat >"$J/docker-compose.yml" <<EOF
services:
  panel:
    image: $IMAGE
    container_name: panel
    restart: unless-stopped
    environment:
      NODE_ENV: development
      DEV_AUTH_BYPASS: "1"
      PUBLIC_URL: http://localhost:3000
      SERVICES_MANIFEST_PATH: $J/services.json
      DATA_DIR: /data
      GITHUB_CLIENT_ID: lab
      GITHUB_CLIENT_SECRET: lab
      GITHUB_ALLOWED_LOGIN: lab
      SESSION_SECRET: lab-session-secret-0123456789abcdef
    volumes:
      - $J:$J:ro
    tmpfs:
      - /data:uid=1000,gid=1000
EOF

GV=$ROOT/group_vars/all.yml
sed 's/^    name: DecaBot$/    name: DecaBot Lab/' "$GV" >"$W/gv-renamed.yml"
grep -qx '    name: DecaBot Lab' "$W/gv-renamed.yml" || die "could not rename the DecaBot service in the lab's group_vars"
sed 's/label: "Off"/label: Off/; s/^    name: DecaBot Lab$/    name: DecaBot Lab 2/' "$W/gv-renamed.yml" >"$W/gv-bad.yml"
grep -q 'label: Off,' "$W/gv-bad.yml" || die "could not reintroduce the bare Off label in the lab's group_vars"
grep -qx '    name: DecaBot Lab 2' "$W/gv-bad.yml" || die "could not mark the bad manifest in the lab's group_vars"

play() {
  local gv=$1; shift
  ansible-playbook -i localhost, "${BECOME[@]}" "$W/lab.yml" -e "@$W/lab-vars.yml" -e "lab_group_vars=$gv" "$@" 2>&1
}
control() {
  local gv=$1; shift
  ansible-playbook -i localhost, "${BECOME[@]}" "$W/control.yml" -e "@$W/lab-vars.yml" -e "lab_group_vars=$gv" "$@" 2>&1
}
scratch_left() { find /tmp -maxdepth 1 -name '*.panel-manifest' 2>/dev/null | wc -l; }
recap_changed() { sed -n 's/.*changed=\([0-9]*\).*/\1/p' <<<"$1" | tail -1; }
cid() { docker inspect -f '{{.Id}}' panel; }
started() { docker inspect -f '{{.State.StartedAt}}' panel; }
status() { docker inspect -f '{{.State.Status}}' panel; }
restarts() { docker inspect -f '{{.RestartCount}}' panel; }
image_of() { docker inspect -f '{{.Image}}' panel; }
manifest_sum() { as_root sha256sum "$J/services.json" | cut -d' ' -f1; }
healthy() {
  for _ in $(seq 1 30); do
    docker exec panel bun -e 'process.exit((await fetch("http://127.0.0.1:3000/healthz")).ok ? 0 : 1)' >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
page() {
  docker exec panel bun -e 'const b = "http://127.0.0.1:3000"; const r = await fetch(b + "/auth/dev?next=/services", { redirect: "manual" }); const c = r.headers.getSetCookie().map((x) => x.split(";")[0]).join("; "); const p = await fetch(b + process.argv[1], { headers: { cookie: c } }); console.log(await p.text())' "$1"
}
serves() { page /services | grep -c "$1" || true; }
task_line() { grep -A1 "TASK \[panel : $1" <<<"$2" | tail -1; }

say "1. first bootstrap: no image in the registry, no container, no manifest"
out=$(play "$GV") || die "first bootstrap failed: $out"
check "the manifest was installed" test -s "$J/services.json"
check "the check was skipped, saying why" grep -q 'No panel image on this host' <<<"$out"
check "no container was started" test -z "$(docker ps -aq --filter name=^panel$)"
out=$(play "$GV" --check) || die "first bootstrap dry run failed: $out"
check "the dry run passes too" test -n "$out"

say "2. the first real deploy, then a converged re-run"
ship good
out=$(play "$GV") || die "first deploy failed: $out"
check "the image was checked: no skip warning" test -z "$(grep 'No panel image on this host' <<<"$out" || true)"
check "the panel is running on the checked image" healthy
check "and serves the manifest's services" test "$(serves DecaBot)" -ge 1
ID1=$(cid); S1=$(started); SUM1=$(manifest_sum)
out=$(play "$GV") || die "converged re-run failed: $out"
check "a converged re-run changes nothing" test "$(recap_changed "$out")" = 0
check "and does not restart or recreate the panel" test "$(cid)" = "$ID1" -a "$(started)" = "$S1"
check "no scratch directory is left behind" test "$(scratch_left)" = 0

say "2b. a manifest installed by the pre-change task is adopted without a restart (the first deploy after this change)"
as_root rm -f "$J/services.json"
out=$(control "$GV" --tags render) || die "the pre-change render failed: $out"
check "the plain template module installed it" test -s "$J/services.json"
LEGACY=$(manifest_sum)
out=$(play "$GV") || die "adoption run failed: $out"
check "the guarded role reports changed=0" test "$(recap_changed "$out")" = 0
check "the file is byte-identical to the plain template render" test "$(manifest_sum)" = "$LEGACY" -a "$LEGACY" = "$SUM1"
check "and the panel was not restarted" test "$(cid)" = "$ID1" -a "$(started)" = "$S1"

say "3. a good change is checked, installed, and picked up by a restart"
out=$(play "$W/gv-renamed.yml" --check) || die "dry run of a good change failed: $out"
check "the dry run ran the check against the host's image (not skipped)" test "$(task_line "Run the panel image's own manifest parser" "$out" | cut -d: -f1)" = ok
check "the dry run installed nothing and restarted nothing" test "$(manifest_sum)" = "$SUM1" -a "$(started)" = "$S1" -a "$(scratch_left)" = 0
out=$(play "$W/gv-renamed.yml") || die "good change failed: $out"
check "the manifest changed on disk" test "$(manifest_sum)" != "$SUM1"
check "the panel restarted (same container)" test "$(cid)" = "$ID1" -a "$(started)" != "$S1"
check "and is healthy" healthy
check "and serves the new manifest" test "$(serves 'DecaBot Lab')" -ge 1
ID2=$(cid); S2=$(started); SUM2=$(manifest_sum)

say "4. the incident: a bare Off label, rendered as false by Ansible's YAML 1.1"
out=$(play "$W/gv-bad.yml" --check) && die "a dry run accepted the bad manifest: $out"
check "the dry run fails before any deploy, with the panel's parser error" grep -q 'services.12.auth.fields.6.choices.0: Invalid input' <<<"$out"
out=$(play "$W/gv-bad.yml") && die "the play accepted the bad manifest: $out"
check "the real run fails from the guard task" grep -q 'Refuse to install a services manifest the panel image rejects' <<<"$out"
say "       the play's own words:"
sed -n '/Refuse to install a services manifest the panel image rejects/,/^PLAY RECAP/p' <<<"$out" | grep -v '^$' | grep -v '^PLAY RECAP' | sed 's/^/       | /'

check "with the path and the reason" grep -q 'services.12.auth.fields.6.choices.0: Invalid input' <<<"$out"
check "without echoing the manifest" test -z "$(grep -e 'Jev sends nothing' -e '"services"' <<<"$out" || true)"
sleep 8
check "the installed manifest is untouched" test "$(manifest_sum)" = "$SUM2"
check "the scratch directory was removed even though the play failed" test "$(scratch_left)" = 0
check "the panel was not restarted or recreated" test "$(cid)" = "$ID2" -a "$(started)" = "$S2"
check "no crash loop: running with 0 restarts" test "$(status):$(restarts)" = running:0
check "healthy" healthy
check "still serving the previous manifest" test "$(serves 'DecaBot Lab')" -ge 1 -a "$(serves 'DecaBot Lab 2')" = 0

say "5. control: the pre-change tasks on the same manifest"
out=$(control "$W/gv-bad.yml") || die "the control play failed before the restart: $out"
sleep 8
check "the panel keeps dying and restarting" test "$(restarts)" -ge 1
check "and its log carries exactly the production error" test -n "$(docker logs panel 2>&1 | grep -F 'invalid services manifest: services.12.auth.fields.6.choices.0: Invalid input' | head -1)"
out=$(play "$W/gv-renamed.yml") || die "the guarded role did not recover the panel: $out"
check "the guarded role puts the good manifest back" test "$(manifest_sum)" = "$SUM2"
check "and the panel is serving again" healthy
ID3=$(cid); S3=$(started)

say "6. panel-deploy shipped a newer image whose schema rejects the manifest on disk"
ship strict
out=$(play "$W/gv-renamed.yml") && die "the play accepted a manifest the pulled image rejects: $out"
check "the check ran against the pulled image and failed on it" grep -q 'Refuse to install a services manifest the panel image rejects' <<<"$out"
check "the running container was not recreated onto it" test "$(cid)" = "$ID3" -a "$(started)" = "$S3"
check "it still runs the previous image" test "$(image_of)" = "$(docker image inspect -f '{{.Id}}' "$REG/$NAME/panel:good")"
check "and serves" healthy

say "7. an image that predates the validator fails closed"
ship old
out=$(play "$W/gv-renamed.yml") && die "the play accepted an image with no validator: $out"
check "the failure carries the runtime's missing-module error" grep -q 'Module not found' <<<"$out"
check "the panel was left alone" test "$(cid)" = "$ID3" -a "$(started)" = "$S3" -a "$(manifest_sum)" = "$SUM2"

say "8. a failed pull does not switch the check off while a local image exists"
ship good
out=$(play "$W/gv-renamed.yml") || die "recovery to the current image failed: $out"
check "the current image is deployed" healthy
docker stop "$NAME-registry" >/dev/null
out=$(play "$W/gv-bad.yml") && die "a failed pull let the bad manifest through: $out"
check "the bad manifest is still refused" grep -q 'services.12.auth.fields.6.choices.0: Invalid input' <<<"$out"
out=$(play "$W/gv-renamed.yml") || die "an unchanged manifest failed with the registry down: $out"
check "an unchanged manifest still succeeds with the registry down" test "$(recap_changed "$out")" = 0
check "the panel is still healthy" healthy

say "all $pass checks passed"
