#!/usr/bin/env python3
"""Cases for the panel-tailnet job: infra/jenkins/panel_tailnet_edit.py and infra/jenkins/panel-tailnet.sh.

The editing functions run against copies of the real infra/tailnet/hosts.yml and access.yml, and the
results go through the real evaluator (tailnet_policy) and the real desired-state checker. Needs PyYAML,
so run it with the Ansible interpreter, like the other tailnet tests.
"""
import datetime
import difflib
import importlib.util
import json
import os
import pathlib
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
HELPER = ROOT / "infra/jenkins/panel_tailnet_edit.py"
SCRIPT = ROOT / "infra/jenkins/panel-tailnet.sh"
TOOLS = ROOT / "infra/tailnet/policy/tools"

spec = importlib.util.spec_from_file_location("panel_tailnet_edit", HELPER)
pte = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pte)
sys.path.insert(0, str(TOOLS))
import tailnet_policy as tp  # noqa: E402

ACTUAL_HOSTS = (ROOT / "infra/tailnet/hosts.yml").read_text()
EDIT_HOSTS = ACTUAL_HOSTS.replace("    name: s1\n    tags: [tag:production]\n", "    name: s1\n    tags: [tag:server]\n", 1)
REAL_ACCESS = (ROOT / "infra/tailnet/access.yml").read_text()
TODAY = datetime.datetime.now(datetime.timezone.utc).date()
SOON = (TODAY + datetime.timedelta(days=30)).isoformat()


def request(kind, **fields):
    base = {"schema": 1, "id": "a1b2c3d4e5", "kind": kind, "actor": "operator-a", "base": "a3f9c1e"}
    base.update(fields)
    return base


ROUTED = ("name", "tags", "prefs.ssh.mode", "prefs.shields_up")
DIRECT = ("prefs.accept_dns", "key.warn_days", "key.critical_days")


def hosts_request(host="s1", set_=None, ack=False, kind=None, **extra):
    set_ = set_ if set_ is not None else {}
    if kind is None:
        kind = "hosts_proposal" if any(k in set_ for k in ROUTED) else "hosts"
    return request(kind, host=host, set=set_, lockout_ack=ack, **extra)


def access_request(ops, reason="why this is needed", **extra):
    return request("access", reason=reason, ops=ops, **extra)


def parse(payload):
    return pte.parse_request(json.dumps(payload).encode())


def run_hosts(payload, hosts_text=EDIT_HOSTS, access_text=REAL_ACCESS):
    with tempfile.TemporaryDirectory() as d:
        (pathlib.Path(d) / "infra/tailnet").mkdir(parents=True)
        (pathlib.Path(d) / "infra/tailnet/hosts.yml").write_text(hosts_text)
        (pathlib.Path(d) / "infra/tailnet/access.yml").write_text(access_text)
        return pte.run_hosts(parse(payload), d)


def run_access(payload, access_text=REAL_ACCESS, today=TODAY):
    with tempfile.TemporaryDirectory() as d:
        (pathlib.Path(d) / "infra/tailnet").mkdir(parents=True)
        (pathlib.Path(d) / "infra/tailnet/access.yml").write_text(access_text)
        return pte.run_access(parse(payload), d, today)


def finding_codes(text, today=TODAY):
    findings, _, _ = tp.evaluate(yaml.safe_load(text), tp.STAGES, today)
    return sorted({f.code for f in findings})


def opcodes(old, new):
    matcher = difflib.SequenceMatcher(a=old.splitlines(), b=new.splitlines(), autojunk=False)
    return [t for t in matcher.get_opcodes() if t[0] != "equal"]


def desired_check(hosts_text, access_text):
    with tempfile.TemporaryDirectory() as d:
        root = pathlib.Path(d)
        (root / "tests").mkdir()
        (root / "infra/tailnet").mkdir(parents=True)
        shutil.copy(ROOT / "tests/tailnet-desired-check.py", root / "tests/")
        shutil.copy(ROOT / "inventory.yml", root)
        (root / "infra/tailnet/hosts.yml").write_text(hosts_text)
        (root / "infra/tailnet/access.yml").write_text(access_text)
        done = subprocess.run([sys.executable, "-I", "tests/tailnet-desired-check.py"], cwd=d, capture_output=True, text=True)
        return done.returncode, done.stdout + done.stderr


GRANT = {"op": "add_grant", "id": "admins-ssh-agent", "description": "administrators reach the agent host", "src": ["group:admins"], "dst": ["tag:agent"], "proto": "tcp", "ports": [22]}
SSH = {"op": "add_ssh_rule", "id": "admins-ssh-agent-user", "description": "administrators log in to the agent host", "src": ["group:admins"], "dst": ["tag:agent"], "users": ["ubuntu"], "action": "accept"}


class Baseline(unittest.TestCase):
    def test_the_committed_files_are_what_the_cases_assume(self):
        self.assertEqual(finding_codes(REAL_ACCESS), [])
        self.assertEqual(desired_check(ACTUAL_HOSTS, REAL_ACCESS)[0], 0)
        self.assertEqual(desired_check(EDIT_HOSTS, REAL_ACCESS)[0], 0)
        self.assertEqual(set(yaml.safe_load(ACTUAL_HOSTS)["hosts"]), {"s1", "w1"})


class RequestShape(unittest.TestCase):
    def refuse(self, raw, text):
        with self.assertRaises(pte.EditError) as caught:
            pte.parse_request(raw if isinstance(raw, bytes) else json.dumps(raw).encode())
        self.assertIn(text, str(caught.exception))

    def test_well_formed_requests_parse(self):
        self.assertEqual(parse(hosts_request(set_={"name": "s1"}))["host"], "s1")
        self.assertEqual(parse(access_request([GRANT]))["ops"], [GRANT])

    def test_duplicate_keys_are_rejected_at_every_depth(self):
        self.refuse(b'{"schema":1,"schema":1,"id":"a1b2c3d4e5","kind":"hosts"}', "duplicate key")
        raw = b'{"schema":1,"id":"a1b2c3d4e5","kind":"hosts","actor":"a","base":"a3f9c1e","host":"s1","set":{"name":"s1","name":"s2"}}'
        self.refuse(raw, "duplicate key")
        raw = b'{"schema":1,"id":"a1b2c3d4e5","kind":"access","actor":"a","base":"a3f9c1e","reason":"r","ops":[{"op":"revoke","rule":"x","rule":"y"}]}'
        self.refuse(raw, "duplicate key")

    def test_input_that_is_too_large_or_not_json_is_rejected(self):
        self.refuse(b" " * 8193, "larger than 8192")
        self.refuse(b"[1]", "must be a JSON object")
        self.refuse(b"{not json", "not valid JSON")
        self.refuse(b'{"schema": NaN}', "not finite")
        self.refuse(b'{"schema": 1, "kind": "hosts"\xff}', "not valid UTF-8")
        self.refuse(b"[" * 5000, "not valid JSON")
        big = hosts_request(set_={"name": "s1"}, actor="a" * 64)
        self.assertEqual(parse(big)["actor"], "a" * 64)

    def test_unknown_keys_and_wrong_types_are_rejected(self):
        self.refuse(hosts_request(extra="x"), "unknown key")
        self.refuse(access_request([GRANT], host="s1"), "unknown key")
        self.refuse(dict(hosts_request(), schema=2), "schema must be 1")
        self.refuse(dict(hosts_request(), schema=True), "schema must be 1")
        self.refuse(dict(hosts_request(), kind="dns"), "kind must be")
        self.refuse(access_request([dict(GRANT, extra=1)]), "unknown key")
        self.refuse(access_request([{"op": "add_grant"}]), "needs")
        self.refuse(access_request([{"op": "shell"}]), "op must be one of")
        self.refuse(access_request([]), "1 to 6")
        self.refuse(access_request([{"op": "revoke", "rule": "x"}] * 7), "1 to 6")
        self.refuse(access_request("x"), "1 to 6")
        self.refuse(hosts_request(set_={}), "at least one key")
        self.refuse(hosts_request(set_={"name": "s1"}, ack="yes"), "lockout_ack")
        self.refuse(access_request([GRANT], reason=""), "reason")
        self.refuse(access_request([GRANT], reason="x" * 201), "reason")
        missing = hosts_request()
        del missing["base"]
        self.refuse(missing, "missing key base")

    def test_id_base_and_actor_are_checked(self):
        for bad in ("A1B2C3D4E5", "a1b2c3d", "a" * 41, "a1b2c3d4e5\n", "a1b2-c3d4e5", "../../main1", 12345678, ""):
            self.refuse(dict(hosts_request(set_={"name": "s1"}), id=bad), "id must match")
        for bad in ("a3f9c1", "A3F9C1E", "a3f9c1g", "g" * 7, "a" * 41, "main", "HEAD~1", 1234567):
            self.refuse(dict(hosts_request(set_={"name": "s1"}), base=bad), "base must be")
        for bad in ("", "x" * 65, "a\nb", "a\x1b[31mb", "a\u202eb", 5):
            self.refuse(dict(hosts_request(set_={"name": "s1"}), actor=bad), "actor must be")
        self.assertEqual(parse(dict(hosts_request(set_={"name": "s1"}), base="a" * 40))["base"], "a" * 40)


