#!/usr/bin/env python3
"""Offline tests for the tailnet reporting scripts: tailnet_report.py, tailnet_prom.py and the record wrapper.

Every lifecycle state is rendered from a recorded capture and compared byte for byte with a golden file in
tests/fixtures/tailnet/report/ (TAILNET_REPORT_UPDATE=1 rewrites them for review). The rest asserts what the
goldens cannot: which series exist and which do not, check semantics, stale against failed, the absence of
identifiers, the textfile written by the real script against a fake tailscale on PATH, and every rejection
of the sudo record wrapper.
"""
import hashlib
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
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = ROOT / "roles/tailscale/files"
GOLDEN = ROOT / "tests/fixtures/tailnet/report"
sys.path.insert(0, str(FILES))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


observe = load("tailnet_observe", FILES / "tailnet_observe.py")
prom = load("tailnet_prom", FILES / "tailnet_prom.py")
report = load("tailnet_report", FILES / "tailnet_report.py")
recorder = load("tailnet_check_record", FILES / "tailnet-check-record.py")

NOW = 1_800_000_000
DAY = 86400
SUFFIX = "tail-synthetic.example"
S1_ID = "nSYNTHETICs1CNTRL"
W1_ID = "nSYNTHETICw1CNTRL"
OTHER_ID = "nSYNTHETICimpostorCNTRL"
S1_IP = "192.0.2.10"
W1_IP = "192.0.2.11"
KEY = "nodekey:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def fp(value):
    return sha(value)[:8]


def iso(epoch):
    import datetime

    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def entry():
    return {
        "kind": "managed",
        "role": "production",
        "name": "s1",
        "tags": ["tag:server"],
        "apply": "observe",
        "prefs": {"ssh": {"mode": "tailscale"}, "accept_dns": True, "accept_routes": False, "advertise_routes": [], "advertise_exit_node": False, "exit_node": "", "shields_up": False},
        "key": {"expiry": "enabled", "warn_days": 30, "critical_days": 7},
    }


def checks():
    return [
        {"id": "s1-sees-w1", "type": "identity", "source": "s1", "target": "w1", "schedule": "timer", "max_age": 900},
        {"id": "s1-reaches-w1", "type": "reachability", "source": "s1", "target": "w1", "schedule": "timer", "max_age": 900},
        {"id": "s1-key", "type": "key_expiry", "source": "s1", "schedule": "timer", "max_age": 900},
    ]


def doc(**over):
    value = {
        "schema": 1,
        "host": "s1",
        "desired": entry(),
        "names": {"s1": "s1", "w1": "w1"},
        "pins": {"hosts": {"s1": fp(S1_ID), "w1": fp(W1_ID)}, "tailnet": fp(SUFFIX)},
        "checks": checks(),
        "staleness_seconds": 900,
    }
    value.update(over)
    return value


def running(**over):
    self_node = {
        "ID": S1_ID,
        "HostName": "s1",
        "DNSName": "s1.%s." % SUFFIX,
        "Tags": ["tag:server"],
        "KeyExpiry": iso(NOW + 142 * DAY),
        "Online": True,
        "PublicKey": KEY,
        "TailscaleIPs": [S1_IP, "2001:db8::10"],
    }
    self_node.update(over.pop("self", {}))
    peers = {
        "k-w1": {"ID": W1_ID, "HostName": "w1", "DNSName": "w1.%s." % SUFFIX, "Online": True, "PublicKey": KEY, "TailscaleIPs": [W1_IP]},
        "k-x": {"ID": "nSYNTHETICxCNTRL", "HostName": "laptop", "DNSName": "laptop.%s." % SUFFIX, "Online": False, "TailscaleIPs": ["192.0.2.12"]},
    }
    peers.update(over.pop("peers", {}))
    status = {
        "BackendState": "Running",
        "HaveNodeKey": True,
        "Version": "1.106.6-tabc",
        "Health": [],
        "CurrentTailnet": {"MagicDNSSuffix": SUFFIX, "MagicDNSEnabled": True, "Name": "tailnet-owner.example"},
        "Self": self_node,
        "Peer": peers,
        "TailscaleIPs": [S1_IP],
    }
    status.update(over.pop("status", {}))
    prefs = {"RunSSH": True, "CorpDNS": True, "RouteAll": False, "ShieldsUp": False, "AdvertiseRoutes": None, "ExitNodeID": "", "ExitNodeIP": "", "Hostname": "s1", "LoggedOut": False}
    prefs.update(over.pop("prefs", {}))
    return {"binary": True, "version": "1.106.6", "status": status, "status_error": None, "prefs": prefs, "unit_active": True}


def build(raw, want=None, ping=lambda name: "ok", previous=None, now=NOW):
    return report.build(raw, want or doc(), now, ping=ping, previous=previous)


def series(text):
    found = {}
    for line in text.splitlines():
        if line and not line.startswith("#"):
            key, value = line.rsplit(" ", 1)
            found[key] = int(value)
    return found


def has(text, prefix):
    return any(line.startswith(prefix) for line in text.splitlines())


def state_cases():
    key_expired = running(status={"BackendState": "NeedsLogin"}, self={"Expired": True, "KeyExpiry": iso(NOW - 3600)})
    want_drift = entry()
    want_drift["prefs"]["ssh"]["mode"] = "openssh"
    return {
        "healthy": (running(), doc()),
        "drift": (running(), doc(desired=want_drift)),
        "not_installed": ({"binary": False, "status": None, "prefs": None}, doc()),
        "daemon_down": ({"binary": True, "version": None, "status": None, "status_error": "exit_1", "prefs": None, "unit_active": False}, doc()),
        "new_host": (
            running(status={"BackendState": "NeedsLogin", "HaveNodeKey": False, "Self": {"ID": "", "DNSName": "", "HostName": "s1"}, "CurrentTailnet": None}, prefs={"LoggedOut": True}),
            doc(),
        ),
        "key_expired": (key_expired, doc()),
        "pending_approval": (running(status={"BackendState": "NeedsMachineAuth"}), doc()),
        "stopped": (running(status={"BackendState": "Stopped"}), doc()),
        "transient_outage": (running(self={"Online": False}), doc()),
        "name_conflict": (running(self={"DNSName": "s1-1.%s." % SUFFIX}), doc()),
        "identity_mismatch": (running(), doc(pins={"hosts": {"s1": fp("another"), "w1": fp(W1_ID)}, "tailnet": fp(SUFFIX)})),
        "unknown": ({"binary": True, "status": "not-a-mapping", "prefs": None}, doc()),
    }


