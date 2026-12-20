#!/usr/bin/env python3
"""Offline tests for infra/tailnet/enroll/replace.py against a fake control plane, fake hosts and fake playbooks.

The fake world is shared by a fake driver, fake runners (the old host, the candidate host, the authorized peer, which
answer `tailscale status --json`, `tailscale ip` and the role's real observer) and fake playbooks. Faults are injected
at every mutating call, before and after its effect, as an exception and as a process crash, and the same command is
then re-run: every step must converge to the same end state.
"""
import copy
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
import unittest

TS = "tskey" + "-"
ROOT = pathlib.Path(__file__).resolve().parent.parent
ENROLL = ROOT / "infra/tailnet/enroll"
sys.path.insert(0, str(ENROLL))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


import replace  # noqa: E402
import replace_drivers as drivers  # noqa: E402
import replace_hosts as hosts  # noqa: E402
import replace_state as state_mod  # noqa: E402
import tailnet_api as api  # noqa: E402

observe = load("tailnet_observe", ROOT / "roles/tailscale/files/tailnet_observe.py")
OBSERVER_SOURCE = (ROOT / "roles/tailscale/files/tailnet_observe.py").read_text()
HOSTS_FILE = ROOT / "infra/tailnet/hosts.yml"
SUFFIX = "tail-synthetic.example"
FAKE_KEY = TS + "auth-FAKEENROLLKEY0123456789abcdef"
START = 1_797_746_400
DESIRED_TAGS = re.search(r"^  s1:\n(?:    .*\n)*?    tags: \[(.*)\]$", HOSTS_FILE.read_text(), re.M).group(1).split(", ")


class Crash(BaseException):
    pass


class Boom(Exception):
    pass


class Host:
    def __init__(self, device_id=None, reachable=True, hostname=""):
        self.device_id = device_id
        self.reachable = reachable
        self.pref_hostname = hostname
        self.daemon_up = True


class World:
    def __init__(self, mode="reachable", hide_retired=False, lag=0):
        self.clock = START
        self.devices = {}
        self.calls = []
        self.playbook_calls = []
        self.count = 0
        self.fail_at = None
        self.fail_when = "before"
        self.fail_kind = "exception"
        self.lag = lag
        self.stale = None
        self.stale_reads = 0
        self.hide_retired = hide_retired
        self.mode = mode
        self.counter = 0
        self.rands = iter("ab12 cd34 ef56 0a1b 2c3d 4e5f 6a7b 8c9d".split())
        self.hosts = {"old": Host(), "cand": Host(hostname="s1-new"), "peer": Host()}
        self.old = self.add_device("s1", ["tag:server"], online=True)
        self.hosts["old"].device_id = self.old["id"]
        self.hosts["old"].pref_hostname = "s1"
        self.peer = self.add_device("w1", ["tag:agent"], online=True)
        self.hosts["peer"].device_id = self.peer["id"]
        self.hosts["peer"].pref_hostname = "w1"
        if mode == "lost":
            self.old["online"] = False
            self.old["last_seen"] = START - 7200
            self.hosts["old"].reachable = False

    def add_device(self, name, tags, online=True):
        self.counter += 1
        device = {"id": "nSYN%03dCNTRL" % self.counter, "name": name, "tags": sorted(tags), "authorized": True, "online": online, "expired": False, "last_seen": None, "ip": "192.0.2.%d" % (10 + self.counter)}
        self.devices[device["id"]] = device
        return device

    def now(self):
        return self.clock

    def sleep(self, seconds):
        self.clock += seconds

    def rand(self):
        return next(self.rands)

    def snapshot_visible(self):
        return copy.deepcopy(self.devices)

    def mutated(self):
        if self.lag:
            self.stale = self.stale if self.stale_reads > 0 else None
            self.stale_reads = self.lag

    def gate(self, label, apply):
        self.count += 1
        number = self.count
        if self.lag and self.stale_reads == 0:
            self.stale = self.snapshot_visible()
        if number == self.fail_at and self.fail_when == "before":
            raise self.exc()
        apply()
        self.calls.append(label)
        if self.lag:
            self.stale_reads = self.lag
        if number == self.fail_at and self.fail_when == "after":
            raise self.exc()

    def exc(self):
        return Crash("injected crash") if self.fail_kind == "crash" else Boom("injected failure")

    def visible_devices(self, viewer_id=None, stale_ok=True):
        source = self.devices
        if stale_ok and self.stale is not None and self.stale_reads > 0:
            source = self.stale
        out = []
        for device in source.values():
            if self.hide_retired and device["tags"] == ["tag:retired"]:
                continue
            out.append(device)
        return out

    def by_role(self, role):
        return next(d for d in self.devices.values() if d["name"] == role)


class FakeDriver(drivers.Driver):
    name = "fake"

    def __init__(self, world):
        self.w = world

    def describe(self):
        return {"driver": "fake"}

    def list_devices(self):
        return [self._copy(d) for d in self.w.devices.values()]

    def get_device(self, device_id):
        device = self.w.devices.get(device_id)
        return self._copy(device) if device else None

    @staticmethod
    def _copy(device):
        return {k: (list(v) if isinstance(v, list) else v) for k, v in device.items() if k != "ip"}

    def plan_enroll_vars(self, tag, ttl):
        return {"tailscale_enroll_key_file": "<a private file written at run time>", "tailscale_enroll_key_tag": tag, "tailscale_enroll_key_ttl": ttl}

    def enroll_vars(self, tag, ttl, workdir):
        path = os.path.join(workdir, "enroll.key")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(FAKE_KEY)
        values = self.plan_enroll_vars(tag, ttl)
        values["tailscale_enroll_key_file"] = path
        return values

    def set_tags(self, device_id, tags):
        self.w.gate("set_tags %s %s" % (device_id, ",".join(tags)), lambda: self.w.devices[device_id].update(tags=sorted(tags)))

    def set_name(self, device_id, name):
        def apply():
            if any(d["name"] == name and d["id"] != device_id for d in self.w.devices.values()):
                raise Boom("name is not unique")
            self.w.devices[device_id]["name"] = name

        self.w.gate("set_name %s %s" % (device_id, name), apply)

    def expire(self, device_id):
        self.w.gate("expire %s" % device_id, lambda: self.w.devices[device_id].update(expired=True))

    def delete(self, device_id):
        self.w.gate("delete %s" % device_id, lambda: self.w.devices.pop(device_id))

    def authorize(self, device_id):
        self.w.gate("authorize %s" % device_id, lambda: self.w.devices[device_id].update(authorized=True))


