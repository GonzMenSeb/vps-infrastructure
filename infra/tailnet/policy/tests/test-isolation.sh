#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
repo=$(cd "$POLICY/../../.." && pwd)

PATTERN='infra/tailnet/policy|tailscale_acl|TAILSCALE_OAUTH_CLIENT|TAILNET_RECORD_CMD|TAILNET_POLICY_ENV|TAILNET_STATE_DIR|policy\.env|state/tailnet-policy|APPROVE_PLAN_SHA256|guard-apply'

scan() {
  local root=$1 hits=0 out
  local dirs=(roles infra/jenkins infra/terraform panel .github group_vars host_vars)
  local d
  for d in "${dirs[@]}"; do
    [ -d "$root/$d" ] || continue
    out=$(grep -rInE "$PATTERN" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=.terraform "$root/$d" || true)
    if [ -n "$out" ]; then
      printf '%s\n' "$out" | sed "s|$root/||"
      hits=1
    fi
  done
  out=$(find "$root" -maxdepth 1 \( -name '*.yml' -o -name '*.yaml' -o -name 'Jenkinsfile*' -o -name 'ansible.cfg' \) -type f -print0 |
    xargs -0 -r grep -nE "$PATTERN" || true)
  if [ -n "$out" ]; then
    printf '%s\n' "$out" | sed "s|$root/||"
    hits=1
  fi
  out=$(find "$root" -name 'Jenkinsfile*' -type f -not -path '*/node_modules/*' -not -path '*/.git/*' -print0 |
    xargs -0 -r grep -nE "$PATTERN" || true)
  if [ -n "$out" ]; then
    printf '%s\n' "$out" | sed "s|$root/||"
    hits=1
  fi
  if [ -d "$root/tests" ]; then
    out=$(find "$root/tests" -maxdepth 1 \( -name '*.yml' -o -name '*.yaml' \) -type f -print0 | xargs -0 -r grep -nE "$PATTERN" || true)
    if [ -n "$out" ]; then
      printf '%s\n' "$out" | sed "s|$root/||"
      hits=1
    fi
  fi
  return "$hits"
}

setup_tmp
for where in Jenkinsfile roles/jenkins/templates/casc.yml.j2 infra/jenkins/job.groovy playbook.yml roles/foo/tasks/main.yml panel/src/manifest.ts .github/workflows/ci.yml group_vars/all.yml; do
  rm -rf "$T/fake" && mkdir -p "$T/fake/$(dirname "$where")"
  echo 'sh "make -C infra/tailnet/policy apply"' >"$T/fake/$where"
  if scan "$T/fake" >/dev/null; then
    bad "the scan catches a reference in $where"
  else
    ok "the scan catches a reference in $where"
  fi
done

for token in tailscale_acl TAILSCALE_OAUTH_CLIENT_SECRET policy.env state/tailnet-policy APPROVE_PLAN_SHA256 guard-apply; do
  rm -rf "$T/fake" && mkdir -p "$T/fake/roles/x"
  echo "x: $token" >"$T/fake/roles/x/main.yml"
  if scan "$T/fake" >/dev/null; then
    bad "the scan catches $token"
  else
    ok "the scan catches $token"
  fi
done

rm -rf "$T/fake" && mkdir -p "$T/fake/roles/x" "$T/fake/panel"
echo 'src: infra/tailnet/access.yml' >"$T/fake/roles/x/main.yml"
echo 'const f = "infra/tailnet/hosts.yml"' >"$T/fake/panel/a.ts"
if scan "$T/fake" >/dev/null; then
  ok "the scan allows the desired-state files that the panel and roles read"
else
  bad "the scan allows the desired-state files that the panel and roles read"
fi

if out=$(scan "$repo"); then
  ok "no CI path, playbook, role, panel file or allowlist references the policy root"
else
  bad "a CI path references the policy root"
  printf '%s\n' "$out" | sed 's/^/     /'
fi

summary