class Golden(unittest.TestCase):
    def test_every_state_matches_its_golden_file(self):
        update = os.environ.get("TAILNET_REPORT_UPDATE")
        for state, (raw, want) in state_cases().items():
            obs, results, text = build(raw, want)
            self.assertEqual(obs["state"], state, state)
            path = GOLDEN / (state + ".prom")
            if update:
                path.write_text(text)
            self.assertEqual(path.read_text(), text, "golden file of %s differs" % state)

    def test_goldens_cover_every_state(self):
        self.assertEqual({path.stem for path in GOLDEN.glob("*.prom")}, set(observe.STATES))
        self.assertEqual(set(state_cases()), set(observe.STATES))

    def test_exactly_one_state_is_set(self):
        for state, (raw, want) in state_cases().items():
            lines = [line for line in build(raw, want)[2].splitlines() if line.startswith("tailnet_observed_state{")]
            self.assertEqual(len(lines), len(observe.STATES))
            self.assertEqual([line for line in lines if line.endswith(" 1")], ['tailnet_observed_state{state="%s"} 1' % state])


class Series(unittest.TestCase):
    def test_unpinned_has_no_identity_ok_but_has_the_fingerprint(self):
        text = build(running(), doc(pins={"hosts": {"w1": fp(W1_ID)}, "tailnet": ""}))[2]
        self.assertFalse(has(text, "tailnet_identity_ok"))
        self.assertIn('tailnet_identity_info{node_id_fp="%s",pinned="0"} 1' % fp(S1_ID), text)

    def test_pinned_reports_identity_ok(self):
        text = build(running())[2]
        self.assertIn("\ntailnet_identity_ok 1\n", text)
        self.assertIn('pinned="1"', text)

    def test_wrong_pin_is_state_and_series(self):
        obs, results, text = build(running(), doc(pins={"hosts": {"s1": fp("another")}, "tailnet": ""}))
        self.assertEqual(obs["state"], "identity_mismatch")
        self.assertIn("\ntailnet_identity_ok 0\n", text)
        self.assertEqual({item["reason"] for item in results}, {"skipped"})

    def test_wrong_tailnet_pin_is_a_mismatch(self):
        obs, _, text = build(running(), doc(pins={"hosts": {"s1": fp(S1_ID)}, "tailnet": fp("other.example")}))
        self.assertEqual(obs["state"], "identity_mismatch")
        self.assertIn("\ntailnet_identity_ok 0\n", text)

    def test_no_expiry_means_no_expiry_series_but_thresholds_stay(self):
        want = entry()
        want["key"]["expiry"] = "disabled"
        text = build(running(self={"KeyExpiry": None}), doc(desired=want))[2]
        self.assertFalse(has(text, "tailnet_key_expiry_seconds"))
        self.assertIn("tailnet_key_expiry_warn_seconds 2592000", text)
        self.assertIn("tailnet_key_expiry_critical_seconds 604800", text)

    def test_expiry_value_and_expired_key(self):
        self.assertIn("tailnet_key_expiry_seconds %d" % (142 * DAY), build(running())[2])
        raw = running(status={"BackendState": "NeedsLogin"}, self={"Expired": True, "KeyExpiry": iso(NOW - 3600)})
        self.assertIn("tailnet_key_expiry_seconds -3600", build(raw)[2])

    def test_only_owned_settings_have_ok_but_every_setting_has_info(self):
        want = entry()
        del want["prefs"]["accept_routes"]
        text = build(running(prefs={"RouteAll": True}), doc(desired=want))[2]
        self.assertNotIn('tailnet_setting_ok{setting="accept_routes"}', text)
        self.assertIn('tailnet_setting_info{setting="accept_routes",desired="unowned",observed="true"} 1', text)
        self.assertEqual(text.count("tailnet_setting_info{"), len(observe.SETTINGS))

    def test_drift_is_a_zero_for_that_setting_only(self):
        want = entry()
        want["prefs"]["ssh"]["mode"] = "openssh"
        found = series(build(running(), doc(desired=want))[2])
        self.assertEqual(found['tailnet_setting_ok{setting="ssh_mode"}'], 0)
        self.assertEqual(found['tailnet_setting_ok{setting="accept_dns"}'], 1)

    def test_a_device_with_a_marker_tag_beside_its_role_tag_is_not_drift(self):
        want = entry()
        want["tags"] = ["tag:server", "tag:agent-capable"]
        held = running(self={"Tags": ["tag:agent-capable", "tag:server"]})
        text = build(held, doc(desired=want))[2]
        self.assertEqual(series(text)['tailnet_setting_ok{setting="tags"}'], 1)
        self.assertIn('tailnet_setting_info{setting="tags",desired="tag:agent-capable,tag:server",observed="tag:agent-capable,tag:server"} 1', text)
        missing = series(build(running(), doc(desired=want))[2])
        self.assertEqual(missing['tailnet_setting_ok{setting="tags"}'], 0)
        extra = series(build(held, doc(desired=entry()))[2])
        self.assertEqual(extra['tailnet_setting_ok{setting="tags"}'], 0)

    def test_unknown_observed_setting_has_no_ok_series(self):
        raw = running()
        raw["prefs"] = None
        text = build(raw)[2]
        self.assertNotIn('tailnet_setting_ok{setting="ssh_mode"}', text)
        self.assertIn('tailnet_setting_info{setting="ssh_mode",desired="tailscale",observed="unknown"} 1', text)

    def test_routes_are_shown_as_a_count_never_as_addresses(self):
        want = entry()
        want["prefs"]["advertise_routes"] = ["192.0.2.0/24", "198.51.100.0/24"]
        text = build(running(prefs={"AdvertiseRoutes": ["192.0.2.0/24"]}), doc(desired=want))[2]
        self.assertIn('tailnet_setting_info{setting="advertise_routes",desired="2_routes",observed="1_routes"} 1', text)
        self.assertNotIn("192.0.2.0", text)
        self.assertEqual(series(text)['tailnet_setting_ok{setting="advertise_routes"}'], 0)

    def test_peers_only_while_running_and_health_only_when_a_status_exists(self):
        self.assertIn('tailnet_peers{kind="visible"} 2', build(running())[2])
        text = build({"binary": False, "status": None, "prefs": None})[2]
        self.assertFalse(has(text, "tailnet_peers"))
        self.assertFalse(has(text, "tailnet_health_warnings"))
        self.assertIn('tailnet_next_action_info{action="install_package"} 1', text)
        stopped = build(running(status={"BackendState": "Stopped"}))[2]
        self.assertFalse(has(stopped, "tailnet_peers"))
        self.assertTrue(has(stopped, "tailnet_health_warnings"))
        self.assertTrue(has(build(running(self={"Online": False}))[2], "tailnet_peers"))

    def test_health_warnings_are_counted(self):
        self.assertIn("tailnet_health_warnings 2", build(running(status={"Health": ["a", "b"]}))[2])

    def test_next_action_follows_the_state(self):
        for state, (raw, want) in state_cases().items():
            text = build(raw, want)[2]
            self.assertIn('tailnet_next_action_info{action="%s"} 1' % observe.NEXT_ACTION[state], text, state)

    def test_classifier_failure_is_unknown_never_healthy(self):
        obs, results, text = build({"binary": True, "status": "garbage"})
        self.assertEqual(obs["state"], "unknown")
        self.assertIn('tailnet_observed_state{state="unknown"} 1', text)
        self.assertIn('tailnet_observed_state{state="healthy"} 0', text)
        self.assertEqual({item["reason"] for item in results}, {"skipped"})

    def test_text_is_valid_exposition_format(self):
        sample = re.compile(r'^[a-z_]+(\{([a-z_]+="[^"\\]*"(,|(?=\})))+\})? -?[0-9]+$')
        for state, (raw, want) in state_cases().items():
            for line in build(raw, want)[2].splitlines():
                if not line.startswith("#"):
                    self.assertRegex(line, sample, state)


