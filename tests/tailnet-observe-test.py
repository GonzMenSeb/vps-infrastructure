#!/usr/bin/env python3
"""Offline tests for roles/tailscale/files/tailnet_observe.py: every lifecycle state, the pins, drift and its plan."""
import copy
import hashlib
import importlib.util
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("tailnet_observe", ROOT / "roles/tailscale/files/tailnet_observe.py")
observe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observe)

NOW = 1_800_000_000
NODE_ID = "nSYNTHETIC123CNTRL"
SUFFIX = "tail-synthetic.example"
DAY = 86400


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def iso(epoch):
    import datetime

    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def desired():
    return {
        "name": "s1",
        "tags": ["tag:server"],
        "prefs": {"ssh": {"mode": "tailscale"}, "accept_dns": True, "accept_routes": False, "advertise_routes": [], "advertise_exit_node": False, "exit_node": "", "shields_up": False},
        "key": {"expiry": "enabled", "warn_days": 30, "critical_days": 7},
    }


def running(**over):
    self_node = {
        "ID": NODE_ID,
        "HostName": "s1",
        "DNSName": "s1.%s." % SUFFIX,
        "Tags": ["tag:server"],
        "KeyExpiry": iso(NOW + 142 * DAY),
        "Online": True,
    }
    self_node.update(over.pop("self", {}))
    status = {
        "BackendState": "Running",
        "HaveNodeKey": True,
        "Version": "1.106.6-tabc",
        "Health": [],
        "CurrentTailnet": {"MagicDNSSuffix": SUFFIX, "MagicDNSEnabled": True},
        "Self": self_node,
        "Peer": {"k1": {"Online": True}, "k2": {"Online": False}},
    }
    status.update(over.pop("status", {}))
    prefs = {"RunSSH": True, "CorpDNS": True, "RouteAll": False, "ShieldsUp": False, "AdvertiseRoutes": None, "ExitNodeID": "", "ExitNodeIP": "", "Hostname": "s1", "LoggedOut": False}
    prefs.update(over.pop("prefs", {}))
    return {"binary": True, "version": "1.106.6", "status": status, "status_error": None, "prefs": prefs, "unit_active": True}


def classify(raw, want=None, pins=None, **kw):
    return observe.classify(raw, want if want is not None else desired(), pins or {}, NOW, **kw)


