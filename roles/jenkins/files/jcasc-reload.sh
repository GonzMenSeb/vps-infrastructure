#!/usr/bin/env bash
# Talks to the Jenkins this script runs inside of (or, through docker exec, next to) over loopback:
# validates a JCasC file, asks Jenkins to re-read the file it was started with, and reports whether a
# job is idle. It is the only place that knows how Jenkins answers.
#
#   jcasc-reload.sh ready               wait up to READY_SECONDS for /login to answer
#   jcasc-reload.sh reload-when-ready   ready, then reload (after a restart: a job that Job DSL added
#                                       while Jenkins was starting exists on disk but answers 404 until
#                                       the configuration is applied once more)
#   jcasc-reload.sh check FILE          POST FILE to /configuration-as-code/check; fails on any error
#   jcasc-reload.sh reload              POST /configuration-as-code/reload; fails unless Jenkins redirects
#   jcasc-reload.sh busy JOB            exit 0 if JOB is building or queued, 1 if it is idle or absent
#
# JCASC_PASSWORD is required (JCASC_USER defaults to admin, JCASC_URL to loopback). The password
# is only ever handed to curl through a config file on a pipe, never in argv, and the output of a
# request is never echoed, because Jenkins error pages and check reports can quote configuration.
set +x
set -euo pipefail
umask 077

JCASC_URL="${JCASC_URL:-http://127.0.0.1:8080}"
JCASC_USER="${JCASC_USER:-admin}"
READY_SECONDS="${READY_SECONDS:-180}"
: "${JCASC_PASSWORD:?JCASC_PASSWORD is required}"

die() {
  echo "jcasc-reload: $*" >&2
  exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
jar="$work/cookies"

esc() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

# curl with the credentials taken from a pipe; every other argument is passed through.
req() {
  curl --silent --show-error --max-time "${REQUEST_SECONDS:-120}" --config <(printf 'user = "%s:%s"\n' "$(esc "$JCASC_USER")" "$(esc "$JCASC_PASSWORD")") "$@"
}

# Jenkins refuses a POST without a crumb that belongs to the same session, so the cookie jar that
# receives the session at the crumb request is the one the POST sends back. A Jenkins without a
# crumb issuer answers 404 and needs neither.
crumb_header=""
fetch_crumb() {
  local out code
  out="$work/crumb.json"
  code=$(req --cookie-jar "$jar" --output "$out" --write-out '%{http_code}' "$JCASC_URL/crumbIssuer/api/json" || true)
  case $code in
    200)
      crumb_header="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["crumbRequestField"] + ": " + d["crumb"])' "$out" 2>/dev/null || true)"
      [ -n "$crumb_header" ] || die "Jenkins answered the crumb request with something unreadable"
      ;;
    404) crumb_header="" ;;
    401 | 403) die "Jenkins refused the admin credentials (HTTP $code); the password Jenkins runs with is not the one in the vault, so apply the configuration by hand with jenkins-playbook.yml" ;;
    *) die "the crumb request failed (HTTP ${code:-none})" ;;
  esac
}

post() {
  local path=$1
  shift
  fetch_crumb
  if [ -n "$crumb_header" ]; then
    req --cookie "$jar" --header "$crumb_header" --request POST --output /dev/null --write-out '%{http_code}' "$@" "$JCASC_URL$path"
  else
    req --request POST --output /dev/null --write-out '%{http_code}' "$@" "$JCASC_URL$path"
  fi
}

wait_ready() {
  local deadline=$((SECONDS + READY_SECONDS))
  until [ "$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' "$JCASC_URL/login" || true)" = 200 ]; do
    [ "$SECONDS" -lt "$deadline" ] || die "Jenkins did not answer within $READY_SECONDS seconds"
    sleep 3
  done
}

# Success is a redirect. A reload whose Job DSL script fails answers 200 with an error page, and a
# YAML error answers 500, so anything but 302 is a failure; the reason is in the Jenkins log.
do_reload() {
  local code
  code=$(post /configuration-as-code/reload || true)
  [ "$code" = 302 ] || die "Jenkins did not accept the reload (HTTP ${code:-none}); the reason is in the Jenkins log"
}

case ${1:-} in
  ready)
    wait_ready
    ;;
  reload-when-ready)
    wait_ready
    do_reload
    ;;
  check)
    file=${2:?check needs a file}
    [ -f "$file" ] || die "$file does not exist"
    fetch_crumb
    report="$work/check.json"
    args=(--output "$report" --write-out '%{http_code}' --header 'Content-Type: application/x-yaml' --data-binary "@$file")
    [ -z "$crumb_header" ] || args+=(--cookie "$jar" --header "$crumb_header")
    code=$(req --request POST "${args[@]}" "$JCASC_URL/configuration-as-code/check" || true)
    if [ "$code" != 200 ]; then
      # The report names the offending key and the attributes Jenkins knows, never a value from the file.
      echo "jcasc-reload: Jenkins refused the configuration (HTTP ${code:-none}):" >&2
      python3 -c 'import json,sys
try:
    for e in json.load(open(sys.argv[1])): print("  line %s: %s" % (e.get("line"), str(e.get("message"))[:400]))
except Exception:
    print("  (no readable report)")' "$report" >&2
      exit 1
    fi
    [ "$(tr -d '[:space:]' <"$report")" = "[]" ] || die "Jenkins reported problems with the configuration"
    ;;
  reload)
    do_reload
    ;;
  busy)
    job=${2:?busy needs a job name}
    [[ $job =~ ^[A-Za-z0-9_.-]+$ ]] || die "invalid job name"
    out="$work/job.json"
    code=$(req --output "$out" --write-out '%{http_code}' --get --data-urlencode 'tree=inQueue,lastBuild[building]' "$JCASC_URL/job/$job/api/json" || true)
    [ "$code" != 404 ] || exit 1
    [ "$code" = 200 ] || die "could not read the state of $job (HTTP ${code:-none})"
    python3 -c 'import json,sys
d = json.load(open(sys.argv[1]))
sys.exit(0 if d.get("inQueue") or (d.get("lastBuild") or {}).get("building") else 1)' "$out"
    ;;
  *)
    die "usage: jcasc-reload.sh ready | check FILE | reload | busy JOB"
    ;;
esac