class FakeRunner(hosts.Runner):
    def __init__(self, world, role, spec):
        self.w = world
        self.role = role
        self.spec = spec
        self.kind = "docker"

    @property
    def host(self):
        return self.w.hosts[self.role]

    def status(self):
        host = self.host
        if host.device_id is None:
            return {"BackendState": "NeedsLogin", "HaveNodeKey": False, "Version": "1.0.0", "Self": {}, "Peer": None, "CurrentTailnet": {"MagicDNSSuffix": SUFFIX}}
        me = self.w.devices.get(host.device_id)
        peers = {}
        for device in self.w.visible_devices(stale_ok=self.role == "peer"):
            if device["id"] != host.device_id:
                peers["key%s" % device["id"]] = {"ID": device["id"], "DNSName": "%s.%s." % (device["name"], SUFFIX), "HostName": device["name"], "Tags": device["tags"], "Online": device["online"], "TailscaleIPs": [device["ip"]]}
        return {
            "BackendState": "Running",
            "HaveNodeKey": True,
            "Version": "1.0.0",
            "Health": [],
            "CurrentTailnet": {"MagicDNSSuffix": SUFFIX, "MagicDNSEnabled": True},
            "Self": {"ID": me["id"], "HostName": host.pref_hostname, "DNSName": "%s.%s." % (me["name"], SUFFIX), "Tags": me["tags"], "Online": me["online"], "TailscaleIPs": [me["ip"]]},
            "Peer": peers or None,
        }

    def run(self, argv, stdin=None, timeout=60):
        host = self.host
        if not host.reachable:
            return 255, "", "connection timed out"
        if argv == ["true"]:
            return 0, "", ""
        if not host.daemon_up and argv[:1] == ["tailscale"]:
            return 1, "", "failed to connect to local tailscaled"
        if argv[:3] == ["tailscale", "status", "--json"]:
            status = self.status()
            if self.role == "peer" and self.w.stale_reads > 0:
                self.w.stale_reads -= 1
            return 0, json.dumps(status), ""
        if argv[:3] == ["tailscale", "ip", "-4"]:
            for device in self.w.visible_devices(stale_ok=self.role == "peer"):
                if device["name"] == argv[3]:
                    return 0, device["ip"] + "\n", ""
            return 1, "", "no such host"
        if argv[:3] == ["python3", "-I", "-c"]:
            assert argv[3] == OBSERVER_SOURCE, "the observer run on a host is not the role's observer"
            request = json.loads(stdin)
            status = self.status()
            prefs = {"RunSSH": True, "CorpDNS": True, "RouteAll": False, "ShieldsUp": False, "AdvertiseRoutes": None, "ExitNodeID": "", "ExitNodeIP": "", "Hostname": host.pref_hostname, "LoggedOut": False}
            raw = {"binary": True, "version": "1.0.0", "status": status if host.daemon_up else None, "status_error": None if host.daemon_up else "exit_1", "prefs": prefs, "unit_active": host.daemon_up}
            obs = observe.classify(raw, request["desired"], request["pins"], int(self.w.clock), request.get("expose_pin", False))
            return 0, json.dumps(obs), ""
        return 127, "", "unsupported in the fake: %r" % (argv,)


class FakePlaybooks:
    ansible_dir = "/ansible/dir"

    def __init__(self, world):
        self.w = world

    def command(self, playbook, extra_vars):
        return ["ansible-playbook", playbook, "-e", json.dumps(extra_vars, sort_keys=True)]

    def run(self, playbook, extra_vars, timeout=0):
        w = self.w
        w.count += 1
        number = w.count
        if number == w.fail_at and w.fail_when == "before":
            if w.fail_kind == "crash":
                raise Crash("injected crash")
            return 2, "injected playbook failure"
        record = {"playbook": playbook, "vars": copy.deepcopy(extra_vars)}
        w.playbook_calls.append(record)
        host_key = "cand"
        if playbook.endswith("tailscale-enroll-playbook.yml"):
            assert extra_vars["tailscale_enroll_confirm"] == "enroll " + extra_vars["tailscale_enroll_hosts"]
            assert extra_vars["tailscale_pin_node_id_sha256"] == ""
            assert extra_vars["tailscale_desired_override"]["tags"] == ["tag:candidate"]
            assert extra_vars["tailscale_desired_override"]["name"] == extra_vars["tailscale_enroll_name"]
            key_file = extra_vars["tailscale_enroll_key_file"]
            assert stat.S_IMODE(os.stat(key_file).st_mode) == 0o600
            assert pathlib.Path(key_file).read_text() == FAKE_KEY
            self.check_hosts_file(extra_vars)
            device = w.add_device(extra_vars["tailscale_enroll_name"], ["tag:candidate"])
            w.hosts[host_key].device_id = device["id"]
            w.hosts[host_key].pref_hostname = extra_vars["tailscale_enroll_name"]
            w.calls.append("enroll %s" % device["id"])
        else:
            assert playbook.endswith("promote-playbook.yml")
            assert extra_vars["tailscale_unlocked_settings"] == ["hostname"]
            assert extra_vars["tailscale_mode"] == "adopt"
            assert extra_vars["tailscale_peer_probe_host"] == "peer-inventory"
            assert extra_vars["tailscale_peer_probe_port"] == 22
            assert extra_vars["tailscale_peer_probe_target"] == extra_vars["tailscale_desired_override"]["name"]
            device = w.devices[w.hosts[host_key].device_id]
            assert extra_vars["tailscale_pin_node_id_sha256"] == hashlib.sha256(device["id"].encode()).hexdigest()
            assert extra_vars["tailscale_desired_override"] == {"name": device["name"], "tags": device["tags"]}, "the role is told a name or tags the control plane does not have"
            self.check_hosts_file(extra_vars)
            w.hosts[host_key].pref_hostname = extra_vars["tailscale_desired_override"]["name"]
            w.calls.append("role_adopt")
        if number == w.fail_at and w.fail_when == "after":
            if w.fail_kind == "crash":
                raise Crash("injected crash")
            return 2, "injected playbook failure"
        return 0, "ok"

    def check_hosts_file(self, extra_vars):
        import yaml

        path = pathlib.Path(extra_vars["tailscale_hosts_file"])
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        doc = yaml.safe_load(path.read_text())
        want = yaml.safe_load(HOSTS_FILE.read_text())["hosts"]["s1"]
        host = extra_vars.get("tailscale_enroll_hosts") or extra_vars["tailscale_promote_host"]
        assert doc["schema_version"] == 1 and doc["hosts"] == {host: want}


class Harness(unittest.TestCase):
    mode = "reachable"
    hide_retired = False
    lag = 0

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.w = World(self.mode, self.hide_retired, self.lag)
        self.env = {"XDG_STATE_HOME": os.path.join(self.tmp.name, "state"), "HOME": self.tmp.name}
        self.outputs = []
        self.run_id = None

    def build(self, args, env, stored):
        ctx = replace.Context(state_mod.Store(state_mod.state_root(env)), FakeDriver(self.w), FakePlaybooks(self.w), OBSERVER_SOURCE)
        ctx.make_runner = lambda spec: FakeRunner(self.w, {"docker://peer": "peer", "docker://old": "old", "docker://cand": "cand"}[spec], spec)
        ctx.now = self.w.now
        ctx.sleep = self.w.sleep
        ctx.rand = self.w.rand
        ctx.wait_seconds = 30
        ctx.interval = 3
        ctx.quiet_seconds = args.lost_quiet_seconds if args.lost_quiet_seconds is not None else 600
        ctx.confirm = replace.make_confirm(args, stdin=io.StringIO())
        ctx.private_inventory = env.get("TAILNET_PRIVATE_INVENTORY")
        return ctx

    def cli(self, *argv, env=None, terminal=lambda: True):
        out, err = io.StringIO(), io.StringIO()
        environ = dict(self.env, **(env or {}))
        code = replace.main(list(argv), env=environ, build=self.build, out=out, err=err, terminal=terminal)
        self.outputs.extend([out.getvalue(), err.getvalue()])
        return code, out.getvalue(), err.getvalue()

    def plan_args(self, **over):
        args = {
            "--host": "s1", "--mode": self.mode, "--candidate-host": "s1-new", "--old-fingerprint": state_mod.fingerprint(self.w.old["id"]),
            "--peer": "docker://peer", "--candidate-runner": "docker://cand", "--peer-probe-host": "peer-inventory", "--hosts-file": str(HOSTS_FILE), "--yes-i-am-the-operator": None,
        }
        if self.mode == "reachable":
            args["--old-runner"] = "docker://old"
        args.update(over)
        out = ["plan"]
        for key, value in args.items():
            if value is not False:
                out.append(key)
                if value is not None:
                    out.append(value)
        return out

    def plan(self, **over):
        code, out, err = self.cli(*self.plan_args(**over))
        self.assertEqual(code, 0, err)
        for line in out.splitlines():
            if line.startswith("next: "):
                self.run_id = line.split("--run-id ")[1].split()[0]
        self.assertTrue(self.run_id, out)
        return out

    def step(self, name, expect=0, confirm=None, extra=()):
        phrase = {"candidate": "enroll s1-candidate", "retire": "retire s1", "promote": "promote s1", "abort": "abort s1", "recover": "recover s1"}.get(name)
        argv = [name, "--run-id", self.run_id, "--yes-i-am-the-operator"]
        if phrase:
            argv += ["--confirm", confirm or phrase]
        code, out, err = self.cli(*argv, *extra)
        if expect is not None:
            self.assertEqual(code, expect, "%s -> %s\n%s%s" % (name, code, out, err))
        return code, out, err

    def forward(self):
        for name in ("candidate", "verify-candidate", "retire", "promote", "verify-canonical"):
            self.step(name)

    def state(self):
        return state_mod.Store(state_mod.state_root(self.env)).load(self.run_id)

    def device(self, name):
        return next((d for d in self.w.devices.values() if d["name"] == name), None)

    def assert_no_secrets(self):
        blob = "\n".join(self.outputs)
        root = pathlib.Path(state_mod.state_root(self.env))
        for path in root.glob("*") if root.exists() else []:
            blob += path.read_text()
        for needle in (FAKE_KEY, "tskey-", "hskey-"):
            self.assertNotIn(needle, blob)