class States(unittest.TestCase):
    def test_healthy_unpinned(self):
        obs = classify(running())
        self.assertEqual((obs["state"], obs["next_action"]), ("healthy", "none"))
        self.assertIn("identity_unpinned", obs["warnings"])
        self.assertEqual(obs["peers"], {"visible": 2, "online": 1})
        self.assertEqual(obs["key"]["state"], "ok")
        self.assertEqual(obs["plan"], [])

    def test_healthy_pinned(self):
        pins = {"node_id_sha256": sha(NODE_ID), "tailnet_sha256": sha(SUFFIX)}
        obs = classify(running(), pins=pins)
        self.assertEqual(obs["state"], "healthy")
        self.assertTrue(obs["identity"]["match"])
        self.assertTrue(obs["identity"]["tailnet_match"])
        self.assertNotIn("identity_unpinned", obs["warnings"])

    def test_identity_mismatch_node(self):
        obs = classify(running(), pins={"node_id_sha256": sha("another")})
        self.assertEqual((obs["state"], obs["reason"], obs["next_action"]), ("identity_mismatch", "node_id", "investigate_identity"))
        self.assertEqual(obs["plan"], [])

    def test_identity_mismatch_tailnet(self):
        obs = classify(running(), pins={"tailnet_sha256": sha("other.example")})
        self.assertEqual((obs["state"], obs["reason"]), ("identity_mismatch", "tailnet"))

    def test_identity_mismatch_beats_expired_key(self):
        raw = running(status={"BackendState": "NeedsLogin"}, self={"Expired": True})
        obs = classify(raw, pins={"node_id_sha256": sha("another")})
        self.assertEqual(obs["state"], "identity_mismatch")

    def test_not_installed(self):
        obs = classify({"binary": False, "status": None, "prefs": None})
        self.assertEqual((obs["state"], obs["next_action"]), ("not_installed", "install_package"))

    def test_daemon_down_and_unresponsive(self):
        raw = {"binary": True, "version": None, "status": None, "status_error": "exit_1", "prefs": None, "unit_active": False}
        self.assertEqual(classify(raw)["state"], "daemon_down")
        raw["unit_active"] = None
        self.assertEqual(classify(raw)["state"], "daemon_down")
        raw["unit_active"] = True
        obs = classify(raw)
        self.assertEqual((obs["state"], obs["reason"]), ("transient_outage", "daemon_unresponsive"))

    def test_new_host_has_no_node_key(self):
        for logged_out in (True, False):
            raw = running(status={"BackendState": "NeedsLogin", "HaveNodeKey": False, "Self": {"ID": "", "DNSName": "", "HostName": "s1"}, "CurrentTailnet": None}, prefs={"LoggedOut": logged_out})
            obs = classify(raw)
            self.assertEqual((obs["state"], obs["reason"], obs["next_action"]), ("new_host", "no_node_key", "enroll_new_host"))

    def test_key_expired(self):
        raw = running(status={"BackendState": "NeedsLogin"}, self={"Expired": True, "KeyExpiry": iso(NOW - 60)})
        obs = classify(raw, pins={"node_id_sha256": sha(NODE_ID)})
        self.assertEqual((obs["state"], obs["reason"], obs["next_action"]), ("key_expired", "expired", "reauthenticate_expired_key"))
        self.assertEqual(obs["plan"], [])

    def test_pending_approval(self):
        obs = classify(running(status={"BackendState": "NeedsMachineAuth"}))
        self.assertEqual((obs["state"], obs["next_action"]), ("pending_approval", "approve_device"))

    def test_stopped(self):
        obs = classify(running(status={"BackendState": "Stopped"}))
        self.assertEqual((obs["state"], obs["next_action"]), ("stopped", "start_tailscale"))

    def test_transient_outage(self):
        for state in ("Starting", "NoState", ""):
            obs = classify(running(status={"BackendState": state}))
            self.assertEqual(obs["state"], "transient_outage", state)
        obs = classify(running(self={"Online": False}))
        self.assertEqual((obs["state"], obs["reason"], obs["next_action"]), ("transient_outage", "control_unreachable", "wait_retry"))

    def test_name_conflict_suffixed(self):
        obs = classify(running(self={"DNSName": "s1-1.%s." % SUFFIX}))
        self.assertEqual((obs["state"], obs["reason"], obs["next_action"]), ("name_conflict", "suffixed_name", "resolve_name_conflict"))
        self.assertEqual(obs["plan"], [])

    def test_name_conflict_renamed_by_control(self):
        obs = classify(running(self={"DNSName": "other.%s." % SUFFIX}))
        self.assertEqual((obs["state"], obs["reason"]), ("name_conflict", "renamed_by_control"))

    def test_hostname_drift_when_pref_differs(self):
        obs = classify(running(self={"DNSName": "web.%s." % SUFFIX, "HostName": "web"}, prefs={"Hostname": "web"}))
        self.assertEqual(obs["state"], "drift")
        self.assertEqual(obs["plan"][0]["flag"], "--hostname=s1")
        self.assertTrue(obs["plan"][0]["lockout_prone"])