class HostsEdits(unittest.TestCase):
    def edit(self, set_, host="s1", ack=False, hosts_text=EDIT_HOSTS):
        outcome = run_hosts(hosts_request(host, set_, ack), hosts_text)
        self.assertIsNotNone(outcome)
        return outcome

    def refused(self, set_, text, host="s1", ack=True, hosts_text=EDIT_HOSTS, access_text=REAL_ACCESS):
        with self.assertRaises(pte.EditError) as caught:
            run_hosts(hosts_request(host, set_, ack), hosts_text, access_text)
        self.assertIn(text, str(caught.exception))
        return str(caught.exception)

    def test_a_scalar_edit_changes_exactly_one_line(self):
        file, new, subject, body, summary = self.edit({"key.warn_days": 45})
        self.assertEqual(file, "infra/tailnet/hosts.yml")
        self.assertEqual(subject, "panel: tailnet s1 key.warn_days (a1b2c3d4e5)")
        self.assertEqual(body, "requested-by: operator-a")
        self.assertEqual(summary, "host s1 keys key.warn_days")
        self.assertEqual(new, EDIT_HOSTS.replace("      warn_days: 30\n", "      warn_days: 45\n", 1))
        self.assertEqual(yaml.safe_load(new)["hosts"]["s1"]["key"]["warn_days"], 45)
        self.assertEqual(yaml.safe_load(new)["hosts"]["w1"]["key"]["warn_days"], 30)
        self.assertEqual(desired_check(new, REAL_ACCESS)[0], 0)

    def test_every_editable_key_round_trips_on_each_host(self):
        cases = [
            ("w1", {"name": "w1b"}, "    name: w1b\n"),
            ("w1", {"prefs.ssh.mode": "tailscale"}, "        mode: tailscale\n"),
            ("w1", {"prefs.accept_dns": False}, "      accept_dns: false\n"),
            ("w1", {"prefs.shields_up": True}, "      shields_up: true\n"),
            ("w1", {"key.warn_days": 60, "key.critical_days": 14}, "      critical_days: 14\n"),
            ("s1", {"tags": ["tag:production"]}, "    tags: [tag:production]\n"),
            ("s1", {"tags": ["tag:production", "tag:server"]}, "    tags: [tag:production, tag:server]\n"),
            ("w1", {"tags": ["tag:agent", "tag:capy"]}, "    tags: [tag:agent, tag:capy]\n"),
            ("w1", {"tags": ["tag:agent"]}, "    tags: [tag:agent]\n"),
            ("s1", {"tags": ["tag:production", "tag:agent-capable"]}, "    tags: [tag:production, tag:agent-capable]\n"),
        ]
        for host, set_, line in cases:
            with self.subTest(host=host, set=set_):
                _, new, _, _, _ = self.edit(set_, host, ack=True)
                self.assertIn(line, new)
                doc = yaml.safe_load(new)
                expected = yaml.safe_load(EDIT_HOSTS)
                for key, value in set_.items():
                    cur = expected["hosts"][host]
                    parts = key.split(".")
                    for part in parts[:-1]:
                        cur = cur[part]
                    cur[parts[-1]] = value
                self.assertEqual(doc, expected)
                kinds = {t[0] for t in opcodes(EDIT_HOSTS, new)}
                self.assertEqual(kinds, {"replace"})
                self.assertEqual(sum(t[2] - t[1] for t in opcodes(EDIT_HOSTS, new)), len(set_))
                self.assertEqual(desired_check(new, REAL_ACCESS)[0], 0, desired_check(new, REAL_ACCESS)[1])

    def test_commit_subject_names_only_the_changed_keys_in_a_fixed_order(self):
        _, _, subject, _, _ = self.edit({"key.warn_days": 60, "name": "s1", "tags": ["tag:production"], "key.critical_days": 7}, ack=True)
        self.assertEqual(subject, "panel: tailnet proposal a1b2c3d4e5 (s1 tags,key.warn_days)")

    def test_a_direct_edit_keeps_the_commit_subject_that_names_the_host_first(self):
        _, _, subject, _, _ = self.edit({"key.warn_days": 60, "prefs.accept_dns": False}, ack=True)
        self.assertEqual(subject, "panel: tailnet s1 prefs.accept_dns,key.warn_days (a1b2c3d4e5)")

    def test_comments_quotes_and_untouched_lines_survive(self):
        text = EDIT_HOSTS
        text = text.replace("    name: s1\n", "    name: s1  # the stable service name\n", 1)
        text = text.replace("    tags: [tag:server]\n", "    # tags are verified, never applied\n    tags: [tag:server]   # legacy until retagged\n", 1)
        text = text.replace("      warn_days: 30\n", '      warn_days: 30    # keep long\n', 1)
        text = text.replace("        mode: tailscale\n", '        mode: "tailscale"  # quoted on purpose\n', 1)
        _, new, _, _, _ = self.edit({"name": "s1b", "tags": ["tag:production"], "key.warn_days": 31, "prefs.ssh.mode": "openssh"}, ack=True, hosts_text=text)
        self.assertIn("    name: s1b  # the stable service name\n", new)
        self.assertIn("    # tags are verified, never applied\n    tags: [tag:production]   # legacy until retagged\n", new)
        self.assertIn("      warn_days: 31    # keep long\n", new)
        self.assertIn("        mode: openssh  # quoted on purpose\n", new)
        old_lines, new_lines = text.split("\n"), new.split("\n")
        self.assertEqual(len(old_lines), len(new_lines))
        changed = [i for i, (a, b) in enumerate(zip(old_lines, new_lines)) if a != b]
        self.assertEqual(len(changed), 4)
        self.assertEqual(yaml.safe_load(new)["hosts"]["s1"]["prefs"]["ssh"]["mode"], "openssh")

    def test_values_that_yaml_would_misread_are_quoted(self):
        _, new, _, _, _ = self.edit({"name": "123"}, "w1", ack=True)
        self.assertIn('    name: "123"\n', new)
        self.assertEqual(yaml.safe_load(new)["hosts"]["w1"]["name"], "123")
        _, new, _, _, _ = self.edit({"name": "on"}, "w1", ack=True)
        self.assertEqual(yaml.safe_load(new)["hosts"]["w1"]["name"], "on")

    def test_a_request_that_changes_nothing_is_unchanged(self):
        self.assertIsNone(run_hosts(hosts_request("s1", {"name": "s1", "tags": ["tag:server"], "prefs.accept_dns": True, "key.warn_days": 30}, False)))
        self.assertIsNone(run_hosts(hosts_request("w1", {"prefs.ssh.mode": "openssh"}, False)))

    def test_lockout_prone_changes_need_the_acknowledgement_and_only_a_real_change_does(self):
        for key, value in (("name", "s1b"), ("prefs.ssh.mode", "openssh"), ("prefs.accept_dns", False), ("prefs.shields_up", True)):
            with self.subTest(key=key):
                message = self.refused({key: value}, "lockout_ack must be true", ack=False)
                self.assertIn(key, message)
                self.edit({key: value}, ack=True)
        self.edit({"key.warn_days": 40, "tags": ["tag:production"]}, ack=False)
        self.assertIsNone(run_hosts(hosts_request("s1", {"prefs.accept_dns": True}, False)))

    def test_only_hosts_in_the_file_are_editable(self):
        for host in ("laptop", "tailnet-phone", "S1", "s1 ", "__proto__", "inventory"):
            with self.subTest(host=host):
                with self.assertRaises(pte.EditError) as caught:
                    run_hosts(hosts_request(host, {"key.warn_days": 40}))
                self.assertTrue(str(caught.exception).startswith("refused: not a managed host"), str(caught.exception))
        with self.assertRaises(pte.EditError) as caught:
            parse(hosts_request("", {"key.warn_days": 40}))
        self.assertIn("host must be a host key", str(caught.exception))

    def test_protected_and_unknown_keys_are_refused_by_name(self):
        for key in ("role", "apply", "kind", "checks", "key.expiry", "prefs.exit_node", "prefs.advertise_routes", "prefs.accept_routes", "prefs.advertise_exit_node", "prefs", "prefs.ssh", "key", "hosts.w1.name", "schema_version", "tailnet.magic_dns", "name.x", "prefs.ssh.extra", ""):
            with self.subTest(key=key):
                message = self.refused({key: "x"}, "cannot be edited by the panel")
                self.assertIn('"%s"' % key, message)

    def test_names_must_be_magicdns_labels(self):
        for name in ("S1", "s_1", "-s1", "s1-", "s1.example", "a" * 64, "", " s1", "s1\n", 5, None, ["s1"]):
            with self.subTest(name=name):
                self.refused({"name": name}, "MagicDNS label")
        self.edit({"name": "a" * 63}, ack=True)
        self.edit({"name": "s-1"}, ack=True)

    def test_tags_must_come_from_the_catalog_and_match_the_role(self):
        self.refused({"tags": ["tag:unknown"]}, "is not in the tag catalog")
        self.refused({"tags": ["tag:candidate"]}, "reserved for the replacement workflow")
        self.refused({"tags": ["tag:production", "tag:retired"]}, "reserved for the replacement workflow")
        self.refused({"tags": ["tag:agent"]}, "catalog role is the host's role")
        self.refused({"tags": ["tag:ci", "tag:capy"]}, "catalog role is the host's role")
        self.refused({"tags": ["tag:production", "tag:external"]}, "do not manage")
        self.refused({"tags": ["tag:agent-capable"]}, "catalog role is the host's role")
        self.refused({"tags": ["tag:production", "tag:production"]}, "distinct")
        self.refused({"tags": []}, "1 to 8")
        self.refused({"tags": "tag:production"}, "1 to 8")
        self.refused({"tags": [1]}, "distinct strings")
        self.refused({"tags": ["tag:production"] * 9}, "1 to 8")
        self.refused({"tags": ["*"]}, "is not in the tag catalog")
        self.refused({"tags": ["autogroup:tagged"]}, "is not in the tag catalog")
        self.edit({"tags": ["tag:server"]}, ack=False, hosts_text=EDIT_HOSTS.replace("[tag:server]", "[tag:production]"))

    def test_other_values_are_typed(self):
        self.refused({"prefs.ssh.mode": "ssh"}, "tailscale or openssh")
        self.refused({"prefs.ssh.mode": True}, "tailscale or openssh")
        self.refused({"prefs.accept_dns": "true"}, "true or false")
        self.refused({"prefs.shields_up": 1}, "true or false")
        for days in (0, -1, True, 1.5, "30", None, 3651, 10**30):
            with self.subTest(days=days):
                self.refused({"key.warn_days": days}, "whole number of days")

    def test_warn_must_stay_above_critical_with_the_final_values_together(self):
        self.refused({"key.warn_days": 5}, "greater than")
        self.refused({"key.critical_days": 30}, "greater than")
        self.refused({"key.warn_days": 10, "key.critical_days": 10}, "greater than")
        self.refused({"key.warn_days": 10, "key.critical_days": 20}, "greater than")
        self.edit({"key.warn_days": 10, "key.critical_days": 9})
        self.edit({"key.critical_days": 29})
        self.edit({"key.warn_days": 8})

    def test_a_key_the_host_does_not_set_is_refused(self):
        stripped = EDIT_HOSTS.replace("      shields_up: false\n", "", 1)
        self.refused({"prefs.shields_up": True}, "does not set prefs.shields_up", hosts_text=stripped)

    def test_a_layout_the_editor_cannot_patch_aborts(self):
        block_tags = EDIT_HOSTS.replace("    tags: [tag:server]\n", "    tags:\n      - tag:server\n", 1)
        self.refused({"tags": ["tag:production"]}, "unsupported layout", hosts_text=block_tags)
        duplicated = EDIT_HOSTS.replace("    name: s1\n", "    name: s1\n    name: s1\n", 1)
        self.refused({"name": "s1b"}, "unsupported layout", hosts_text=duplicated)
        self.refused({"key.warn_days": 31}, "unsupported layout", hosts_text=EDIT_HOSTS.replace("\n", "\r\n"))
        self.refused({"key.warn_days": 31}, "unsupported layout", hosts_text=EDIT_HOSTS.rstrip("\n"))

    def test_a_wrong_edit_is_caught_by_the_parse_check(self):
        with self.assertRaises(pte.EditError) as caught:
            pte.verify_text("a: 1\n", {"a": 2}, "hosts.yml")
        self.assertIn("edit check failed", str(caught.exception))
        with self.assertRaises(pte.EditError):
            pte.verify_text("a: [1\n", {"a": 1}, "hosts.yml")

    def test_a_stale_or_missing_catalog_is_an_error(self):
        self.refused({"key.warn_days": 31}, "no tag catalog", access_text="schema_version: 1\n")