class Checks(unittest.TestCase):
    def results(self, raw, want=None, ping=lambda name: "ok", previous=None):
        return {item["id"]: item for item in build(raw, want, ping, previous)[1]}

    def test_all_pass_on_a_healthy_pinned_host(self):
        found = self.results(running())
        self.assertEqual({key: (item["ok"], item["reason"]) for key, item in found.items()}, {key: (True, "ok") for key in ("s1-sees-w1", "s1-reaches-w1", "s1-key")})
        self.assertTrue(all(item["last_run"] == NOW and item["last_ok"] == NOW for item in found.values()))

    def test_identity_mismatch_when_a_second_device_takes_the_canonical_name(self):
        raw = running(peers={"k-w1": {"ID": OTHER_ID, "DNSName": "w1.%s." % SUFFIX, "Online": True}})
        found = self.results(raw)
        self.assertEqual((found["s1-sees-w1"]["ok"], found["s1-sees-w1"]["reason"]), (False, "identity_mismatch"))
        self.assertEqual(found["s1-reaches-w1"]["reason"], "ok")

    def test_identity_when_the_real_target_was_pushed_to_a_suffixed_name(self):
        raw = running(peers={"k-w1": {"ID": W1_ID, "DNSName": "w1-1.%s." % SUFFIX, "Online": True}, "k-imp": {"ID": OTHER_ID, "DNSName": "w1.%s." % SUFFIX, "Online": True}})
        self.assertEqual(self.results(raw)["s1-sees-w1"]["reason"], "identity_mismatch")

    def test_identity_when_the_name_resolves_to_nobody(self):
        raw = running(peers={"k-w1": {"ID": W1_ID, "DNSName": "elsewhere.%s." % SUFFIX, "Online": True}})
        self.assertEqual(self.results(raw)["s1-sees-w1"]["reason"], "unreachable")

    def test_identity_without_a_pin_is_skipped_never_ok(self):
        found = self.results(running(), doc(pins={"hosts": {"s1": fp(S1_ID)}, "tailnet": fp(SUFFIX)}))
        self.assertEqual((found["s1-sees-w1"]["ok"], found["s1-sees-w1"]["reason"]), (False, "skipped"))
        self.assertIsNone(found["s1-sees-w1"]["last_ok"])

    def test_identity_against_the_host_itself(self):
        want = doc(checks=[{"id": "self-id", "type": "identity", "source": "s1", "target": "s1", "schedule": "timer", "max_age": 900}])
        self.assertEqual(self.results(running(), want)["self-id"]["reason"], "ok")
        del want["pins"]["hosts"]["s1"]
        self.assertEqual(self.results(running(), want)["self-id"]["reason"], "skipped")

    def test_reachability_reasons(self):
        for answer in ("ok", "unreachable", "timeout", "skipped"):
            found = self.results(running(), ping=lambda name, answer=answer: answer)
            self.assertEqual(found["s1-reaches-w1"]["reason"], answer)
            self.assertEqual(found["s1-reaches-w1"]["ok"], answer == "ok")

    def test_reachability_pings_the_short_name_only(self):
        seen = []
        self.results(running(), ping=lambda name: seen.append(name) or "ok")
        self.assertEqual(seen, ["w1"])

    def test_key_expiry_windows(self):
        for days, reason in ((142, "ok"), (31, "ok"), (30, "key_expiring"), (5, "key_expiring")):
            found = self.results(running(self={"KeyExpiry": iso(NOW + days * DAY)}))
            self.assertEqual(found["s1-key"]["reason"], reason, days)

    def test_key_expiry_without_expiry_is_ok(self):
        want = entry()
        want["key"]["expiry"] = "disabled"
        found = self.results(running(self={"KeyExpiry": None}), doc(desired=want))
        self.assertEqual((found["s1-key"]["ok"], found["s1-key"]["reason"]), (True, "ok"))

    def test_checks_are_skipped_unless_the_node_is_running(self):
        for state, (raw, want) in state_cases().items():
            reasons = {item["reason"] for item in build(raw, want)[1]}
            if state in ("healthy", "drift", "name_conflict"):
                self.assertEqual(reasons, {"ok"}, state)
            else:
                self.assertEqual(reasons, {"skipped"}, state)

    def test_skipped_is_distinct_from_the_failure_reasons(self):
        self.assertNotIn("skipped", ("identity_mismatch", "unreachable", "timeout"))
        raw, want = state_cases()["daemon_down"]
        item = build(raw, want)[1][0]
        self.assertEqual((item["ok"], item["reason"]), (False, "skipped"))

    def test_only_this_hosts_timer_checks_of_supported_types_run(self):
        extra = checks() + [
            {"id": "op-ssh", "type": "ssh", "source": "s1", "target": "w1", "user": "ubuntu", "schedule": "timer", "max_age": 900},
            {"id": "manual-id", "type": "identity", "source": "s1", "target": "w1", "schedule": "manual", "max_age": 900},
        ]
        self.assertEqual(sorted(self.results(running(), doc(checks=extra))), ["s1-key", "s1-reaches-w1", "s1-sees-w1"])

    def test_last_ok_survives_a_failing_and_a_skipped_run(self):
        first = build(running())[2]
        previous = prom.parse_checks(first)
        failing = running(peers={"k-w1": {"ID": OTHER_ID, "DNSName": "w1.%s." % SUFFIX, "Online": True}})
        later = NOW + 300
        obs, results, text = report.build(failing, doc(), later, ping=lambda name: "unreachable", previous=previous)
        found = {item["id"]: item for item in results}
        self.assertEqual(found["s1-sees-w1"]["last_run"], later)
        self.assertEqual(found["s1-sees-w1"]["last_ok"], NOW)
        self.assertEqual(series(text)['tailnet_check_ok{check="s1-sees-w1",target="w1",type="identity"}'], 0)
        self.assertEqual(series(text)['tailnet_check_last_ok_timestamp_seconds{check="s1-sees-w1",target="w1",type="identity"}'], NOW)
        again = prom.parse_checks(text)
        raw, want = state_cases()["daemon_down"]
        _, results, text = report.build(raw, want, later + 300, ping=lambda name: "ok", previous=again)
        found = {item["id"]: item for item in results}
        self.assertEqual((found["s1-sees-w1"]["reason"], found["s1-sees-w1"]["last_ok"]), ("skipped", NOW))

    def test_never_succeeded_means_no_last_ok_series(self):
        text = build(running(), doc(pins={"hosts": {}, "tailnet": ""}))[2]
        self.assertNotIn('tailnet_check_last_ok_timestamp_seconds{check="s1-sees-w1"', text)
        self.assertIn('tailnet_check_last_run_timestamp_seconds{check="s1-sees-w1"', text)

    def test_a_check_removed_from_the_desired_state_leaves_no_series(self):
        previous = prom.parse_checks(build(running())[2])
        text = report.build(running(), doc(checks=checks()[:1]), NOW + 60, ping=lambda name: "ok", previous=previous)[2]
        self.assertIn("s1-sees-w1", text)
        self.assertNotIn("s1-key", text)
        self.assertNotIn("s1-reaches-w1", text)

    def test_max_age_is_exported_per_check(self):
        want = doc()
        want["checks"][0]["max_age"] = 1800
        found = series(build(running(), want)[2])
        self.assertEqual(found['tailnet_check_max_age_seconds{check="s1-sees-w1",target="w1",type="identity"}'], 1800)
        self.assertEqual(found['tailnet_check_max_age_seconds{check="s1-key",target="s1",type="key_expiry"}'], 900)


