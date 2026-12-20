#!/usr/bin/env bash
# Applies one request from the admin panel to the desired tailnet state, with a text-preserving edit:
#
#   kind "hosts"           edits infra/tailnet/hosts.yml (only keys that cannot change who reaches the
#                          host), runs tests/tailnet-desired-check.py, commits and pushes to main (like
#                          panel-secrets does for the vault);
#   kind "hosts_proposal"  edits hosts.yml with at least one key that can (name, tags, SSH mode, shields
#                          up), runs the offline policy checks, and pushes ONLY a proposal branch;
#   kind "access"          edits infra/tailnet/access.yml, runs the offline policy checks, and pushes ONLY
#                          a proposal branch panel/tailnet-<id>.
# A proposal kind never pushes main: a person reviews and merges the branch on GitHub. The offline checks
# (tests/tailnet-policy-offline.sh) are the terraform-free part of the policy gate; the terraform test, the
# plan and the control-plane preflight stay on the controller.
#
# The request is the EDIT environment variable (JSON, at most 8 KiB). It is read by
# panel_tailnet_edit.py, never put in argv and never printed. The job holds no Tailscale credential;
# its only secret-like input is the SSH key that the pipeline binds for the push.
#
# Staleness: the request names the revision of main the panel reviewed (base). It is refused ("stale")
# unless base is an ancestor of, or equal to, the fetched main AND hosts.yml and access.yml are
# byte-identical between base and the fetched main.
#
# The last line of the result goes to OUTPUT_FILE: "commit <sha>", "branch <name> <sha>" or "unchanged".
set +x
set -euo pipefail
umask 077
LC_ALL=C

die() {
  echo "$*" >&2
  exit 1
}

: "${EDIT:?invalid request: EDIT is empty}"
WORK_DIR="${WORK_DIR:-.}"
BRANCH="${BRANCH:-main}"
REMOTE="${REMOTE:-origin}"
PUSH_ATTEMPTS="${PUSH_ATTEMPTS:-3}"
OUTPUT_FILE="${OUTPUT_FILE:-}"
GATE_CMD="${GATE_CMD:-bash tests/tailnet-policy-offline.sh}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$HERE/panel_tailnet_edit.py"
HOSTS_FILE=infra/tailnet/hosts.yml
ACCESS_FILE=infra/tailnet/access.yml
DESIRED_CHECK=tests/tailnet-desired-check.py

[[ $PUSH_ATTEMPTS =~ ^[1-9][0-9]?$ ]] || die "PUSH_ATTEMPTS must be a number from 1 to 99"
[[ $BRANCH =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || die "BRANCH is not a plain branch name"
[ -f "$HELPER" ] || die "panel_tailnet_edit.py is missing beside this script"

git_w() {
  git -C "$WORK_DIR" "$@"
}

result() {
  echo "$1"
  if [ -n "$OUTPUT_FILE" ]; then echo "$1" >"$OUTPUT_FILE"; fi
}

work=$(mktemp -d "${TMPDIR:-/tmp}/panel-tailnet.XXXXXX")
trap 'rm -rf "$work"' EXIT

# The same choice as the policy tooling: the interpreter of ansible-playbook, then python3. PyYAML is
# required, so a host without it fails here, before anything is edited.
PY=()
pick_python() {
  local ansible shebang cand
  local -a candidates=() words
  if ansible=$(command -v ansible-playbook 2>/dev/null) && [ -n "$ansible" ]; then
    shebang=$(head -n1 "$ansible" 2>/dev/null | sed 's/^#!//' || true)
    [ -z "$shebang" ] || candidates+=("$shebang")
  fi
  candidates+=(python3)
  for cand in "${candidates[@]}"; do
    read -r -a words <<<"$cand"
    [ "${#words[@]}" -gt 0 ] || continue
    if "${words[@]}" -c 'import yaml' >/dev/null 2>&1; then
      PY=("${words[@]}")
      return 0
    fi
  done
  die "no interpreter with PyYAML found (tried the ansible-playbook interpreter and python3); nothing was edited"
}
pick_python

mkdir "$work/req"
"${PY[@]}" -I "$HELPER" parse --out "$work/req" >/dev/null
kind=$(<"$work/req/kind")
id=$(<"$work/req/id")
base=$(<"$work/req/base")
echo "request $id: kind $kind"

# Where the result is pushed. A proposal goes to its own branch and nowhere else.
case $kind in
  access | hosts_proposal) route=proposal ;;
  hosts) route=main ;;
  *) die "invalid request: unknown kind" ;;
esac
if [ "$route" = proposal ]; then
  [[ $id =~ ^[a-z0-9]{8,40}$ ]] || die "invalid request: the id is not a plain id"
  proposal="panel/tailnet-$id"
  target="refs/heads/$proposal"
  local_branch=$proposal
