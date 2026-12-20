#!/usr/bin/env bash
# Local proof of the jenkins-config job: Jenkins configuration reaches a running Jenkins by a JCasC
# reload on a push to main, without a restart, and only when something Jenkins reads changed. By
# hand, like the other labs: it needs docker (with compose), ansible-playbook, git, curl, python3 and
# root or passwordless sudo, and it never touches a real host or the real vault. It builds the real
# Jenkins image from roles/jenkins/files, runs the real jenkins role against a scratch directory (the
# role's compose file, handlers and templates, plus an override that publishes a port and mounts a
# local bare repo as "GitHub"), seeds that repo with this checkout and a throwaway vault, and drives
# the real jobs from casc.yml.j2 with GitHub push webhooks. The container is called `jenkins` (the
# compose file hardcodes it), so the lab refuses to run beside one.
#
#   bash tests/jenkins-config-lab.sh                 # whole lab, about 25 minutes
#   LAB_KEEP=1 bash tests/jenkins-config-lab.sh      # leave Jenkins and the scratch directory up
#
# What it proves (BASE is the merge-base with origin/main, standing in for the Jenkins that is live
# before this change):
#   1. the role of BASE brings Jenkins up as it is today (global PANEL_* env, no jenkins-config);
#   2. the first run of this change's jenkins-playbook.yml restarts Jenkins as it always did, removes
#      the PANEL_* env, makes the new jenkins-config job visible (a job added during a restart
#      answers 404 until JCasC is applied once more) and records the restart stamp;
#   3. the first push after the job exists starts it once, whatever it touches (Git has no revision to
#      compare with yet) and the build finds nothing to apply; from then on an unrelated merge (judicabot
#      role, a panel field in group_vars, panel code) does not start jenkins-config at all, and does not reload;
#   4. a Jenkins merge (a global env var, a Job DSL parameter) applies by reload while another job's
#      build is running: that build finishes green, Jenkins' StartedAt is unchanged, the env var and
#      the parameter are live; and an apply that finds s1-deploy running waits for it first;
#   5. re-runs change nothing: a no-op edit and an unrelated vault edit start the job, find the
#      rendered file identical to what Jenkins runs, and neither reload nor touch the file; a vault
#      value the template embeds is applied by reload;
#   6. a plugins.txt or Dockerfile change is refused with the manual-run message and applies nothing;
#   7. a configuration Jenkins rejects (an unknown key; a Job DSL error that only fails at reload) is
#      refused or rolled back: the file on disk is the one Jenkins runs, and Jenkins is untouched;
#   8. the manual playbook run afterwards finds nothing to change (the render in the container is
#      byte-identical to the one on the host) and does not restart Jenkins.
#   9. the five app jobs (miplata, categorizer, decabot, brujula, huella) are defined but disabled while their
#      *_enabled switch in app-switches.yml is false: they refuse a build and a push to their repository starts
#      none (while the same push starts miplata-deploy once its switch is on); the other jobs stay enabled; a push
#      that only flips one switch starts s1-deploy and jenkins-config, which enables that job by reload, without
#      a restart, and the rendered configuration differs by that one disabled(...) line; flipping it back
#      disables the job again. (An unrelated edit of group_vars/all.yml starts neither the job nor anything
#      else: step 3's second half.)
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)
PORT=${LAB_PORT:-18080}
URL=http://127.0.0.1:$PORT
ADMIN_PW=lab-admin-password-1234
VAULT_PW=lab-vault-password-1234
export PYTHONWARNINGS=ignore ANSIBLE_NOCOLOR=1 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False
unset ANSIBLE_VAULT_PASSWORD_FILE

pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }
step() { say ""; say "== $*"; }

for tool in docker ansible-playbook git curl python3 ssh-keygen; do command -v "$tool" >/dev/null || die "$tool is required"; done
docker compose version >/dev/null 2>&1 || die "docker compose is required"
if [ "$(id -u)" = 0 ]; then
  as_root() { "$@"; }
  BECOME=()
else
  sudo -n true 2>/dev/null || die "root or passwordless sudo is required (the role writes root-owned files)"
  as_root() { sudo -n "$@"; }
  BECOME=(--become)
fi
docker inspect jenkins >/dev/null 2>&1 && die "a container named jenkins exists; the role's compose file hardcodes that name, so this lab will not run beside it"
curl -s -o /dev/null --max-time 2 "$URL/login" && die "something already answers on $URL; set LAB_PORT"

LAB=${LAB_DIR:-$(mktemp -d)}
mkdir -p "$LAB"
BASE_REF=${BASE_REF:-$(git -C "$ROOT" merge-base HEAD origin/main 2>/dev/null || git -C "$ROOT" rev-parse HEAD~1)}
made_network=0
cleanup() {
  if [ "${LAB_KEEP:-0}" = 1 ]; then say "kept: Jenkins on $URL (admin / $ADMIN_PW), scratch in $LAB"; return; fi
  docker rm -f jenkins >/dev/null 2>&1 || true
  [ "$made_network" = 0 ] || docker network rm proxy >/dev/null 2>&1 || true
  if as_root crontab -u root -l 2>/dev/null | grep -qE 'jenkins-docker-weekly-prune|jenkins-docker-prune'; then
    as_root crontab -u root -l | grep -vE 'jenkins-docker-weekly-prune|jenkins-docker-prune' | as_root crontab -u root - 2>/dev/null || true
  fi
  as_root rm -f /usr/local/sbin/jenkins-docker-prune
  as_root rm -rf "$LAB"
}
trap cleanup EXIT

