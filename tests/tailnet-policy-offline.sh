#!/usr/bin/env bash
# The terraform-free part of tests/tailnet-policy-gate.sh: what the panel-tailnet job runs in Jenkins on an
# edit of infra/tailnet/access.yml or hosts.yml before it pushes a proposal branch. Python, bash, git and grep
# only: no terraform, no provider download, no network, no credential. It reuses the gate's own check
# functions, so a check here is the same code the full gate runs.
#
# Runs here: the offline evaluator on access.yml at both rollout stages (every positive and negative network
# and SSH test case, the structural rules, exceptions, the legacy-tag and forbidden-flow rules), the evaluator
# on its negative fixtures and its unit tests, the isolation scan, the public-repo hygiene greps, shell and
# Python syntax, and the desired-state check of hosts.yml.
#
# Stays on the controller (tests/tailnet-policy-gate.sh, make plan, make preflight): terraform fmt, validate and
# test, the terraform-versus-python render parity, the apply guard, the preflight against the control plane
# (which evaluates the policy's embedded tests again), the real-provider test and the lock-file checks.
set -euo pipefail

SELF=$(realpath "${BASH_SOURCE[0]}")
cd "$(dirname "$SELF")/.."
GATE=tests/tailnet-policy-gate.sh

GATE_TMP=$(mktemp -d)
trap 'rm -rf "$GATE_TMP"' EXIT
export GATE_TMP NO_COLOR=1
for v in CI JENKINS_URL BUILD_ID BUILD_NUMBER GITHUB_ACTIONS; do unset "$v"; done

FAILS=0
run_check() {
  local label=$1 fn=$2 out
  if out=$(bash "$GATE" --check "$fn" 2>&1); then
    echo "PASS $label"
    [ -z "$out" ] || printf '%s\n' "$out" | tail -n 6 | sed 's/^/     /'
  else
    echo "FAIL $label"
    printf '%s\n' "$out" | tail -n 30 | sed 's/^/     /'
    FAILS=$((FAILS + 1))
  fi
}

run_check "evaluator on access.yml, both rollout stages" check_evaluator
run_check "evaluator on the negative fixtures" check_fixtures
run_check "evaluator, explain and render unit tests" check_unit
run_check "no CI path references the policy root" check_isolation
run_check "public-repo hygiene greps" check_hygiene
run_check "shell and python syntax" check_syntax
run_check "desired-state check" check_desired

echo "offline policy checks failed: $FAILS"
[ "$FAILS" -eq 0 ]
