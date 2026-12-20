#!/usr/bin/env python3
"""Offline tests for infra/tailnet/peer-check.py with a fake ssh, tmux, sudo and tailscale on PATH.

The fake ssh runs the remote command locally through the other fakes, so the exact remote command strings are
executed; the fake sudo runs the real record wrapper against a temporary allowlist and textfile directory, so
every record the tool emits is proven against the real validation. Nothing here touches a network or a tailnet.
"""
import importlib.util
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
TOOL = ROOT / "infra/tailnet/peer-check.py"
FILES = ROOT / "roles/tailscale/files"
spec = importlib.util.spec_from_file_location("peer_check", TOOL)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)
sys.path.insert(0, str(FILES))
spec = importlib.util.spec_from_file_location("tailnet_check_record", FILES / "tailnet-check-record.py")
recorder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recorder)

HOSTS = """---
schema_version: 1
tailnet:
  magic_dns: true
hosts:
  s1:
    kind: managed
    role: production
    name: s1
    tags: [tag:server]
    apply: observe
    prefs:
      ssh:
        mode: tailscale
    key:
      expiry: enabled
      warn_days: 30
      critical_days: 7
  w1:
    kind: managed
    role: agent
    name: w1
    tags: [tag:agent]
    apply: observe
    prefs:
      ssh:
        mode: openssh
    key:
      expiry: enabled
      warn_days: 30
      critical_days: 7
checks:
  - id: operator-ssh-w1
    type: ssh
    source: operator
    target: w1
    user: ubuntu
    schedule: manual
    max_age: 86400
  - id: operator-session-w1
    type: session
    source: operator
    target: w1
    user: ubuntu
    schedule: manual
    max_age: 86400
  - id: operator-sees-w1
    type: identity
    source: operator
    target: w1
    schedule: manual
    max_age: 86400
  - id: s1-sees-w1
    type: identity
    source: s1
    target: w1
    schedule: timer
    max_age: 900
"""

