#!/usr/bin/env bash
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
cd "$(dirname "$SELF")/.."

POLICY=infra/tailnet/policy
PY=$POLICY/scripts/python.sh
SCOPE=(infra/tailnet tests/tailnet-policy-gate.sh tests/tailnet-policy-offline.sh tests/fixtures/tailnet-policy .github/CODEOWNERS tests/tailnet-desired-check.py)

IPV4_RE='(?<![0-9.])(?!(?:127\.0\.0\.1|0\.0\.0\.0|192\.0\.2\.[0-9]{1,3}|198\.51\.100\.[0-9]{1,3}|203\.0\.113\.[0-9]{1,3}|100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3})(?![0-9.]))(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])'
EMAIL_RE='[A-Za-z0-9._+-]+@(?!(?:openssh\.com|libssh\.org)(?![A-Za-z0-9.-]))[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
TSNET_RE='\.ts\.net(?![A-Za-z0-9])'
TSKEY_RE='tsk[e]y-[a-z]+-[A-Za-z0-9]{6,}'
STATE_RE='(\.tfstate(\.|$)|\.tfplan$|\.tfvars(\.json)?$|(^|/)\.terraform/|(^|/)live-policy[^/]*\.json$)'

export NO_COLOR=1

scoped_files() {
  git ls-files -co --exclude-standard -- "${SCOPE[@]}" 2>/dev/null | sort -u
}

check_fmt() {
  terraform -chdir="$POLICY" fmt -check -recursive
}

check_validate() {
  terraform -chdir="$POLICY" init -backend=false -input=false >/dev/null
  terraform -chdir="$POLICY" validate
}

check_terraform_test() {
  terraform -chdir="$POLICY" init -backend=false -input=false >/dev/null
  terraform -chdir="$POLICY" test
}

check_evaluator() {
  "$PY" "$POLICY/tools/evaluate.py"
}

check_fixtures() {
  bash "$POLICY/tests/test-fixtures.sh" | tail -n 1
}

check_unit() {
  "$PY" -m unittest discover -s "$POLICY/tests" -p 'test_*.py' 2>&1 | tail -n 4
}

check_parity() {
  "$PY" "$POLICY/tests/parity.py"
}

check_guard() {
  bash "$POLICY/tests/test-guard.sh" | tail -n 1
}

check_preflight() {
  bash "$POLICY/tests/test-preflight.sh" | tail -n 1
}

check_scripts() {
  bash "$POLICY/tests/test-scripts.sh" | tail -n 1
}

check_integration() {
  bash "$POLICY/tests/test-integration.sh" | tail -n 1
}

check_isolation() {
  bash "$POLICY/tests/test-isolation.sh" | tail -n 1
}

check_private_inputs() {
  bash "$POLICY/tests/test-private-inputs.sh" | tail -n 1
}

check_lock() {
  local lock=$POLICY/.terraform.lock.hcl
  [ -f "$lock" ] || { echo "$lock is missing"; return 1; }
  if git check-ignore -q "$lock"; then
    echo "$lock is gitignored"
    return 1
  fi
  [ "$(grep -c 'h1:' "$lock")" -ge 2 ] || { echo "the lock file pins fewer than two platforms"; return 1; }
  grep -q 'constraints = "~> 0\.' "$lock" || { echo "the lock file does not record a ~> 0.x provider constraint"; return 1; }
  grep -q 'backend "local" {}' "$POLICY/versions.tf" || { echo "the root must use the partial local backend"; return 1; }
  grep -q 'overwrite_existing_content *= *false' "$POLICY/main.tf" || { echo "overwrite_existing_content must be false"; return 1; }
  grep -q 'reset_acl_on_destroy *= *false' "$POLICY/main.tf" || { echo "reset_acl_on_destroy must be false"; return 1; }
  if grep -rnE '(terraform|tf_online|tf\.sh)( -chdir=[^ ]+)? apply' "$POLICY/scripts" "$POLICY/Makefile" | grep -v 'refresh-only' | grep -v '/tf\.sh:'; then
    echo "a script applies a Terraform plan; the provider writes without If-Match"
    return 1
  fi
  grep -q 'default *= *1$' "$POLICY/variables.tf" || { echo "rollout_stage must default to 1"; return 1; }
  for p in 'private.auto.tfvars' '*.private.tfvars' '*.tfplan' '*.tfstate'; do
    git check-ignore -q "$POLICY/${p/\*/x}" || { echo "$p is not gitignored"; return 1; }
  done
}

