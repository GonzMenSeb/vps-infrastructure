#!/usr/bin/env bash
# Local proof of s1-deploy's Scope stage, on a real Jenkins. By hand, like the other labs: it needs docker, git, curl,
# python3 and ssh-keygen, and it touches no real host, vault or repository. It runs the real Jenkins image from
# roles/jenkins/files (built here when it is not already; `LAB_IMAGE=` reuses one), a throwaway local git repo as
# "GitHub", and this checkout's Jenkinsfile unchanged. The four ansible commands are replaced by shims that only
# record what the pipeline asked for (and exit with the code they are told to, with a recap like ansible's), so the lab
# proves the pipeline's decisions and not the playbook. Credentials are throwaway.
#
#   bash tests/s1-deploy-scope-lab.sh               # about 7 minutes once the image exists
#   LAB_KEEP=1 bash tests/s1-deploy-scope-lab.sh    # leave Jenkins and the scratch directory up
#
# What it proves, build by build:
#   1. the first build (nothing to compare with) runs every infra stage;
#   2. a push of docs, panel/, tests, the Jenkins role and infra/jenkins runs none of them and is green;
#   3. a skipped build counts as the base for the next one (two skipped pushes in a row);
#   4. a push that touches a role runs them all, and says which file made it run;
#   5. a relevant push whose Dry Run fails does not hide behind a later docs-only push: that push runs again;
#   6. a file moved out of a role into panel/ runs (the old path is still listed);
#   7. a manual rebuild of the same commit (an empty diff) runs: someone asked for a deploy;
#   8. one relevant file in an otherwise inert push (vault.yml, tests/health-check.yml, infra/tailnet/hosts.yml,
#      Jenkinsfile itself) runs, and a path nobody listed runs;
#   9. an ansible run that exits 4 (host unreachable) is repeated once after 20 s, the console and the build say so, and a
#      second 4 or any other exit code is not repeated: the Dry Run always, the Deploy only when its recap says changed=0.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)
PORT=${LAB_PORT:-18081}
URL=http://127.0.0.1:$PORT
NAME=s1-deploy-scope-lab
ADMIN_PW=lab-admin-password-1234
IMAGE=${LAB_IMAGE:-s1-deploy-scope-lab:latest}

pass=0
say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "  ok   $*"; }
die() { say "  FAIL $*" >&2; exit 1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else die "$what"; fi; }
step() { say ""; say "== $*"; }

for tool in docker git curl python3 ssh-keygen; do command -v "$tool" >/dev/null || die "$tool is required"; done
docker container inspect "$NAME" >/dev/null 2>&1 && die "a container named $NAME exists; remove it first"
curl -s -o /dev/null --max-time 2 "$URL/login" && die "something already answers on $URL; set LAB_PORT"

LAB=$(mktemp -d)
cleanup() {
  if [ "${LAB_KEEP:-0}" = 1 ]; then say "kept: Jenkins on $URL (admin / $ADMIN_PW), scratch in $LAB"; return; fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$LAB"
}
trap cleanup EXIT

if [ -z "${LAB_IMAGE:-}" ] && ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  say "building the Jenkins image from roles/jenkins/files (a few minutes the first time)"
  docker build -q -t "$IMAGE" "$ROOT/roles/jenkins/files" >/dev/null
fi

# ---- the shims: what the pipeline asked for, one word per command ----
mkdir -p "$LAB/shims" "$LAB/git"
cat >"$LAB/shims/ansible-galaxy" <<'SH'
#!/bin/sh
echo galaxy >>/shims/calls.log
SH
cat >"$LAB/shims/ansible-lint" <<'SH'
#!/bin/sh
echo lint >>/shims/calls.log
SH
cat >"$LAB/shims/ansible-playbook" <<'SH'
#!/bin/sh
case " $* " in
  *" --syntax-check "*) kind=syntax ;;
  *" --check "*) kind=check ;;
  *health-check.yml*) kind=health ;;
  *) kind=deploy ;;
