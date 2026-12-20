#!/usr/bin/env bash
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib-fake.sh"
setup_tmp
clean_env

inside=$POLICY/.state-inside
out=$(TAILNET_STATE_DIR=$inside bash "$POLICY/scripts/init.sh" 2>&1) && rc=0 || rc=$?
expect "refuses a state directory inside the working tree" bash -c "[ $rc -ne 0 ]"
grep -qF 'inside the working tree' <<<"$out" && ok "says why: inside the working tree" || bad "says why: inside the working tree"
expect_not "and leaves no directory behind" test -e "$inside"

start_api
make_tree
export TAILNET_STATE_DIR=$T/state
scripts=$TREE_POLICY/scripts

out=$(bash "$scripts/export-current.sh" 2>&1)
rc=$?
expect "export-current succeeds" [ "$rc" -eq 0 ]
expect "it saves the live policy under the state dir" cmp -s "$T/state/live-policy.json" "$T/live-policy.json"
expect "the saved file is mode 0600" [ "$(stat -c %a "$T/state/live-policy.json")" = 600 ]
expect "the state dir is mode 0700" [ "$(stat -c %a "$T/state")" = 700 ]
expect_not "it never prints the policy" grep -q '"acls"' <<<"$out"
expect "it warns that the file is private" grep -q 'Keep it private' <<<"$out"
expect_not "no temp file is left behind" bash -c "ls -A '$T/state' | grep -q '^\\.live-policy'"

stop_api
start_api --acl-status 500
before=$(sha256_file "$T/state/live-policy.json")
bash "$scripts/export-current.sh" >/dev/null 2>&1
rc=$?
expect "export-current fails when the API fails" [ "$rc" -ne 0 ]
expect "and keeps the previous export" [ "$(sha256_file "$T/state/live-policy.json")" = "$before" ]
rm -rf "$T/state/history"
mkdir -p "$T/state"
bash "$scripts/snapshot.sh" >/dev/null 2>&1
rc=$?
expect "snapshot fails when the API fails" [ "$rc" -ne 0 ]
expect "and leaves no half snapshot" [ "$(find "$T/state/history" -mindepth 1 | wc -l | tr -d ' ')" = 0 ]
stop_api
start_api

for s in export-current plan apply rollback import record-applied preflight render tf; do
  : >"$FAKE_TF_LOG"
  : >"$T/api.log"
  out=$(env CI=true bash "$scripts/$s.sh" version 2>&1 </dev/null) && rc=0 || rc=$?
  if [ "$rc" -ne 0 ] && grep -q 'CI is set' <<<"$out" && [ ! -s "$FAKE_TF_LOG" ] && [ ! -s "$T/api.log" ]; then
    ok "$s refuses in CI before touching terraform or the API"
  else
    bad "$s refuses in CI before touching terraform or the API"
  fi
done

out=$(bash "$scripts/tf.sh" apply 2>&1) && rc=0 || rc=$?
expect "tf.sh refuses a plain terraform apply" bash -c "[ $rc -ne 0 ]"
grep -qF 'without If-Match' <<<"$out" && ok "and says why" || bad "and says why"
expect_not "tf.sh refuses terraform destroy" bash "$scripts/tf.sh" destroy
: >"$FAKE_TF_LOG"
expect "tf.sh allows a refresh-only apply" bash "$scripts/tf.sh" apply -refresh-only -auto-approve
expect "tf.sh passes other commands through" bash "$scripts/tf.sh" plan -input=false
out=$(bash "$scripts/init.sh" 2>&1)
expect "init points the local backend at the private state file" grep -q -- "init -input=false -backend-config=path=$T/state/terraform.tfstate" "$FAKE_TF_LOG"

: >"$FAKE_TF_LOG"
touch "$TREE_POLICY/backend_override.tf"
bash "$scripts/init.sh" >/dev/null 2>&1
expect "init leaves the backend alone when backend_override.tf exists" bash -c "grep -q ' init -input=false\$' '$FAKE_TF_LOG' && ! grep -q backend-config '$FAKE_TF_LOG'"
rm "$TREE_POLICY/backend_override.tf"
out=$(env -u TAILNET_STATE_DIR XDG_STATE_HOME="$T/xdg" bash "$scripts/init.sh" 2>&1)
expect "the default state dir follows XDG_STATE_HOME" [ -d "$T/xdg/tailnet-policy" ]
expect "the default state dir is mode 0700" [ "$(stat -c %a "$T/xdg/tailnet-policy")" = 700 ]