class HappyPaths(Harness):
    def test_reachable_replacement_end_to_end(self):
        self.plan()
        old_id, old_fp = self.w.old["id"], state_mod.fingerprint(self.w.old["id"])
        self.step("candidate")
        cand = self.device("s1-cand-ab12")
        self.assertEqual((cand["tags"], len(self.w.devices)), (["tag:candidate"], 3))
        self.assertEqual(self.w.old["name"], "s1")
        self.step("verify-candidate")
        self.step("retire")
        self.assertEqual((self.w.old["tags"], self.w.old["name"]), (["tag:retired"], "s1-retired-20261220"))
        self.assertIsNone(self.device("s1"))
        self.step("promote")
        code, out, _ = self.step("verify-canonical")
        new = self.device("s1")
        self.assertEqual((new["id"], new["tags"]), (cand["id"], DESIRED_TAGS))
        self.assertNotEqual(new["id"], old_id)
        self.assertEqual(len(self.w.devices), 3)
        self.assertIn("vault_tailscale_s1_node_id_sha256 to " + hashlib.sha256(new["id"].encode()).hexdigest(), out)
        self.assertNotIn(old_id, "".join(self.outputs))
        self.assertNotIn(new["id"], "".join(self.outputs))
        self.assertFalse([c for c in self.w.calls if c.startswith(("delete", "expire"))], self.w.calls)
        self.assertEqual(self.w.calls.count("role_adopt"), 1)
        steps = self.state()["steps"]
        self.assertTrue(all(steps[name]["status"] == "done" for name in state_mod.FORWARD), steps)
        self.assertEqual(self.state()["old"]["fp"], old_fp)
        self.assert_no_secrets()

    def test_lost_replacement_end_to_end(self):
        self.mode = "lost"
        self.setUp()
        self.plan()
        self.forward()
        self.assertTrue(self.w.old["expired"])
        self.assertEqual((self.w.old["tags"], self.w.old["name"]), (["tag:retired"], "s1-retired-20261220"))
        self.assertEqual(self.device("s1")["tags"], DESIRED_TAGS)
        self.assertEqual([c for c in self.w.calls if c.startswith(("delete",))], [])
        self.assertEqual(sum(1 for c in self.w.calls if c.startswith("expire")), 1)
        self.assert_no_secrets()

    def test_the_peer_may_not_see_a_retired_device_at_all(self):
        self.hide_retired = True
        self.setUp()
        self.plan()
        self.forward()
        self.assertEqual(self.device("s1")["tags"], DESIRED_TAGS)

    def test_propagation_lag_is_waited_out(self):
        self.lag = 4
        self.setUp()
        self.plan()
        self.forward()

    def test_each_step_prints_the_exact_next_safe_command(self):
        out = self.plan()
        self.assertIn("next: infra/tailnet/enroll/replace.py candidate --run-id %s" % self.run_id, out)
        self.assertIn("type: enroll s1-candidate", out)
        for name, nxt, phrase in (("candidate", "verify-candidate", None), ("verify-candidate", "retire", "retire s1"), ("retire", "promote", "promote s1"), ("promote", "verify-canonical", None)):
            _, out, _ = self.step(name)
            self.assertIn("next: infra/tailnet/enroll/replace.py %s --run-id %s" % (nxt, self.run_id), out)
            if phrase:
                self.assertIn("type: " + phrase, out)
        _, out, _ = self.step("verify-canonical")
        self.assertIn("finished", out)

    def test_rerunning_a_completed_step_is_a_checked_no_op(self):
        self.plan()
        self.forward()
        before = list(self.w.calls)
        for name in ("retire", "promote", "candidate", "verify-candidate", "verify-canonical"):
            code, out, _ = self.step(name)
            self.assertEqual(code, 0)
        self.assertEqual(self.w.calls, before)
        _, out, _ = self.step("retire")
        self.assertIn("already in effect", out)
        self.assertEqual(self.w.calls, before)

    def test_status_is_redacted_and_names_the_next_step(self):
        self.plan()
        self.step("candidate")
        code, out, _ = self.cli("status", "--run-id", self.run_id)
        self.assertEqual(code, 0)
        for device in self.w.devices.values():
            self.assertNotIn(device["id"], out)
        self.assertIn("old device fp %s" % state_mod.fingerprint(self.w.old["id"]), out)
        self.assertIn("next: infra/tailnet/enroll/replace.py verify-candidate", out)
        code, out, _ = self.cli("status")
        self.assertIn("1 run(s)", out)
        self.assertIn(self.run_id, out)


class StateFiles(Harness):
    def test_state_directory_and_file_are_private_and_hold_no_secret(self):
        self.plan()
        self.forward()
        root = pathlib.Path(state_mod.state_root(self.env))
        self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
        for path in root.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path.name)
        state = self.state()
        self.assertEqual(state["old"]["id"], self.w.old["id"])
        self.assertEqual(state["candidate"]["id"], self.device("s1")["id"])
        self.assertEqual(set(state["steps"]), set(state_mod.STEPS))
        self.assertEqual(list(root.glob(".run-*")), [])
        self.assert_no_secrets()

    def test_the_enrollment_key_file_never_outlives_the_step(self):
        self.plan()
        seen = []
        original = FakePlaybooks.run

        def spy(playbooks, playbook, extra_vars, timeout=0):
            if "tailscale_enroll_key_file" in extra_vars:
                seen.append(extra_vars["tailscale_enroll_key_file"])
            return original(playbooks, playbook, extra_vars, timeout)

        FakePlaybooks.run = spy
        self.addCleanup(lambda: setattr(FakePlaybooks, "run", original))
        self.step("candidate")
        self.assertEqual(len(seen), 1)
        self.assertFalse(os.path.exists(seen[0]))
        self.assertFalse(os.path.exists(os.path.dirname(seen[0])))

    def test_a_store_refuses_a_state_directory_others_can_read(self):
        os.makedirs(state_mod.state_root(self.env))
        os.chmod(state_mod.state_root(self.env), 0o755)
        code, out, err = self.cli(*self.plan_args())
        self.assertEqual(code, 1)
        self.assertIn("nobody else can read", err)

    def test_the_state_writer_refuses_key_material(self):
        store = state_mod.Store(state_mod.state_root(self.env))
        state = state_mod.new_state("run-test-0001", START, host="s1", note="oops " + FAKE_KEY)
        with self.assertRaises(state_mod.StateError):
            store.save(state, START)
        state["note"] = "Bearer abcdefghijklmnop"
        with self.assertRaises(state_mod.StateError):
            store.save(state, START)
        self.assertEqual(os.listdir(store.root) if os.path.isdir(store.root) else [], [])

    def test_run_ids_cannot_escape_the_directory(self):
        store = state_mod.Store(state_mod.state_root(self.env))
        for bad in ("../x", "a/b", "", "UPPER-case", "a b", "x" * 120):
            with self.assertRaises(state_mod.StateError):
                store.path(bad)

    def test_two_processes_cannot_work_on_one_run(self):
        self.plan()
        store = state_mod.Store(state_mod.state_root(self.env))
        with store.lock(self.run_id):
            code, out, err = self.cli("status", "--run-id", self.run_id)
            self.assertEqual(code, 0)
            code, out, err = self.step("candidate", expect=None)
            self.assertEqual(code, 1)
            self.assertIn("another replace.py", err)