class Routing(unittest.TestCase):
    """Which path a host key takes is the job's decision, made from the key set alone."""

    def test_a_routed_key_on_the_direct_path_is_refused_whatever_the_panel_sent(self):
        values = {"name": "s1b", "tags": ["tag:production"], "prefs.ssh.mode": "openssh", "prefs.shields_up": True}
        for key, value in values.items():
            with self.subTest(key=key):
                for ack in (True, False):
                    with self.assertRaises(pte.EditError) as caught:
                        parse(hosts_request("s1", {key: value}, ack, kind="hosts"))
                    self.assertTrue(str(caught.exception).startswith("refused:"), str(caught.exception))
                    self.assertIn(key, str(caught.exception))
                    self.assertIn("hosts_proposal", str(caught.exception))
        with self.assertRaises(pte.EditError):
            parse(hosts_request("s1", {"key.warn_days": 40, "name": "s1b"}, True, kind="hosts"))
        with self.assertRaises(pte.EditError):
            run_hosts(hosts_request("s1", {"name": "s1"}, False, kind="hosts"))

    def test_a_routed_key_that_does_not_change_still_decides_the_path(self):
        with self.assertRaises(pte.EditError):
            parse(hosts_request("s1", {"name": "s1", "key.warn_days": 40}, False, kind="hosts"))
        self.assertEqual(parse(hosts_request("s1", {"name": "s1", "key.warn_days": 40}))["kind"], "hosts_proposal")

    def test_a_proposal_must_carry_a_routed_key(self):
        for set_ in ({"prefs.accept_dns": False}, {"key.warn_days": 40}, {"key.warn_days": 40, "key.critical_days": 5, "prefs.accept_dns": True}):
            with self.subTest(set=set_):
                with self.assertRaises(pte.EditError) as caught:
                    parse(hosts_request("s1", set_, True, kind="hosts_proposal"))
                self.assertTrue(str(caught.exception).startswith("refused:"), str(caught.exception))
                self.assertIn("kind hosts", str(caught.exception))

    def test_direct_keys_go_straight_through_and_routed_keys_never_do(self):
        for key in DIRECT:
            self.assertNotIn(key, ROUTED)
        self.assertEqual(set(DIRECT) | set(ROUTED), set(pte.EDITABLE))
        self.assertEqual(tuple(pte.ROUTED_KEYS), ROUTED)
        self.assertEqual(tuple(pte.DIRECT_KEYS), DIRECT)
        for key in DIRECT:
            self.assertEqual(parse(hosts_request("s1", {key: 40 if "days" in key else False}, True))["kind"], "hosts")

    def test_a_proposal_carries_direct_keys_along_in_the_same_commit(self):
        file, new, subject, body, summary = run_hosts(hosts_request("w1", {"prefs.shields_up": True, "key.warn_days": 45, "prefs.accept_dns": False}, True))
        self.assertEqual(file, "infra/tailnet/hosts.yml")
        self.assertEqual(subject, "panel: tailnet proposal a1b2c3d4e5 (w1 prefs.accept_dns,prefs.shields_up,key.warn_days)")
        self.assertEqual(summary, "host w1 keys prefs.accept_dns,prefs.shields_up,key.warn_days")
        doc = yaml.safe_load(new)["hosts"]["w1"]
        self.assertEqual((doc["prefs"]["shields_up"], doc["prefs"]["accept_dns"], doc["key"]["warn_days"]), (True, False, 45))

    def test_the_lockout_acknowledgement_still_applies_on_both_paths(self):
        with self.assertRaises(pte.EditError) as caught:
            run_hosts(hosts_request("w1", {"prefs.shields_up": True}, False))
        self.assertIn("lockout_ack must be true", str(caught.exception))
        with self.assertRaises(pte.EditError) as caught:
            run_hosts(hosts_request("w1", {"prefs.accept_dns": False}, False))
        self.assertIn("lockout_ack must be true", str(caught.exception))