FAKE_SSH = r"""#!/bin/sh
user=
while [ $# -gt 0 ]; do
  case "$1" in
    -F) shift 2;;
    -o) echo "option $2" >> "$FAKE_DIR/ssh.log"; shift 2;;
    -l) user=$2; shift 2;;
    *) break;;
  esac
done
host=$1
shift
cmd=$*
echo "login $user $host :: $cmd" >> "$FAKE_DIR/ssh.log"
mode=$(cat "$FAKE_DIR/mode" 2>/dev/null)
case "$mode" in
  timeout) echo "ssh: connect to host $host port 22: Connection timed out" >&2; exit 255;;
  unreachable) echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255;;
  hostkey) echo "Host key verification failed." >&2; exit 255;;
  refused) [ "$user" = root ] || { echo "$user@$host: Permission denied (publickey)." >&2; exit 255; };;
  timeout_second) if [ -e "$FAKE_DIR/first-done" ]; then echo "Connection timed out" >&2; exit 255; fi;;
esac
if [ "$user" = root ] && [ "$mode" != root_allowed ]; then
  echo "root@$host: Permission denied (publickey)." >&2
  exit 255
fi
login=$user
[ "$mode" = wrong_account ] && login=somebody
touch "$FAKE_DIR/first-done"
PATH="$FAKE_DIR/remote" FAKE_LOGIN_USER=$login sh -c "$cmd"
rc=$?
if [ "$mode" = session_lost ]; then rm -rf "$FAKE_DIR/tmux"; mkdir -p "$FAKE_DIR/tmux"; fi
exit $rc
"""
FAKE_ID = """#!/bin/sh
echo "$FAKE_LOGIN_USER"
"""
FAKE_SLEEP = """#!/bin/sh
exit 0
"""
FAKE_TMUX = r"""#!/bin/sh
echo "$*" >> "$FAKE_DIR/tmux.log"
mkdir -p "$FAKE_DIR/tmux"
sub=$1
shift
name=
while [ $# -gt 0 ]; do
  case "$1" in
    -s|-t) name=$2; shift 2;;
    -d|-p) shift;;
    *) break;;
  esac
done
f="$FAKE_DIR/tmux/$name"
case "$sub" in
  new-session) echo 0 > "$f";;
  has-session) [ -e "$f" ];;
  capture-pane)
    [ -e "$f" ] || exit 1
    n=$(cat "$f")
    if [ "$(cat "$FAKE_DIR/mode" 2>/dev/null)" != stuck ]; then n=$((n + 1)); echo $n > "$f"; fi
    i=1; while [ $i -le $n ]; do echo $i; i=$((i + 1)); done;;
  kill-session) [ -e "$f" ] && rm -f "$f";;
  *) exit 64;;
esac
"""
FAKE_SUDO = r"""#!/bin/sh
echo "sudo $*" >> "$FAKE_DIR/sudo.log"
[ "$1" = -n ] || exit 1
shift
[ "$1" = /usr/local/sbin/tailnet-check-record ] || exit 1
[ $# -eq 1 ] || exit 1
[ "$(cat "$FAKE_DIR/mode" 2>/dev/null)" = record_down ] && { echo "sudo: a password is required" >&2; exit 1; }
exec "$FAKE_PY" -I "$FAKE_DIR/record-helper.py"
"""
RECORD_HELPER = """
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("rec", os.environ["FAKE_RECORDER"])
rec = importlib.util.module_from_spec(spec)
sys.path.insert(0, os.environ["FAKE_FILES"])
spec.loader.exec_module(rec)
try:
    rec.record(sys.stdin.buffer.read(rec.MAX_BYTES + 1), os.environ["FAKE_ALLOW"], os.environ["FAKE_TEXTFILE"])
except rec.Rejected as exc:
    sys.stderr.write("rejected: %s\\n" % exc)
    sys.exit(2)
"""
FAKE_TAILSCALE = """#!/bin/sh
echo "$*" >> "$FAKE_DIR/tailscale.log"
[ "$1 $2" = "status --json" ] && cat "$FAKE_DIR/status.json" && exit 0
exit 64
"""


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = pathlib.Path(self.tmp.name)
        self.fake = self.dir / "fake"
        self.bin = self.dir / "bin"
        self.remote = self.fake / "remote"
        self.textfile = self.dir / "textfile"
        for path in (self.fake, self.bin, self.remote, self.textfile):
            path.mkdir(parents=True, exist_ok=True)
        for directory, files in (
            (self.bin, {"ssh": FAKE_SSH, "tailscale": FAKE_TAILSCALE}),
            (self.remote, {"id": FAKE_ID, "sleep": FAKE_SLEEP, "tmux": FAKE_TMUX, "sudo": FAKE_SUDO}),
        ):
            for name, body in files.items():
                (directory / name).write_text(body)
                (directory / name).chmod(0o755)
        for name in ("cat", "touch", "rm", "mkdir", "sh"):
            (self.remote / name).symlink_to(shutil.which(name))
        for name in ("cat", "touch", "rm", "mkdir", "sh"):
            (self.bin / name).symlink_to(shutil.which(name))
        (self.fake / "record-helper.py").write_text(RECORD_HELPER)
        self.hosts = self.dir / "hosts.yml"
        self.hosts.write_text(HOSTS)
        self.allow = self.dir / "check-ids"
        self.allow.write_text("operator-ssh-w1 ssh w1 86400\noperator-session-w1 session w1 86400\noperator-sees-w1 identity w1 86400\n")
        self.mode("")

    def mode(self, value):
        (self.fake / "mode").write_text(value)

    def log(self, name):
        path = self.fake / name
        return path.read_text().splitlines() if path.exists() else []

    def run_tool(self, *args, hosts=None):
        env = {
            "PATH": str(self.bin),
            "FAKE_DIR": str(self.fake),
            "FAKE_PY": sys.executable,
            "FAKE_RECORDER": str(FILES / "tailnet-check-record.py"),
            "FAKE_FILES": str(FILES),
            "FAKE_ALLOW": str(self.allow),
            "FAKE_TEXTFILE": str(self.textfile),
        }
        done = subprocess.run([sys.executable, "-I", str(TOOL), "--hosts", str(hosts or self.hosts), "--session-wait", "0", *args], env=env, capture_output=True, text=True)
        records = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
        return done, records


