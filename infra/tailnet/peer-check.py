#!/usr/bin/env python3
"""Run the tailnet peer checks only an authorized client can run, and optionally record the results.

Reads the checks with source "operator" from infra/tailnet/hosts.yml (stdlib only, so it runs on any
client): type ssh (the intended account logs in, root is refused), type session (a disposable tmux
session survives a disconnect) and type identity (the target's canonical name resolves to the pinned
device, checked from this client with `tailscale status --json`). Every result is one JSON record on
stdout, the contract of the tailnet-check-record wrapper. With --record ssh://USER@HOST each record is
piped to `sudo -n /usr/local/sbin/tailnet-check-record` on that managed host. Nothing is hard-coded:
targets and users come from hosts.yml, and a target that is not a managed host is refused.

Exit status: 0 every selected check passed (and was recorded when asked), 1 a check failed or was
skipped, 2 bad usage or an unreadable hosts file, 3 a result could not be recorded.
"""
import argparse
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
DEFAULT_HOSTS = os.path.join(HERE, "hosts.yml")
RECORD_COMMAND = "sudo -n /usr/local/sbin/tailnet-check-record"
RUNNABLE = ("ssh", "session", "identity")
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
NAME_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
FP_RE = re.compile(r"^[0-9a-f]{8}$")
SSH_OPTIONS = ("-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes")
COUNTER = "i=0; while :; do i=$((i+1)); echo $i; sleep 1; done"


class UsageError(Exception):
    pass


def split_flow(text):
    items, current, quote = [], "", None
    for char in text:
        if quote:
            current += char
            if char == quote:
                quote = None
        elif char in "\"'":
            quote = char
            current += char
        elif char == ",":
            items.append(current)
            current = ""
        else:
            current += char
    if quote:
        raise UsageError("unterminated quote in a flow sequence")
    if current.strip() or items:
        items.append(current)
    return [item.strip() for item in items if item.strip()]


def scalar(text):
    text = text.strip()
    if text == "":
        return None
    if text[0] == '"':
        if len(text) < 2 or text[-1] != '"':
            raise UsageError("unterminated double quote")
        return json.loads(text)
    if text[0] == "'":
        if len(text) < 2 or text[-1] != "'":
            raise UsageError("unterminated single quote")
        return text[1:-1].replace("''", "'")
    if text[0] == "[":
        if text[-1] != "]":
            raise UsageError("unterminated flow sequence")
        return [scalar(item) for item in split_flow(text[1:-1])]
    if text == "{}":
        return {}
    if text[0] in "{&*!|>%@`":
        raise UsageError("unsupported YAML construct: " + text[:1])
    if text in ("null", "~"):
        return None
    if text == "true":
        return True
    if text == "false":
        return False
    if re.fullmatch(r"-?[0-9]+", text):
        return int(text)
    return text


def strip_comment(line):
    quote = None
    for index, char in enumerate(line):
        if quote:
            if char == quote:
                quote = None
        elif char in "\"'":
            quote = char
        elif char == "#" and (index == 0 or line[index - 1] in " \t"):
            return line[:index]
    return line


KEY_RE = re.compile(r"""^("[^"]*"|'[^']*'|[^\s:#\[\]{}'",&*!|>%@`-][^:#\[\]{}'",]*?)\s*:(?:\s+(.*)|)$""")


def parse_yaml(text):
    lines = []
    for raw in text.splitlines():
        body = strip_comment(raw).rstrip()
        if not body.strip() or body.strip() == "---":
            continue
        lead = body[: len(body) - len(body.lstrip())]
        if "\t" in lead:
            raise UsageError("tabs are not supported in the hosts file")
        lines.append([len(lead), body.strip()])
    if not lines:
        return {}
    value, position = block(lines, 0, lines[0][0])
    if position != len(lines):
        raise UsageError("unexpected content in the hosts file")
    return value


def block(lines, position, indent):
    if lines[position][1] == "-" or lines[position][1].startswith("- "):
        return sequence(lines, position, indent)
    return mapping(lines, position, indent)


def mapping(lines, position, indent):
    result = {}
    while position < len(lines) and lines[position][0] == indent and not (lines[position][1] == "-" or lines[position][1].startswith("- ")):
        match = KEY_RE.match(lines[position][1])
        if not match:
            raise UsageError("cannot read a mapping line")
        key = scalar(match.group(1)) if match.group(1)[0] in "\"'" else match.group(1).strip()
        if key in result:
            raise UsageError("duplicate key " + str(key))
        rest = (match.group(2) or "").strip()
        position += 1
        if rest:
            result[key] = scalar(rest)
            continue
        nested = lines[position] if position < len(lines) else None
        if nested and nested[0] > indent:
            result[key], position = block(lines, position, nested[0])
        elif nested and nested[0] == indent and (nested[1] == "-" or nested[1].startswith("- ")):
            result[key], position = sequence(lines, position, indent)
        else:
            result[key] = None
    if position < len(lines) and lines[position][0] > indent:
        raise UsageError("bad indentation in the hosts file")
    return result, position