def panel_state(found, check, now):
    """Reference of the panel's four states, written to match infra/tailnet/MONITORING.md."""
    key = '{check="%s",target="%s",type="%s"}'
    lookup = {}
    for name, value in found.items():
        if name.startswith("tailnet_check_"):
            metric, labels = name.split("{", 1)
            lookup.setdefault(re.search(r'check="([^"]+)"', labels).group(1), {})[metric + ("[%s]" % re.search(r'reason="([^"]+)"', labels).group(1) if metric == "tailnet_check_info" else "")] = value
    item = lookup.get(check)
    if item is None:
        return "untested"
    run = item["tailnet_check_last_run_timestamp_seconds"]
    age = now - run
    limit = item["tailnet_check_max_age_seconds"]
    if age > limit:
        return "stale"
    if any(name == "tailnet_check_info[skipped]" for name in item):
        return "skipped"
    return "verified" if item["tailnet_check_ok"] == 1 else "failed"


class StaleVersusFailed(unittest.TestCase):
    def test_results_carry_the_timestamps_the_panel_needs(self):
        found = series(build(running())[2])
        for check in ("s1-sees-w1", "s1-reaches-w1", "s1-key"):
            names = [name for name in found if 'check="%s"' % check in name]
            kinds = {name.split("{")[0] for name in names}
            self.assertEqual(kinds, {"tailnet_check_ok", "tailnet_check_last_run_timestamp_seconds", "tailnet_check_last_ok_timestamp_seconds", "tailnet_check_info", "tailnet_check_max_age_seconds"})

    def test_a_result_older_than_max_age_is_stale_whatever_it_says(self):
        good = series(build(running())[2])
        failing = series(build(running(peers={"k-w1": {"ID": OTHER_ID, "DNSName": "w1.%s." % SUFFIX, "Online": True}}))[2])
        self.assertEqual(panel_state(good, "s1-sees-w1", NOW + 900), "verified")
        self.assertEqual(panel_state(good, "s1-sees-w1", NOW + 901), "stale")
        self.assertEqual(good['tailnet_check_ok{check="s1-sees-w1",target="w1",type="identity"}'], 1)
        self.assertEqual(panel_state(failing, "s1-sees-w1", NOW + 900), "failed")
        self.assertEqual(panel_state(failing, "s1-sees-w1", NOW + 901), "stale")
        self.assertEqual(failing['tailnet_check_ok{check="s1-sees-w1",target="w1",type="identity"}'], 0)

    def test_skipped_is_neither_verified_nor_failed(self):
        raw, want = state_cases()["stopped"]
        found = series(build(raw, want)[2])
        self.assertEqual(panel_state(found, "s1-sees-w1", NOW), "skipped")

    def test_no_series_is_untested(self):
        self.assertEqual(panel_state(series(build(running())[2]), "operator-ssh-w1", NOW), "untested")


class Privacy(unittest.TestCase):
    def secrets(self):
        return [S1_ID, W1_ID, OTHER_ID, "nSYNTHETICxCNTRL", SUFFIX, "tailnet-owner.example", S1_IP, W1_IP, "192.0.2.12", "2001:db8", KEY, "nodekey", sha(S1_ID), sha(W1_ID), sha(SUFFIX), "laptop"]

    def test_no_identifier_in_any_state_or_check(self):
        for state, (raw, want) in state_cases().items():
            text = build(raw, want)[2]
            for secret in self.secrets():
                self.assertNotIn(secret, text, "%s leaks %s" % (state, secret[:12]))

    def test_no_identifier_when_a_check_fails(self):
        raw = running(peers={"k-w1": {"ID": OTHER_ID, "DNSName": "w1.%s." % SUFFIX, "Online": True}})
        text = build(raw, ping=lambda name: "unreachable")[2]
        for secret in self.secrets():
            self.assertNotIn(secret, text)

    def test_label_values_use_a_closed_alphabet(self):
        safe = re.compile(r'^[A-Za-z0-9:_.,+-]*$')
        for state, (raw, want) in state_cases().items():
            for line in build(raw, want)[2].splitlines():
                for value in re.findall(r'="([^"]*)"', line):
                    self.assertRegex(value, safe, line)

    def test_only_the_short_fingerprint_is_shown(self):
        text = build(running())[2]
        self.assertIn(fp(S1_ID), text)
        self.assertNotIn(sha(S1_ID)[:9], text)

    def test_hostile_values_are_neutralised(self):
        raw = running(status={"Version": 'x"} 1\ntailnet_evil{a="b'})
        raw["version"] = 'x"} 1\ntailnet_evil{a="b'
        text = build(raw)[2]
        self.assertFalse([line for line in text.splitlines() if line.startswith("tailnet_evil")])
        self.assertEqual(len([line for line in text.splitlines() if line.startswith("tailnet_node_info")]), 1)
        self.assertIn('version="x___1_tailnet_evil_a__b"', text)


class Atomic(unittest.TestCase):
    def test_write_is_atomic_and_world_readable(self):
        with tempfile.TemporaryDirectory() as tmp:
            prom.write_atomic(tmp, "tailnet.prom", "a 1\n")
            prom.write_atomic(tmp, "tailnet.prom", "b 2\n")
            self.assertEqual(os.listdir(tmp), ["tailnet.prom"])
            self.assertEqual(pathlib.Path(tmp, "tailnet.prom").read_text(), "b 2\n")
            self.assertEqual(stat.S_IMODE(os.stat(pathlib.Path(tmp, "tailnet.prom")).st_mode), 0o644)

    def test_a_failed_write_leaves_the_old_file_and_no_temp(self):
        with tempfile.TemporaryDirectory() as tmp:
            prom.write_atomic(tmp, "tailnet.prom", "old 1\n")
            with self.assertRaises(OSError):
                prom.write_atomic(tmp, "missing/tailnet.prom", "new 1\n")
            self.assertEqual(os.listdir(tmp), ["tailnet.prom"])
            self.assertEqual(pathlib.Path(tmp, "tailnet.prom").read_text(), "old 1\n")