class AccessEdits(unittest.TestCase):
    def propose(self, ops, text=REAL_ACCESS):
        outcome = run_access(access_request(ops), text)
        self.assertIsNotNone(outcome)
        return outcome

    def refused(self, ops, text, access_text=REAL_ACCESS, today=TODAY):
        with self.assertRaises(pte.EditError) as caught:
            run_access(access_request(ops), access_text, today)
        self.assertIn(text, str(caught.exception))
        return str(caught.exception)

    def assertOnly(self, old, new, kinds):
        self.assertEqual({t[0] for t in opcodes(old, new)}, kinds)

    def test_a_grant_adds_one_block_and_one_accept_test_and_passes_the_real_evaluator(self):
        ops = [{"op": "add_grant", "id": "admins-alt-production", "description": "administrators reach production on alternate ports", "src": ["group:admins"], "dst": ["tag:production"], "proto": "tcp", "ports": [8443, 9443]}]
        file, new, subject, body, summary = self.propose(ops)
        self.assertEqual(file, "infra/tailnet/access.yml")
        self.assertEqual(subject, "panel: tailnet proposal a1b2c3d4e5 (add_grant)")
        self.assertEqual(body, "requested-by: operator-a\nreason: why this is needed")
        self.assertEqual(summary, "ops add_grant")
        block = (
            "  - id: admins-alt-production\n"
            '    description: "administrators reach production on alternate ports"\n'
            "    src: [group:admins]\n"
            "    dst: [tag:production]\n"
            "    proto: tcp\n"
            "    ports: [8443, 9443]\n"
        )
        self.assertEqual(new.count(block), 1)
        self.assertEqual(new.count('{src: "group:admins", dst: "tag:production", proto: tcp, port: 8443}\n'), 1)
        self.assertEqual(new.replace(block, "", 1).replace('    - {src: "group:admins", dst: "tag:production", proto: tcp, port: 8443}\n', "", 1), REAL_ACCESS)
        self.assertOnly(REAL_ACCESS, new, {"insert"})
        self.assertEqual(finding_codes(new), [])

    def test_an_ssh_rule_adds_its_block_its_accept_test_and_a_root_test_for_every_pair(self):
        grant = dict(GRANT, id="ci-ssh-ci", src=["tag:ci"], dst=["tag:ci"])
        rule = dict(SSH, id="ci-ssh-ci-user", src=["tag:ci"], dst=["tag:ci"])
        _, new, subject, _, _ = self.propose([grant, rule])
        self.assertEqual(subject, "panel: tailnet proposal a1b2c3d4e5 (add_grant,add_ssh_rule)")
        doc = yaml.safe_load(new)
        self.assertIn({"src": "tag:ci", "dst": "tag:ci", "user": "ubuntu"}, doc["tests"]["ssh_accept"])
        self.assertIn({"src": "tag:ci", "dst": "tag:ci", "user": "root"}, doc["tests"]["ssh_deny"])
        self.assertEqual(doc["ssh_rules"][-1]["id"], "ci-ssh-ci-user")
        self.assertEqual(doc["ssh_rules"][-1]["users"], ["ubuntu"])
        self.assertOnly(REAL_ACCESS, new, {"insert"})
        self.assertEqual(finding_codes(new), [])

    def test_a_rule_over_several_pairs_gets_a_root_test_for_each_pair_that_lacks_one(self):
        grant = dict(GRANT, id="ci-ssh-ci", src=["tag:ci"], dst=["tag:ci"])
        rule = dict(SSH, id="ci-ssh-multi", src=["tag:ci", "group:admins"], dst=["tag:ci", "tag:candidate"])
        _, new, _, _, _ = self.propose([grant, rule])
        doc = yaml.safe_load(new)
        old = yaml.safe_load(REAL_ACCESS)
        added = [t for t in doc["tests"]["ssh_deny"] if t not in old["tests"]["ssh_deny"]]
        self.assertEqual(added, [{"src": "tag:ci", "dst": "tag:ci", "user": "root"}, {"src": "tag:ci", "dst": "tag:candidate", "user": "root"}])
        self.assertEqual([t for t in doc["tests"]["ssh_accept"] if t not in old["tests"]["ssh_accept"]], [{"src": "tag:ci", "dst": "tag:ci", "user": "ubuntu"}])
        self.assertEqual(finding_codes(new), [])

    def test_a_check_rule_carries_its_period_and_an_accept_test_with_the_action(self):
        grant = dict(GRANT, id="ci-ssh-ci", src=["tag:ci"], dst=["tag:ci"])
        rule = dict(SSH, id="ci-ssh-ci-user", src=["tag:ci"], dst=["tag:ci"], action="check", check_period="6h")
        _, new, _, _, _ = self.propose([grant, rule])
        self.assertIn("    action: check\n    check_period: 6h\n", new)
        self.assertIn('{src: "tag:ci", dst: "tag:ci", user: ubuntu, action: check}', new)
        self.assertEqual(finding_codes(new), [])

    def test_an_exception_for_an_existing_rule_or_one_added_in_the_same_request(self):
        exc = {"op": "add_exception", "id": "ci-route-review", "rule": "ci-deploy-production", "reason": "reviewed quarterly", "expires": SOON}
        _, new, _, _, _ = self.propose([exc])
        self.assertIn('  - id: ci-route-review\n    rule: ci-deploy-production\n    reason: "reviewed quarterly"\n    expires: "%s"\n' % SOON, new)
        self.assertOnly(REAL_ACCESS, new, {"insert"})
        self.assertEqual(finding_codes(new), [])
        grant = dict(GRANT, id="ci-ssh-ci", src=["tag:ci"], dst=["tag:ci"])
        _, new, _, _, _ = self.propose([grant, dict(exc, rule="ci-ssh-ci")])
        self.assertEqual(yaml.safe_load(new)["exceptions"][-1]["rule"], "ci-ssh-ci")
        self.assertEqual(finding_codes(new), [])

    def test_an_exception_licenses_an_integration_rule_that_the_evaluator_otherwise_flags(self):
        block = '  - id: capy-integration-route\n    rule: capy-to-production-ssh\n    reason: "private route used by the Capy integration"\n    expires: "2027-06-30"\n'
        self.assertIn(block, REAL_ACCESS)
        stripped = REAL_ACCESS.replace(block, "", 1)
        self.assertIn("integration-without-exception", finding_codes(stripped))
        exc = {"op": "add_exception", "id": "capy-route-renewed", "rule": "capy-to-production-ssh", "reason": "renewed after review", "expires": SOON}
        _, new, _, _, _ = self.propose([exc], stripped)
        self.assertNotIn("integration-without-exception", finding_codes(new))
        self.assertEqual(finding_codes(new), [])

    def test_revoking_a_licensed_rule_removes_its_exception_and_tests_and_passes(self):
        _, new, subject, _, _ = self.propose([{"op": "revoke", "rule": "capy-to-production-ssh"}, {"op": "revoke", "rule": "capy-ssh-production-user"}])
        self.assertEqual(subject, "panel: tailnet proposal a1b2c3d4e5 (revoke)")
        doc = yaml.safe_load(new)
        old = yaml.safe_load(REAL_ACCESS)
        self.assertNotIn("capy-to-production-ssh", {r["id"] for r in doc["grants"]})
        self.assertNotIn("capy-ssh-production-user", {r["id"] for r in doc["ssh_rules"]})
        self.assertEqual([e["id"] for e in doc["exceptions"]], ["capy-integration-agent-route", "capy-integration-agent-ssh", "server-mesh-route", "server-mesh-ssh"])
        self.assertNotIn("capy-integration-route", new)
        self.assertNotIn({"src": "tag:capy", "dst": "tag:production", "proto": "tcp", "port": 22}, doc["tests"]["accept"])
        self.assertNotIn({"src": "tag:capy", "dst": "tag:production", "user": "ubuntu"}, doc["tests"]["ssh_accept"])
        self.assertEqual(doc["tests"]["ssh_deny"], old["tests"]["ssh_deny"])
        self.assertEqual(doc["tests"]["deny"], old["tests"]["deny"])
        self.assertOnly(REAL_ACCESS, new, {"delete"})
        self.assertEqual(finding_codes(new), [])

    def test_revoking_only_the_network_half_leaves_the_ssh_rule_without_a_path_and_the_gate_refuses(self):
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "capy-to-production-ssh"}])
        doc = yaml.safe_load(new)
        self.assertEqual([e["id"] for e in doc["exceptions"]], ["capy-integration-ssh", "capy-integration-agent-route", "capy-integration-agent-ssh", "server-mesh-route", "server-mesh-ssh"])
        self.assertEqual(finding_codes(new), ["ssh-accept-test-failed"])

    def test_revoking_an_operator_rule_keeps_its_protected_test_so_the_gate_refuses(self):
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "operators-ssh-agent"}])
        doc = yaml.safe_load(new)
        self.assertIn({"src": "group:operators", "dst": "tag:agent", "proto": "tcp", "port": 22}, doc["tests"]["accept"])
        self.assertEqual(doc["tests"]["accept"], yaml.safe_load(REAL_ACCESS)["tests"]["accept"])
        self.assertIn("accept-test-failed", finding_codes(new))
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "admins-ssh-candidate-user"}])
        self.assertIn({"src": "group:admins", "dst": "tag:candidate", "user": "ubuntu"}, yaml.safe_load(new)["tests"]["ssh_accept"])
        self.assertIn("ssh-accept-test-failed", finding_codes(new))

    def test_revoking_a_plain_rule_removes_its_test_and_passes(self):
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "ci-deploy-production"}])
        doc = yaml.safe_load(new)
        self.assertNotIn({"src": "tag:ci", "dst": "tag:production", "proto": "tcp", "port": 22}, doc["tests"]["accept"])
        self.assertEqual(len(doc["tests"]["deny"]), len(yaml.safe_load(REAL_ACCESS)["tests"]["deny"]))
        self.assertEqual(finding_codes(new), [])

    def test_a_test_another_rule_still_satisfies_is_kept(self):
        twin = dict(GRANT, id="ci-twin", src=["tag:ci"], dst=["tag:production"])
        _, with_twin, _, _, _ = self.propose([twin])
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "ci-deploy-production"}], with_twin)
        self.assertIn({"src": "tag:ci", "dst": "tag:production", "proto": "tcp", "port": 22}, yaml.safe_load(new)["tests"]["accept"])
        self.assertEqual(finding_codes(new), [])

    def test_revoking_the_last_rule_of_a_section_writes_an_empty_list(self):
        ops = [{"op": "revoke", "rule": r["id"]} for r in yaml.safe_load(REAL_ACCESS)["ssh_rules"]]
        self.assertGreaterEqual(len(ops), 4)
        new = REAL_ACCESS
        for start in range(0, len(ops), 6):
            _, new, _, _, _ = self.propose(ops[start:start + 6], new)
        self.assertIn("\nssh_rules: []\n", new)
        self.assertEqual(yaml.safe_load(new)["ssh_rules"], [])
        self.assertEqual(yaml.safe_load(new)["tests"]["ssh_deny"], yaml.safe_load(REAL_ACCESS)["tests"]["ssh_deny"])

    def test_comments_blank_lines_and_an_empty_section_header_are_kept(self):
        text = REAL_ACCESS.replace("\nexceptions:\n", "\n# exceptions expire; see the runbook\nexceptions:  # reviewed monthly\n", 1)
        text = text.replace("ports: [22]\n\nssh_rules:", "ports: [22]\n  # keep this comment\n\nssh_rules:", 1)
        self.assertIn("  # keep this comment\n\nssh_rules:", text)
        grant = dict(GRANT, id="admins-ssh-ci", src=["group:admins"], dst=["tag:ci"])
        exc = {"op": "add_exception", "id": "route-note", "rule": "admins-ssh-ci", "reason": "temporary", "expires": SOON}
        _, new, _, _, _ = self.propose([grant, exc], text)
        self.assertIn("# exceptions expire; see the runbook\nexceptions:  # reviewed monthly\n", new)
        self.assertIn("\n\nssh_rules:", new)
        empty = REAL_ACCESS.replace(REAL_ACCESS[REAL_ACCESS.index("exceptions:") : REAL_ACCESS.index("\ntests:")], "exceptions: []  # none yet\n")
        self.assertIn("exceptions: []  # none yet\n\ntests:", empty)
        exc2 = {"op": "add_exception", "id": "route-note", "rule": "ci-deploy-production", "reason": "temporary", "expires": SOON}
        _, new, _, _, _ = self.propose([exc2], empty)
        self.assertIn("exceptions:  # none yet\n  - id: route-note\n", new)
        self.assertEqual(yaml.safe_load(new)["exceptions"][0]["id"], "route-note")
        absent = empty.replace("exceptions: []  # none yet\n\n", "")
        _, new, _, _, _ = self.propose([exc2], absent)
        self.assertEqual(yaml.safe_load(new)["exceptions"][0]["id"], "route-note")

    def test_descriptions_and_reasons_with_quotes_and_colons_are_written_as_data(self):
        nasty = 'a "quoted" \\ back: slash # hash {x: y} [z] é'
        grant = dict(GRANT, id="admins-ssh-ci", description=nasty, src=["group:admins"], dst=["tag:ci"])
        exc = {"op": "add_exception", "id": "route-note", "rule": "admins-ssh-ci", "reason": nasty, "expires": SOON}
        _, new, _, _, _ = self.propose([grant, exc])
        doc = yaml.safe_load(new)
        self.assertEqual(doc["grants"][-1]["description"], nasty)
        self.assertEqual(doc["exceptions"][-1]["reason"], nasty)

    def test_ops_apply_in_order_and_each_sees_the_one_before(self):
        self.refused([dict(GRANT), dict(GRANT)], "already in use")
        self.refused([{"op": "add_exception", "id": "route-note", "rule": "admins-ssh-agent", "reason": "r", "expires": SOON}, GRANT], "add the rule in an earlier op")
        self.refused([GRANT, {"op": "revoke", "rule": "admins-ssh-agent"}], "cannot revoke a rule it adds")
        _, new, _, _, _ = self.propose([{"op": "revoke", "rule": "ci-deploy-production"}, dict(GRANT, id="ci-deploy-production", src=["tag:ci"], dst=["tag:production"])])
        self.assertEqual([r["id"] for r in yaml.safe_load(new)["grants"]].count("ci-deploy-production"), 1)
        self.assertEqual(finding_codes(new), [])

    def test_the_equivalence_check_runs_on_every_proposal(self):
        original = pte.edit_access_text
        try:
            pte.edit_access_text = lambda text, primitives: original(text, primitives).replace("ports: [22]", "ports: [23]", 1)
            with self.assertRaises(pte.EditError) as caught:
                run_access(access_request([dict(GRANT, id="admins-ssh-ci", src=["group:admins"], dst=["tag:ci"])]))
            self.assertIn("edit check failed", str(caught.exception))
        finally:
            pte.edit_access_text = original

    def test_selectors_must_be_declared_non_wildcard_non_legacy(self):
        for selector, text in (("*", "wildcard"), ("autogroup:member", "wildcard"), ("autogroup:tagged", "wildcard"), ("autogroup:nonroot", "wildcard"), ("tag:server", "legacy tag"), ("tag:nope", "not a declared"), ("group:nope", "not a declared"), ("someone@example.org", "not a declared"), ("", "not a declared")):
            with self.subTest(selector=selector):
                self.refused([dict(GRANT, id="g-new", src=[selector])], text)
                self.refused([dict(GRANT, id="g-new", dst=[selector])], text)
                self.refused([dict(SSH, id="s-new", src=[selector])], text)
        self.refused([dict(GRANT, id="g-new", src=[])], "1 to 4")
        self.refused([dict(GRANT, id="g-new", src="group:admins")], "1 to 4")
        self.refused([dict(GRANT, id="g-new", src=["tag:ci"] * 2)], "distinct")
        self.refused([dict(GRANT, id="g-new", dst=["tag:ci", "tag:agent", "tag:production", "tag:candidate", "tag:retired"])], "1 to 4")
        self.refused([dict(GRANT, id="g-new", src=[1])], "distinct strings")

    def test_a_grant_needs_a_valid_protocol_and_ports(self):
        for proto in ("icmp", "any", "TCP", "", None, 6):
            self.refused([dict(GRANT, id="g-new", proto=proto)], "tcp or udp")
        for ports in ([], [0], [65536], [-1], ["22"], [True], [22.0], [22, 22], list(range(1, 10)), 22, "22", [None]):
            with self.subTest(ports=ports):
                self.refused([dict(GRANT, id="g-new", ports=ports)], "ports must be")
        _, new, _, _, _ = self.propose([dict(GRANT, id="g-new", src=["tag:ci"], dst=["tag:candidate"], proto="udp", ports=[53, 5353])])
        self.assertIn("    proto: udp\n    ports: [53, 5353]\n", new)
        self.assertIn('{src: "tag:ci", dst: "tag:candidate", proto: udp, port: 53}', new)

    def test_ids_must_be_new_and_well_formed(self):
        for bad in ("Upper", "-lead", "a" * 49, "a b", "a_b", "", "a\n", 5, None):
            self.refused([dict(GRANT, id=bad)], "id must match")
        for used in ("operators-ssh-agent", "operators-ssh-agent-user", "legacy-allow-all", "capy-integration-route"):
            self.refused([dict(GRANT, id=used)], "already in use")
            self.refused([dict(SSH, id=used)], "already in use")
        self.refused([{"op": "add_exception", "id": "operators-ssh-agent", "rule": "ci-deploy-production", "reason": "r", "expires": SOON}], "already in use")
        _, new, _, _, _ = self.propose([dict(GRANT, id="a" * 48, src=["tag:ci"], dst=["tag:candidate"])])
        self.assertIn("a" * 48, new)

    def test_ssh_users_must_be_plain_names_already_in_use(self):
        for user, text in (("root", "never be a login user"), ("*", "never be a login user"), ("autogroup:nonroot", "never be a login user"), ("deploy", "already lists"), ("Ubuntu", "plain user name"), ("ubuntu root", "plain user name"), ("", "plain user name")):
            with self.subTest(user=user):
                self.refused([dict(SSH, id="s-new", users=[user])], text)
        for users in ([], ["ubuntu"] * 2, ["ubuntu", "a", "b", "c"], "ubuntu", [1], None):
            self.refused([dict(SSH, id="s-new", users=users)], "users must hold")

    def test_the_check_action_needs_a_period_and_accept_must_not_have_one(self):
        self.refused([dict(SSH, id="s-new", action="check")], "check_period")
        for period in ("12x", "h", "12", "always ", "ALWAYS", "-1h", 12, None, ""):
            self.refused([dict(SSH, id="s-new", action="check", check_period=period)], "check_period")
        self.refused([dict(SSH, id="s-new", check_period="12h")], "check_period needs action check")
        self.refused([dict(SSH, id="s-new", action="deny")], "accept or check")
        self.refused([dict(SSH, id="s-new", action=None)], "accept or check")

    def test_exceptions_need_a_known_rule_a_reason_and_a_near_future_date(self):
        def exc(**kw):
            return dict({"op": "add_exception", "id": "route-note", "rule": "ci-deploy-production", "reason": "temporary", "expires": SOON}, **kw)

        self.refused([exc(rule="nope")], "is not a grant or ssh rule")
        self.refused([exc(rule="legacy-allow-all")], "is not a grant or ssh rule")
        self.refused([exc(rule=None)], "is not a grant or ssh rule")
        self.refused([exc(reason="")], "reason")
        self.refused([exc(reason="x" * 201)], "reason")
        self.refused([exc(reason="line\nbreak")], "reason")
        self.refused([exc(expires=TODAY.isoformat())], "in the future")
        self.refused([exc(expires=(TODAY - datetime.timedelta(days=1)).isoformat())], "in the future")
        self.refused([exc(expires="2020-01-01")], "in the future")
        self.refused([exc(expires=(TODAY + datetime.timedelta(days=91)).isoformat())], "at most 90 days")
        self.refused([exc(expires="2027-1-5")], "ISO date")
        self.refused([exc(expires="20270105")], "ISO date")
        self.refused([exc(expires="2027-02-30")], "not a real date")
        self.refused([exc(expires=20270105)], "ISO date")
        self.propose([exc(expires=(TODAY + datetime.timedelta(days=90)).isoformat())])
        self.propose([exc(expires=(TODAY + datetime.timedelta(days=1)).isoformat())])
        self.propose([exc(reason="x" * 200)])

    def test_legacy_rules_and_unknown_rules_are_never_revoked(self):
        self.refused([{"op": "revoke", "rule": "legacy-allow-all"}], "legacy rule")
        self.refused([{"op": "revoke", "rule": "nope"}], "not a grant or ssh rule")
        self.refused([{"op": "revoke", "rule": "capy-integration-route"}], "not a grant or ssh rule")
        self.refused([{"op": "revoke", "rule": None}], "rule must be a rule id")
        self.refused([{"op": "revoke", "rule": ["ci-deploy-production"]}], "rule must be a rule id")

    def test_more_than_six_operations_are_refused_before_anything_is_read(self):
        ops = [dict(GRANT, id="g-%d" % n, src=["tag:ci"], dst=["tag:candidate"]) for n in range(7)]
        with self.assertRaises(pte.EditError) as caught:
            parse(access_request(ops))
        self.assertIn("1 to 6", str(caught.exception))
        _, new, _, _, _ = self.propose(ops[:6])
        self.assertEqual(len(yaml.safe_load(new)["grants"]), len(yaml.safe_load(REAL_ACCESS)["grants"]) + 6)

    def test_a_layout_the_editor_cannot_patch_aborts(self):
        add = dict(GRANT, id="g-new", src=["tag:ci"], dst=["tag:candidate"])
        commented = REAL_ACCESS.replace("\n  - id: operators-ssh-agent\n", "\n  # note\n  - id: operators-ssh-agent\n", 1)
        _, new, _, _, _ = self.propose([add], commented)
        self.assertIn("  # note\n  - id: operators-ssh-agent\n", new)
        self.refused([add], "unsupported layout", REAL_ACCESS.replace("\ngrants:\n", "\ngrants: &anchor\n", 1))
        self.refused([add], "unsupported layout", REAL_ACCESS.replace("\n", "\r\n"))
        self.refused([add], "unsupported layout", REAL_ACCESS.rstrip("\n"))
        self.refused([add], "does not parse as YAML", REAL_ACCESS.replace("\n\ntests:\n", "\n\ntests: {}\n", 1))

    def test_the_parity_of_the_matching_helpers_with_the_evaluator(self):
        selectors = ["*", "autogroup:member", "autogroup:tagged", "group:operators", "group:admins", "tag:agent", "tag:ci", "someone@example.org", "tag:unknown"]
        for rule_selector in selectors:
            for query in selectors:
                self.assertEqual(pte.covers(rule_selector, query), tp.covers(rule_selector, query), (rule_selector, query))
        doc = yaml.safe_load(REAL_ACCESS)
        networks = {r["id"]: r for r in tp.network_rules(doc, 1)}
        for grant in doc["grants"]:
            for test in doc["tests"]["accept"]:
                theirs = any(r["id"] == grant["id"] for r in tp.match_network([networks[grant["id"]]], test["src"], test["dst"], test.get("proto", "tcp"), test["port"]))
                self.assertEqual(pte.grant_satisfies(grant, test), theirs, (grant["id"], test))
        for rule in doc["ssh_rules"]:
            for test in doc["tests"]["ssh_accept"]:
                theirs = bool(tp.match_ssh([tp.ssh_rules(doc)[doc["ssh_rules"].index(rule)]], test["src"], test["dst"], test["user"])) and rule["action"] == test.get("action", "accept")
                self.assertEqual(pte.ssh_satisfies(rule, test), theirs, (rule["id"], test))