class Drift(unittest.TestCase):
    def test_ssh_drift_plan_and_rollback_flag(self):
        want = desired()
        want["prefs"]["ssh"]["mode"] = "openssh"
        obs = classify(running(), want)
        self.assertEqual(obs["state"], "drift")
        self.assertEqual(obs["plan"], [{"setting": "ssh_mode", "flag": "--ssh=false", "previous": "--ssh=true", "lockout_prone": True}])

    def test_unowned_pref_is_never_drift(self):
        want = desired()
        del want["prefs"]["accept_routes"]
        obs = classify(running(prefs={"RouteAll": True}), want)
        self.assertEqual(obs["state"], "healthy")
        self.assertFalse(obs["settings"]["accept_routes"]["owned"])
        self.assertTrue(obs["settings"]["accept_routes"]["observed"])

    def test_tags_drift_has_no_plan(self):
        obs = classify(running(self={"Tags": ["tag:other"]}))
        self.assertEqual((obs["state"], obs["plan"]), ("drift", []))
        self.assertFalse(obs["settings"]["tags"]["convergible"])

    def test_key_expiry_policy_drift(self):
        want = desired()
        want["key"]["expiry"] = "disabled"
        obs = classify(running(), want)
        self.assertEqual((obs["state"], obs["reason"], obs["plan"]), ("drift", "key_expiry", []))

    def test_routes_and_exit_node(self):
        want = desired()
        want["prefs"]["advertise_routes"] = ["192.0.2.0/24"]
        want["prefs"]["advertise_exit_node"] = False
        obs = classify(running(prefs={"AdvertiseRoutes": ["0.0.0.0/0", "::/0", "192.0.2.0/24"]}), want)
        self.assertEqual(obs["settings"]["advertise_routes"]["ok"], True)
        self.assertEqual(obs["settings"]["advertise_exit_node"]["observed"], True)
        self.assertEqual([p["setting"] for p in obs["plan"]], ["advertise_exit_node"])

    def test_exit_node_use_is_opaque(self):
        obs = classify(running(prefs={"ExitNodeID": "nEXIT"}))
        self.assertEqual(obs["settings"]["exit_node"]["observed"], "set")
        self.assertNotIn("nEXIT", json.dumps(obs))
        self.assertEqual(obs["plan"][0]["flag"], "--exit-node=")

    def test_missing_pref_is_unknown_not_drift(self):
        raw = running()
        raw["prefs"] = None
        obs = classify(raw)
        self.assertEqual(obs["state"], "healthy")
        self.assertIsNone(obs["settings"]["ssh_mode"]["ok"])


class Key(unittest.TestCase):
    def test_thresholds(self):
        for days, state in ((142, "ok"), (30, "warn"), (8, "warn"), (7, "critical"), (1, "critical")):
            obs = classify(running(self={"KeyExpiry": iso(NOW + days * DAY)}))
            self.assertEqual(obs["key"]["state"], state, days)
        obs = classify(running(self={"KeyExpiry": iso(NOW - 5)}))
        self.assertEqual(obs["key"]["state"], "expired")
        self.assertIn("key_expired", obs["warnings"])

    def test_expiry_disabled(self):
        want = desired()
        want["key"]["expiry"] = "disabled"
        obs = classify(running(self={"KeyExpiry": None}), want)
        self.assertEqual((obs["state"], obs["key"]["state"]), ("healthy", "none"))
        self.assertIsNone(obs["key"]["expires_in_seconds"])

    def test_fractional_expiry(self):
        obs = classify(running(self={"KeyExpiry": "2027-06-01T10:00:00.123456789Z"}))
        self.assertIsNotNone(obs["key"]["expires_in_seconds"])


class Privacy(unittest.TestCase):
    def test_output_never_carries_identifiers(self):
        pins = {"node_id_sha256": sha(NODE_ID), "tailnet_sha256": sha(SUFFIX)}
        blob = json.dumps(classify(running(), pins=pins))
        for secret in (NODE_ID, SUFFIX, sha(NODE_ID), sha(SUFFIX), "nodekey"):
            self.assertNotIn(secret, blob)
        self.assertIn(sha(NODE_ID)[:8], blob)

    def test_expose_pin_prints_hashes_only(self):
        obs = classify(running(), expose_pin=True)
        self.assertEqual(obs["identity"]["node_id_sha256"], sha(NODE_ID))
        self.assertNotIn(NODE_ID, json.dumps(obs))

    def test_inputs_not_mutated(self):
        raw, want = running(), desired()
        before = copy.deepcopy((raw, want))
        classify(raw, want)
        self.assertEqual((raw, want), before)


class Cli(unittest.TestCase):
    def test_every_state_has_a_next_action(self):
        self.assertEqual(set(observe.STATES), set(observe.NEXT_ACTION))
        self.assertEqual(len(observe.STATES), 12)


if __name__ == "__main__":
    unittest.main(verbosity=1)