class Hostile(unittest.TestCase):
    def test_a_symlink_is_never_read_or_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            secret = pathlib.Path(tmp, "secret.txt")
            secret.write_text('tailnet_check_ok{check="a",target="w1",type="ssh"} 1\n')
            link = pathlib.Path(tmp, "tailnet.prom")
            link.symlink_to(secret)
            self.assertEqual(prom.read_text(str(link)), "")
            prom.write_atomic(tmp, "tailnet.prom", "new 1\n")
            self.assertFalse(link.is_symlink())
            self.assertEqual(link.read_text(), "new 1\n")
            self.assertEqual(secret.read_text(), 'tailnet_check_ok{check="a",target="w1",type="ssh"} 1\n')

    def test_a_fifo_or_a_device_is_not_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            fifo = pathlib.Path(tmp, "tailnet.prom")
            os.mkfifo(fifo)
            self.assertEqual(prom.read_text(str(fifo)), "")
        self.assertEqual(prom.read_text("/dev/zero"), "")

    def test_a_huge_file_is_cut_at_the_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            big = pathlib.Path(tmp, "big.prom")
            big.write_text("x" * 5000)
            self.assertEqual(len(prom.read_text(str(big), limit=100)), 100)

    def test_a_missing_file_reads_as_empty(self):
        self.assertEqual(prom.read_text("/nonexistent/tailnet.prom"), "")

    def test_the_temp_file_is_never_world_writable_or_followed_by_path(self):
        source = (FILES / "tailnet_prom.py").read_text()
        self.assertIn("os.fchmod(handle, mode)", source)
        self.assertNotIn("os.chmod(", source)


class Families(unittest.TestCase):
    def test_both_writers_use_identical_help_for_the_shared_families(self):
        timer = prom.render_checks([{"id": "a", "type": "identity", "target": "w1", "ok": True, "reason": "ok", "last_run": 5, "last_ok": 5, "max_age": 900}])
        operator = prom.render_checks([{"id": "b", "type": "ssh", "target": "w1", "ok": True, "reason": "ok", "last_run": 5, "last_ok": 5, "max_age": 900}], source="operator")
        heads = lambda text: [line for line in text.splitlines() if line.startswith("#")]
        self.assertEqual(heads(timer), heads(operator))

    def test_round_trip(self):
        items = [
            {"id": "a", "type": "identity", "target": "w1", "ok": False, "reason": "skipped", "last_run": 7, "last_ok": 3, "max_age": 900},
            {"id": "b", "type": "ssh", "target": "w1", "ok": True, "reason": "ok", "last_run": 9, "last_ok": 9, "max_age": 86400},
        ]
        parsed = prom.parse_checks(prom.render_checks(items, source="operator"))
        self.assertEqual({key: {k: v for k, v in item.items()} for key, item in parsed.items()}, {item["id"]: item for item in items})

    def test_policy_round_trip_and_garbage(self):
        policy = {"revision": "41e7e9d", "access_sha256": ACCESS_SHA, "applied_at": 1_797_770_632}
        text = prom.render_policy(policy)
        self.assertEqual(prom.parse_policy(text), policy)
        self.assertEqual(prom.render_policy(None), "")
        self.assertIsNone(prom.parse_policy(""))
        self.assertIsNone(prom.parse_policy(None))
        self.assertIsNone(prom.parse_policy("garbage\n" * 5))
        self.assertIsNone(prom.parse_policy(text.replace("41e7e9d", "41E7E9D")))
        self.assertIsNone(prom.parse_policy(text.replace(ACCESS_SHA, "a" * 63)))
        self.assertIsNone(prom.parse_policy(text.replace(str(policy["applied_at"]), "0")))
        self.assertIsNone(prom.parse_policy("\n".join(line for line in text.splitlines() if "timestamp" not in line)))

    def test_policy_series_are_distinct_families_with_help_and_type(self):
        text = prom.render_policy({"revision": "41e7e9d", "access_sha256": ACCESS_SHA, "applied_at": 5})
        self.assertEqual(sum(line.startswith("# HELP tailnet_policy_applied_") for line in text.splitlines()), 2)
        self.assertEqual(sum(line.startswith("# TYPE tailnet_policy_applied_") and line.endswith(" gauge") for line in text.splitlines()), 2)

    def test_parse_ignores_garbage(self):
        self.assertEqual(prom.parse_checks("garbage\n" * 5 + 'tailnet_check_ok{check="a"} x\n'), {})

    def test_vocabulary_matches_the_contract_plus_key_expiring(self):
        self.assertEqual(set(prom.REASONS), {"ok", "timeout", "unreachable", "identity_mismatch", "ssh_refused", "root_allowed", "session_lost", "skipped", "key_expiring"})
        self.assertEqual(set(prom.TYPES), {"identity", "reachability", "key_expiry", "ssh", "session"})


FAKE_TAILSCALE = """#!/bin/sh
echo "$*" >> "$FAKE_DIR/calls.log"
case "$1" in
  version) echo "1.106.6"; echo "  go version: go1.26";;
  status) cat "$FAKE_DIR/status.json";;
  debug) cat "$FAKE_DIR/prefs.json";;
  ping) if [ -e "$FAKE_DIR/ping-ok" ]; then echo "pong from w1 (192.0.2.11) via DERP(nyc) in 20ms"; else echo "ping \\"$5\\" timed out"; exit 1; fi;;
  *) echo "unexpected: $*" >&2; exit 64;;
esac
"""
FAKE_SYSTEMCTL = """#!/bin/sh
echo active
"""


