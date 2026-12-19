#!/usr/bin/env bash
# Runs jenkins-config-playbook.yml inside the Jenkins controller, from the jenkins-config job. The vault
# password reaches it in VAULT_PASS (the same ansible-vault-pass credential vps-deploy binds) and is
# written only to a file in shared memory that is removed on every exit path. Nothing here restarts
# Jenkins.
set +x
set -euo pipefail
umask 077

: "${VAULT_PASS:?VAULT_PASS is required}"
HOME_DIR="${JENKINS_CONTAINER_HOME:-/var/jenkins_home}"
SHM_DIR="${SHM_DIR:-/dev/shm}"
STAMP="$HOME_DIR/.ansible-restart-fingerprint"

die() {
  echo "jenkins-config: $*" >&2
  exit 1
}

[ -f "$HOME_DIR/casc.yml" ] || die "$HOME_DIR/casc.yml does not exist: this job has to run on the Jenkins controller itself"
# Cheap refusal before the vault is touched: without the stamp nobody has told us what this Jenkins runs.
[ -f "$STAMP" ] || die "no restart stamp in $HOME_DIR: this Jenkins was not brought up by the jenkins-playbook.yml that records it. Run jenkins-playbook.yml by hand once, when no build is running"
[ -d "$SHM_DIR" ] && [ -w "$SHM_DIR" ] && [ -x "$SHM_DIR" ] || die "$SHM_DIR is not usable; refusing to write the vault password to disk"

scratch=$(mktemp -d "$SHM_DIR/jenkins-config.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 143' TERM INT HUP
printf %s "$VAULT_PASS" >"$scratch/vault-pass"

# Never --diff: the template's diff is the whole rendered file, secrets included, and Jenkins keeps this log.
ANSIBLE_NOCOLOR=True ANSIBLE_FORCE_COLOR=False ANSIBLE_HOST_KEY_CHECKING=False ANSIBLE_VAULT_PASSWORD_FILE="$scratch/vault-pass" \
  ansible-playbook --vault-password-file "$scratch/vault-pass" jenkins-config-playbook.yml
