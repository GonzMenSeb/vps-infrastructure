"""Host-side plumbing for replace.py: runners, the peer's view, the role's observer, ansible-playbook, hosts.yml.

A Runner executes a command on one machine (the old host, the candidate, or the authorized peer). The peer's
view is what `tailscale status --json` and `tailscale ip` say there, which is the evidence that matters: the
control plane can say a name is free while a peer still resolves it to the old device.
"""
import json
import os
import re
import shlex
import subprocess

import tailnet_api as api

SPEC = re.compile(r"^(?P<kind>docker|ssh\+sudo|ssh)://(?P<target>[A-Za-z0-9][A-Za-z0-9_.@:-]{0,200})$")
HOST = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{0,62}$")
TAG = re.compile(r"^tag:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")


class HostError(Exception):
    pass


class Runner:
    spec = ""
    kind = ""

    def run(self, argv, stdin=None, timeout=60):
        raise NotImplementedError


class SubprocessRunner(Runner):
    def __init__(self, spec, kind, prefix):
        self.spec = spec
        self.kind = kind
        self._prefix = prefix

    def run(self, argv, stdin=None, timeout=60):
        wrapped = self._wrap(argv)
        try:
            done = subprocess.run(wrapped, input=stdin, capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            return 124, "", "timeout"
        except OSError as exc:
            return 127, "", exc.__class__.__name__
        return done.returncode, done.stdout, done.stderr

    def _wrap(self, argv):
        return self._prefix + list(argv)


class SshRunner(SubprocessRunner):
    def __init__(self, spec, kind, target, sudo):
        host = target
        port = []
        if ":" in target.rsplit("@", 1)[-1]:
            host, number = target.rsplit(":", 1)
            if not number.isdigit():
                raise HostError("not a valid ssh target")
            port = ["-p", number]
        super().__init__(spec, kind, ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", *port, host, "--"])
        self._sudo = sudo

    def _wrap(self, argv):
        remote = (["sudo", "-n", "--"] if self._sudo else []) + list(argv)
        return self._prefix + [" ".join(shlex.quote(part) for part in remote)]


def parse_runner(spec):
    match = SPEC.match(spec or "")
    if not match:
        raise HostError("a runner is docker://<container>, ssh://<user@host[:port]> or ssh+sudo://<user@host[:port]>")
    kind, target = match.group("kind"), match.group("target")
    if kind == "docker":
        return SubprocessRunner(spec, "docker", ["docker", "exec", "-i", target])
    return SshRunner(spec, kind, target, kind == "ssh+sudo")


def node_from_status(entry):
    return {
        "id": str(entry.get("ID") or ""),
        "label": api.label_of(entry.get("DNSName") or entry.get("HostName") or ""),
        "tags": sorted(entry.get("Tags") or []),
        "online": bool(entry.get("Online")),
        "ips": list(entry.get("TailscaleIPs") or []),
    }


class View:
    def __init__(self, status):
        self.backend = status.get("BackendState") or ""
        self.self_node = node_from_status(status.get("Self") or {})
        self.peers = [node_from_status(p) for p in (status.get("Peer") or {}).values()]

    @property
    def nodes(self):
        return [self.self_node] + self.peers

    def by_id(self, device_id):
        return next((n for n in self.nodes if n["id"] == str(device_id)), None)

    def by_label(self, label):
        return [n for n in self.nodes if n["label"] == label]


def peer_view(runner):
    code, out, _ = runner.run(["tailscale", "status", "--json"], timeout=30)
    if code != 0:
        raise HostError("`tailscale status` failed on %s" % runner.kind)
    try:
        status = json.loads(out)
    except ValueError:
        raise HostError("`tailscale status --json` did not return JSON") from None
    view = View(status)
    if view.backend != "Running":
        raise HostError("tailscale is %s on that host, not Running" % (view.backend or "not answering"))
    return view


def resolve(runner, view, label):
    code, out, _ = runner.run(["tailscale", "ip", "-4", label], timeout=30)
    address = out.strip().splitlines()[0].strip() if code == 0 and out.strip() else ""
    if not address:
        return None
    return next((n for n in view.nodes if address in n["ips"]), None)


def observe(runner, desired, observer_source, timeout=60):
    request = json.dumps({"desired": desired, "pins": {}, "retries": 0, "timeout": 15, "expose_pin": False})
    code, out, _ = runner.run(["python3", "-I", "-c", observer_source], stdin=request, timeout=timeout)
    if code != 0:
        raise HostError("the observer could not run on %s (exit %s)" % (runner.kind, code))
    try:
        return json.loads(out)
    except ValueError:
        raise HostError("the observer returned something that is not JSON") from None


def answers(runner):
    code, _, _ = runner.run(["true"], timeout=20)
    return code == 0


class HostsError(Exception):
    pass


def _scalar(text):
    text = re.sub(r"\s+#.*$", "", text).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "'\"":
        text = text[1:-1]
    return text


def read_host(path, host):
    try:
        with open(path) as handle:
            lines = handle.read().splitlines()
    except OSError:
        raise HostsError("cannot read the desired host state") from None
    inside = False
    start = None
    key_line = re.compile(r"^  %s:\s*(#.*)?$" % re.escape(host))
    for index, line in enumerate(lines):
        if re.match(r"^hosts:\s*(#.*)?$", line):
            inside = True
        elif inside and line.strip() and not line.startswith((" ", "#")):
            inside = False
        elif inside and key_line.match(line):
            start = index
    if start is None:
        raise HostsError("%s is not a host in the desired state" % host)
    block = []
    for line in lines[start + 1:]:
        if line.strip() and not line.startswith("#") and (len(line) - len(line.lstrip())) <= 2:
            break
        block.append(line)
    while block and not block[-1].strip():
        block.pop()
    name = None
    tags = None
    for index, line in enumerate(block):
        found = re.match(r"^    name:\s*(.+)$", line)
        if found:
            name = _scalar(found.group(1))
        found = re.match(r"^    tags:\s*(.*)$", line)
        if found:
            rest = re.sub(r"\s+#.*$", "", found.group(1)).strip()
            if rest.startswith("[") and rest.endswith("]"):
                tags = [_scalar(item) for item in rest[1:-1].split(",") if item.strip()]
            elif rest == "":
                tags = []
                for follow in block[index + 1:]:
                    item = re.match(r"^ {4,6}- +(\S.*)$", follow)
                    if not item:
                        break
                    tags.append(_scalar(item.group(1)))
            else:
                raise HostsError("the tags of %s are written in a form this tool will not guess" % host)
    if not name or not re.match(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name):
        raise HostsError("%s has no valid name in the desired state" % host)
    if tags is None or not tags or any(not TAG.match(tag) for tag in tags):
        raise HostsError("%s has no valid tags in the desired state" % host)
    return {"name": name, "tags": tags, "block": block}


def derived_hosts_text(candidate_host, block):
    if not HOST.match(candidate_host or ""):
        raise HostsError("the candidate host name is not a valid inventory name")
    return "---\nschema_version: 1\nhosts:\n  %s:\n%s\n" % (json.dumps(candidate_host), "\n".join(block))


class Playbooks:
    def __init__(self, ansible_dir, env=None, binary="ansible-playbook", operator_ack=False):
        self.ansible_dir = ansible_dir
        self.binary = binary
        self._env = dict(os.environ if env is None else env)
        self._env.pop("TAILNET_ENROLL_CLIENT_SECRET_FD", None)
        if operator_ack:
            self._env["TAILNET_OPERATOR_ACK"] = "1"

    def command(self, playbook, extra_vars):
        return [self.binary, playbook, "-e", json.dumps(extra_vars, sort_keys=True)]

    def run(self, playbook, extra_vars, timeout=1800):
        argv = self.command(playbook, extra_vars)
        try:
            done = subprocess.run(argv, cwd=self.ansible_dir, env=self._env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            return 124, "ansible-playbook timed out"
        except OSError as exc:
            return 127, "ansible-playbook could not start (%s)" % exc.__class__.__name__
        tail = "\n".join((done.stdout or "").splitlines()[-25:])
        return done.returncode, api.LEAKY.sub("[redacted]", tail)