class Cli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = pathlib.Path(self.tmp.name)
        self.fake = base / "fake"
        self.bin = base / "bin"
        self.out = base / "textfile"
        for path in (self.fake, self.bin, self.out):
            path.mkdir()
        for name, body in (("tailscale", FAKE_TAILSCALE), ("systemctl", FAKE_SYSTEMCTL)):
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        (self.bin / "cat").symlink_to(shutil.which("cat"))
        raw = running()
        (self.fake / "status.json").write_text(json.dumps(raw["status"]))
        (self.fake / "prefs.json").write_text(json.dumps(raw["prefs"]))
        (self.fake / "ping-ok").write_text("")
        self.desired = base / "desired.json"
        self.desired.write_text(json.dumps(doc()))

    def run_report(self, *extra):
        env = {"PATH": str(self.bin), "FAKE_DIR": str(self.fake)}
        return subprocess.run([sys.executable, "-I", str(FILES / "tailnet_report.py"), "--desired", str(self.desired), "--textfile-dir", str(self.out), *extra], env=env, capture_output=True, text=True)

    def test_real_script_writes_a_complete_textfile(self):
        done = self.run_report()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(os.listdir(self.out), ["tailnet.prom"])
        path = self.out / "tailnet.prom"
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o644)
        text = path.read_text()
        self.assertIn('tailnet_observed_state{state="healthy"} 1', text)
        self.assertIn('tailnet_check_ok{check="s1-reaches-w1",target="w1",type="reachability"} 1', text)
        self.assertTrue(text.endswith("\n"))
        observed = series(text)["tailnet_observed_timestamp_seconds"]
        self.assertLess(abs(observed - __import__("time").time()), 30)

    def test_only_read_only_tailscale_subcommands_are_used(self):
        self.run_report()
        calls = (self.fake / "calls.log").read_text().splitlines()
        self.assertTrue(calls)
        allowed = {"version", "status --json", "debug prefs", "ping --c 1 --timeout=5s w1"}
        self.assertEqual(set(calls) - allowed, set(), calls)
        for forbidden in ("up", "down", "set", "login", "logout", "lock", "serve", "funnel", "file"):
            self.assertFalse([call for call in calls if call.split()[0] == forbidden])

    def test_second_run_keeps_last_ok_when_a_check_starts_failing(self):
        self.run_report()
        first = series((self.out / "tailnet.prom").read_text())
        (self.fake / "ping-ok").unlink()
        done = self.run_report()
        self.assertEqual(done.returncode, 0, done.stderr)
        second = series((self.out / "tailnet.prom").read_text())
        name = '{check="s1-reaches-w1",target="w1",type="reachability"}'
        self.assertEqual(second["tailnet_check_ok" + name], 0)
        self.assertEqual(second["tailnet_check_last_ok_timestamp_seconds" + name], first["tailnet_check_last_ok_timestamp_seconds" + name])
        self.assertIn('tailnet_check_info{check="s1-reaches-w1",target="w1",type="reachability",reason="unreachable"} 1', (self.out / "tailnet.prom").read_text())

    def test_missing_binary_is_not_installed_and_checks_skip(self):
        for name in ("tailscale",):
            (self.bin / name).unlink()
        done = self.run_report()
        self.assertEqual(done.returncode, 0, done.stderr)
        text = (self.out / "tailnet.prom").read_text()
        self.assertIn('tailnet_observed_state{state="not_installed"} 1', text)
        self.assertIn('reason="skipped"', text)

    def test_stdout_mode_writes_nothing(self):
        done = self.run_report("--stdout")
        self.assertEqual(done.returncode, 0)
        self.assertIn("tailnet_observed_timestamp_seconds", done.stdout)
        self.assertEqual(os.listdir(self.out), [])

    def test_missing_output_directory_fails_loudly(self):
        self.out.rmdir()
        done = self.run_report()
        self.assertNotEqual(done.returncode, 0)


ALLOW = "operator-ssh-w1 ssh w1 86400\noperator-session-w1 session w1 86400\noperator-sees-w1 identity w1 86400\n"


def record_body(**over):
    body = {"schema": 1, "kind": "check", "check": "operator-ssh-w1", "type": "ssh", "target": "w1", "ok": True, "reason": "ok", "ran_at": NOW}
    body.update(over)
    return json.dumps(body).encode()


ACCESS_SHA = "0123456789abcdef" * 4
POLICY_INFO = 'tailnet_policy_applied_info{revision="41e7e9d",access_sha256="' + ACCESS_SHA + '"} 1'


def policy_body(**over):
    body = {"schema": 1, "kind": "policy_applied", "revision": "41e7e9d", "applied_at": NOW, "access_sha256": ACCESS_SHA}
    body.update(over)
    return json.dumps(body).encode()