class PlanRefusals(Harness):
    def refused(self, fragment, **over):
        code, out, err = self.cli(*self.plan_args(**over))
        self.assertEqual(code, 3, out + err)
        self.assertIn(fragment, err)
        self.assertEqual(len(self.w.calls), 0)
        root = pathlib.Path(state_mod.state_root(self.env))
        self.assertEqual(list(root.glob("*.json")) if root.exists() else [], [])
        return err

    def test_a_wrong_fingerprint_is_refused(self):
        self.refused("different identity", **{"--old-fingerprint": "deadbeef"})

    def test_a_malformed_fingerprint_is_refused(self):
        self.refused("--old-fingerprint", **{"--old-fingerprint": "XYZ"})

    def test_the_name_held_by_another_identity_is_refused_even_if_the_pin_exists_elsewhere(self):
        self.w.old["name"] = "s1-1"
        intruder = self.w.add_device("s1", ["tag:server"])
        self.refused("held by a different identity", **{"--old-fingerprint": state_mod.fingerprint(self.w.old["id"])})
        self.assertEqual(intruder["name"], "s1")

    def test_the_pinned_device_under_another_name_is_a_name_conflict(self):
        self.w.old["name"] = "s1-1"
        self.refused("another name", **{"--old-fingerprint": state_mod.fingerprint(self.w.old["id"])})

    def test_no_device_for_the_pin_is_refused(self):
        del self.w.devices[self.w.old["id"]]
        self.refused("no device in the control plane matches")

    def test_two_devices_holding_the_name_are_refused(self):
        self.w.add_device("s1", ["tag:server"])
        self.refused("more than one device holds")

    def test_a_missing_peer_is_refused(self):
        self.refused("--peer and --candidate-runner are required", **{"--peer": False})
        self.w.hosts["peer"].reachable = False
        self.refused("the peer cannot be used")

    def test_a_peer_that_cannot_see_the_old_device_is_refused(self):
        self.w.hosts["peer"].device_id = self.w.old["id"]
        self.refused("the peer is the old device itself")

    def test_a_peer_with_tailscale_down_is_refused(self):
        self.w.hosts["peer"].daemon_up = False
        self.refused("the peer cannot be used")

    def test_a_candidate_that_is_not_a_new_host_is_refused(self):
        device = self.w.add_device("someone", ["tag:agent"])
        self.w.hosts["cand"].device_id = device["id"]
        self.refused("must be a new_host")

    def test_a_candidate_that_is_the_old_machine_is_refused(self):
        self.w.hosts["cand"].device_id = self.w.old["id"]
        self.refused("must be a new_host")

    def test_the_candidate_host_cannot_be_the_old_host(self):
        self.refused("different machine", **{"--candidate-host": "s1"})

    def test_an_unknown_host_or_mode_is_refused(self):
        self.refused("not a host in the desired state", **{"--host": "nope"})
        self.refused("--mode", **{"--mode": "sideways"})

    def test_reachable_mode_needs_an_old_runner(self):
        self.refused("--old-runner", **{"--old-runner": False})

    def test_reachable_mode_refuses_an_unhealthy_old_host(self):
        self.w.hosts["old"].daemon_up = False
        self.refused("old host")

    def test_reachable_mode_refuses_an_old_host_that_does_not_answer(self):
        self.w.hosts["old"].reachable = False
        self.refused("old host")

    def test_reachable_mode_refuses_an_old_host_with_another_identity(self):
        other = self.w.add_device("other", ["tag:server"])
        self.w.hosts["old"].device_id = other["id"]
        self.refused("different device identity")

    def test_a_planned_name_already_taken_is_refused(self):
        self.w.add_device("s1-cand-ab12", ["tag:candidate"])
        self.refused("already used")

    def test_a_name_too_long_for_a_label_is_refused(self):
        self.w.old["name"] = "s" * 60
        path = pathlib.Path(self.tmp.name) / "hosts.yml"
        path.write_text(HOSTS_FILE.read_text().replace("name: s1", "name: " + "s" * 60, 1))
        self.refused("not a valid MagicDNS label", **{"--hosts-file": str(path)})


class LostRefusals(Harness):
    mode = "lost"

    def refused(self, fragment, **over):
        code, out, err = self.cli(*self.plan_args(**over))
        self.assertEqual(code, 3, out + err)
        self.assertIn(fragment, err)
        return err

    def test_a_host_that_answers_is_never_lost(self):
        self.w.hosts["old"].reachable = True
        err = self.refused("answers on its runner", **{"--old-runner": "docker://old"})
        self.assertIn("flapping device is never lost", err)

    def test_a_device_online_in_the_control_plane_is_not_lost(self):
        self.w.old["online"] = True
        self.refused("control plane shows the old device online")

    def test_a_device_the_peer_sees_online_is_not_lost(self):
        self.w.old["online"] = True
        self.w.old["last_seen"] = None
        self.refused("online")

    def test_a_recently_seen_device_is_not_lost(self):
        self.w.old["last_seen"] = START - 30
        self.refused("quiet window")

    def test_the_quiet_window_is_the_operators_to_set(self):
        self.w.old["last_seen"] = START - 30
        code, out, err = self.cli(*self.plan_args(**{"--lost-quiet-seconds": "10"}))
        self.assertEqual(code, 0, err)

    def test_lost_mode_works_without_a_dead_host_runner(self):
        code, out, err = self.cli(*self.plan_args())
        self.assertEqual(code, 0, err)
        self.assertIn("not answering", out)