esac
echo "$kind" >>/shims/calls.log
[ "$kind" != check ] || [ ! -e /shims/fail-check ] || { echo "lab: Dry Run told to fail" >&2; exit 2; }
queue=/shims/rc-$kind
[ -s "$queue" ] || exit 0
rc=$(sed -n 1p "$queue")
sed 1d "$queue" >"$queue.next" && mv "$queue.next" "$queue"
case $rc in
  0) exit 0 ;;
  4)
    esc=$(printf '\033')
    echo "${esc}[1;31mfatal: [s1]: UNREACHABLE! => {\"changed\": false, \"msg\": \"lab: host unreachable\", \"unreachable\": true}${esc}[0m"
    echo "PLAY RECAP *********************************************************************"
    changed=$(cat /shims/changed 2>/dev/null || echo 0)
    printf '%s[0;31ms1%s[0m                         : ok=12   changed=%-4s %s[1;31munreachable=1   %s[0m failed=0    skipped=0    rescued=0    ignored=0   \n' "$esc" "$esc" "$changed" "$esc" "$esc"
    exit 4
    ;;
  *) echo "lab: $kind told to exit $rc" >&2; exit "$rc" ;;
esac
SH
chmod 755 "$LAB"/shims/ansible-*
: >"$LAB/shims/calls.log"
chmod 777 "$LAB/shims" "$LAB/git"
chmod 666 "$LAB/shims/calls.log"

# ---- "GitHub" and a working copy that holds the Jenkinsfile under test ----
ORIGIN=$LAB/git/repo.git
WORK=$LAB/work
git init -q --bare --initial-branch=main "$ORIGIN"
git init -q --initial-branch=main "$WORK"
git -C "$WORK" config user.name lab && git -C "$WORK" config user.email lab@example.test
mkdir -p "$WORK"/{roles/panel/tasks,roles/judicabot/tasks,roles/jenkins/templates,panel/src,tests,infra/jenkins,infra/tailnet}
cp "$ROOT/Jenkinsfile" "$WORK/Jenkinsfile"
for f in playbook.yml requirements.yml vault.yml tests/health-check.yml infra/tailnet/hosts.yml roles/panel/tasks/main.yml roles/judicabot/tasks/main.yml README.md panel/src/a.ts tests/lab.sh roles/jenkins/templates/casc.yml.j2 infra/jenkins/job.sh; do
  printf 'v0\n' >"$WORK/$f"
done
git -C "$WORK" add -A && git -C "$WORK" commit -q -m "seed"
git -C "$WORK" remote add origin "$ORIGIN" && git -C "$WORK" push -q origin main
chmod -R a+rwX "$ORIGIN"

# ---- Jenkins: the real image, throwaway credentials, the job as casc.yml.j2 declares it but on the local repo ----
ssh-keygen -q -t ed25519 -N '' -C lab -f "$LAB/key" >/dev/null
python3 - "$LAB" "$ADMIN_PW" <<'PY'
import sys
lab, pw = sys.argv[1:3]
key = open(f"{lab}/key").read().rstrip("\n").split("\n")
indented = "\n".join("                    " + l for l in key)
open(f"{lab}/casc.yml", "w").write(f"""jenkins:
  numExecutors: 2
  securityRealm:
    local:
      allowsSignup: false
      users:
        - id: admin
          password: "{pw}"
  authorizationStrategy:
    loggedInUsersCanDoAnything:
      allowAnonymousRead: false
credentials:
  system:
    domainCredentials:
      - credentials:
          - basicSSHUserPrivateKey:
              scope: GLOBAL
              id: "vps-ssh-key"
              username: "ubuntu"
              privateKeySource:
                directEntry:
                  privateKey: |
{indented}
          - string:
              scope: GLOBAL
              id: "ansible-vault-pass"
              secret: "lab-vault-password"
jobs:
  - script: |
      pipelineJob('s1-deploy') {{
        definition {{
          cpsScm {{
            scm {{
              git {{
                remote {{ url('file:///git/repo.git') }}
                branches('*/main')
              }}
            }}
            scriptPath('Jenkinsfile')
          }}
        }}
        properties {{ disableConcurrentBuilds() }}
      }}
""")
PY
chmod 644 "$LAB/casc.yml"
printf '[safe]\n\tdirectory = *\n' >"$LAB/gitconfig"
chmod 644 "$LAB/gitconfig"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" \
  -e JAVA_OPTS="-Djenkins.install.runSetupWizard=false -Dhudson.plugins.git.GitSCM.ALLOW_LOCAL_CHECKOUT=true" \
  -e CASC_JENKINS_CONFIG=/casc.yml -e GIT_CONFIG_GLOBAL=/gitconfig \
  -v "$LAB/gitconfig:/gitconfig:ro" \
  -v "$LAB/casc.yml:/casc.yml:ro" -v "$LAB/git:/git" -v "$LAB/shims:/shims" \
  -v "$LAB/shims/ansible-galaxy:/usr/local/bin/ansible-galaxy:ro" -v "$LAB/shims/ansible-lint:/usr/local/bin/ansible-lint:ro" \
  -v "$LAB/shims/ansible-playbook:/usr/local/bin/ansible-playbook:ro" \
  "$IMAGE" >/dev/null

