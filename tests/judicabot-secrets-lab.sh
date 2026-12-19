#!/usr/bin/env bash
# Local proof that roles/judicabot provisions the app's provider keys and settings correctly.
# By hand, like the w1 labs: it needs docker (with compose), ansible-playbook and either root or
# passwordless sudo, and it never touches a real host. Everything runs against a scratch directory,
# a throwaway container and a throwaway network; fake values only.
#
#   bash tests/judicabot-secrets-lab.sh
#
# What it proves: unset variables render nothing; a key becomes a root:1001 0440 file inside a
# directory that the container mounts read-only and reads as uid 1001; rotating the key replaces the
# file and the running container sees it without a recreate (the property a single-file Compose
# secret lacks); clearing a key removes its file; malformed values fail before anything is written;
# settings outside the allowed choices fail by name; a converged re-run changes nothing; no key
# value reaches `docker inspect`.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ROLE=$ROOT/roles/judicabot
IMAGE=${LAB_IMAGE:-busybox:1.36}
NET=judicabot-lab-ingress
PROJECT=judicabot-lab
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

W=$(mktemp -d)
J=$W/judicabot
printf '[defaults]\n' >"$W/ansible.cfg"
export ANSIBLE_CONFIG=$W/ansible.cfg
cd "$W"
COMPOSE=(docker compose -p "$PROJECT" -f "$J/docker-compose.yml" -f "$W/override.yml")
cleanup() {
  docker rm -f judicabot-lab-single >/dev/null 2>&1 || true
  "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  as_root rm -rf "$W"
}
trap cleanup EXIT

say "judicabot secrets lab: $(docker compose version --short 2>/dev/null | sed 's/^/compose /'), $(ansible-playbook --version | head -1)"
docker network create --internal "$NET" >/dev/null

