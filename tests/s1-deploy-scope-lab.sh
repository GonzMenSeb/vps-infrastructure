#!/usr/bin/env bash
# Local proof of s1-deploy's Scope stage, on a real Jenkins. By hand, like the other labs: it needs docker, git, curl,
# python3 and ssh-keygen, and it touches no real host, vault or repository. It runs the real Jenkins image from
# roles/jenkins/files (built here when it is not already; `LAB_IMAGE=` reuses one), a throwaway local git repo as
# "GitHub", and this checkout's Jenkinsfile unchanged. The four ansible commands are replaced by shims that only
# record what the pipeline asked for (and fail the Dry Run when told to), so the lab proves the pipeline's decisions
# and not the playbook. Credentials are throwaway.
#
#   bash tests/s1-deploy-scope-lab.sh               # about 4 minutes once the image exists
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
#      Jenkinsfile itself) runs, and a path nobody listed runs.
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
  *" --syntax-check "*) echo syntax >>/shims/calls.log ;;
  *" --check "*) echo check >>/shims/calls.log; [ ! -e /shims/fail-check ] || { echo "lab: Dry Run told to fail" >&2; exit 2; } ;;
  *health-check.yml*) echo health >>/shims/calls.log ;;
  *) echo deploy >>/shims/calls.log ;;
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

say ""
say "s1-deploy scope lab: $pass checks passed"