step "Jenkins comes up"
for _ in $(seq 1 90); do
  [ "$(curl -s -o /dev/null --max-time 3 -w '%{http_code}' "$URL/login" || true)" = 200 ] && break
  sleep 3
done
[ "$(curl -s -o /dev/null --max-time 3 -w '%{http_code}' "$URL/login" || true)" = 200 ] || { docker logs "$NAME" 2>&1 | tail -20; die "Jenkins did not answer"; }
JAR=$LAB/jar
api() { curl -s --max-time 30 -u "admin:$ADMIN_PW" -c "$JAR" -b "$JAR" "$@"; }
crumb() { api "$URL/crumbIssuer/api/json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["crumbRequestField"]+":"+d["crumb"])'; }
for _ in $(seq 1 30); do api -o /dev/null -w '%{http_code}' "$URL/job/s1-deploy/api/json" | grep -q 200 && break; sleep 2; done
api -o /dev/null -w '%{http_code}' "$URL/job/s1-deploy/api/json" | grep -q 200 || die "the s1-deploy job was not created"
ok "the real image is up with the s1-deploy job from casc"

LAST=0
build() { # triggers one build and waits for it; sets LAST (number) and RESULT
  api -o /dev/null -X POST -H "$(crumb)" "$URL/job/s1-deploy/build"
  local n
  for _ in $(seq 1 90); do
    n=$(api "$URL/job/s1-deploy/lastBuild/api/json?tree=number" | python3 -c 'import json,sys; print(json.load(sys.stdin)["number"])' 2>/dev/null || echo 0)
    [ "$n" -gt "$LAST" ] && break
    sleep 2
  done
  [ "$n" -gt "$LAST" ] || die "no new build appeared"
  LAST=$n
  for _ in $(seq 1 120); do
    RESULT=$(api "$URL/job/s1-deploy/$LAST/api/json?tree=building,result" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("BUILDING" if d["building"] else d["result"])')
    [ "$RESULT" != BUILDING ] && break
    sleep 2
  done
  [ "$RESULT" != BUILDING ] || die "build #$LAST did not finish"
  api "$URL/job/s1-deploy/$LAST/consoleText" >"$LAB/console.txt"
}
console() { cat "$LAB/console.txt"; }
has() { grep -qF -- "$1" "$LAB/console.txt"; }
calls() { tr '\n' ' ' <"$LAB/shims/calls.log" | sed 's/ $//'; }
FULL="galaxy lint syntax check deploy health"
push() { # push "message" file...: edits the files and pushes one commit
  local msg=$1; shift
  for f in "$@"; do
    mkdir -p "$WORK/$(dirname "$f")"
    if [ "$f" = Jenkinsfile ]; then printf '// %s\n' "$msg" >>"$WORK/$f"; else printf '%s\n' "$msg" >>"$WORK/$f"; fi
  done
  git -C "$WORK" add -A && git -C "$WORK" commit -q -m "$msg" && git -C "$WORK" push -q origin main
}
expect() { # expect RESULT "calls this build made" "text the console must hold" : proves one build
  local want=$1 made=$2 text=$3 before=$4
  [ "$RESULT" = "$want" ] || { console | tail -40; die "build #$LAST ended $RESULT, expected $want"; }
  local seen; seen=$(tail -n +"$((before + 1))" "$LAB/shims/calls.log" | tr '\n' ' ' | sed 's/ $//')
  [ "$seen" = "$made" ] || { console | tail -40; die "build #$LAST ran '$seen', expected '$made'"; }
  has "$text" || { console | tail -40; die "build #$LAST console lacks: $text"; }
}
lines() { wc -l <"$LAB/shims/calls.log" | tr -d ' '; }
lacks() { ! grep -qF -- "$1" "$LAB/console.txt"; }
script_rc() { # script_rc KIND CODE...: the next runs of that ansible command exit with these codes, one per run
  local kind=$1; shift
  rm -f "$LAB/shims/rc-$kind"; printf '%s\n' "$@" >"$LAB/shims/rc-$kind"; chmod 666 "$LAB/shims/rc-$kind"
}
set_changed() { rm -f "$LAB/shims/changed"; printf '%s\n' "$1" >"$LAB/shims/changed"; chmod 666 "$LAB/shims/changed"; }
description() { api "$URL/job/s1-deploy/$LAST/api/json?tree=description" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("description") or "")'; }
duration_s() { api "$URL/job/s1-deploy/$LAST/api/json?tree=duration" | python3 -c 'import json,sys; print(json.load(sys.stdin)["duration"] // 1000)'; }

step "1. the first build has no base to compare with: everything runs"
b=$(lines); build; expect SUCCESS "$FULL" "Deployed and all health checks passed" "$b"; ok "#$LAST ran $FULL"

step "2. docs, panel/, tests, the Jenkins role and infra/jenkins: nothing runs and the build is green"
push "inert 1" README.md panel/src/a.ts tests/lab.sh roles/jenkins/templates/casc.yml.j2 infra/jenkins/job.sh
b=$(lines); build; expect SUCCESS "" "Nothing s1 reads changed since the last successful build (5 files)" "$b"
has "Nothing to deploy for this push." || die "the skipped build does not say so"
ok "#$LAST skipped: no stage ran, green, and it says nothing was deployed"

step "3. a skipped build is the base for the next one"
push "inert 2" README.md panel/src/a.ts
b=$(lines); build; expect SUCCESS "" "Nothing s1 reads changed since the last successful build (2 files)" "$b"; ok "#$LAST skipped against the skipped build, not against the first one"

step "4. a role file runs everything and the console names it"
push "role" roles/panel/tasks/main.yml README.md
b=$(lines); build; expect SUCCESS "$FULL" "s1-deploy runs because of: roles/panel/tasks/main.yml" "$b"; ok "#$LAST ran $FULL because of roles/panel/tasks/main.yml (README.md did not count)"

step "5. a relevant push whose Dry Run fails is not forgotten by a later docs-only push"
touch "$LAB/shims/fail-check"
push "broken role" roles/judicabot/tasks/main.yml
b=$(lines); build; expect FAILURE "galaxy lint syntax check" "s1-deploy runs because of: roles/judicabot/tasks/main.yml" "$b"; ok "#$LAST failed in the Dry Run, deploy never ran"
rm -f "$LAB/shims/fail-check"
push "docs only after the failure" README.md
b=$(lines); build; expect SUCCESS "$FULL" "s1-deploy runs because of: roles/judicabot/tasks/main.yml" "$b"; ok "#$LAST ran everything again: the base is the last successful build, not the failed one"

step "6. a file moved out of a role into panel/ still counts"
git -C "$WORK" mv roles/panel/tasks/main.yml panel/src/moved.yml && git -C "$WORK" commit -q -m "move out of the role" && git -C "$WORK" push -q origin main
b=$(lines); build; expect SUCCESS "$FULL" "roles/panel/tasks/main.yml" "$b"; ok "#$LAST ran: the old path of the move was listed"

step "7. a manual rebuild of the same commit (empty diff) deploys"
b=$(lines); build; expect SUCCESS "$FULL" "Deployed and all health checks passed" "$b"; ok "#$LAST ran $FULL with nothing new to compare"

step "8. one file s1 reads is enough, and so is a path nobody listed"
for f in vault.yml tests/health-check.yml infra/tailnet/hosts.yml Jenkinsfile playbook.yml requirements.yml unlisted/new-file.txt; do
  push "mixed with $f" README.md panel/src/a.ts "$f"
  b=$(lines); build; expect SUCCESS "$FULL" "s1-deploy runs because of: $f" "$b"; ok "#$LAST ran because of $f"
done

step "9. an ansible run that exits 4 (host unreachable) is repeated once, after 20 s, and only then"
# Each build below is a manual rebuild of the same commit (an empty diff), which runs everything.
BASE="galaxy lint syntax check"   # one Dry Run attempt; a repeat adds one more "check"
script_rc check 4
b=$(lines); build; expect SUCCESS "$BASE check deploy health" "RETRY RESULT: the second run exited 0." "$b"
has "RETRY: ansible exited 4 (host unreachable)" || die "build #$LAST does not announce the retry"
has "An ansible run was repeated once after s1 was unreachable" || die "build #$LAST does not say at the end that it needed a retry"
[ "$(description)" = "an ansible run was repeated once after the host was unreachable" ] || die "build #$LAST has no retry description"
[ "$(duration_s)" -ge 20 ] || die "build #$LAST did not wait 20 s before the repeat"
ok "#$LAST: the Dry Run exited 4, was repeated after 20 s, went green, and the build says it needed a retry"

script_rc check 4 4
b=$(lines); build; expect FAILURE "$BASE check" "RETRY RESULT: the second run exited 4." "$b"
lacks "Deployed and all health checks passed" || die "build #$LAST went on after two exits of 4"
[ "$(description)" = "an ansible run was repeated once after the host was unreachable" ] || die "build #$LAST lost its retry description"
ok "#$LAST: a second exit 4 is red, no third run, the Deploy never started"

script_rc check 2
b=$(lines); build; expect FAILURE "$BASE" "lab: check told to exit 2" "$b"
lacks "RETRY" || die "build #$LAST repeated an exit 2"
[ -z "$(description)" ] || die "build #$LAST kept the previous build's retry description"
ok "#$LAST: exit 2 is not repeated, and the retry marker of the build before did not leak into it"

set_changed 0
script_rc deploy 4
b=$(lines); build; expect SUCCESS "$BASE deploy deploy health" "RETRY RESULT: the second run exited 0." "$b"
has "RETRY: ansible exited 4 (host unreachable)" || die "build #$LAST does not announce the retry"
[ "$(duration_s)" -ge 20 ] || die "build #$LAST did not wait 20 s before the repeat"
ok "#$LAST: the Deploy exited 4 with changed=0 in its recap, was repeated, and went green"

set_changed 3
script_rc deploy 4
b=$(lines); build; expect FAILURE "$BASE deploy" "RETRY SKIPPED: ansible exited 4" "$b"
lacks "RETRY: " || die "build #$LAST repeated a Deploy that had changed something"
[ -z "$(description)" ] || die "build #$LAST claims a retry it did not make"
ok "#$LAST: the Deploy exited 4 after changed=3: not repeated (a notified handler could be lost), red"
set_changed 0

script_rc deploy 1
b=$(lines); build; expect FAILURE "$BASE deploy" "lab: deploy told to exit 1" "$b"
lacks "RETRY" || die "build #$LAST repeated an exit 1"
ok "#$LAST: exit 1 in the Deploy is not repeated"

rm -f "$LAB/shims/rc-check" "$LAB/shims/rc-deploy"
b=$(lines); build; expect SUCCESS "$FULL" "Deployed and all health checks passed" "$b"
lacks "RETRY" || die "a clean build printed RETRY"
[ -z "$(description)" ] || die "a clean build has a description"
ok "#$LAST: a clean build after all of that is silent about retries"

say ""
say "s1-deploy scope lab: $pass checks passed"