def sequence(lines, position, indent):
    result = []
    while position < len(lines) and lines[position][0] == indent and (lines[position][1] == "-" or lines[position][1].startswith("- ")):
        text = lines[position][1]
        rest = text[1:].lstrip()
        if not rest:
            position += 1
            nested = lines[position] if position < len(lines) else None
            if nested and nested[0] > indent:
                value, position = block(lines, position, nested[0])
            else:
                value = None
            result.append(value)
        elif KEY_RE.match(rest) and rest[0] not in "\"'[":
            offset = len(text) - len(rest)
            lines[position] = [indent + offset, rest]
            value, position = mapping(lines, position, indent + offset)
            result.append(value)
        else:
            result.append(scalar(rest))
            position += 1
    return result, position


def load_hosts(path):
    try:
        with open(path) as handle:
            doc = parse_yaml(handle.read())
    except OSError as exc:
        raise UsageError("cannot read the hosts file (%s)" % exc.__class__.__name__)
    if not isinstance(doc, dict) or doc.get("schema_version") != 1 or not isinstance(doc.get("hosts"), dict):
        raise UsageError("the hosts file is not a schema 1 desired state")
    return doc


def sha256(value):
    return hashlib.sha256(value.encode()).hexdigest()


def classify_ssh(code, error):
    text = (error or "").lower()
    if code == 0:
        return "ok"
    if "host key verification failed" in text or "remote host identification has changed" in text:
        return "identity_mismatch"
    if "permission denied" in text or "no more authentication methods" in text or "not permit" in text or "authentication failed" in text:
        return "ssh_refused"
    if "timed out" in text:
        return "timeout"
    return "unreachable"


class Ssh:
    def __init__(self, config=None, timeout=30):
        self.config = config
        self.timeout = timeout
        self.binary = shutil.which("ssh")

    def available(self):
        return self.binary is not None

    def run(self, user, host, command, stdin=None):
        argv = [self.binary]
        if self.config:
            argv += ["-F", self.config]
        argv += list(SSH_OPTIONS) + ["-l", user, host, command]
        try:
            done = subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=self.timeout, check=False)
        except subprocess.TimeoutExpired:
            return 255, "", "timed out"
        except OSError:
            return 255, "", "cannot run ssh"
        return done.returncode, done.stdout, done.stderr


def check_ssh(runner, user, host):
    code, out, err = runner.run(user, host, "id -un")
    if code == 255:
        return classify_ssh(code, err)
    if code != 0 or out.strip() != user:
        return "ssh_refused"
    code, out, err = runner.run("root", host, "true")
    if code != 255:
        return "root_allowed"
    reason = classify_ssh(code, err)
    return "ok" if reason == "ssh_refused" else reason


def counter_value(output):
    numbers = [int(line) for line in output.split() if line.isdigit()]
    return max(numbers) if numbers else None


def check_session(runner, user, host, wait):
    name = "tailnet-check-" + secrets.token_hex(4)
    start = "tmux new-session -d -s %s %s && sleep 2 && tmux capture-pane -p -t %s" % (name, shlex.quote("sh -c " + shlex.quote(COUNTER)), name)
    look = "tmux has-session -t %s && tmux capture-pane -p -t %s" % (name, name)
    stop = "tmux kill-session -t %s" % name
    try:
        code, out, err = runner.run(user, host, start)
        reason = classify_ssh(code, err)
        if reason != "ok":
            return reason if code == 255 else "session_lost"
        before = counter_value(out)
        if before is None:
            return "session_lost"
        time.sleep(wait)
        code, out, err = runner.run(user, host, look)
        if code == 255:
            return classify_ssh(code, err)
        after = counter_value(out) if code == 0 else None
        return "ok" if after is not None and after > before else "session_lost"
    finally:
        runner.run(user, host, stop)


def check_identity(host_name, pin):
    if not pin:
        return "skipped"
    binary = shutil.which("tailscale")
    if binary is None:
        return "skipped"
    try:
        done = subprocess.run([binary, "status", "--json"], capture_output=True, text=True, timeout=20, check=False)
        status = json.loads(done.stdout)
    except (subprocess.TimeoutExpired, OSError, ValueError):
        return "skipped"
    if done.returncode != 0:
        return "skipped"
    nodes = [status.get("Self") or {}] + list((status.get("Peer") or {}).values())
    holder = next((node for node in nodes if (node.get("DNSName") or "").split(".")[0].lower() == host_name), None)
    if holder is None:
        return "unreachable"
    return "ok" if holder.get("ID") and sha256(holder["ID"])[:8] == pin else "identity_mismatch"