docker network inspect proxy >/dev/null 2>&1 || { docker network create proxy >/dev/null; made_network=1; }

say "jenkins-config lab: $(docker compose version --short 2>/dev/null | sed 's/^/compose /'), $(ansible-playbook --version | head -1), base $BASE_REF, head $(git -C "$ROOT" rev-parse --short HEAD)"

BASE=$LAB/base
NEW=$LAB/new
ORIGIN=$LAB/origin.git
APPREPO=$LAB/miplata.git
WORK=$LAB/work
OPT=$LAB/opt/jenkins
DATA=$OPT/data
# The lab keeps Jenkins' files under the scratch directory. The job's ansible reads the same group_vars
# the operator's does, so the lab's paths go there (as they would in production, where the role
# defaults are the same on both sides); without it the restart fingerprint would differ by design.
lab_paths() {
  grep -q '^jenkins_data_dir:' "$WORK/group_vars/all.yml" || printf '\njenkins_dir: %s\njenkins_data_dir: %s\n' "$OPT" "$DATA" >>"$WORK/group_vars/all.yml"
}
setup_lab() {
# ---- the two trees: BASE (live today) and NEW (this checkout, tracked and untracked files) ----
mkdir -p "$BASE" "$NEW"
git -C "$ROOT" archive "$BASE_REF" | tar -x -C "$BASE"
(cd "$ROOT" && git ls-files -co --exclude-standard -z | xargs -0 -I{} cp --parents {} "$NEW")

# ---- throwaway vault: vault.yml.example with the values the lab needs ----
ssh-keygen -q -t ed25519 -N '' -C lab -f "$LAB/key" >/dev/null
printf '%s' "$VAULT_PW" >"$LAB/vault-pass"
chmod 600 "$LAB/vault-pass"
python3 - "$ROOT/vault.yml.example" "$LAB" "$ADMIN_PW" "$VAULT_PW" <<'PY'
import re, sys
example, lab, admin, vault = sys.argv[1:5]
key = open(f"{lab}/key").read()
out = []
lines = open(example).read().split("\n")
i = 0
overrides = {"vault_jenkins_admin_password": admin, "vault_ansible_vault_password": vault, "vault_domain": "lab.example.test", "vault_main_vps_ip": "192.0.2.10", "vault_jenkins_vps_ip": "192.0.2.11"}
while i < len(lines):
    m = re.match(r"^(vault_[a-z0-9_]+):(.*)$", lines[i])
    if m and m.group(1) in overrides:
        out.append(f'{m.group(1)}: "{overrides[m.group(1)]}"')
    elif m and m.group(1).endswith("_ssh_key") and m.group(2).strip() == "|":
        out.append(f"{m.group(1)}: |")
        out.extend("  " + l for l in key.rstrip("\n").split("\n"))
        i += 1
        while i < len(lines) and (lines[i].startswith("  ") or lines[i] == ""):
            i += 1
        continue
    else:
        out.append(lines[i])
    i += 1
open(f"{lab}/vault.plain.yml", "w").write("\n".join(out))
PY
encrypt_vault() { ansible-vault encrypt --vault-password-file "$LAB/vault-pass" --output "$1" "$LAB/vault.plain.yml" >/dev/null 2>&1; }

# ---- "GitHub": a bare repo that holds the lab's copy of this checkout, plus the stubs ----
git init -q --bare --initial-branch=main "$ORIGIN"
git init -q --initial-branch=main "$WORK"
git -C "$WORK" config user.name lab && git -C "$WORK" config user.email lab@example.test
(cd "$NEW" && tar -cf - .) | tar -xf - -C "$WORK"
encrypt_vault "$WORK/vault.yml"
lab_paths
# s1-deploy and panel-secrets cannot run for real (no VPS, no GitHub): their pipelines become sleeps
# whose length the lab sets in /var/jenkins_home/lab/. The jobs themselves are the real ones from casc.yml.j2.
cat >"$WORK/Jenkinsfile" <<'EOF'
pipeline { agent any; stages { stage('Deploy stand-in') { steps { sh 'echo s1-deploy stand-in; s=$(cat /var/jenkins_home/lab/deploy-sleep 2>/dev/null || echo 0); sleep "$s"; echo s1-deploy done' } } } }
EOF
cat >"$WORK/infra/jenkins/panel-secrets.Jenkinsfile" <<'EOF'
pipeline { agent any; stages { stage('Long build stand-in') { steps { sh 'echo "start LAB_ENV=${LAB_ENV:-unset} PANEL_SECRET_VARS=${PANEL_SECRET_VARS:-unset}"; s=$(cat /var/jenkins_home/lab/secrets-sleep 2>/dev/null || echo 1); sleep "$s"; echo finished-ok' } } } }
EOF
git -C "$WORK" add -A && git -C "$WORK" commit -q -m "lab seed" && git -C "$WORK" remote add origin "$ORIGIN" && git -C "$WORK" push -q origin main
# "GitHub" for the miplata repository too, so that miplata-deploy has something to build when it is enabled
git init -q --bare --initial-branch=master "$APPREPO"
APPSEED=$(mktemp -d)
git init -q --initial-branch=master "$APPSEED"
git -C "$APPSEED" config user.name lab && git -C "$APPSEED" config user.email lab@example.test
mkdir -p "$APPSEED/infra/jenkins"
cat >"$APPSEED/infra/jenkins/Jenkinsfile" <<'EOF'
pipeline { agent any; stages { stage('App build stand-in') { steps { sh 'echo miplata-deploy stand-in' } } } }
EOF
git -C "$APPSEED" add -A && git -C "$APPSEED" commit -q -m "app seed" && git -C "$APPSEED" remote add origin "$APPREPO" && git -C "$APPSEED" push -q origin master
rm -rf "$APPSEED"

# ---- running the real role (BASE or NEW) the way an operator runs jenkins-playbook.yml ----
as_root mkdir -p "$DATA/.ssh" "$DATA/lab"
as_root chown -R 1000:1000 "$DATA"
printf 'lab.example.test ssh-ed25519 AAAA\n' | as_root tee "$DATA/.ssh/known_hosts" >/dev/null
printf '[url "/lab/origin.git"]\n\tinsteadOf = git@github.com:GonzMenSeb/vps-infrastructure.git\n[url "/lab/miplata.git"]\n\tinsteadOf = git@github.com:GonzMenSeb/miplata.git\n[safe]\n\tdirectory = *\n' | as_root tee "$DATA/.gitconfig" >/dev/null
as_root chown 1000:1000 "$DATA/.gitconfig" "$DATA/.ssh/known_hosts"
as_root mkdir -p "$OPT"
cat <<EOF | as_root tee "$OPT/docker-compose.override.yml" >/dev/null
services:
  jenkins:
    ports: ["127.0.0.1:$PORT:8080"]
    volumes: ["$ORIGIN:/lab/origin.git:ro", "$APPREPO:/lab/miplata.git:ro"]
EOF
cat >"$LAB/role.yml" <<'EOF'
---
- hosts: localhost
  connection: local
  gather_facts: false
  vars_files:
    - "{{ lab_tree }}/group_vars/all.yml"
    - ["{{ lab_tree }}/app-switches.yml", "{{ lab_work }}/vault.yml"]
    - "{{ lab_work }}/vault.yml"
  roles:
    - jenkins
EOF
}
commit() { git -C "$WORK" add -A && git -C "$WORK" commit -q -m "$1" && git -C "$WORK" push -q origin main; }
run_role() { # run_role <tree> -> real run of the role, output in $LAB/role.log
  local tree=$1
  printf '[defaults]\nroles_path = %s/roles\nhost_key_checking = False\n' "$tree" >"$LAB/ansible.cfg"
  ANSIBLE_CONFIG=$LAB/ansible.cfg ansible-playbook "${BECOME[@]}" -i localhost, --vault-password-file "$LAB/vault-pass" \
    -e "lab_tree=$tree" -e "lab_work=$WORK" -e "jenkins_dir=$OPT" -e "jenkins_data_dir=$DATA" "$LAB/role.yml" >"$LAB/role.log" 2>&1 \
    || { tail -n 40 "$LAB/role.log" >&2; die "the role run failed (see above)"; }
}