: >"$FAKE_TF_LOG"
bash "$scripts/import.sh" >"$T/import-out.txt" 2>&1
expect "import runs terraform import on the acl" grep -q -- 'import -input=false tailscale_acl.this acl' "$FAKE_TF_LOG"
expect "import prints the private review procedure" grep -q 'keep this output private' "$T/import-out.txt"
: >"$FAKE_TF_LOG"
out=$(env FAKE_TF_STATE_LIST=tailscale_acl.this bash "$scripts/import.sh" 2>&1) && rc=0 || rc=$?
expect "import refuses to import twice" bash -c "[ $rc -ne 0 ]"
expect_not "and does not run terraform import" grep -q ' import ' "$FAKE_TF_LOG"

out=$(bash "$scripts/record-applied.sh" 2>&1) && rc=0 || rc=$?
expect "record-applied needs TAILNET_RECORD_CMD" bash -c "[ $rc -ne 0 ] && grep -q TAILNET_RECORD_CMD <<<'$out'"
cat >"$T/rec.sh" <<SH
#!/usr/bin/env bash
echo "\$#" >"$T/rec-argc.txt"
cat >"$T/recorded.json"
SH
chmod +x "$T/rec.sh"
out=$(env TAILNET_RECORD_CMD="$T/rec.sh" bash "$scripts/record-applied.sh" 2>&1) && rc=0 || rc=$?
expect "record-applied needs a recorded apply" bash -c "[ $rc -ne 0 ] && grep -q 'run make apply first' <<<'$out'"
printf '{"revision":"1111111","access_sha256":"%s","applied_at":1766200000}\n' "$(sha256_file "$REPO/infra/tailnet/access.yml")" >"$T/state/last-applied.json"
chmod 600 "$T/state/last-applied.json"
env TAILNET_RECORD_CMD="$T/rec.sh" bash "$scripts/record-applied.sh" >/dev/null 2>&1
rc=$?
expect "record-applied runs the configured command" [ "$rc" -eq 0 ]
expect "the record is exactly the contract object" jq -e --arg h "$(sha256_file "$REPO/infra/tailnet/access.yml")" \
  '. == {schema: 1, kind: "policy_applied", revision: "1111111", applied_at: 1766200000, access_sha256: $h}' "$T/recorded.json"
expect "the record travels on stdin, never in argv" [ "$(cat "$T/rec-argc.txt")" = 0 ]
wrapper_files=$(cd "$POLICY/../../../roles/tailscale/files" && pwd)
expect "the deployed record wrapper accepts exactly that record and serves the two series" python3 -I - "$wrapper_files" "$T/recorded.json" "$(sha256_file "$REPO/infra/tailnet/access.yml")" <<'PY'
import importlib.util
import os
import sys
import tempfile

root, record, access = sys.argv[1:4]
sys.path.insert(0, root)
spec = importlib.util.spec_from_file_location("rec", os.path.join(root, "tailnet-check-record.py"))
rec = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rec)
directory = tempfile.mkdtemp()
allowlist = os.path.join(directory, "check-ids")
open(allowlist, "w").close()
rec.record(open(record, "rb").read(), allowlist, directory, now=1766200000)
lines = open(os.path.join(directory, "tailnet_recorded.prom")).read().splitlines()
assert 'tailnet_policy_applied_info{revision="1111111",access_sha256="%s"} 1' % access in lines, lines
assert "tailnet_policy_applied_timestamp_seconds 1766200000" in lines, lines
PY
expect "the record is one line of at most 2 KiB" bash -c "[ \$(wc -l <'$T/recorded.json') -eq 1 ] && [ \$(wc -c <'$T/recorded.json') -le 2048 ]"
env TAILNET_RECORD_CMD="false" bash "$scripts/record-applied.sh" >/dev/null 2>&1
expect "a failing record command fails the target" [ "$?" -ne 0 ]

summary