class CommandLine(unittest.TestCase):
    def run_cli(self, command, payload, repo=None, raw=None):
        env = dict(os.environ)
        env["EDIT"] = raw if raw is not None else json.dumps(payload)
        with tempfile.TemporaryDirectory() as out:
            args = [sys.executable, "-I", str(HELPER), command, "--out", out]
            if command == "apply":
                args += ["--repo", repo]
            done = subprocess.run(args, env=env, capture_output=True, text=True)
            files = {p.name: p.read_text() for p in pathlib.Path(out).iterdir()}
        return done, files

    def repo(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        (pathlib.Path(d) / "infra/tailnet").mkdir(parents=True)
        (pathlib.Path(d) / "infra/tailnet/hosts.yml").write_text(EDIT_HOSTS)
        (pathlib.Path(d) / "infra/tailnet/access.yml").write_text(REAL_ACCESS)
        return d

    def test_parse_writes_the_fields_the_script_needs(self):
        done, files = self.run_cli("parse", hosts_request(set_={"key.warn_days": 40}))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual({k: v.strip() for k, v in files.items()}, {"kind": "hosts", "id": "a1b2c3d4e5", "base": "a3f9c1e", "actor": "operator-a"})
        done, files = self.run_cli("parse", hosts_request(set_={"name": "s1"}))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(files["kind"].strip(), "hosts_proposal")

    def test_apply_edits_the_file_in_place_and_writes_the_commit_text(self):
        repo = self.repo()
        done, files = self.run_cli("apply", hosts_request("w1", {"key.warn_days": 45}), repo)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(files["result"], "changed\n")
        self.assertEqual(files["file"], "infra/tailnet/hosts.yml\n")
        self.assertEqual(files["subject"], "panel: tailnet w1 key.warn_days (a1b2c3d4e5)\n")
        self.assertIn("warn_days: 45", (pathlib.Path(repo) / "infra/tailnet/hosts.yml").read_text())
        self.assertEqual((pathlib.Path(repo) / "infra/tailnet/access.yml").read_text(), REAL_ACCESS)

    def test_unchanged_writes_nothing(self):
        repo = self.repo()
        done, files = self.run_cli("apply", hosts_request("w1", {"key.warn_days": 30}), repo)
        self.assertEqual(done.returncode, 0)
        self.assertEqual(files, {"result": "unchanged\n"})
        self.assertEqual((pathlib.Path(repo) / "infra/tailnet/hosts.yml").read_text(), EDIT_HOSTS)

    def test_a_refusal_exits_one_writes_nothing_and_echoes_no_value(self):
        repo = self.repo()
        secret = "ZZ_distinct_value_9137"
        cases = [
            hosts_request("s1", {"role": secret}),
            hosts_request("s1", {"name": secret}, ack=True),
            hosts_request(secret, {"name": "s1"}),
            access_request([dict(GRANT, id="g-new", description=secret, src=[secret])], reason=secret),
            access_request([{"op": "revoke", "rule": secret}], reason=secret),
        ]
        for payload in cases:
            with self.subTest(kind=payload["kind"]):
                done, files = self.run_cli("apply", dict(payload, actor="actor-" + secret), repo)
                self.assertEqual(done.returncode, 1)
                self.assertEqual(files, {})
                self.assertRegex(done.stderr, r"^(invalid request|refused): ")
                self.assertNotIn("actor-" + secret, done.stdout + done.stderr)
                self.assertNotIn(json.dumps(payload["kind"] + secret), done.stdout + done.stderr)
        self.assertEqual((pathlib.Path(repo) / "infra/tailnet/hosts.yml").read_text(), EDIT_HOSTS)
        self.assertEqual((pathlib.Path(repo) / "infra/tailnet/access.yml").read_text(), REAL_ACCESS)

    def test_the_log_line_names_only_ids_the_host_and_the_keys(self):
        repo = self.repo()
        done, _ = self.run_cli("apply", dict(hosts_request("w1", {"key.warn_days": 45}), actor="actor-secretish"), repo)
        self.assertEqual(done.stdout.strip(), "request a1b2c3d4e5: host w1 keys key.warn_days")
        done, _ = self.run_cli("apply", dict(access_request([dict(GRANT, id="g-new", description="desc-secretish", src=["tag:ci"], dst=["tag:candidate"])], reason="reason-secretish")), repo)
        self.assertEqual(done.stdout.strip(), "request a1b2c3d4e5: ops add_grant")

    def test_an_empty_or_missing_edit_and_a_request_on_argv_are_refused(self):
        done, _ = self.run_cli("parse", None, raw="")
        self.assertEqual(done.returncode, 1)
        self.assertIn("EDIT is empty", done.stderr)
        env = {k: v for k, v in os.environ.items() if k != "EDIT"}
        done = subprocess.run([sys.executable, "-I", str(HELPER), "parse", "--out", tempfile.gettempdir()], env=env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 1)
        done = subprocess.run([sys.executable, "-I", str(HELPER), "parse", "--out", tempfile.gettempdir(), json.dumps(hosts_request())], env=env, capture_output=True, text=True)
        self.assertNotEqual(done.returncode, 0)


def script_interpreter_ready():
    for candidate in (shutil.which("ansible-playbook"),):
        if candidate:
            first = open(candidate, encoding="utf-8", errors="replace").readline().strip()
            words = shlex.split(first[2:]) if first.startswith("#!") else []
            if words and subprocess.run(words + ["-c", "import yaml"], capture_output=True).returncode == 0:
                return True
    return subprocess.run(["python3", "-c", "import yaml"], capture_output=True).returncode == 0


class ScriptWithTheRealEvaluator(unittest.TestCase):
    """The job script end to end in a temporary git repo with a bare local remote, with the real
    evaluator as the gate command and the real desired-state checker."""

    def setUp(self):
        if not (shutil.which("git") and shutil.which("bash") and script_interpreter_ready()):
            self.skipTest("needs git, bash and an interpreter with PyYAML")
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        d = pathlib.Path(self.dir)
        self.origin = d / "origin.git"
        seed = d / "seed"
        self.work = d / "work"
        self.git(d, "init", "--quiet", "--bare", "--initial-branch=main", str(self.origin))
        (seed / "infra/tailnet").mkdir(parents=True)
        (seed / "tests").mkdir()
        (seed / "infra/tailnet/hosts.yml").write_text(EDIT_HOSTS)
        (seed / "infra/tailnet/access.yml").write_text(REAL_ACCESS)
        shutil.copy(ROOT / "inventory.yml", seed)
        shutil.copy(ROOT / "tests/tailnet-desired-check.py", seed / "tests")
        self.git(d, "init", "--quiet", "--initial-branch=main", str(seed))
        self.git(seed, "add", "-A")
        self.git(seed, "commit", "--quiet", "-m", "seed")
        self.git(seed, "remote", "add", "origin", str(self.origin))
        self.git(seed, "push", "--quiet", "origin", "main")
        self.git(d, "clone", "--quiet", str(self.origin), str(self.work))
        self.base = self.git(self.work, "rev-parse", "HEAD").strip()
        evaluate = TOOLS / "evaluate.py"
        self.gate = "%s -I %s --access infra/tailnet/access.yml --hosts infra/tailnet/hosts.yml" % (shlex.quote(sys.executable), shlex.quote(str(evaluate)))

    def git(self, cwd, *args):
        done = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.org", *args], cwd=cwd, capture_output=True, text=True)
        if done.returncode != 0:
            raise AssertionError("git %s: %s" % (" ".join(args), done.stderr))
        return done.stdout

    def run_job(self, payload, **env):
        out = pathlib.Path(self.dir) / "result.txt"
        out.unlink(missing_ok=True)
        full = dict(os.environ, EDIT=json.dumps(dict(payload, base=self.base)), WORK_DIR=str(self.work), OUTPUT_FILE=str(out), GATE_CMD=self.gate, PUSH_RETRY_SLEEP="0")
        full.update(env)
        done = subprocess.run(["bash", str(SCRIPT)], cwd=self.dir, env=full, capture_output=True, text=True)
        return done, (out.read_text().strip() if out.exists() else None)

    def origin_ref(self, ref):
        done = subprocess.run(["git", "--git-dir", str(self.origin), "rev-parse", "--verify", "--quiet", ref], capture_output=True, text=True)
        return done.stdout.strip() or None

    def origin_file(self, ref, path):
        return subprocess.run(["git", "--git-dir", str(self.origin), "show", "%s:%s" % (ref, path)], capture_output=True, text=True).stdout

    def test_an_access_proposal_with_new_rules_passes_the_real_evaluator_and_pushes_only_its_branch(self):
        grant = dict(GRANT, id="ci-ssh-ci", src=["tag:ci"], dst=["tag:ci"])
        rule = dict(SSH, id="ci-ssh-ci-user", src=["tag:ci"], dst=["tag:ci"])
        done, result = self.run_job(access_request([grant, rule], id="b1b2c3d4e5"))
        self.assertEqual(done.returncode, 0, done.stderr + done.stdout)
        branch = self.origin_ref("refs/heads/panel/tailnet-b1b2c3d4e5")
        self.assertEqual(result, "branch panel/tailnet-b1b2c3d4e5 %s" % branch)
        self.assertEqual(self.origin_ref("refs/heads/main"), self.base)
        self.assertEqual(self.origin_file("main", "infra/tailnet/access.yml"), REAL_ACCESS)
        self.assertEqual(finding_codes(self.origin_file(branch, "infra/tailnet/access.yml")), [])
        self.assertEqual(self.git(self.work, "rev-parse", "%s^" % branch).strip(), self.base)
        self.assertEqual(self.git(self.work, "diff", "--name-only", self.base, branch).strip(), "infra/tailnet/access.yml")
        message = self.git(self.work, "log", "-1", "--format=%B", branch)
        self.assertEqual(message.splitlines()[0], "panel: tailnet proposal b1b2c3d4e5 (add_grant,add_ssh_rule)")
        self.assertIn("requested-by: operator-a", message)
        self.assertIn("reason: why this is needed", message)
        self.assertIn("ops add_grant,add_ssh_rule", done.stdout)

    def test_revoking_an_operator_rule_fails_the_real_evaluator_and_pushes_nothing(self):
        done, result = self.run_job(access_request([{"op": "revoke", "rule": "operators-ssh-agent"}], id="c1c2c3d4e5"))
        self.assertEqual(done.returncode, 1)
        self.assertTrue(done.stderr.startswith("gate failed"), done.stderr)
        self.assertIn("accept-test-failed", done.stderr)
        self.assertIsNone(result)
        self.assertIsNone(self.origin_ref("refs/heads/panel/tailnet-c1c2c3d4e5"))
        self.assertEqual(self.origin_ref("refs/heads/main"), self.base)

    def test_a_direct_hosts_edit_passes_the_real_checker_and_commits_to_main(self):
        done, result = self.run_job(hosts_request("w1", {"prefs.accept_dns": False, "key.warn_days": 45}, ack=True, id="d1d2d3d4e5"))
        self.assertEqual(done.returncode, 0, done.stderr + done.stdout)
        head = self.origin_ref("refs/heads/main")
        self.assertEqual(result, "commit %s" % head)
        self.assertNotEqual(head, self.base)
        new = self.origin_file("main", "infra/tailnet/hosts.yml")
        self.assertEqual(desired_check(new, REAL_ACCESS)[0], 0)
        self.assertEqual(self.git(self.work, "log", "-1", "--format=%s", "main").strip(), "panel: tailnet w1 prefs.accept_dns,key.warn_days (d1d2d3d4e5)")

    def test_a_routed_host_edit_is_a_proposal_branch_and_never_touches_main(self):
        done, result = self.run_job(hosts_request("w1", {"prefs.ssh.mode": "tailscale", "key.warn_days": 45}, ack=True, id="d2d2d3d4e5"))
        self.assertEqual(done.returncode, 0, done.stderr + done.stdout)
        branch = self.origin_ref("refs/heads/panel/tailnet-d2d2d3d4e5")
        self.assertEqual(result, "branch panel/tailnet-d2d2d3d4e5 %s" % branch)
        self.assertEqual(self.origin_ref("refs/heads/main"), self.base)
        self.assertEqual(self.origin_file("main", "infra/tailnet/hosts.yml"), EDIT_HOSTS)
        new = self.origin_file(branch, "infra/tailnet/hosts.yml")
        self.assertEqual(desired_check(new, REAL_ACCESS)[0], 0)
        self.assertEqual(yaml.safe_load(new)["hosts"]["w1"]["prefs"]["ssh"]["mode"], "tailscale")
        self.assertEqual(self.git(self.work, "diff", "--name-only", self.base, branch).strip(), "infra/tailnet/hosts.yml")
        message = self.git(self.work, "log", "-1", "--format=%B", branch)
        self.assertEqual(message.splitlines()[0], "panel: tailnet proposal d2d2d3d4e5 (w1 prefs.ssh.mode,key.warn_days)")
        self.assertIn("requested-by: operator-a", message)

    def test_the_direct_path_refuses_a_routed_key_and_pushes_nothing(self):
        for key, value in (("name", "w1b"), ("tags", ["tag:agent"]), ("prefs.ssh.mode", "tailscale"), ("prefs.shields_up", True)):
            with self.subTest(key=key):
                done, result = self.run_job(hosts_request("w1", {key: value}, ack=True, kind="hosts", id="d3d3d3d4e5"))
                self.assertEqual(done.returncode, 1)
                self.assertTrue(done.stderr.startswith("refused:"), done.stderr)
                self.assertIsNone(result)
                self.assertEqual(self.origin_ref("refs/heads/main"), self.base)
                self.assertIsNone(self.origin_ref("refs/heads/panel/tailnet-d3d3d3d4e5"))

    def test_a_proposal_for_a_host_edit_the_gate_rejects_pushes_nothing(self):
        done, result = self.run_job(hosts_request("w1", {"name": "w1b"}, ack=True, id="d4d4d3d4e5"), GATE_CMD="echo stage 2 failed; exit 1")
        self.assertEqual(done.returncode, 1)
        self.assertTrue(done.stderr.startswith("gate failed"), done.stderr)
        self.assertIsNone(result)
        self.assertIsNone(self.origin_ref("refs/heads/panel/tailnet-d4d4d3d4e5"))

    def test_a_proposal_branch_that_already_exists_is_refused(self):
        done, _ = self.run_job(hosts_request("w1", {"name": "w1b"}, ack=True, id="d5d5d3d4e5"))
        self.assertEqual(done.returncode, 0, done.stderr)
        done, result = self.run_job(hosts_request("w1", {"name": "w1c"}, ack=True, id="d5d5d3d4e5"))
        self.assertEqual(done.returncode, 1)
        self.assertIn("already exists", done.stderr)
        self.assertIsNone(result)

    def test_a_hosts_edit_the_real_checker_rejects_is_not_pushed(self):
        (pathlib.Path(self.work) / "inventory.yml").write_text("all:\n  hosts:\n    w1: {}\n")
        self.git(self.work, "add", "-A")
        self.git(self.work, "commit", "--quiet", "-m", "inventory without s1")
        self.git(self.work, "push", "--quiet", "origin", "main")
        self.base = self.git(self.work, "rev-parse", "HEAD").strip()
        done, result = self.run_job(hosts_request("w1", {"key.warn_days": 45}, id="e1e2e3e4e5"))
        self.assertEqual(done.returncode, 1)
        self.assertIn("validation failed", done.stderr)
        self.assertIn("not an inventory host", done.stderr)
        self.assertIsNone(result)
        self.assertEqual(self.origin_ref("refs/heads/main"), self.base)


class OfflineGate(unittest.TestCase):
    """tests/tailnet-policy-offline.sh is what Jenkins runs: it must pass without terraform on the PATH and
    must still fail an edit that breaks a policy test."""

    def setUp(self):
        if not (shutil.which("git") and shutil.which("bash") and script_interpreter_ready()):
            self.skipTest("needs git, bash and an interpreter with PyYAML")
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        repo = self.dir / "repo"
        for rel in ("infra/tailnet", "tests/fixtures/tailnet-policy", ".github"):
            shutil.copytree(ROOT / rel, repo / rel, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "__pycache__"))
        for rel in ("tests/tailnet-policy-gate.sh", "tests/tailnet-policy-offline.sh", "tests/tailnet-desired-check.py", "inventory.yml", ".gitignore"):
            shutil.copy(ROOT / rel, repo / pathlib.Path(rel).parent)
        subprocess.run(["git", "init", "--quiet", str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
        self.repo = repo
        bin_dir = self.dir / "bin"
        bin_dir.mkdir()
        wrapper = bin_dir / "python3"
        wrapper.write_text('#!/bin/sh\nexec %s "$@"\n' % shlex.quote(sys.executable))
        wrapper.chmod(0o755)
        self.bin = bin_dir

    def run_offline(self):
        env = {"PATH": "%s:/usr/local/bin:/usr/bin:/bin" % self.bin, "HOME": str(self.dir), "PYTHONPATH": ""}
        return subprocess.run(["bash", "tests/tailnet-policy-offline.sh"], cwd=self.repo, env=env, capture_output=True, text=True)

    def test_it_passes_on_the_real_files_with_no_terraform_available(self):
        self.assertIsNone(shutil.which("terraform", path="%s:/usr/local/bin:/usr/bin:/bin" % self.bin))
        done = self.run_offline()
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn("PASS evaluator on access.yml, both rollout stages", done.stdout)
        self.assertIn("offline policy checks failed: 0", done.stdout)
        self.assertNotIn("terraform", done.stdout.lower().replace("no terraform", ""))

    def test_it_fails_an_edit_that_leaves_a_rule_without_its_test_and_one_that_breaks_hosts_yml(self):
        access = self.repo / "infra/tailnet/access.yml"
        text = access.read_text()
        line = '    - {src: "tag:capy", dst: "tag:production", proto: tcp, port: 22}\n'
        self.assertIn(line, text)
        access.write_text(text.replace(line, "", 1))
        done = self.run_offline()
        self.assertEqual(done.returncode, 1, done.stdout)
        self.assertIn("FAIL evaluator on access.yml, both rollout stages", done.stdout)
        self.assertIn("untested-rule", done.stdout)
        access.write_text(text)
        hosts = self.repo / "infra/tailnet/hosts.yml"
        hosts.write_text(hosts.read_text().replace("tags: [tag:agent, tag:agent-capable]", "tags: [tag:made-up]", 1))
        done = self.run_offline()
        self.assertEqual(done.returncode, 1, done.stdout)
        self.assertIn("FAIL desired-state check", done.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