cat >"$W/lab-vars.yml" <<EOF
judicabot_dir: $J
judicabot_host: lab.example.test
judicabot_image: $IMAGE
judicabot_ingress_network: $NET
judicabot_ingress: { network: { IPAM: { Config: [ { Subnet: 10.255.255.0/24 } ] } } }
ssh_allowed_users: "$(id -gn)"
vault_judicabot_password: lab-gate-password-0123
EOF
cat >"$W/lab.yml" <<EOF
---
- hosts: localhost
  connection: local
  gather_facts: false
  vars_files:
    - $ROOT/group_vars/all.yml
    - $ROLE/defaults/main.yml
  tasks:
    - name: lab directory
      file: { path: "{{ judicabot_dir }}", state: directory, mode: "0755" }
    - name: provider keys and settings (the role's real tasks)
      include_tasks: $ROLE/tasks/secrets.yml
    - name: lab env file (the role's real template)
      template: { src: $ROLE/templates/env.j2, dest: "{{ judicabot_dir }}/.env", owner: root, group: "{{ ssh_allowed_users }}", mode: "0640" }
    - name: lab compose file (the role's real template)
      template: { src: $ROLE/templates/docker-compose.yml.j2, dest: "{{ judicabot_dir }}/docker-compose.yml", owner: root, group: "{{ ssh_allowed_users }}", mode: "0644" }
EOF
cat >"$W/override.yml" <<EOF
services:
  judicabot:
    container_name: judicabot-lab
    user: "1001:1001"
    command: ["sh", "-c", "sleep 3600"]
EOF

play() {
  local vars=$1; shift
  ansible-playbook -i localhost, "${BECOME[@]}" "$W/lab.yml" -e "@$W/lab-vars.yml" -e "@$vars" "$@" 2>&1
}
recap_changed() { sed -n 's/.*changed=\([0-9]*\).*/\1/p' <<<"$1" | tail -1; }
cid() { docker inspect -f '{{.Id}}' judicabot-lab; }
inc() { docker exec judicabot-lab sh -c "$1"; }
mode_of() { as_root stat -c '%U:%g %a' "$1"; }

K1=lab-anthropic-key-ONE-0123456789
K2=lab-anthropic-key-TWO-9876543210
K3=lab-anthropic-key-THREE-5555555555
JV=lab-jev-key-0123456789

echo '{}' >"$W/unset.json"
cat >"$W/one.json" <<EOF
{"vault_judicabot_anthropic_api_key": "$K1", "vault_judicabot_jev_api_key": "$JV",
 "vault_judicabot_llm_provider": "anthropic", "vault_judicabot_llm_model": "claude-sonnet-5-5",
 "vault_judicabot_jev_mode": "sombra", "vault_judicabot_jev_model": "jev-latest",
 "vault_judicabot_gemini_api_key": ""}
EOF
sed "s/$K1/$K2/" "$W/one.json" >"$W/two.json"
sed "s/\"$JV\"/\"\"/" "$W/two.json" >"$W/three.json"
sed "s/\"$K2\"/\"has a space\"/" "$W/two.json" >"$W/bad-key.json"
sed 's/"jev-latest"/"bad value;"/' "$W/two.json" >"$W/bad-setting.json"
echo '{"vault_judicabot_llm_provider": "openai"}' >"$W/bad-choice.json"
echo "{\"vault_judicabot_jev_model\": \"$(printf 'm%.0s' $(seq 1 81))\"}" >"$W/long-model.json"
echo '{"judicabot_own_providers": "bloqueados"}' >"$W/blocked.json"
echo '{"judicabot_own_providers": "maybe"}' >"$W/bad-policy.json"

say "0. check mode before the directory exists must not fail or create anything"
out=$(play "$W/one.json" --check) || die "check mode failed: $out"
check "dry run created nothing" test ! -e "$J/secrets"

say "1. nothing provisioned renders nothing"
out=$(play "$W/unset.json") || die "unset run failed: $out"
check "secrets directory is root:1001 0750" test "$(mode_of "$J/secrets")" = "root:1001 750"
check "no key file exists" test -z "$(as_root ls -A "$J/secrets")"
check ".env has no *_FILE and no provider setting" test -z "$(grep -E '_API_KEY_FILE|TUTELA2_(PROVEEDOR_LLM|MODELO|GEMINI|JEV)' "$J/.env" || true)"
check ".env carries only the default policy line" grep -qx 'TUTELA2_PROVEEDORES_PROPIOS=permitidos' "$J/.env"
check "compose mounts the directory read-only" grep -qF "$J/secrets:/run/secrets:ro" "$J/docker-compose.yml"
"${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "compose up failed"
check "container runs as uid 1001" test "$(inc 'id -u')" = 1001
ID1=$(cid)

say "2. provision an Anthropic key, a Jev key and settings"
out=$(play "$W/one.json") || die "provision run failed: $out"
check "anthropic key file is root:1001 0440" test "$(mode_of "$J/secrets/anthropic_api_key")" = "root:1001 440"
check "jev key file is root:1001 0440" test "$(mode_of "$J/secrets/jev_api_key")" = "root:1001 440"
check "empty gemini variable renders no file" test ! -e "$J/secrets/gemini_api_key"
check ".env points the app at the files" grep -qx 'ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic_api_key' "$J/.env"
check ".env has no GEMINI_API_KEY_FILE" test -z "$(grep GEMINI_API_KEY_FILE "$J/.env" || true)"
check ".env carries the settings" grep -qx 'TUTELA2_JEV_MODO=sombra' "$J/.env"
check ".env never contains a key value" test -z "$(grep -F -e "$K1" -e "$JV" "$J/.env" || true)"
"${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "compose up failed"
ID2=$(cid)
check "the env change recreated the container once" test "$ID1" != "$ID2"
check "uid 1001 reads the key through the mount" test "$(inc 'cat /run/secrets/anthropic_api_key')" = "$K1"
check "container env names the file, not the key" test -n "$(docker exec judicabot-lab env | grep -x 'ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic_api_key')"
check "docker inspect never shows a key value" test -z "$(docker inspect judicabot-lab | grep -F -e "$K1" -e "$JV" || true)"

say "3. a converged re-run changes nothing"
out=$(play "$W/one.json") || die "re-run failed: $out"
check "changed=0" test "$(recap_changed "$out")" = 0

say "4. rotate the Anthropic key"
INODE_JEV=$(as_root stat -c %i "$J/secrets/jev_api_key")
INODE_ANT=$(as_root stat -c %i "$J/secrets/anthropic_api_key")
out=$(play "$W/two.json") || die "rotation run failed: $out"
check "only the rotated file was replaced" test "$(as_root stat -c %i "$J/secrets/anthropic_api_key")" != "$INODE_ANT" -a "$(as_root stat -c %i "$J/secrets/jev_api_key")" = "$INODE_JEV"
"${COMPOSE[@]}" up -d >/dev/null 2>&1 || die "compose up failed"
check "no container recreate" test "$(cid)" = "$ID2"
check "the running container reads the new key at once" test "$(inc 'cat /run/secrets/anthropic_api_key')" = "$K2"
out=$(play "$W/two.json") || die "re-run failed: $out"
check "re-run after rotation: changed=0" test "$(recap_changed "$out")" = 0

say "5. clear the Jev key"
out=$(play "$W/three.json") || die "clear run failed: $out"
check "the file is gone on the host" test ! -e "$J/secrets/jev_api_key"
check "and gone inside the running container" test "$(inc 'test -e /run/secrets/jev_api_key && echo yes || echo no')" = no
check ".env loses JEV_API_KEY_FILE" test -z "$(grep JEV_API_KEY_FILE "$J/.env" || true)"
check "the anthropic key is untouched" test "$(as_root cat "$J/secrets/anthropic_api_key")" = "$K2"

say "6. malformed values fail before anything is written"
before=$(as_root sha256sum "$J/secrets/anthropic_api_key" "$J/.env")
out=$(play "$W/bad-key.json") && die "a key with a space was accepted"
check "the failure names the variable, not the value" test -n "$(grep -F ANTHROPIC_API_KEY_FILE <<<"$out")" -a -z "$(grep -F 'has a space' <<<"$out")"
out=$(play "$W/bad-setting.json") && die "a setting with ; was accepted"
check "a setting that would break .env is refused" test -n "$(grep -F TUTELA2_JEV_MODO <<<"$out" || true)" -o -n "$(grep -F TUTELA2_JEV_MODELO <<<"$out" || true)"
out=$(play "$W/two.json" -e "@$W/bad-choice.json") && die "a provider outside the allowed choices was accepted"
check "a provider outside the allowed choices is refused, naming it" test -n "$(grep -F TUTELA2_PROVEEDOR_LLM <<<"$out")"
out=$(play "$W/two.json" -e "@$W/long-model.json") && die "an 81-character Jev model id was accepted"
check "a Jev model id over 80 characters is refused" test -n "$(grep -F TUTELA2_JEV_MODELO <<<"$out")"
out=$(play "$W/bad-policy.json") && die "an unknown own-provider policy was accepted"
check "an unknown own-provider policy is refused" test -n "$(grep -F judicabot_own_providers <<<"$out")"
check "nothing changed on disk" test "$(as_root sha256sum "$J/secrets/anthropic_api_key" "$J/.env")" = "$before"

say "7. the policy switch"
out=$(play "$W/blocked.json" -e "@$W/three.json") || die "blocked run failed: $out"
check ".env blocks own providers" grep -qx 'TUTELA2_PROVEEDORES_PROPIOS=bloqueados' "$J/.env"

say "8. control: a single-file bind mount of the same key goes stale after the same rotation"
echo "{\"vault_judicabot_anthropic_api_key\": \"$K3\"}" >"$W/four.json"
docker run -d --name judicabot-lab-single --user 1001:1001 -v "$J/secrets/anthropic_api_key:/run/one:ro" "$IMAGE" sleep 3600 >/dev/null
check "the single-file mount starts on the current key" test "$(docker exec judicabot-lab-single cat /run/one)" = "$K2"
out=$(play "$W/three.json" -e "@$W/four.json") || die "second rotation failed: $out"
check "the directory mount sees the third key" test "$(inc 'cat /run/secrets/anthropic_api_key')" = "$K3"
check "the single-file mount still shows the old key (why the role mounts the directory)" test "$(docker exec judicabot-lab-single cat /run/one)" = "$K2"

say "judicabot secrets lab: $pass checks passed"