pattern_cases() {
  local dot=. at=@ bad=0 case
  for case in "10${dot}0${dot}0${dot}1" "127${dot}0${dot}0${dot}12" "1${dot}2${dot}3${dot}4" "100${dot}63${dot}1${dot}1" "100${dot}128${dot}1${dot}1"; do
    grep -qP "$IPV4_RE" <<<"$case" || { echo "IPv4 pattern misses a bad case"; bad=1; }
  done
  for case in 127.0.0.1 0.0.0.0 192.0.2.1 198.51.100.7 203.0.113.9 100.64.0.1 100.127.255.254 0.30.0 1.10; do
    ! grep -qP "$IPV4_RE" <<<"$case" || { echo "IPv4 pattern flags $case"; bad=1; }
  done
  for case in "me${at}example.com" "a.b${at}corp.io" "x${at}openssh.com.evil.org"; do
    grep -qP "$EMAIL_RE" <<<"$case" || { echo "e-mail pattern misses a bad case"; bad=1; }
  done
  for case in "x@openssh.com" "ssh ubuntu@<panel host>" "@GonzMenSeb" "user@*"; do
    ! grep -qP "$EMAIL_RE" <<<"$case" || { echo "e-mail pattern flags $case"; bad=1; }
  done
  grep -qP "$TSNET_RE" <<<"host.tail1234${dot}ts${dot}net" || { echo "ts.net pattern misses a bad case"; bad=1; }
  ! grep -qP "$TSNET_RE" <<<"the ts.net suffix" || { echo "ts.net pattern flags prose"; bad=1; }
  grep -qP "$TSKEY_RE" <<<"tsk""ey-auth-kABCDEF123456" || { echo "key pattern misses an auth key"; bad=1; }
  grep -qP "$TSKEY_RE" <<<"tsk""ey-client-kABCDEF123456-XYZ" || { echo "key pattern misses a client key"; bad=1; }
  ! grep -qP "$TSKEY_RE" <<<"tsk""ey-[a-z]+-[A-Za-z0-9]+" || { echo "key pattern flags a redaction regex"; bad=1; }
  for case in terraform.tfstate terraform.tfstate.backup plan.tfplan private.auto.tfvars x.tfvars.json .terraform/providers/x live-policy.json; do
    grep -qE "$STATE_RE" <<<"$case" || { echo "state pattern misses $case"; bad=1; }
  done
  for case in private.auto.tfvars.example .terraform.lock.hcl main.tf; do
    ! grep -qE "$STATE_RE" <<<"$case" || { echo "state pattern flags $case"; bad=1; }
  done
  return "$bad"
}

check_hygiene() {
  local files f hits=0 plain
  pattern_cases || return 1
  mapfile -t files < <(scoped_files)
  [ "${#files[@]}" -gt 0 ] || { echo "no files in scope"; return 1; }
  plain=()
  for f in "${files[@]}"; do
    [ -f "$f" ] || continue
    plain+=("$f")
  done
  grep -nP "$IPV4_RE" "${plain[@]}" && hits=1
  grep -nP "$TSKEY_RE" "${plain[@]}" && hits=1
  for f in "${plain[@]}"; do
    case $f in
      *.example) continue ;;
    esac
    grep -nHP "$EMAIL_RE" "$f" && hits=1
    grep -nHP "$TSNET_RE" "$f" && hits=1
  done
  if printf '%s\n' "${files[@]}" | grep -E "$STATE_RE" | grep -v '\.example$'; then
    echo "state, plan, variable or live-policy files are tracked or not ignored"
    hits=1
  fi
  [ "$hits" -eq 0 ] || { echo "hygiene hits above"; return 1; }
  echo "${#plain[@]} files scanned"
}