# ---- talking to the lab Jenkins ----
J() { curl -gsS --max-time 60 -u "admin:$ADMIN_PW" "$@"; }
jpost() { local path=$1 jar=$LAB/jar crumb; shift; rm -f "$jar"
  crumb=$(J -c "$jar" "$URL/crumbIssuer/api/json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["crumb"])')
  J -b "$jar" -H "Jenkins-Crumb: $crumb" -X POST "$@" "$URL$path"; }
code() { J -o /dev/null -w '%{http_code}' "$@" || true; }
started_at() { docker inspect -f '{{.State.StartedAt}}' jenkins; }
executors() { J "$URL/computer/api/json?tree=computer[numExecutors]" | python3 -c 'import json,sys; print(sum(c["numExecutors"] for c in json.load(sys.stdin)["computer"]))'; }
last_build() { J "$URL/job/$1/api/json?tree=lastBuild[number]" | python3 -c 'import json,sys; d=json.load(sys.stdin)["lastBuild"]; print(d["number"] if d else 0)'; }
buildable_of() { J "$URL/job/$1/api/json?tree=buildable" | python3 -c 'import json,sys; print(json.load(sys.stdin)["buildable"])'; }
push_webhook_for() { # push_webhook_for <owner/repo> -> HTTP code of a GitHub push webhook for that repository
  local full=$1 name=${1#*/}
  curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X POST "$URL/github-webhook/" -H 'Content-Type: application/json' -H 'X-GitHub-Event: push' \
    -H "X-GitHub-Delivery: $(python3 -c 'import uuid; print(uuid.uuid4())')" -d "{\"ref\":\"refs/heads/master\",\"after\":\"1111111111111111111111111111111111111111\",\"before\":\"0000000000000000000000000000000000000000\",\"repository\":{\"id\":2,\"name\":\"$name\",\"full_name\":\"$full\",\"private\":true,\"owner\":{\"login\":\"GonzMenSeb\",\"name\":\"GonzMenSeb\"},\"html_url\":\"https://github.com/$full\",\"url\":\"https://github.com/$full\",\"clone_url\":\"https://github.com/$full.git\",\"ssh_url\":\"git@github.com:$full.git\",\"git_url\":\"git://github.com/$full.git\"},\"pusher\":{\"name\":\"lab\"},\"sender\":{\"login\":\"lab\"}}"
}
build_result() { J "$URL/job/$1/$2/api/json?tree=result,building" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("BUILDING" if d["building"] else d["result"])'; }
build_time() { J "$URL/job/$1/$2/api/json?tree=timestamp,duration" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["timestamp"], d["timestamp"]+d["duration"])'; }
console() { J "$URL/job/$1/$2/consoleText"; }
reloads() { docker logs jenkins 2>&1 | grep -c 'createOrUpdateConfig for s1-deploy' || true; }
live_sha() { sha256sum "$DATA/casc.yml" | cut -d' ' -f1; }
wait_for() { local t=$1; shift; local end=$((SECONDS + t)); until "$@" >/dev/null 2>&1; do [ "$SECONDS" -lt "$end" ] || return 1; sleep 3; done; }
jenkins_up() { [ "$(code "$URL/login")" = 200 ]; }
finished() { [ "$(build_result "$1" "$2")" != BUILDING ]; }
env_in_job() { J "$URL/job/$1/$2/consoleText" | grep -q "$3"; }
webhook() {
  local sha; sha=$(git -C "$WORK" rev-parse HEAD)
  curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X POST "$URL/github-webhook/" -H 'Content-Type: application/json' -H 'X-GitHub-Event: push' \
    -H "X-GitHub-Delivery: $(python3 -c 'import uuid; print(uuid.uuid4())')" -d "{\"ref\":\"refs/heads/main\",\"after\":\"$sha\",\"before\":\"0000000000000000000000000000000000000000\",\"repository\":{\"id\":1,\"name\":\"vps-infrastructure\",\"full_name\":\"GonzMenSeb/vps-infrastructure\",\"private\":true,\"owner\":{\"login\":\"GonzMenSeb\",\"name\":\"GonzMenSeb\"},\"html_url\":\"https://github.com/GonzMenSeb/vps-infrastructure\",\"url\":\"https://github.com/GonzMenSeb/vps-infrastructure\",\"clone_url\":\"https://github.com/GonzMenSeb/vps-infrastructure.git\",\"ssh_url\":\"git@github.com:GonzMenSeb/vps-infrastructure.git\",\"git_url\":\"git://github.com/GonzMenSeb/vps-infrastructure.git\"},\"pusher\":{\"name\":\"lab\"},\"sender\":{\"login\":\"lab\"}}"
}
# push the commit just made: tell Jenkins, as GitHub would
publish() { local c; c=$(webhook); [ "$c" = 200 ] || die "the webhook was answered HTTP $c"; }

setup_lab
stop_after() { [ "${LAB_STOP_AFTER:-99}" -gt "$1" ] || { say "stopping after step $1 (LAB_STOP_AFTER)"; exit 0; }; }

# helpers for the scenarios ------------------------------------------------------------------
wait_build_after() { # job number-before timeout -> prints the new build number once it exists
  local job=$1 before=$2 t=$3 end=$((SECONDS + $3)) n
  while [ "$SECONDS" -lt "$end" ]; do
    n=$(last_build "$job"); if [ "$n" -gt "$before" ]; then echo "$n"; return 0; fi; sleep 3
  done
  return 1
}
queued() { J "$URL/queue/api/json?tree=items[task[name]]" | python3 -c 'import json,sys; print(" ".join(i["task"]["name"] for i in json.load(sys.stdin)["items"]))'; }
not_queued() { ! queued | grep -qw "$1"; }
wait_done() { wait_for "$3" finished "$1" "$2"; }
secrets_build() { # starts panel-secrets with the given stand-in sleep; prints its number
  printf '%s' "$1" | as_root tee "$DATA/lab/secrets-sleep" >/dev/null
  local before; before=$(last_build panel-secrets)
  jpost "/job/panel-secrets/buildWithParameters?VAR_NAME=lab" -o /dev/null
  wait_build_after panel-secrets "$before" 120
}
set_sleep() { printf '%s' "$2" | as_root tee "$DATA/lab/$1" >/dev/null; as_root chown 1000:1000 "$DATA/lab/$1"; }
jc_run() { # waits for the jenkins-config build that the last publish started; prints its number
  local n; n=$(wait_build_after jenkins-config "$1" 240) || return 1
  wait_done jenkins-config "$n" 600 || return 1
  echo "$n"
}
jc_text() { console jenkins-config "$1"; }
# The console is read into a variable before grep: "grep -q" exits at its first match, curl then fails writing to the
# closed pipe, and under pipefail that failure made a console that DOES hold the text read as not holding it (and made
# console_lacks pass on a console that does). It failed step 8 in two of three full runs.
failed_with() {
  local r out; r=$(build_result jenkins-config "$1"); out=$(console jenkins-config "$1")
  if [ "$r" = FAILURE ] && grep -qF -- "$2" <<<"$out"; then return 0; fi
  say "    (jenkins-config build $1 ended $r without '$2'; end of its console:)" >&2
  grep -v '^\[Pipeline\]' <<<"$out" | tail -n 12 | cut -c1-200 >&2
  return 1
}
succeeded_with() { local out; out=$(console jenkins-config "$1"); [ "$(build_result jenkins-config "$1")" = SUCCESS ] && grep -qF -- "$2" <<<"$out"; }
console_lacks() { local out; out=$(console "$1" "$2"); ! grep -qF -- "$3" <<<"$out"; }
casc_edit() { python3 - "$WORK/roles/jenkins/templates/casc.yml.j2" "$@" <<'PY'
import sys
path, old, new = sys.argv[1:4]
s = open(path).read()
assert old in s, old
open(path, "w").write(s.replace(old, new, 1))
PY
}
ENV_ANCHOR='          - key: "PANEL_SECRETS_REPO"'

# =============================================================================================
step "1. the Jenkins that is live today: the role of $BASE_REF brings it up"
run_role "$BASE"
wait_for 240 jenkins_up || die "Jenkins did not come up"
check "Jenkins answers and the admin from the vault can sign in" [ "$(code "$URL/api/json")" = 200 ]
check "the live casc carries the old PANEL_SECRET_VARS global env var" grep -q 'key: "PANEL_SECRET_VARS"' "$DATA/casc.yml"
check "there is no jenkins-config job yet" [ "$(code "$URL/job/jenkins-config/api/json")" = 404 ]
check "there is no restart stamp yet" [ ! -e "$DATA/.ansible-restart-fingerprint" ]
check "it runs the 2 executors of today" [ "$(executors)" = 2 ]
BASE_DEPLOY_JOB=s1-deploy
grep -q "pipelineJob('vps-deploy')" "$BASE/roles/jenkins/templates/casc.yml.j2" && BASE_DEPLOY_JOB=vps-deploy
for j in "$BASE_DEPLOY_JOB" panel-secrets panel-deploy; do check "$j is defined by casc" [ "$(code "$URL/job/$j/api/json")" = 200 ]; done
stop_after 1

# =============================================================================================
step "2. the first run of this change's jenkins-playbook.yml (restarts Jenkins as it always did)"
before_start=$(started_at)
run_role "$NEW"
wait_for 240 jenkins_up || die "Jenkins did not come back after the first run"
check "the run restarted Jenkins, as the playbook always did when casc changes" [ "$(started_at)" != "$before_start" ]
check "the PANEL_* policy env vars are gone from the casc Jenkins runs" bash -c "! grep -q 'PANEL_SECRET_VARS\\|PANEL_HASH_VARS\\|PANEL_CLEARABLE_VARS\\|PANEL_SECRET_MIN' '$DATA/casc.yml'"
check "the restart stamp is recorded" [ -s "$DATA/.ansible-restart-fingerprint" ]
check "the casc of this change gives the node 3 executors" [ "$(executors)" = 3 ]
check "the housekeeping script is installed" [ -x /usr/local/sbin/jenkins-docker-prune ]
check "and the weekly cron job calls it instead of a bare docker system prune" bash -c "$(declare -f as_root); as_root crontab -u root -l | grep -A1 'Ansible: jenkins-docker-weekly-prune' | grep -q 'usr/local/sbin/jenkins-docker-prune'"
check "jenkins-config is visible after the run (a job added during a restart would answer 404 without the reload handler)" [ "$(code "$URL/job/jenkins-config/api/json")" = 200 ]
check "the playbook output shows the reload that followed the restart" grep -q 'reload jenkins configuration after a restart' "$LAB/role.log"
APP_JOBS="miplata-deploy categorizer-deploy decabot-deploy brujula-deploy huella-deploy"
for j in $APP_JOBS; do
  check "$j is defined and disabled while its app is off" [ "$(buildable_of "$j")" = False ]
  check "$j refuses a build (HTTP 409)" [ "$(jpost "/job/$j/build" -o /dev/null -w '%{http_code}')" = 409 ]
done
for j in s1-deploy judicabot-deploy panel-deploy panel-secrets panel-tailnet jenkins-config; do check "$j stays enabled" [ "$(buildable_of "$j")" = True ]; done
for r in miplata miplata-categorizer Los-Prompteros-Project corosBot; do
  [ "$(push_webhook_for "GonzMenSeb/$r")" = 200 ] || die "the webhook for $r was refused"
done
sleep 15
for j in $APP_JOBS; do
  check "a push webhook for its repository starts no build of $j" [ "$(last_build "$j")" = 0 ]
  check "and queues nothing for it" not_queued "$j"
done
stop_after 2

# =============================================================================================
step "3. the first push after the job exists starts one baseline build (Git has no revision to compare with yet); it finds nothing to apply"
START0=$(started_at)
set_sleep deploy-sleep 0
before=$(last_build jenkins-config)
echo "# lab: the first push after the manual run" >>"$WORK/roles/judicabot/tasks/main.yml"
commit "lab: the first push after the manual run, unrelated to Jenkins"
publish
n=$(jc_run "$before") || die "the first push did not start a jenkins-config baseline build"
ok "even an unrelated first push starts the job once (build $n)"
check "it succeeded" [ "$(build_result jenkins-config "$n")" = SUCCESS ]
check "it found the file byte-identical to what the host's ansible installed (nothing to apply, no reload)" grep -q 'Jenkins already runs the configuration' <(jc_text "$n")
check "its log holds neither the admin password nor the vault password" console_lacks jenkins-config "$n" "$ADMIN_PW"
check "(vault password)" console_lacks jenkins-config "$n" "$VAULT_PW"
RELOADS0=$(reloads)
SHA0=$(live_sha)
stop_after 3

# =============================================================================================
step "4. an unrelated merge (judicabot role, a panel field in group_vars, panel code) does not start jenkins-config"
echo "# lab: unrelated edit" >>"$WORK/roles/judicabot/tasks/main.yml"
python3 - "$WORK/group_vars/all.yml" <<'PY'
import re, sys
p = sys.argv[1]
s = open(p).read()
m = re.search(r"^(\s+label: )(\S.*)$", s, re.M)
assert m
open(p, "w").write(s[:m.start()] + m.group(1) + m.group(2) + " (lab)" + s[m.end():])
PY
echo "// lab: unrelated edit" >>"$WORK/panel/src/server.ts"
commit "lab: unrelated merge"
jc_before=$(last_build jenkins-config)
dep_before=$(last_build s1-deploy)
publish
d=$(wait_build_after s1-deploy "$dep_before" 120) || die "the webhook did not start s1-deploy (it has no path filter)"
ok "the same push did start s1-deploy ($d), so the webhook reached Jenkins and every job polled"
wait_done s1-deploy "$d" 120 || die "s1-deploy stand-in did not finish"
sleep 50
check "jenkins-config was not queued" not_queued jenkins-config
check "jenkins-config has no new build, after longer than its 30 s quiet period" [ "$(last_build jenkins-config)" = "$jc_before" ]
check "Jenkins was not reloaded" [ "$(reloads)" = "$RELOADS0" ]
check "the file Jenkins runs is untouched" [ "$(live_sha)" = "$SHA0" ]
stop_after 4

# =============================================================================================
step "5. a Jenkins merge applies by reload while another job's build is running"
set_sleep deploy-sleep 0
long=$(secrets_build 150) || die "could not start the long panel-secrets build"
wait_for 60 env_in_job panel-secrets "$long" 'start LAB_ENV=unset PANEL_SECRET_VARS=unset' || die "the long build did not start"
ok "a long panel-secrets build ($long) is running; it started with no LAB_ENV and no PANEL_SECRET_VARS"
casc_edit "$ENV_ANCHOR" '          - key: "LAB_ENV"
            value: "two"
'"$ENV_ANCHOR"
casc_edit "stringParam('VAR_NAME'" "stringParam('LAB_PARAM', 'x', 'added by the lab')
          stringParam('VAR_NAME'"
casc_edit '  numExecutors: 3' '  numExecutors: 4'
commit "lab: a global env var, a Job DSL parameter and the executor count"
jc_before=$(last_build jenkins-config)
dep_before=$(last_build s1-deploy)
publish
d=$(wait_build_after s1-deploy "$dep_before" 120) || die "s1-deploy was not started"
n=$(jc_run "$jc_before") || die "jenkins-config did not start and finish"
check "jenkins-config succeeded" [ "$(build_result jenkins-config "$n")" = SUCCESS ]
check "it reloaded the configuration" grep -q 'Jenkins reloaded its configuration' <(jc_text "$n")
check "s1-deploy was idle, so it did not wait" grep -q 's1-deploy was already idle' <(jc_text "$n")
wait_done panel-secrets "$long" 300 || die "the long build never finished"
check "the running build finished successfully" [ "$(build_result panel-secrets "$long")" = SUCCESS ]
check "and ran to the end" grep -q finished-ok <(console panel-secrets "$long")
check "Jenkins was reloaded exactly once" [ "$(reloads)" = "$((RELOADS0 + 1))" ]
check "Jenkins was never restarted: StartedAt is unchanged" [ "$(started_at)" = "$START0" ]
check "the new executor count (4) is live" [ "$(executors)" = 4 ]
check "the new Job DSL parameter is live" bash -c "J() { curl -gsS -u admin:$ADMIN_PW \"\$@\"; }; J '$URL/job/panel-secrets/api/json?tree=property[parameterDefinitions[name]]' | grep -q LAB_PARAM"
set_sleep secrets-sleep 1
b=$(secrets_build 1) || die "could not start a panel-secrets build"
wait_done panel-secrets "$b" 120 || die "the new build did not finish"
check "a build started after the reload sees the new global env var" grep -q 'start LAB_ENV=two PANEL_SECRET_VARS=unset' <(console panel-secrets "$b")
check "the file on disk is the one Jenkins runs" grep -q 'key: "LAB_ENV"' "$DATA/casc.yml"

step "5b. the apply waits for a running s1-deploy and then applies"
set_sleep deploy-sleep 70
casc_edit "'added by the lab'" "'added by the lab, edited'"
commit "lab: a Job DSL parameter description"
jc_before=$(last_build jenkins-config)
dep_before=$(last_build s1-deploy)
publish
d=$(wait_build_after s1-deploy "$dep_before" 120) || die "s1-deploy was not started"
n=$(jc_run "$jc_before") || die "jenkins-config did not start and finish"
check "jenkins-config succeeded" [ "$(build_result jenkins-config "$n")" = SUCCESS ]
check "it saw s1-deploy running and waited for it" grep -q 'Waited for s1-deploy' <(jc_text "$n")
check "it kept retrying while s1-deploy ran" grep -q 'RETRYING.*Wait until s1-deploy' <(jc_text "$n")
read -r _ dep_end <<<"$(build_time s1-deploy "$d")"
read -r _ jc_end <<<"$(build_time jenkins-config "$n")"
check "and finished after s1-deploy did" [ "$jc_end" -gt "$dep_end" ]
check "the edited Job DSL parameter description is live" bash -c "curl -gsS -u admin:$ADMIN_PW '$URL/job/panel-secrets/api/json?tree=property[parameterDefinitions[name,description]]' | grep -q 'added by the lab, edited'"
check "Jenkins has been reloaded exactly twice so far" [ "$(reloads)" = "$((RELOADS0 + 2))" ]
check "and never restarted: StartedAt is unchanged" [ "$(started_at)" = "$START0" ]
set_sleep deploy-sleep 0
RELOADS1=$(reloads)
SHA1=$(live_sha)
stop_after 5

# =============================================================================================
step "6. re-runs change nothing; a vault value the template embeds is applied by reload"
reload_count_stable() { [ "$(reloads)" = "$1" ]; }
before=$(last_build jenkins-config)
casc_edit 'value: "https://{{ panel_host }}"' 'value: "https://{{panel_host}}"'
commit "lab: no-op edit of casc.yml.j2"
publish
n=$(jc_run "$before") || die "jenkins-config did not start for a template edit"
check "a template edit that renders the same file starts the job, which succeeds" [ "$(build_result jenkins-config "$n")" = SUCCESS ]
check "and finds nothing to apply" grep -q 'Jenkins already runs the configuration' <(jc_text "$n")
check "no reload happened" reload_count_stable "$RELOADS1"
check "the file Jenkins runs is untouched" [ "$(live_sha)" = "$SHA1" ]

before=$(last_build jenkins-config)
sed -i 's/^vault_judicabot_password:.*/vault_judicabot_password: "lab-changed-judicabot-password"/' "$LAB/vault.plain.yml"
grep -q lab-changed-judicabot-password "$LAB/vault.plain.yml" || die "the lab vault has no vault_judicabot_password to change"
encrypt_vault "$WORK/vault.yml"
commit "lab: an unrelated vault value"
publish
n=$(jc_run "$before") || die "jenkins-config did not start for a vault edit"
check "an unrelated vault edit (it is in vault.yml) starts the job, which decrypts and renders" [ "$(build_result jenkins-config "$n")" = SUCCESS ]
check "finds the render unchanged, since casc.yml.j2 does not embed that variable" grep -q 'Jenkins already runs the configuration' <(jc_text "$n")
check "no reload happened" reload_count_stable "$RELOADS1"
check "the new vault password is not in the build log" console_lacks jenkins-config "$n" lab-changed-judicabot-password

before=$(last_build jenkins-config)
sed -i 's/^vault_zot_registry_password:.*/vault_zot_registry_password: "lab-changed-registry-password"/' "$LAB/vault.plain.yml"
encrypt_vault "$WORK/vault.yml"
commit "lab: a vault value the template embeds"
publish
n=$(jc_run "$before") || die "jenkins-config did not start for a vault edit"
check "a vault value that casc.yml.j2 embeds is applied" grep -q 'Jenkins reloaded its configuration' <(jc_text "$n")
check "by one reload" reload_count_stable "$((RELOADS1 + 1))"
check "the file on disk carries it" grep -q lab-changed-registry-password "$DATA/casc.yml"
check "the build log does not" console_lacks jenkins-config "$n" lab-changed-registry-password
check "Jenkins was not restarted" [ "$(started_at)" = "$START0" ]
RELOADS2=$(reloads)
SHA2=$(live_sha)
stop_after 6

# =============================================================================================
step "7. a change that needs a restart (plugins.txt, Dockerfile) is refused with the manual-run message"
before=$(last_build jenkins-config)
printf 'timestamper\n' >>"$WORK/roles/jenkins/files/plugins.txt"
casc_edit '            value: "two"' '            value: "three"'
commit "lab: plugins.txt and a configuration change"
publish
n=$(jc_run "$before") || die "jenkins-config did not start for a plugins.txt edit"
check "plugins.txt starts the job, which refuses (the build fails)" [ "$(build_result jenkins-config "$n")" = FAILURE ]
check "with the manual-run message" grep -q 'Run jenkins-playbook.yml by hand when no build is running' <(jc_text "$n")
check "naming what changed" grep -q 'Dockerfile, plugins.txt, docker-compose.yml.j2' <(jc_text "$n")
check "nothing was applied: the file Jenkins runs is untouched" [ "$(live_sha)" = "$SHA2" ]
check "no reload, no restart" reload_count_stable "$RELOADS2"
check "Jenkins still runs the old value" grep -q 'value: "two"' "$DATA/casc.yml"

before=$(last_build jenkins-config)
git -C "$WORK" checkout -q HEAD~1 -- roles/jenkins/files/plugins.txt
printf '# lab: a Dockerfile change\n' >>"$WORK/roles/jenkins/files/Dockerfile"
commit "lab: Dockerfile"
publish
n=$(jc_run "$before") || die "jenkins-config did not start for a Dockerfile edit"
check "a Dockerfile change is refused the same way" failed_with "$n" 'Run jenkins-playbook.yml by hand when no build is running'
check "nothing was applied" [ "$(live_sha)" = "$SHA2" ]

before=$(last_build jenkins-config)
git -C "$WORK" checkout -q HEAD~1 -- roles/jenkins/files/Dockerfile
commit "lab: revert the Dockerfile"
publish
n=$(jc_run "$before") || die "jenkins-config did not start after the revert"
check "with the restart-needing change gone the pending configuration change applies by itself" succeeded_with "$n" 'Jenkins reloaded its configuration'
check "and the file on disk now carries it" grep -q 'value: "three"' "$DATA/casc.yml"
check "by one reload, still no restart" reload_count_stable "$((RELOADS2 + 1))"
check "Jenkins was not restarted" [ "$(started_at)" = "$START0" ]
RELOADS3=$(reloads)
SHA3=$(live_sha)
stop_after 7

# =============================================================================================
step "8. a configuration Jenkins rejects never replaces the one it runs"
before=$(last_build jenkins-config)
casc_edit '  numExecutors: 4' '  numExecutors: 4
  labBogusKey: 1'
commit "lab: an unknown key"
publish
n=$(jc_run "$before") || die "jenkins-config did not start"
check "an unknown key is refused by Jenkins' own validation before anything is replaced" failed_with "$n" 'Jenkins refused the configuration'
check "the report names the key" grep -q 'labBogusKey' <(jc_text "$n")
check "the file Jenkins runs is untouched" [ "$(live_sha)" = "$SHA3" ]
check "and nothing was reloaded" reload_count_stable "$RELOADS3"

before=$(last_build jenkins-config)
casc_edit '  labBogusKey: 1
' ''
casc_edit '        logRotator(-1, 20)' '        logRotator(-1, 20)
        thisMethodDoesNotExist(1)'
commit "lab: a Job DSL error that only fails at reload"
publish
n=$(jc_run "$before") || die "jenkins-config did not start"
check "a Job DSL error passes validation but fails at reload: the job fails" [ "$(build_result jenkins-config "$n")" = FAILURE ]
check "and says the previous configuration is back" grep -q 'previous casc.yml is back on disk and was' <(jc_text "$n")
check "the file on disk is the one Jenkins ran before" [ "$(live_sha)" = "$SHA3" ]
check "the candidate and the saved copy are gone" bash -c "! ls '$DATA'/casc.yml.candidate '$DATA'/casc.yml.previous 2>/dev/null"
check "Jenkins is healthy" [ "$(code "$URL/api/json")" = 200 ]
check "and was not restarted" [ "$(started_at)" = "$START0" ]
b=$(secrets_build 1) || die "could not start a panel-secrets build"
wait_done panel-secrets "$b" 120 || die "the build did not finish"
check "the configuration Jenkins runs is the previous one (LAB_ENV=three)" grep -q 'start LAB_ENV=three' <(console panel-secrets "$b")

before=$(last_build jenkins-config)
casc_edit '
        thisMethodDoesNotExist(1)' ''
commit "lab: fix the Job DSL error"
publish
n=$(jc_run "$before") || die "jenkins-config did not start"
check "after the fix the job is green again and has nothing left to apply" succeeded_with "$n" 'Jenkins already runs the configuration'
stop_after 8

# =============================================================================================
step "9. the manual jenkins-playbook.yml afterwards finds nothing to change"
run_role "$WORK"
check "the play changed nothing: the render in the container is byte-identical to the host's" grep -q 'changed=0' "$LAB/role.log"
check "it did not restart Jenkins" bash -c "! grep -q 'RUNNING HANDLER' '$LAB/role.log'"
check "Jenkins' StartedAt is still the one from before step 3" [ "$(started_at)" = "$START0" ]

# =============================================================================================
step "10. an app turned on and off again: one push that flips its switch reaches s1-deploy and jenkins-config, and the job follows by reload, never by restart"
flag() { sed -i "s/^$1_enabled: .*/$1_enabled: $2/" "$WORK/app-switches.yml"; grep -q "^$1_enabled: $2\$" "$WORK/app-switches.yml" || die "could not set $1_enabled in the lab's app-switches.yml"; }
RELOADS4=$(reloads)
cp "$DATA/casc.yml" "$LAB/casc.before"
before=$(last_build jenkins-config)
dep_before=$(last_build s1-deploy)
flag miplata true
commit "lab: miplata_enabled true (app-switches.yml only)"
publish
d=$(wait_build_after s1-deploy "$dep_before" 120) || die "the push that flips a switch did not start s1-deploy"
ok "the push that only flips miplata_enabled started s1-deploy ($d)"
n=$(jc_run "$before") || die "the push that only flips a switch did not start jenkins-config"
ok "and it started jenkins-config (build $n)"
check "jenkins-config succeeded and reloaded the configuration" succeeded_with "$n" 'Jenkins reloaded its configuration'
check "the configuration Jenkins runs differs from the one before in that job's disabled(...) line and nothing else" bash -c "[ \"\$(diff '$LAB/casc.before' '$DATA/casc.yml' | grep '^[<>]')\" = \"\$(printf '%s\n%s' '<         disabled(true)' '>         disabled(false)')\" ]"
check "miplata-deploy is enabled now" [ "$(buildable_of miplata-deploy)" = True ]
for j in categorizer-deploy decabot-deploy brujula-deploy huella-deploy; do check "$j is still disabled" [ "$(buildable_of "$j")" = False ]; done
check "one reload" [ "$(reloads)" = "$((RELOADS4 + 1))" ]
check "and no restart" [ "$(started_at)" = "$START0" ]
app_before=$(last_build miplata-deploy)
[ "$(push_webhook_for GonzMenSeb/miplata)" = 200 ] || die "the webhook for miplata was refused"
a=$(wait_build_after miplata-deploy "$app_before" 120) || die "a push to the miplata repository did not start miplata-deploy although it is enabled"
ok "a push to the miplata repository now starts miplata-deploy (build $a): the same push started nothing while it was disabled"
wait_done miplata-deploy "$a" 120 || die "the miplata-deploy stand-in did not finish"
check "and that build ran the repository's Jenkinsfile" grep -q 'miplata-deploy stand-in' <(console miplata-deploy "$a")
before=$(last_build jenkins-config)
flag miplata false
commit "lab: miplata_enabled false again"
publish
n=$(jc_run "$before") || die "the push that flips the switch back did not start jenkins-config"
check "flipping it back reloads the configuration" succeeded_with "$n" 'Jenkins reloaded its configuration'
check "miplata-deploy is disabled again" [ "$(buildable_of miplata-deploy)" = False ]
check "and the configuration Jenkins runs is the one from before the first flip" [ "$(sha256sum <"$LAB/casc.before" | cut -d' ' -f1)" = "$(live_sha)" ]
app_before=$(last_build miplata-deploy)
[ "$(push_webhook_for GonzMenSeb/miplata)" = 200 ] || die "the webhook for miplata was refused"
sleep 15
check "and a push to the miplata repository starts no build again" [ "$(last_build miplata-deploy)" = "$app_before" ]
check "two reloads in all" [ "$(reloads)" = "$((RELOADS4 + 2))" ]
check "and still no restart" [ "$(started_at)" = "$START0" ]

say ""
say "jenkins-config lab: $pass checks passed"