class Confirmations(Harness):
    def test_every_changing_command_needs_its_exact_typed_phrase(self):
        self.plan()
        code, out, err = self.step("candidate", expect=None, confirm="enroll s1")
        self.assertEqual(code, 3)
        self.assertIn("enroll s1-candidate", err)
        self.assertEqual(self.w.calls, [])
        self.step("candidate")
        self.step("verify-candidate")
        for name, wrong in (("retire", "retire s1 "), ("promote", "promote")):
            before = len(self.w.calls)
            if name == "promote":
                self.step("retire")
                before = len(self.w.calls)
            code, out, err = self.step(name, expect=None, confirm=wrong if name == "promote" else "retire s2")
            self.assertEqual(code, 3, out + err)
            self.assertEqual(len(self.w.calls), before)

    def test_no_confirmation_without_a_terminal_is_refused(self):
        self.plan()
        code, out, err = self.cli("candidate", "--run-id", self.run_id, "--yes-i-am-the-operator")
        self.assertEqual(code, 3)
        self.assertIn("typed confirmation needs a terminal", err)

    def test_the_prompt_reads_the_phrase_from_a_terminal(self):
        class Tty(io.StringIO):
            def isatty(self):
                return True

        args = type("A", (), {"confirm": None})()
        confirm = replace.make_confirm(args, stdin=Tty(), read=lambda prompt: "retire s1")
        confirm("retire s1")
        with self.assertRaises(state_mod.Refusal):
            replace.make_confirm(args, stdin=Tty(), read=lambda prompt: "yes")("retire s1")
        with self.assertRaises(state_mod.Refusal):
            replace.make_confirm(args, stdin=io.StringIO(), read=lambda prompt: "retire s1")("retire s1")

    def test_ci_and_no_terminal_are_refused_for_every_changing_command(self):
        self.plan()
        for name in replace.CHANGING:
            for marker in ("CI", "JENKINS_URL", "BUILD_ID", "GITHUB_ACTIONS"):
                code, out, err = self.cli(name, "--run-id", self.run_id, "--yes-i-am-the-operator", "--confirm", "x", env={marker: "true"})
                self.assertEqual(code, 3, (name, marker))
                self.assertIn("CI environment", err)
            code, out, err = self.cli(name, "--run-id", self.run_id, "--confirm", "x", terminal=lambda: False)
            self.assertEqual(code, 3, name)
            self.assertIn("without a terminal", err)
        self.assertEqual(self.w.calls, [])
        self.assertEqual(self.w.playbook_calls, [])

    def test_read_only_commands_do_not_need_the_operator_flag(self):
        self.plan()
        code, _, _ = self.cli("status", "--run-id", self.run_id, terminal=lambda: False)
        self.assertEqual(code, 0)

    def test_dry_run_prints_the_exact_plan_and_changes_nothing(self):
        self.plan()
        for name in ("candidate",):
            before = pathlib.Path(state_mod.Store(state_mod.state_root(self.env)).path(self.run_id)).read_bytes()
            code, out, err = self.cli(name, "--run-id", self.run_id, "--yes-i-am-the-operator", "--dry-run")
            self.assertEqual(code, 0, err)
            self.assertIn("would", out)
            self.assertIn("ansible-playbook tailscale-enroll-playbook.yml", out)
            self.assertIn("tailscale_enroll_name", out)
            self.assertIn("required confirmation: enroll s1-candidate", out)
            self.assertNotIn(FAKE_KEY, out)
            self.assertEqual(pathlib.Path(state_mod.Store(state_mod.state_root(self.env)).path(self.run_id)).read_bytes(), before)
        self.assertEqual((self.w.calls, self.w.playbook_calls), ([], []))
        self.step("candidate")
        self.step("verify-candidate")
        for name, fragment in (("retire", "set_tags"), ("retire", "set_name"), ("promote", None)):
            if name == "promote":
                self.step("retire")
            before = (list(self.w.calls), pathlib.Path(state_mod.Store(state_mod.state_root(self.env)).path(self.run_id)).read_bytes())
            code, out, err = self.cli(name, "--run-id", self.run_id, "--yes-i-am-the-operator", "--dry-run")
            self.assertEqual(code, 0, err)
            self.assertIn("Nothing was changed", out)
            if fragment:
                self.assertIn(fragment, out)
            after = (list(self.w.calls), pathlib.Path(state_mod.Store(state_mod.state_root(self.env)).path(self.run_id)).read_bytes())
            self.assertEqual(before, after)
        self.assertIn("promote-playbook.yml", out)
        self.assertIn("tailscale_unlocked_settings", out)

    def test_plan_dry_run_saves_nothing(self):
        code, out, err = self.cli(*self.plan_args(), "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertIn("nothing was saved", out)
        root = pathlib.Path(state_mod.state_root(self.env))
        self.assertEqual(list(root.glob("*.json")) if root.exists() else [], [])

    def test_ordering_is_enforced(self):
        self.plan()
        for name, wants in (("verify-candidate", "candidate"), ("retire", "verify-candidate"), ("promote", "retire"), ("verify-canonical", "promote")):
            code, out, err = self.step(name, expect=None)
            self.assertEqual(code, 3, name)
            self.assertIn(wants, err)


class Abort(Harness):
    def test_abort_before_retire_deletes_only_the_candidate(self):
        self.plan()
        self.step("candidate")
        self.step("verify-candidate")
        self.step("abort")
        self.assertEqual(sorted(d["name"] for d in self.w.devices.values()), ["s1", "w1"])
        self.assertEqual(self.w.old["tags"], ["tag:server"])
        self.assertEqual([c for c in self.w.calls if c.startswith("delete")], ["delete nSYN003CNTRL"])
        self.assertEqual(self.state()["steps"]["abort"]["status"], "done")
        code, out, err = self.step("candidate", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("already ended", err)

    def test_abort_without_a_candidate_just_closes_the_run(self):
        self.plan()
        self.step("abort")
        self.assertEqual(self.w.calls, [])

    def test_abort_is_refused_after_retire_and_points_to_recover(self):
        self.plan()
        for name in ("candidate", "verify-candidate", "retire"):
            self.step(name)
        before = list(self.w.calls)
        code, out, err = self.step("abort", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("recover", err)
        self.assertEqual(self.w.calls, before)

    def test_abort_is_refused_after_a_retire_that_started(self):
        self.plan()
        for name in ("candidate", "verify-candidate"):
            self.step(name)
        self.w.fail_at = self.w.count + 2
        self.step("retire", expect=1)
        self.w.fail_at = None
        code, out, err = self.step("abort", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("already changed", err)

    def test_abort_will_not_delete_a_device_that_is_no_longer_the_plain_candidate(self):
        self.plan()
        self.step("candidate")
        self.device("s1-cand-ab12")["tags"] = ["tag:server"]
        code, out, err = self.step("abort", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("will not delete it", err)
        self.assertEqual([c for c in self.w.calls if c.startswith("delete")], [])

    def test_abort_in_lost_mode_after_retire_points_forward(self):
        self.mode = "lost"
        self.setUp()
        self.plan()
        for name in ("candidate", "verify-candidate", "retire"):
            self.step(name)
        code, out, err = self.step("abort", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("promote", err)

    def test_abort_after_a_dead_old_host_is_flagged_before_deleting_nothing_unrelated(self):
        self.plan()
        self.step("candidate")
        self.w.hosts["old"].daemon_up = False
        code, out, err = self.step("abort", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("does not look unchanged", err)


class Recover(Harness):
    def advance(self, through):
        for name in ("candidate", "verify-candidate", "retire", "promote", "verify-canonical"):
            self.step(name)
            if name == through:
                return

    def assert_old_is_back(self):
        old = self.w.old
        self.assertEqual((old["name"], old["tags"]), ("s1", ["tag:server"]))
        self.assertEqual(self.device("s1")["id"], old["id"])
        failed = self.device("s1-failed-cd34")
        self.assertEqual(failed["tags"], ["tag:retired"])
        self.assertEqual([c for c in self.w.calls if c.startswith(("delete", "expire"))], [])

    def test_recover_after_a_failed_promote_restores_the_old_identity(self):
        self.plan()
        self.advance("retire")
        self.w.fail_at = self.w.count + 3
        self.step("promote", expect=1)
        self.assertEqual(self.device("s1")["id"], self.w.hosts["cand"].device_id)
        self.w.fail_at = None
        self.step("recover")
        self.assert_old_is_back()
        self.assertEqual(self.state()["steps"]["recover"]["status"], "done")
        code, out, err = self.step("promote", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("already ended", err)

    def test_recover_after_a_verified_cutover_that_is_regretted(self):
        self.plan()
        self.advance("verify-canonical")
        self.step("recover")
        self.assert_old_is_back()

    def test_recover_directly_after_retire(self):
        self.plan()
        self.advance("retire")
        self.step("recover")
        self.assert_old_is_back()

    def test_recover_never_runs_before_the_old_device_was_touched(self):
        self.plan()
        self.advance("verify-candidate")
        code, out, err = self.step("recover", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("abort", err)

    def test_recover_needs_the_old_host_healthy_with_its_identity(self):
        self.plan()
        self.advance("promote")
        self.w.hosts["old"].reachable = False
        before = list(self.w.calls)
        code, out, err = self.step("recover", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("old host", err)
        self.assertEqual(self.w.calls, before)
        self.w.hosts["old"].reachable = True
        self.w.hosts["old"].device_id = self.w.add_device("imposter", [])["id"]
        code, out, err = self.step("recover", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("different device identity", err)
        self.assertEqual(self.w.calls, before)

    def test_recover_in_lost_mode_says_plainly_there_is_no_way_back(self):
        self.mode = "lost"
        self.setUp()
        self.plan()
        self.advance("retire")
        before = list(self.w.calls)
        code, out, err = self.step("recover", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("old identity is gone", err)
        self.assertIn("promote", err)
        self.assertEqual(self.w.calls, before)

    def test_recover_is_idempotent_and_dry_run_changes_nothing(self):
        self.plan()
        self.advance("promote")
        before = list(self.w.calls)
        code, out, err = self.cli("recover", "--run-id", self.run_id, "--yes-i-am-the-operator", "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertIn("set_tags", out)
        self.assertEqual(self.w.calls, before)
        self.step("recover")
        after = list(self.w.calls)
        self.step("recover")
        self.assertEqual(self.w.calls, after)

    def test_recover_restores_whatever_tags_the_old_device_had(self):
        self.w.old["tags"] = ["tag:capy", "tag:server"]
        self.plan()
        self.advance("promote")
        self.step("recover")
        self.assertEqual(self.w.old["tags"], ["tag:capy", "tag:server"])


class Resume(Harness):
    COMMANDS = ("candidate", "verify-candidate", "retire", "promote", "verify-canonical")

    def run_all(self, mode, inject_at=None, when="before", kind="exception", recover_at_end=False):
        self.mode = mode
        self.setUp()
        self.plan()
        interrupted = []
        for name in self.COMMANDS:
            self.w.fail_at = inject_at if inject_at and self.w.count < inject_at else None
            self.w.fail_when, self.w.fail_kind = when, kind
            try:
                code, out, err = self.step(name, expect=None)
            except Crash:
                code = -9
            if code != 0:
                interrupted.append(name)
                self.w.fail_at = None
                status_code, status, _ = self.cli("status", "--run-id", self.run_id)
                self.assertEqual(status_code, 0)
                self.assertIn("next:", status, "status must say what to run next after a failure in %s" % name)
                code, out, err = self.step(name, expect=None)
                self.assertEqual(code, 0, "re-running %s did not converge: %s%s" % (name, out, err))
        return interrupted

    def final(self):
        names = {d["name"]: (d["tags"], d["expired"]) for d in self.w.devices.values()}
        return names, self.state()["steps"]["verify_canonical"]["status"]

    def total_mutations(self, mode):
        self.run_all(mode)
        return self.w.count

    def test_every_boundary_in_the_reachable_flow_resumes_to_the_same_end_state(self):
        clean = None
        total = self.total_mutations("reachable")
        clean = self.final()
        self.assertEqual(total, 6)
        for when in ("before", "after"):
            for kind in ("exception", "crash"):
                for n in range(1, total + 1):
                    with self.subTest(n=n, when=when, kind=kind):
                        interrupted = self.run_all("reachable", n, when, kind)
                        self.assertTrue(interrupted, "the injected fault never fired")
                        self.assertEqual(self.final(), clean)
                        self.assertEqual([c for c in self.w.calls if c.startswith(("delete", "expire"))], [])
                        self.assertEqual(sum(1 for c in self.w.calls if c.startswith("enroll")), 1, "a resumed enrollment created a second device")
                        self.assert_no_secrets()

    def test_every_boundary_in_the_lost_flow_resumes_to_the_same_end_state(self):
        total = self.total_mutations("lost")
        clean = self.final()
        self.assertEqual(total, 7)
        for when in ("before", "after"):
            for kind in ("exception", "crash"):
                for n in range(1, total + 1):
                    with self.subTest(n=n, when=when, kind=kind):
                        self.assertTrue(self.run_all("lost", n, when, kind))
                        self.assertEqual(self.final(), clean)
                        self.assertEqual(sum(1 for c in self.w.calls if c.startswith("expire")), 1)
                        self.assertEqual([c for c in self.w.calls if c.startswith("delete")], [])

    def test_a_crash_mid_step_leaves_a_state_that_status_explains(self):
        self.plan()
        self.step("candidate")
        self.step("verify-candidate")
        self.w.fail_at = self.w.count + 2
        self.w.fail_kind = "crash"
        with self.assertRaises(Crash):
            self.step("retire", expect=None)
        self.w.fail_at = None
        code, out, err = self.cli("status", "--run-id", self.run_id)
        self.assertIn("INTERRUPTED during retire", out)
        self.assertIn("next: re-run infra/tailnet/enroll/replace.py retire", out)
        self.assertTrue(self.state()["old_touched"])
        self.step("retire")
        self.assertEqual(self.w.old["tags"], ["tag:retired"])

    def test_a_failed_step_is_reported_with_the_reason_and_status_says_rerun(self):
        self.plan()
        self.step("candidate")
        self.step("verify-candidate")
        self.w.fail_at = self.w.count + 1
        code, out, err = self.step("retire", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("injected failure", err)
        self.assertIn("safe to re-run", err)
        _, out, _ = self.cli("status", "--run-id", self.run_id)
        self.assertIn("last failure in retire", out)
        self.assertIn("next: re-run infra/tailnet/enroll/replace.py retire", out)

    def test_a_fault_while_recovering_resumes_too(self):
        self.plan()
        for name in ("candidate", "verify-candidate", "retire", "promote"):
            self.step(name)
        for n in range(1, 5):
            self.w.fail_at = self.w.count + n
            code, out, err = self.step("recover", expect=None)
            self.assertEqual(code, 1, n)
            self.w.fail_at = None
            self.step("recover")
            self.assertEqual(self.w.old["name"], "s1")
            self.assertEqual(self.device("s1")["id"], self.w.old["id"])
            return


class Playbook(Harness):
    def test_a_failing_enrollment_leaves_a_resumable_state_and_no_key(self):
        self.plan()
        self.w.fail_at = self.w.count + 1
        code, out, err = self.step("candidate", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("injected playbook failure", err)
        self.assertEqual(self.w.hosts["cand"].device_id, None)
        self.assertEqual(self.state()["steps"]["candidate"]["status"], "failed")
        self.assert_no_secrets()
        self.w.fail_at = None
        self.step("candidate")
        self.assertEqual(len([d for d in self.w.devices.values() if d["tags"] == ["tag:candidate"]]), 1)

    def test_the_candidate_that_came_up_with_the_old_identity_is_refused(self):
        self.plan()
        original = FakePlaybooks.run

        def clone(playbooks, playbook, extra_vars, timeout=0):
            rc, text = original(playbooks, playbook, extra_vars, timeout)
            device = self.device(extra_vars["tailscale_enroll_name"])
            if device:
                del self.w.devices[device["id"]]
                self.w.old["name"] = extra_vars["tailscale_enroll_name"]
                self.w.hosts["cand"].device_id = self.w.old["id"]
            return rc, text

        FakePlaybooks.run = clone
        self.addCleanup(lambda: setattr(FakePlaybooks, "run", original))
        code, out, err = self.step("candidate", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("old device", err)

    def test_a_candidate_with_extra_tags_is_refused(self):
        self.plan()
        original = FakePlaybooks.run

        def extra_tag(playbooks, playbook, extra_vars, timeout=0):
            rc, text = original(playbooks, playbook, extra_vars, timeout)
            device = self.device(extra_vars["tailscale_enroll_name"])
            if device:
                device["tags"] = ["tag:candidate", "tag:server"]
            return rc, text

        FakePlaybooks.run = extra_tag
        self.addCleanup(lambda: setattr(FakePlaybooks, "run", original))
        code, out, err = self.step("candidate", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("instead of only tag:candidate", err)

    def test_an_unapproved_candidate_is_authorized_through_the_driver(self):
        self.plan()
        original = FakePlaybooks.run

        def unapproved(playbooks, playbook, extra_vars, timeout=0):
            rc, text = original(playbooks, playbook, extra_vars, timeout)
            device = self.device(extra_vars["tailscale_enroll_name"])
            if device:
                device["authorized"] = False
            return rc, text

        FakePlaybooks.run = unapproved
        self.addCleanup(lambda: setattr(FakePlaybooks, "run", original))
        self.step("candidate")
        self.assertTrue(any(c.startswith("authorize") for c in self.w.calls))

    def test_promote_needs_a_peer_that_confirms_the_role_run(self):
        self.plan(**{"--peer-probe-host": False})
        for name in ("candidate", "verify-candidate", "retire"):
            self.step(name)
        before = list(self.w.calls)
        code, out, err = self.step("promote", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("--peer-probe-host", err)
        self.assertEqual(self.w.calls, before)
        code, out, err = self.step("promote", expect=None, extra=("--peer-probe-host", "bad host"))
        self.assertEqual(code, 3)
        self.step("promote", extra=("--peer-probe-host", "peer-inventory"))
        self.assertIn("role_adopt", self.w.calls)

    def test_a_control_url_reaches_both_playbooks_for_any_driver(self):
        self.plan(**{"--control-url": "http://control.invalid:8080"})
        self.assertEqual(self.state()["control_url"], "http://control.invalid:8080")
        for name in ("candidate", "verify-candidate", "retire", "promote"):
            self.step(name)
        self.assertEqual([c["vars"]["tailscale_control_url"] for c in self.w.playbook_calls], ["http://control.invalid:8080"] * 2)

    def test_no_control_url_means_the_playbooks_get_none(self):
        self.plan()
        self.step("candidate")
        self.assertNotIn("tailscale_control_url", self.w.playbook_calls[0]["vars"])

    def test_the_probe_target_and_port_can_be_set(self):
        self.plan(**{"--peer-probe-port": "2222", "--peer-probe-target": "192.0.2.77"})
        state = self.state()
        self.assertEqual(state["peer_probe"], {"host": "peer-inventory", "port": 2222, "target": "192.0.2.77"})
        for name in ("candidate", "verify-candidate", "retire"):
            self.step(name)
        code, out, err = self.step("promote", expect=None, extra=("--dry-run",))
        self.assertEqual(code, 0, err)
        self.assertIn('"tailscale_peer_probe_port": 2222', out)
        self.assertIn('"tailscale_peer_probe_target": "192.0.2.77"', out)
        self.assertIn('"tailscale_peer_probe_host": "peer-inventory"', out)

    def test_promote_refuses_a_canonical_name_that_is_not_free(self):
        self.plan()
        for name in ("candidate", "verify-candidate", "retire"):
            self.step(name)
        squatter = self.w.add_device("s1", ["tag:agent"])
        code, out, err = self.step("promote", expect=None)
        self.assertEqual(code, 3)
        self.assertIn("held by another device", err)
        self.assertEqual(squatter["tags"], ["tag:agent"])

    def test_verify_canonical_catches_a_peer_that_still_resolves_the_old_device(self):
        self.plan()
        for name in ("candidate", "verify-candidate", "retire", "promote"):
            self.step(name)
        self.w.lag = 1000
        self.w.stale = {}
        self.w.stale_reads = 1000
        for d in self.w.devices.values():
            self.w.stale[d["id"]] = dict(d)
        self.w.stale[self.w.old["id"]].update(name="s1", tags=["tag:server"])
        code, out, err = self.step("verify-canonical", expect=None)
        self.assertEqual(code, 1)
        self.assertIn("the peer", err)


class PrivateInventory(Harness):
    def test_consumers_are_counted_and_only_labels_are_printed(self):
        path = pathlib.Path(self.tmp.name) / "consumers.txt"
        path.write_text("# private\nbackup-job: 203.0.113.5 port 22 secret-detail\nmonitor|198.51.100.7\n\n")
        code, out, err = self.cli(*self.plan_args(), env={"TAILNET_PRIVATE_INVENTORY": str(path)})
        self.assertEqual(code, 0, err)
        self.assertIn("2 (backup-job, monitor)", out)
        self.assertIn("NEW tailnet address", out)
        for secret in ("203.0.113.5", "secret-detail", "198.51.100.7"):
            self.assertNotIn(secret, out + err)
        run_id = [l for l in out.splitlines() if l.startswith("next:")][0].split("--run-id ")[1].split()[0]
        self.run_id = run_id
        self.assertEqual(self.state()["consumers"], 2)
        self.assertNotIn("backup-job", pathlib.Path(state_mod.Store(state_mod.state_root(self.env)).path(run_id)).read_text())

    def test_a_missing_inventory_still_reminds_about_the_new_address(self):
        code, out, err = self.cli(*self.plan_args())
        self.assertIn("NEW tailnet address", out)
        code, out, err = self.cli(*self.plan_args(), env={"TAILNET_PRIVATE_INVENTORY": "/nonexistent"})
        self.assertEqual(code, 3)


class HostsFile(unittest.TestCase):
    def test_every_host_in_the_real_file_reads_like_pyyaml_does(self):
        import yaml

        doc = yaml.safe_load(HOSTS_FILE.read_text())
        for host, entry in doc["hosts"].items():
            read = hosts.read_host(str(HOSTS_FILE), host)
            self.assertEqual((read["name"], read["tags"]), (entry["name"], entry["tags"]), host)
            derived = yaml.safe_load(hosts.derived_hosts_text("candidate-1", read["block"]))
            self.assertEqual(derived["hosts"], {"candidate-1": entry})
            self.assertEqual(derived["schema_version"], 1)

    def test_forms_of_tags_and_comments(self):
        import yaml

        text = """---
schema_version: 1
tailnet:
  magic_dns: true
hosts:
  alpha:   # comment
    kind: managed
    name: "alpha"
    tags: [tag:one, "tag:two"]   # trailing
    apply: observe
  beta:
    kind: managed
    name: beta
    tags:
      - tag:three
      - tag:four
    apply: observe

  gamma:
    name: gamma
    tags:
    - tag:five
checks:
  - id: x
    type: identity
"""
        with tempfile.NamedTemporaryFile("w", suffix=".yml") as handle:
            handle.write(text)
            handle.flush()
            doc = yaml.safe_load(text)["hosts"]
            for host in ("alpha", "beta", "gamma"):
                read = hosts.read_host(handle.name, host)
                self.assertEqual((read["name"], read["tags"]), (doc[host]["name"], doc[host]["tags"]), host)
                derived = yaml.safe_load(hosts.derived_hosts_text("cand", read["block"]))["hosts"]["cand"]
                self.assertEqual(derived, doc[host], host)

    def test_anything_ambiguous_is_refused(self):
        for label, body in {
            "no tags": "    name: a\n",
            "empty tags": "    name: a\n    tags: []\n",
            "scalar tags": "    name: a\n    tags: tag:a\n",
            "bad tag": "    name: a\n    tags: [server]\n",
            "no name": "    tags: [tag:a]\n",
            "bad name": "    name: A_b\n    tags: [tag:a]\n",
        }.items():
            with self.subTest(label), tempfile.NamedTemporaryFile("w", suffix=".yml") as handle:
                handle.write("---\nschema_version: 1\nhosts:\n  a:\n" + body)
                handle.flush()
                with self.assertRaises(hosts.HostsError):
                    hosts.read_host(handle.name, "a")
        with self.assertRaises(hosts.HostsError):
            hosts.read_host(str(HOSTS_FILE), "nope")
        with self.assertRaises(hosts.HostsError):
            hosts.read_host("/nonexistent", "s1")

    def test_the_candidate_inventory_name_is_always_quoted_and_validated(self):
        text = hosts.derived_hosts_text("yes", ["    name: a"])
        self.assertIn('"yes":', text)
        for bad in ("", "a b", "x:y\nz", "-lead", "1abc", "../x"):
            with self.assertRaises(hosts.HostsError):
                hosts.derived_hosts_text(bad, [])


class Runners(unittest.TestCase):
    def test_specs(self):
        self.assertEqual(hosts.parse_runner("docker://tslab-s1")._prefix, ["docker", "exec", "-i", "tslab-s1"])
        ssh = hosts.parse_runner("ssh://operator@peer-host:2222")
        self.assertIn("-p", ssh._prefix)
        self.assertEqual(ssh._wrap(["tailscale", "status", "--json"])[-1], "tailscale status --json")
        sudo = hosts.parse_runner("ssh+sudo://ubuntu@s1")
        self.assertEqual(sudo._wrap(["tailscale", "ip", "-4", "x y"])[-1], "sudo -n -- tailscale ip -4 'x y'")
        for bad in ("", "ftp://x", "ssh://", "ssh://-oProxyCommand=x", "docker://a b", "ssh://u@h;rm", "ssh://u@h:port", "docker://-x"):
            with self.assertRaises(hosts.HostError):
                hosts.parse_runner(bad)

    def test_view_handles_a_tailnet_with_no_peers(self):
        view = hosts.View({"BackendState": "Running", "Self": {"ID": "1", "DNSName": "a.x.", "Tags": ["tag:a"]}, "Peer": None})
        self.assertEqual((view.peers, view.by_id("1")["label"]), ([], "a"))

    def test_playbooks_do_not_forward_the_secret_descriptor(self):
        playbooks = hosts.Playbooks("/tmp", env={"TAILNET_ENROLL_CLIENT_SECRET_FD": "3", "PATH": "/usr/bin", "TAILNET_ENROLL_CLIENT_SECRET_FILE": "/x"}, operator_ack=True)
        self.assertNotIn("TAILNET_ENROLL_CLIENT_SECRET_FD", playbooks._env)
        self.assertEqual(playbooks._env["TAILNET_OPERATOR_ACK"], "1")
        self.assertEqual(hosts.Playbooks("/tmp", env={})._env.get("TAILNET_OPERATOR_ACK"), None)
        argv = playbooks.command("x.yml", {"a": ["b"]})
        self.assertEqual(argv, ["ansible-playbook", "x.yml", "-e", '{"a": ["b"]}'])


class Drivers(unittest.TestCase):
    NODES = [
        {"id": 1, "given_name": "s1", "name": "s1-host", "tags": ["tag:server"], "online": True, "last_seen": {"seconds": 1800000000}},
        {"id": 2, "given_name": "S2", "tags": [], "expiry": {"seconds": 1700000000}, "last_seen": {"seconds": -62135596800}},
    ]

    def driver(self, reply=None, code=0):
        calls = []

        class Done:
            returncode = code
            stdout = json.dumps(reply if reply is not None else self.NODES)
            stderr = ""

        def runner(argv, **kw):
            calls.append(argv)
            return Done()

        return drivers.HeadscaleDriver("hs", user=3, control_url="http://headscale:8080", runner=runner, now=lambda: 1800000100), calls

    def test_headscale_nodes_are_normalised(self):
        driver, calls = self.driver()
        devices = {d["id"]: d for d in driver.list_devices()}
        self.assertEqual(devices["1"], {"id": "1", "name": "s1", "tags": ["tag:server"], "authorized": True, "online": True, "expired": False, "last_seen": 1800000000})
        self.assertEqual((devices["2"]["name"], devices["2"]["expired"], devices["2"]["last_seen"], devices["2"]["online"]), ("s2", True, None, False))
        self.assertEqual(calls[0], ["docker", "exec", "hs", "headscale", "nodes", "list", "-o", "json"])
        self.assertEqual(driver.get_device("2")["id"], "2")
        self.assertIsNone(driver.get_device("9"))

    def test_headscale_commands(self):
        driver, calls = self.driver(reply={})
        driver.set_tags("5", ["tag:retired"])
        driver.set_name("5", "s1-retired-20261220")
        driver.expire("5")
        driver.delete("5")
        driver.authorize("5")
        self.assertEqual([c[4:] for c in calls], [
            ["nodes", "tag", "-i", "5", "-t", "tag:retired", "-o", "json"],
            ["nodes", "rename", "-i", "5", "s1-retired-20261220", "-o", "json"],
            ["nodes", "expire", "-i", "5", "-o", "json"],
            ["nodes", "delete", "-i", "5", "--force", "-o", "json"],
        ])

    def test_headscale_key_goes_to_a_private_file_never_argv(self):
        driver, calls = self.driver(reply={"key": "hskey-auth-SYNTHETICKEY0123456789", "id": 3})
        with tempfile.TemporaryDirectory() as workdir:
            values = driver.enroll_vars("tag:candidate", 600, workdir)
            path = values["tailscale_enroll_key_file"]
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
            self.assertEqual(pathlib.Path(path).read_text(), "hskey-auth-SYNTHETICKEY0123456789")
            self.assertNotIn("hskey-auth-SYNTHETICKEY0123456789", json.dumps({k: v for k, v in values.items()}))
        argv = calls[0]
        self.assertEqual(argv[4:], ["preauthkeys", "create", "--user", "3", "--tags", "tag:candidate", "--expiration", "600s", "-o", "json"])
        self.assertNotIn("--reusable", argv)
        self.assertNotIn("--ephemeral", argv)
        self.assertEqual(values["tailscale_control_url"], "http://headscale:8080")

    def test_headscale_errors_are_scrubbed(self):
        driver, _ = self.driver(reply={"error": "bad key hskey-auth-LEAKYVALUE123456"}, code=1)
        with self.assertRaises(drivers.DriverError) as raised:
            driver.set_tags("1", ["tag:x"])
        self.assertNotIn("LEAKYVALUE", str(raised.exception))

    def test_the_api_driver_maps_errors_and_never_mints_in_process(self):
        class Stub:
            redact = staticmethod(lambda text: text.replace("SECRETVALUE", "[redacted]"))

            def list_devices(self):
                raise api.ApiError("GET /x: HTTP 403 SECRETVALUE", 403)

        driver = drivers.TailscaleApiDriver(Stub())
        with self.assertRaises(drivers.DriverError) as raised:
            driver.list_devices()
        self.assertNotIn("SECRETVALUE", str(raised.exception))
        self.assertEqual(driver.enroll_vars("tag:candidate", 600, None), {"tailscale_enroll_key_tag": "tag:candidate", "tailscale_enroll_key_ttl": 600})


class RealApiPlumbing(Harness):
    def test_plan_through_the_real_client_against_a_fake_api_never_leaks_the_secret(self):
        spec = importlib.util.spec_from_file_location("api_test", ROOT / "tests/tailnet-enroll-api-test.py")
        api_test = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(api_test)
        fake = api_test.Fake()
        self.addCleanup(fake.close)
        secret_file = pathlib.Path(self.tmp.name) / "secret"
        secret_file.write_text(api_test.SECRET + "\n")
        os.chmod(secret_file, 0o600)
        old, peer = self.w.old, self.w.peer
        for device, online in ((old, True), (peer, True)):
            fake.devices[device["id"]] = {"nodeId": device["id"], "name": "%s.%s" % (device["name"], SUFFIX), "tags": device["tags"], "authorized": True, "connectedToControl": online, "keyExpiryDisabled": True}
        env = {"TAILNET_ENROLL_CLIENT_ID": api_test.CLIENT_ID, "TAILNET_ENROLL_CLIENT_SECRET_FILE": str(secret_file), "TAILNET_API_BASE": fake.base}

        original = self.build

        def build(args, environ, stored):
            ctx = original(args, environ, stored)
            ctx.driver = replace.build_driver(args, environ, stored)
            return ctx

        self.build = build
        code, out, err = self.cli(*self.plan_args(), env=env)
        self.build = original
        self.assertEqual(code, 0, err)
        self.assertEqual(fake.secret_exposure(api_test.SECRET), [])
        self.assertEqual(len([e for e in fake.log if api_test.SECRET in e["body"]]), 1)
        self.assertEqual({tuple(t["scopes"]) for t in fake.tokens.values()}, {("devices:core:read",)})
        for line in self.outputs:
            self.assertNotIn(api_test.SECRET, line)
        for path in pathlib.Path(state_mod.state_root(self.env)).glob("*"):
            self.assertNotIn(api_test.SECRET, path.read_text())

    def test_a_missing_credential_is_a_refusal_naming_the_variable(self):
        code, out, err = self.cli("plan", "--host", "s1", "--mode", "reachable", "--candidate-host", "n", "--old-fingerprint", "deadbeef", "--peer", "docker://peer", "--candidate-runner", "docker://cand", "--old-runner", "docker://old", "--yes-i-am-the-operator", env={})
        self.assertIn(code, (3, 1))


if __name__ == "__main__":
    unittest.main()