class Parser(unittest.TestCase):
    def test_committed_hosts_file_parses_like_pyyaml(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML is not available")
        for path in (ROOT / "infra/tailnet/hosts.yml",):
            text = path.read_text()
            self.assertEqual(tool.parse_yaml(text), yaml.safe_load(text))
        self.assertEqual(tool.parse_yaml(HOSTS), yaml.safe_load(HOSTS))

    def test_rich_documents_parse_like_pyyaml(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML is not available")
        text = (
            "# lead\nschema_version: 1\nlist_at_key_indent:\n- a\n- b: 1\n  c: 'it''s'\nflow: [a, 'b, c', \"d\"]\nempty: []\nnone:\nquoted: \"x # not a comment\"  # real comment\n"
            "nested:\n  deeper:\n    - id: one\n      tags: [tag:x]\n    - id: two\n"
        )
        self.assertEqual(tool.parse_yaml(text), yaml.safe_load(text))

    def test_unsupported_constructs_are_errors_not_misparses(self):
        for text in ("a: &anchor 1\n", "a: |\n  block\n", "a: {b: 1}\n", "\ta: 1\n", "a: 1\na: 2\n", "a: [1, 2\n", "a: 'x\n"):
            with self.assertRaises(tool.UsageError, msg=text):
                tool.parse_yaml(text)


class Ssh(Base):
    def test_ssh_check_passes_when_the_account_logs_in_and_root_is_refused(self):
        done, records = self.run_tool("--check", "operator-ssh-w1")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual({key: record[key] for key in ("schema", "kind", "check", "type", "target", "ok", "reason")}, {"schema": 1, "kind": "check", "check": "operator-ssh-w1", "type": "ssh", "target": "w1", "ok": True, "reason": "ok"})
        self.assertIsInstance(record["ran_at"], int)
        self.assertLess(abs(record["ran_at"] - time.time()), 10)
        logins = [line for line in self.log("ssh.log") if line.startswith("login")]
        self.assertEqual(logins, ["login ubuntu w1 :: id -un", "login root w1 :: true"])
        options = {line for line in self.log("ssh.log") if line.startswith("option")}
        self.assertEqual(options, {"option BatchMode=yes", "option ConnectTimeout=10", "option StrictHostKeyChecking=yes"})

    def test_root_login_accepted_is_root_allowed(self):
        self.mode("root_allowed")
        done, records = self.run_tool("--check", "operator-ssh-w1")
        self.assertEqual((records[0]["ok"], records[0]["reason"]), (False, "root_allowed"))
        self.assertEqual(done.returncode, 1)

    def test_the_intended_account_refused(self):
        self.mode("refused")
        done, records = self.run_tool("--check", "operator-ssh-w1")
        self.assertEqual(records[0]["reason"], "ssh_refused")
        self.assertEqual(len([line for line in self.log("ssh.log") if line.startswith("login")]), 1)

    def test_logged_in_as_somebody_else_is_refused(self):
        self.mode("wrong_account")
        self.assertEqual(self.run_tool("--check", "operator-ssh-w1")[1][0]["reason"], "ssh_refused")

    def test_connection_failures_have_their_own_reasons(self):
        for mode, reason in (("timeout", "timeout"), ("unreachable", "unreachable"), ("hostkey", "identity_mismatch")):
            self.mode(mode)
            self.assertEqual(self.run_tool("--check", "operator-ssh-w1")[1][0]["reason"], reason, mode)

    def test_a_missing_ssh_client_is_skipped(self):
        (self.bin / "ssh").unlink()
        self.assertEqual(self.run_tool("--check", "operator-ssh-w1")[1][0]["reason"], "skipped")

    def test_output_never_shows_the_command_line(self):
        done, _ = self.run_tool("--check", "operator-ssh-w1")
        for line in done.stderr.splitlines():
            self.assertRegex(line, r"^(ok|FAIL) +operator-ssh-w1 ssh w1( reason=[a-z_]+)?$")
        self.assertNotIn("BatchMode", done.stdout + done.stderr)

    def test_the_tool_never_runs_tailscale_state_commands(self):
        self.run_tool()
        for line in self.log("tailscale.log"):
            self.assertEqual(line, "status --json")


class Session(Base):
    def test_session_survives_a_disconnect(self):
        done, records = self.run_tool("--check", "operator-session-w1")
        self.assertEqual((records[0]["ok"], records[0]["reason"]), (True, "ok"), done.stderr)
        self.assertEqual(len([line for line in self.log("ssh.log") if line.startswith("login")]), 3)
        self.assertEqual(os.listdir(self.fake / "tmux"), [])

    def test_the_session_name_is_random_and_always_killed(self):
        names = set()
        for _ in range(3):
            self.run_tool("--check", "operator-session-w1")
        for line in self.log("tmux.log"):
            match = re.match(r"new-session -d -s (tailnet-check-[0-9a-f]{8}) ", line)
            if match:
                names.add(match.group(1))
        self.assertEqual(len(names), 3)
        kills = [line for line in self.log("tmux.log") if line.startswith("kill-session")]
        self.assertEqual(len(kills), 3)

    def test_a_session_lost_on_disconnect(self):
        self.mode("session_lost")
        done, records = self.run_tool("--check", "operator-session-w1")
        self.assertEqual((records[0]["ok"], records[0]["reason"]), (False, "session_lost"))
        self.assertEqual(done.returncode, 1)
        self.assertTrue([line for line in self.log("tmux.log") if line.startswith("kill-session")])

    def test_a_counter_that_does_not_advance_is_not_a_surviving_session(self):
        self.mode("stuck")
        self.assertEqual(self.run_tool("--check", "operator-session-w1")[1][0]["reason"], "session_lost")

    def test_the_session_is_killed_even_when_the_second_login_fails(self):
        self.mode("timeout_second")
        done, records = self.run_tool("--check", "operator-session-w1")
        self.assertEqual(records[0]["reason"], "timeout")
        self.assertTrue([line for line in self.log("tmux.log") if line.startswith("new-session")])
        self.assertTrue([line for line in self.log("ssh.log") if "kill-session" in line])

    def test_a_connection_failure_before_the_session_starts(self):
        self.mode("unreachable")
        self.assertEqual(self.run_tool("--check", "operator-session-w1")[1][0]["reason"], "unreachable")


class Identity(Base):
    def status(self, peer_id, label="w1"):
        import hashlib

        (self.fake / "status.json").write_text(json.dumps({"Self": {"ID": "nSELF", "DNSName": "laptop.tail-synthetic.example."}, "Peer": {"k": {"ID": peer_id, "DNSName": "%s.tail-synthetic.example." % label}}}))
        return hashlib.sha256(b"nW1").hexdigest()[:8]

    def test_the_pinned_device_holds_the_name(self):
        fp = self.status("nW1")
        done, records = self.run_tool("--check", "operator-sees-w1", "--pin", "w1=" + fp)
        self.assertEqual((records[0]["ok"], records[0]["reason"]), (True, "ok"), done.stderr)

    def test_a_second_device_takes_the_canonical_name(self):
        fp = self.status("nIMPOSTOR")
        self.assertEqual(self.run_tool("--check", "operator-sees-w1", "--pin", "w1=" + fp)[1][0]["reason"], "identity_mismatch")
        self.status("nW1", label="elsewhere")
        self.assertEqual(self.run_tool("--check", "operator-sees-w1", "--pin", "w1=" + fp)[1][0]["reason"], "unreachable")

    def test_no_pin_is_skipped(self):
        self.status("nW1")
        self.assertEqual(self.run_tool("--check", "operator-sees-w1")[1][0]["reason"], "skipped")

    def test_a_bad_pin_is_a_usage_error(self):
        for pin in ("w1=zz", "w1=ABCDEF", "ghost=abcdef01", "abcdef01", "w1="):
            done, _ = self.run_tool("--check", "operator-sees-w1", "--pin", pin)
            self.assertEqual(done.returncode, 2, pin)


class Selection(Base):
    def test_default_runs_every_operator_check_and_skips_timer_checks(self):
        self.status = None
        done, records = self.run_tool()
        self.assertEqual([record["check"] for record in records], ["operator-ssh-w1", "operator-session-w1", "operator-sees-w1"])

    def test_list(self):
        done, _ = self.run_tool("--list")
        self.assertEqual(done.stdout.splitlines(), ["operator-ssh-w1 ssh w1", "operator-session-w1 session w1", "operator-sees-w1 identity w1"])
        self.assertEqual(self.log("ssh.log"), [])

    def test_unknown_and_unsupported_ids(self):
        for item in ("nope", "s1-sees-w1"):
            done, _ = self.run_tool("--check", item)
            self.assertEqual(done.returncode, 2, item)
        self.assertEqual(self.log("ssh.log"), [])

    def test_a_target_that_is_not_a_managed_host_is_refused(self):
        bad = self.dir / "bad.yml"
        bad.write_text(HOSTS.replace("    target: w1\n    user: ubuntu\n    schedule: manual\n    max_age: 86400\n  - id: operator-session-w1", "    target: ghost\n    user: ubuntu\n    schedule: manual\n    max_age: 86400\n  - id: operator-session-w1", 1))
        done, records = self.run_tool(hosts=bad)
        self.assertEqual(done.returncode, 2)
        self.assertEqual(records, [])
        self.assertEqual(self.log("ssh.log"), [])

    def test_root_or_a_malformed_user_is_refused(self):
        for user in ("root", "Bad User", "a;b", "-oProxyCommand=x"):
            bad = self.dir / "bad.yml"
            bad.write_text(HOSTS.replace("user: ubuntu", "user: %s" % json.dumps(user), 1))
            done, _ = self.run_tool("--check", "operator-ssh-w1", hosts=bad)
            self.assertEqual(done.returncode, 2, user)
        self.assertEqual(self.log("ssh.log"), [])

    def test_a_missing_or_foreign_hosts_file_is_a_usage_error(self):
        done, _ = self.run_tool(hosts=self.dir / "absent.yml")
        self.assertEqual(done.returncode, 2)
        other = self.dir / "other.yml"
        other.write_text("schema_version: 2\nhosts: {}\n")
        self.assertEqual(self.run_tool(hosts=other)[0].returncode, 2)


class Record(Base):
    def test_every_record_is_accepted_by_the_real_wrapper(self):
        done, records = self.run_tool("--check", "operator-ssh-w1", "--check", "operator-session-w1", "--record", "ssh://ubuntu@s1")
        self.assertEqual(done.returncode, 0, done.stderr)
        text = (self.textfile / "tailnet_recorded.prom").read_text()
        for check in ("operator-ssh-w1", "operator-session-w1"):
            self.assertIn('tailnet_check_ok{check="%s",target="w1",type="%s",source="operator"} 1' % (check, "ssh" if "ssh" in check else "session"), text)
        self.assertEqual(os.listdir(self.textfile), ["tailnet_recorded.prom"])

    def test_the_wrapper_is_called_with_no_arguments_and_the_json_on_stdin(self):
        self.run_tool("--check", "operator-ssh-w1", "--record", "ssh://ubuntu@s1")
        calls = [line for line in self.log("ssh.log") if "tailnet-check-record" in line]
        self.assertEqual(calls, ["login ubuntu s1 :: sudo -n /usr/local/sbin/tailnet-check-record"])
        self.assertEqual(self.log("sudo.log"), ["sudo -n /usr/local/sbin/tailnet-check-record"])

    def test_a_failing_check_is_recorded_too(self):
        self.mode("root_allowed")
        done, _ = self.run_tool("--check", "operator-ssh-w1", "--record", "ssh://ubuntu@s1")
        self.assertEqual(done.returncode, 1)
        self.assertIn('reason="root_allowed"', (self.textfile / "tailnet_recorded.prom").read_text())

    def test_a_rejected_record_is_exit_3(self):
        self.allow.write_text("")
        done, _ = self.run_tool("--check", "operator-ssh-w1", "--record", "ssh://ubuntu@s1")
        self.assertEqual(done.returncode, 3)
        self.assertIn("could not record operator-ssh-w1", done.stderr)

    def test_an_unreachable_record_host_is_exit_3(self):
        self.mode("record_down")
        done, _ = self.run_tool("--check", "operator-ssh-w1", "--record", "ssh://ubuntu@s1")
        self.assertEqual(done.returncode, 3)

    def test_the_record_target_must_be_a_managed_host_name(self):
        for target in ("ssh://ubuntu@ghost", "ssh://ubuntu@192.0.2.5", "ssh://ubuntu@s1" + "." + "example" + ".org", "ssh://root@s1:2222", "ssh://s1", "ubuntu@s1", "ssh://ubuntu@s1/path", "ssh://Bad User@s1", "ssh://-oProxyCommand=x@s1"):
            done, records = self.run_tool("--check", "operator-ssh-w1", "--record", target)
            self.assertEqual(done.returncode, 2, target)
            self.assertEqual(records, [], target)
        self.assertEqual(self.log("ssh.log"), [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