class Record(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = pathlib.Path(self.tmp.name)
        self.allow = self.dir / "check-ids"
        self.allow.write_text(ALLOW)
        self.out = self.dir / "textfile"
        self.out.mkdir()
        (self.out / "tailnet.prom").write_text("tailnet_observed_timestamp_seconds 1\n")
        (self.out / "other.prom").write_text("other 1\n")
        self.recorded = self.out / "tailnet_recorded.prom"

    def snapshot(self):
        return {path.name: path.read_bytes() for path in self.out.iterdir()}

    def record(self, raw, now=NOW):
        return recorder.record(raw, str(self.allow), str(self.out), now=now)

    def reject(self, raw, now=NOW, why=None):
        before = self.snapshot()
        with self.assertRaises(recorder.Rejected) as caught:
            self.record(raw, now)
        self.assertEqual(self.snapshot(), before, "a rejected record changed the textfile directory")
        if why:
            self.assertIn(why, str(caught.exception))

    def test_a_valid_record_is_written_with_source_operator(self):
        self.record(record_body())
        text = self.recorded.read_text()
        name = '{check="operator-ssh-w1",target="w1",type="ssh",source="operator"}'
        self.assertEqual(series(text)["tailnet_check_ok" + name], 1)
        self.assertEqual(series(text)["tailnet_check_last_run_timestamp_seconds" + name], NOW)
        self.assertEqual(series(text)["tailnet_check_last_ok_timestamp_seconds" + name], NOW)
        self.assertEqual(series(text)["tailnet_check_max_age_seconds" + name], 86400)
        self.assertIn('tailnet_check_info{check="operator-ssh-w1",target="w1",type="ssh",reason="ok",source="operator"} 1', text)

    def test_only_the_recorded_file_changes_and_no_temp_is_left(self):
        before = self.snapshot()
        self.record(record_body())
        after = self.snapshot()
        self.assertEqual({name for name in after if after.get(name) != before.get(name)}, {"tailnet_recorded.prom"})
        self.assertEqual(sorted(after), ["other.prom", "tailnet.prom", "tailnet_recorded.prom"])
        self.assertEqual(stat.S_IMODE(os.stat(self.recorded).st_mode), 0o644)

    def test_results_merge_and_last_ok_survives_a_failure(self):
        self.record(record_body(ran_at=NOW))
        self.record(record_body(check="operator-session-w1", type="session", ran_at=NOW + 10))
        self.record(record_body(ok=False, reason="root_allowed", ran_at=NOW + 20))
        found = series(self.recorded.read_text())
        base = '{check="operator-ssh-w1",target="w1",type="ssh",source="operator"}'
        self.assertEqual(found["tailnet_check_ok" + base], 0)
        self.assertEqual(found["tailnet_check_last_run_timestamp_seconds" + base], NOW + 20)
        self.assertEqual(found["tailnet_check_last_ok_timestamp_seconds" + base], NOW)
        self.assertIn('{check="operator-session-w1",target="w1",type="session",source="operator"}', self.recorded.read_text())

    def test_a_failure_never_recorded_as_ok_has_no_last_ok(self):
        self.record(record_body(ok=False, reason="ssh_refused"))
        self.assertNotIn("tailnet_check_last_ok_timestamp_seconds{", self.recorded.read_text())

    def test_every_vocabulary_reason_is_accepted_with_the_right_ok(self):
        for reason in prom.REASONS:
            self.record(record_body(ok=reason == "ok", reason=reason))
            self.assertIn('reason="%s"' % reason, self.recorded.read_text())

    def test_ids_removed_from_the_allowlist_are_pruned_on_the_next_record(self):
        self.record(record_body(check="operator-session-w1", type="session"))
        self.allow.write_text("operator-ssh-w1 ssh w1 86400\n")
        self.record(record_body())
        self.assertNotIn("operator-session-w1", self.recorded.read_text())

    def test_ran_at_edges(self):
        self.record(record_body(ran_at=NOW + 300))
        self.reject(record_body(ran_at=NOW + 301), why="future")
        self.reject(record_body(ran_at=NOW), why="older")

    def test_every_rejection(self):
        big = json.dumps({"schema": 1, "pad": "x" * 3000}).encode()
        cases = {
            "empty": b"",
            "not json": b"not json",
            "array": b"[1]",
            "scalar": b"1",
            "null": b"null",
            "oversize": big,
            "exactly over 2048": record_body() + b" " * 2048,
            "invalid utf8": b"\xff\xfe{}",
            "nan": b'{"schema": NaN}',
            "deep nesting": b"[" * 2000,
            "trailing garbage": record_body() + b"x",
            "two objects": record_body() + record_body(),
            "duplicate key": record_body()[:-1] + b', "ok": false}',
            "extra field": json.dumps(dict(json.loads(record_body()), extra=1)).encode(),
            "missing field": json.dumps({k: v for k, v in json.loads(record_body()).items() if k != "ran_at"}).encode(),
            "schema 2": record_body(schema=2),
            "schema string": record_body(schema="1"),
            "schema bool": record_body(schema=True),
            "schema float": record_body(schema=1.0),
            "kind other": record_body(kind="policy_applied"),
            "unknown id": record_body(check="not-allowlisted"),
            "id with newline": record_body(check="operator-ssh-w1\n"),
            "id with injection": record_body(check='operator-ssh-w1"} 1\nevil{a="b'),
            "id not string": record_body(check=["operator-ssh-w1"]),
            "type mismatch": record_body(type="session"),
            "type unknown": record_body(type="shell"),
            "target mismatch": record_body(target="s1"),
            "target not managed": record_body(target="elsewhere"),
            "target injection": record_body(target='w1"} 1'),
            "reason unknown": record_body(ok=False, reason="because"),
            "reason injection": record_body(ok=False, reason='ok"} 1\n'),
            "reason not string": record_body(ok=False, reason=3),
            "ok true with failure reason": record_body(ok=True, reason="ssh_refused"),
            "ok false with ok reason": record_body(ok=False, reason="ok"),
            "ok as int": record_body(ok=1),
            "ok as string": record_body(ok="true"),
            "ok null": record_body(ok=None),
            "ran_at float": record_body(ran_at=1.5e9),
            "ran_at string": record_body(ran_at="1800000000"),
            "ran_at bool": record_body(ran_at=True),
            "ran_at zero": record_body(ran_at=0),
            "ran_at negative": record_body(ran_at=-5),
            "ran_at huge": record_body(ran_at=10**30),
        }
        for label, raw in cases.items():
            with self.subTest(label):
                self.reject(raw)

    def test_a_policy_record_is_written_as_two_series_with_no_source(self):
        self.record(policy_body())
        text = self.recorded.read_text()
        self.assertIn(POLICY_INFO, text.splitlines())
        self.assertIn("tailnet_policy_applied_timestamp_seconds %d" % NOW, text.splitlines())
        self.assertEqual(len([line for line in text.splitlines() if not line.startswith("#")]), 2)
        self.assertNotIn("tailnet_check_", text)
        self.assertNotIn("source=", text)

    def test_a_policy_record_changes_only_the_recorded_file(self):
        before = self.snapshot()
        self.record(policy_body())
        after = self.snapshot()
        self.assertEqual({name for name in after if after.get(name) != before.get(name)}, {"tailnet_recorded.prom"})
        self.assertEqual(sorted(after), ["other.prom", "tailnet.prom", "tailnet_recorded.prom"])
        self.assertEqual(stat.S_IMODE(os.stat(self.recorded).st_mode), 0o644)

    def test_a_policy_record_needs_no_allowlist_entry_and_grants_no_check(self):
        self.allow.write_text("")
        self.record(policy_body())
        self.reject(record_body(ran_at=NOW + 1), why="unknown check id")
        self.assertIn(POLICY_INFO, self.recorded.read_text().splitlines())

    def test_each_kind_keeps_what_the_other_recorded(self):
        self.record(record_body(ran_at=NOW))
        checks_only = self.recorded.read_text()
        self.record(policy_body(applied_at=NOW + 5))
        both = self.recorded.read_text()
        self.assertTrue(both.startswith(checks_only))
        self.assertIn(POLICY_INFO, both.splitlines())
        self.record(record_body(check="operator-session-w1", type="session", ran_at=NOW + 10))
        after = self.recorded.read_text()
        self.assertIn(POLICY_INFO, after.splitlines())
        self.assertIn("tailnet_policy_applied_timestamp_seconds %d" % (NOW + 5), after.splitlines())
        self.assertEqual(set(prom.parse_checks(after)), {"operator-ssh-w1", "operator-session-w1"})
        self.assertEqual(prom.parse_policy(after)["applied_at"], NOW + 5)

    def test_a_policy_record_leaves_every_check_series_byte_for_byte(self):
        self.record(record_body(ran_at=NOW))
        self.record(record_body(check="operator-session-w1", type="session", ran_at=NOW + 1))
        checks = self.recorded.read_text()
        self.allow.write_text("")
        self.record(policy_body())
        self.assertEqual(self.recorded.read_text(), checks + prom.render_policy(prom.parse_policy(self.recorded.read_text())))

    def test_a_newer_apply_replaces_the_older_one_and_leaves_one_pair(self):
        self.record(policy_body())
        self.record(policy_body(revision="abcdef0123", applied_at=NOW + 60, access_sha256="f" * 64))
        text = self.recorded.read_text()
        self.assertEqual(len([line for line in text.splitlines() if line.startswith("tailnet_policy_applied_info{")]), 1)
        self.assertEqual(prom.parse_policy(text), {"revision": "abcdef0123", "access_sha256": "f" * 64, "applied_at": NOW + 60})

    def test_a_policy_record_cannot_be_replayed_backwards_or_contradicted(self):
        self.record(policy_body(applied_at=NOW))
        written = self.recorded.read_bytes()
        self.reject(policy_body(applied_at=NOW - 1, revision="1111111"), why="older")
        self.reject(policy_body(applied_at=NOW, revision="1111111"), why="same time")
        self.reject(policy_body(applied_at=NOW, access_sha256="9" * 64), why="same time")
        self.record(policy_body(applied_at=NOW))
        self.assertEqual(self.recorded.read_bytes(), written, "recording the same apply twice changed the file")

    def test_a_rollback_is_recorded_when_it_is_newer(self):
        self.record(policy_body(revision="2222222", applied_at=NOW))
        self.record(policy_body(revision="1111111", applied_at=NOW + 1))
        self.assertEqual(prom.parse_policy(self.recorded.read_text())["revision"], "1111111")

    def test_applied_at_edges(self):
        self.record(policy_body(applied_at=NOW + 300))
        self.reject(policy_body(applied_at=NOW + 301), why="future")
        self.reject(policy_body(applied_at=NOW + 299), why="older")

    def test_every_policy_rejection(self):
        good = json.loads(policy_body())
        cases = {
            "extra field": dict(good, extra=1),
            "missing applied_at": {k: v for k, v in good.items() if k != "applied_at"},
            "missing access_sha256": {k: v for k, v in good.items() if k != "access_sha256"},
            "check fields on a policy kind": json.loads(record_body(kind="policy_applied")),
            "policy fields on a check kind": dict(good, kind="check"),
            "schema 2": dict(good, schema=2),
            "schema string": dict(good, schema="1"),
            "schema bool": dict(good, schema=True),
            "schema float": dict(good, schema=1.0),
            "revision empty": dict(good, revision=""),
            "revision six hex": dict(good, revision="41e7e9"),
            "revision forty-one hex": dict(good, revision="a" * 41),
            "revision uppercase": dict(good, revision="41E7E9D"),
            "revision not hex": dict(good, revision="41e7e9g"),
            "revision with newline": dict(good, revision="41e7e9d\n"),
            "revision with space": dict(good, revision="41e7e9d "),
            "revision injection": dict(good, revision='41e7e9d"} 1\nevil{a="b'),
            "revision not string": dict(good, revision=4172019),
            "revision list": dict(good, revision=["41e7e9d"]),
            "sha 63 hex": dict(good, access_sha256="a" * 63),
            "sha 65 hex": dict(good, access_sha256="a" * 65),
            "sha uppercase": dict(good, access_sha256="A" * 64),
            "sha not hex": dict(good, access_sha256="g" * 64),
            "sha with newline": dict(good, access_sha256="a" * 64 + "\n"),
            "sha injection": dict(good, access_sha256="a" * 40 + '"} 1\nevil{a="b'),
            "sha not string": dict(good, access_sha256=1),
            "applied_at float": dict(good, applied_at=1.5e9),
            "applied_at string": dict(good, applied_at="1800000000"),
            "applied_at bool": dict(good, applied_at=True),
            "applied_at null": dict(good, applied_at=None),
            "applied_at zero": dict(good, applied_at=0),
            "applied_at negative": dict(good, applied_at=-5),
            "applied_at huge": dict(good, applied_at=10**30),
        }
        for label, doc in cases.items():
            with self.subTest(label):
                self.reject(json.dumps(doc).encode())
        for label, raw in {
            "duplicate key": policy_body()[:-1] + b', "revision": "1111111"}',
            "trailing garbage": policy_body() + b"x",
            "two objects": policy_body() + policy_body(),
            "oversize": policy_body() + b" " * 2048,
            "kind with a space": policy_body().replace(b"policy_applied", b"policy_applied "),
            "kind uppercase": policy_body().replace(b"policy_applied", b"Policy_applied"),
            "kind unknown": policy_body().replace(b"policy_applied", b"policy"),
        }.items():
            with self.subTest(label):
                self.reject(raw)

    def test_a_corrupt_or_symlinked_previous_file_does_not_block_a_policy_record(self):
        self.recorded.write_text('tailnet_policy_applied_info{revision="zz"} 1\ntailnet_policy_applied_timestamp_seconds 99999999999\n\x00\xff')
        self.record(policy_body())
        self.assertEqual(prom.parse_policy(self.recorded.read_text())["applied_at"], NOW)
        bait = self.dir / "bait.txt"
        bait.write_text(POLICY_INFO + "\ntailnet_policy_applied_timestamp_seconds %d\n" % (NOW + 1000))
        self.recorded.unlink()
        self.recorded.symlink_to(bait)
        self.record(policy_body())
        self.assertFalse(self.recorded.is_symlink())
        self.assertEqual(prom.parse_policy(self.recorded.read_text())["applied_at"], NOW)

    def test_a_rejection_never_creates_the_recorded_file(self):
        self.reject(b"nope")
        self.assertFalse(self.recorded.exists())

    def test_a_symlinked_recorded_file_is_replaced_not_followed_or_read(self):
        bait = self.dir / "bait.txt"
        bait.write_text('tailnet_check_ok{check="operator-session-w1",target="w1",type="session"} 1\n')
        self.recorded.symlink_to(bait)
        self.record(record_body())
        self.assertFalse(self.recorded.is_symlink())
        self.assertNotIn("operator-session-w1", self.recorded.read_text())
        self.assertEqual(bait.read_text(), 'tailnet_check_ok{check="operator-session-w1",target="w1",type="session"} 1\n')

    def test_corrupt_previous_file_does_not_block_recording(self):
        self.recorded.write_text("garbage\n\x00\xff")
        self.record(record_body())
        self.assertIn('check="operator-ssh-w1"', self.recorded.read_text())

    def test_allowlist_lines_that_are_malformed_grant_nothing(self):
        self.allow.write_text("operator-ssh-w1 ssh w1\nBAD ssh w1 5\noperator-ssh-w1 shell w1 5\noperator-ssh-w1 ssh W1! 5\n")
        self.reject(record_body(), why="unknown check id")

    def test_main_takes_no_arguments_and_reads_stdin_only(self):
        import io

        class Stdin:
            def __init__(self, data):
                self.buffer = io.BytesIO(data)

            def read(self, n):
                return self.buffer.read(n)

        for argv in (["tailnet-check-record", "x"], ["tailnet-check-record", "--help"], ["tailnet-check-record", ""]):
            self.assertEqual(recorder.main(argv, Stdin(record_body()).buffer), 2)
        self.assertFalse(self.recorded.exists())
        self.assertEqual(recorder.main(["tailnet-check-record"], io.BytesIO(b"x" * 5000)), 2)

    def test_the_script_runs_only_with_isolated_python(self):
        first = (FILES / "tailnet-check-record.py").read_text().splitlines()[0]
        self.assertEqual(first, "#!/usr/bin/python3 -I")

    def test_cli_exit_codes_without_the_installed_paths(self):
        done = subprocess.run([sys.executable, "-I", str(FILES / "tailnet-check-record.py"), "extra"], input=record_body(), capture_output=True)
        self.assertEqual(done.returncode, 2)
        done = subprocess.run([sys.executable, "-I", str(FILES / "tailnet-check-record.py")], input=b"x" * 3000, capture_output=True)
        self.assertEqual(done.returncode, 2)
        self.assertNotIn(b"xxxx", done.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=1)