def select_checks(doc, wanted):
    hosts = doc["hosts"]
    checks = []
    for check in doc.get("checks") or []:
        if check.get("source") != "operator":
            continue
        if check.get("type") not in RUNNABLE:
            continue
        if wanted and check.get("id") not in wanted:
            continue
        checks.append(check)
    known = {check.get("id") for check in doc.get("checks") or []}
    for item in wanted or []:
        if item not in known:
            raise UsageError("unknown check id: " + item)
        if not any(check.get("id") == item for check in checks):
            raise UsageError("check %s is not an operator check of a supported type" % item)
    for check in checks:
        if not ID_RE.match(str(check.get("id", ""))):
            raise UsageError("a check has a malformed id")
        if check.get("target") not in hosts:
            raise UsageError("check %s targets %s, which is not a managed host" % (check["id"], check.get("target")))
        if check["type"] in ("ssh", "session"):
            user = str(check.get("user", ""))
            if not USER_RE.match(user) or user == "root":
                raise UsageError("check %s needs a plain non-root login user" % check["id"])
    return checks


def run_check(check, doc, runner, pins, wait):
    target = doc["hosts"][check["target"]]
    host = str(target.get("name") or check["target"])
    if not NAME_RE.match(host):
        raise UsageError("target %s has no usable short name" % check["target"])
    if check["type"] == "identity":
        reason = check_identity(host, pins.get(check["target"]))
    elif not runner.available():
        reason = "skipped"
    elif check["type"] == "ssh":
        reason = check_ssh(runner, check["user"], host)
    else:
        reason = check_session(runner, check["user"], host, wait)
    return {
        "schema": 1,
        "kind": "check",
        "check": check["id"],
        "type": check["type"],
        "target": check["target"],
        "ok": reason == "ok",
        "reason": reason,
        "ran_at": int(time.time()),
    }


def parse_record_target(value, hosts):
    match = re.fullmatch(r"ssh://([a-z_][a-z0-9_-]{0,31})@([a-z0-9][a-z0-9-]{0,61})", value)
    if not match:
        raise UsageError("--record takes ssh://USER@HOST with a plain user and a short host name")
    user, host = match.groups()
    names = {key: str(entry.get("name") or key) for key, entry in hosts.items()}
    if host not in names and host not in names.values():
        raise UsageError("--record host %s is not a managed host" % host)
    return user, names.get(host, host)


def record(runner, user, host, payload):
    code, _, err = runner.run(user, host, RECORD_COMMAND, stdin=json.dumps(payload, sort_keys=True) + "\n")
    return code == 0, (err or "").strip().splitlines()[:1]


def parse_pins(items, hosts):
    pins = {}
    for item in items or []:
        key, _, value = item.partition("=")
        if key not in hosts or not FP_RE.match(value.lower()):
            raise UsageError("--pin takes HOST=8 hex characters, HOST a managed host")
        pins[key] = value.lower()
    return pins


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--hosts", default=DEFAULT_HOSTS, help="the desired state file (default: hosts.yml next to this script)")
    parser.add_argument("--check", action="append", help="run only this check id (repeatable)")
    parser.add_argument("--list", action="store_true", help="list the runnable checks and exit")
    parser.add_argument("--record", help="ssh://USER@HOST of the panel host: pipe every result to its record wrapper")
    parser.add_argument("--ssh-config", help="an ssh config file for -F")
    parser.add_argument("--pin", action="append", help="HOST=8hex fingerprint for client-side identity checks (repeatable)")
    parser.add_argument("--session-wait", type=float, default=3.0, help="seconds between the two logins of a session check")
    parser.add_argument("--timeout", type=int, default=30, help="seconds allowed for one ssh command")
    args = parser.parse_args(argv)
    try:
        doc = load_hosts(args.hosts)
        checks = select_checks(doc, args.check)
        pins = parse_pins(args.pin, doc["hosts"])
        target = parse_record_target(args.record, doc["hosts"]) if args.record else None
    except UsageError as exc:
        sys.stderr.write("peer-check: %s\n" % exc)
        return 2
    if args.list:
        for check in checks:
            sys.stdout.write("%s %s %s\n" % (check["id"], check["type"], check["target"]))
        return 0
    runner = Ssh(args.ssh_config, args.timeout)
    status = 0
    for check in checks:
        try:
            payload = run_check(check, doc, runner, pins, args.session_wait)
        except UsageError as exc:
            sys.stderr.write("peer-check: %s\n" % exc)
            return 2
        sys.stdout.write(json.dumps(payload, sort_keys=True) + "\n")
        sys.stdout.flush()
        sys.stderr.write("%-5s %s %s %s%s\n" % ("ok" if payload["ok"] else "FAIL", payload["check"], payload["type"], payload["target"], "" if payload["ok"] else " reason=" + payload["reason"]))
        if not payload["ok"]:
            status = max(status, 1)
        if target:
            done, detail = record(runner, target[0], target[1], payload)
            if not done:
                sys.stderr.write("peer-check: could not record %s%s\n" % (payload["check"], (": " + detail[0]) if detail else ""))
                status = 3
    return status


if __name__ == "__main__":
    sys.exit(main())