check_syntax() {
  local f pys=()
  while IFS= read -r f; do
    bash -n "$f" || return 1
    if command -v shellcheck >/dev/null 2>&1; then
      shellcheck -s bash -S warning -e SC2034,SC2155 -x "$f" || return 1
    fi
  done < <(find "$POLICY/scripts" "$POLICY/tests" tests/tailnet-policy-gate.sh tests/tailnet-policy-offline.sh -name '*.sh' | sort)
  while IFS= read -r f; do pys+=("$f"); done < <(find "$POLICY/tools" "$POLICY/tests" -name '*.py' | sort)
  [ -f tests/tailnet-desired-check.py ] && pys+=(tests/tailnet-desired-check.py)
  "$PY" -c 'import sys
for p in sys.argv[1:]:
    compile(open(p).read(), p, "exec")' "${pys[@]}"
  if command -v ruff >/dev/null 2>&1; then
    ruff check --no-cache --select F,E9 "${pys[@]}"
  fi
}

check_desired() {
  if [ ! -f tests/tailnet-desired-check.py ]; then
    return 0
  fi
  "$PY" tests/tailnet-desired-check.py
}

if [ "${1:-}" = --check ]; then
  : "${GATE_TMP:?}"
  "$2"
  exit
fi

GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export GATE_TMP
export TF_DATA_DIR=$GATE_TMP/tfdata
export TF_IN_AUTOMATION=1
if [ -z "${TF_PLUGIN_CACHE_DIR:-}" ]; then
  TF_PLUGIN_CACHE_DIR=${XDG_CACHE_HOME:-$HOME/.cache}/tailnet-policy/plugins
  mkdir -p "$TF_PLUGIN_CACHE_DIR"
  export TF_PLUGIN_CACHE_DIR
fi
for v in CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS; do unset "$v"; done

FAILS=0
run_check() {
  local label=$1 fn=$2 out
  if out=$(bash "$SELF" --check "$fn" 2>&1); then
    echo "PASS $label"
    [ -z "$out" ] || printf '%s\n' "$out" | tail -n 12 | sed 's/^/     /'
  else
    echo "FAIL $label"
    printf '%s\n' "$out" | tail -n 40 | sed 's/^/     /'
    FAILS=$((FAILS + 1))
  fi
}

run_check "01 terraform fmt" check_fmt
run_check "02 terraform init -backend=false and validate" check_validate
run_check "03 terraform test (mocked provider)" check_terraform_test
run_check "04 evaluator on access.yml, both rollout stages" check_evaluator
run_check "05 evaluator on the negative fixtures" check_fixtures
run_check "06 evaluator, explain and render unit tests" check_unit
run_check "07 terraform and python render the same policy" check_parity
run_check "08 apply guard refusals and happy path" check_guard
run_check "09 preflight against a fake API" check_preflight
run_check "10 export, snapshot, rollback, record and state scripts" check_scripts
run_check "11 real terraform and provider against the fake API" check_integration
run_check "12 no CI path references the policy root" check_isolation
run_check "13 lock file, safety defaults and no Terraform write path" check_lock
run_check "14 public-repo hygiene greps" check_hygiene
run_check "15 shell and python syntax" check_syntax
run_check "16 desired-state check (when present)" check_desired
run_check "17 terraform test ignores a private.auto.tfvars in the working directory" check_private_inputs

echo "gate failures: $FAILS"
[ "$FAILS" -eq 0 ]