else
  proposal=""
  target="refs/heads/$BRANCH"
  local_branch=$BRANCH
fi
if [ "$kind" = access ]; then expected_file=$ACCESS_FILE; else expected_file=$HOSTS_FILE; fi

guard_target() {
  if [ "$route" = proposal ]; then
    [[ $target == refs/heads/panel/tailnet-* ]] && [ "$target" != "refs/heads/$BRANCH" ] || die "refused: a proposal is never pushed to $BRANCH"
  fi
}
guard_target

sync_main() {
  git_w fetch --quiet "$REMOTE" "$BRANCH" || die "could not fetch $REMOTE/$BRANCH"
  git_w checkout --quiet --force -B "$local_branch" "$REMOTE/$BRANCH" || die "could not check out $REMOTE/$BRANCH"
  git_w clean --quiet -fd
}

diff_rc() {
  local rc=0
  git_w diff --quiet "$base" "$REMOTE/$BRANCH" -- "$HOSTS_FILE" "$ACCESS_FILE" || rc=$?
  echo "$rc"
}

check_base() {
  local rc
  git_w rev-parse --verify --quiet "${base}^{commit}" >/dev/null || die "stale: the reviewed revision $base is not in the history of $BRANCH"
  rc=0
  git_w merge-base --is-ancestor "$base" "$REMOTE/$BRANCH" || rc=$?
  case $rc in
    0) ;;
    1) die "stale: the reviewed revision $base is not an ancestor of $BRANCH" ;;
    *) die "could not compare the reviewed revision with $BRANCH" ;;
  esac
  rc=$(diff_rc)
  case $rc in
    0) ;;
    1) die "stale: hosts.yml or access.yml changed on $BRANCH since the reviewed revision $base" ;;
    *) die "could not compare hosts.yml and access.yml with the reviewed revision" ;;
  esac
}

check_remote_branch() {
  local rc=0
  git_w ls-remote --exit-code --heads "$REMOTE" "$target" >/dev/null 2>&1 || rc=$?
  case $rc in
    2) ;;
    0) die "refused: the branch $proposal already exists on $REMOTE" ;;
    *) die "could not list the branches of $REMOTE" ;;
  esac
}

run_checks() {
  local out
  if [ "$kind" = hosts ]; then
    [ -f "$WORK_DIR/$DESIRED_CHECK" ] || die "$DESIRED_CHECK is missing from the checkout; nothing was pushed"
    if ! out=$(cd "$WORK_DIR" && "${PY[@]}" -I "$DESIRED_CHECK" 2>&1); then
      echo "validation failed: $DESIRED_CHECK rejected the edited hosts.yml; nothing was pushed" >&2
      printf '%s\n' "$out" | tail -n 20 >&2
      exit 1
    fi
  else
    if ! out=$(cd "$WORK_DIR" && bash -c "$GATE_CMD" 2>&1); then
      echo "gate failed: the offline policy checks rejected the proposal; nothing was pushed" >&2
      printf '%s\n' "$out" | tail -n 20 >&2
      exit 1
    fi
  fi
}

attempt=1
while :; do
  sync_main
  check_base
  [ "$route" != proposal ] || check_remote_branch

  rm -rf "$work/out"
  mkdir "$work/out"
  "${PY[@]}" -I "$HELPER" apply --repo "$WORK_DIR" --out "$work/out"
  if [ "$(<"$work/out/result")" = unchanged ]; then
    result "unchanged"
    exit 0
  fi
  file=$(<"$work/out/file")
  [ "$file" = "$expected_file" ] || die "the edit named an unexpected file for a $kind request"

  run_checks

  git_w add -- "$file"
  [ "$(git_w diff --cached --name-only)" = "$file" ] || die "the commit would touch files other than $file"
  [ -z "$(git_w status --porcelain --untracked-files=all | grep -v "^M  $file\$" || true)" ] || die "the working tree has unexpected changes"
  git_w -c user.name="panel-tailnet" -c user.email="panel-tailnet@example.org" commit --quiet -m "$(<"$work/out/subject")" -m "$(<"$work/out/body")"
  sha=$(git_w rev-parse HEAD)

  guard_target
  if git_w push --quiet "$REMOTE" "HEAD:$target" 2>"$work/push.err"; then
    if [ "$route" = proposal ]; then
      result "branch $proposal $sha"
    else
      result "commit $sha"
    fi
    exit 0
  fi
  (( attempt < PUSH_ATTEMPTS )) || die "push failed: the push was rejected $attempt times; ${proposal:-$BRANCH} moved or is protected"
  attempt=$((attempt + 1))
  sleep "${PUSH_RETRY_SLEEP:-2}"
done
