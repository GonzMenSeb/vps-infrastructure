#!/usr/bin/env python3
"""Negative and positive cases for tests/tailnet-desired-check.py."""
import copy
import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("desired_check", ROOT / "tests/tailnet-desired-check.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

INVENTORY = {"s1", "w1", "jenkins"}


def good():
    return {
        "schema_version": 1,
        "tailnet": {"magic_dns": True},
        "hosts": {
            "s1": {
                "kind": "managed",
                "role": "production",
                "name": "s1",
                "tags": ["tag:server"],
                "apply": "observe",
                "prefs": {"ssh": {"mode": "tailscale"}, "accept_dns": True, "accept_routes": False, "advertise_routes": [], "advertise_exit_node": False, "exit_node": "", "shields_up": False},
                "key": {"expiry": "enabled", "warn_days": 30, "critical_days": 7},
            }
        },
        "checks": [{"id": "s1-sees-w1", "type": "identity", "source": "s1", "target": "s1", "schedule": "timer", "max_age": 900}],
    }


def problems(doc, inventory=INVENTORY):
    check.problems.clear()
    check.check_hosts(doc, inventory)
    return list(check.problems)


class Desired(unittest.TestCase):
    def test_good_document_passes(self):
        self.assertEqual(problems(good()), [])

    def test_the_committed_file_passes(self):
        check.problems.clear()
        doc = check.load(check.HOSTS)
        check.check_hosts(doc, {"s1", "w1", "jenkins"})
        self.assertEqual(check.problems, [])

    def mutate(self, change):
        doc = copy.deepcopy(good())
        change(doc)
        return problems(doc)

    def test_rejections(self):
        cases = {
            "unknown host": lambda d: d["hosts"].update({"x9": d["hosts"]["s1"]}),
            "external kind": lambda d: d["hosts"]["s1"].update({"kind": "external"}),
            "bad role": lambda d: d["hosts"]["s1"].update({"role": "admin"}),
            "bad name": lambda d: d["hosts"]["s1"].update({"name": "S1.example"}),
            "no tags": lambda d: d["hosts"]["s1"].update({"tags": []}),
            "tag without prefix": lambda d: d["hosts"]["s1"].update({"tags": ["server"]}),
            "bad apply": lambda d: d["hosts"]["s1"].update({"apply": "always"}),
            "bad ssh mode": lambda d: d["hosts"]["s1"]["prefs"]["ssh"].update({"mode": "both"}),
            "unknown pref": lambda d: d["hosts"]["s1"]["prefs"].update({"operator": "x"}),
            "non boolean pref": lambda d: d["hosts"]["s1"]["prefs"].update({"shields_up": "no"}),
            "bad route": lambda d: d["hosts"]["s1"]["prefs"].update({"advertise_routes": ["somewhere"]}),
            "exit node use": lambda d: d["hosts"]["s1"]["prefs"].update({"exit_node": "x"}),
            "bad key policy": lambda d: d["hosts"]["s1"]["key"].update({"expiry": "never"}),
            "warn below critical": lambda d: d["hosts"]["s1"]["key"].update({"warn_days": 3}),
            "unknown host key": lambda d: d["hosts"]["s1"].update({"password": "x"}),
            "duplicate check": lambda d: d["checks"].append(copy.deepcopy(d["checks"][0])),
            "check to nowhere": lambda d: d["checks"][0].update({"target": "ghost"}),
            "check type": lambda d: d["checks"][0].update({"type": "exec"}),
            "operator timer": lambda d: d["checks"][0].update({"source": "operator"}),
            "ssh check without user": lambda d: d["checks"][0].update({"type": "ssh"}),
            "short max age": lambda d: d["checks"][0].update({"max_age": 5}),
            "extra top key": lambda d: d.update({"secrets": {}}),
        }
        for label, change in cases.items():
            with self.subTest(label):
                self.assertNotEqual(self.mutate(change), [], label)

    def test_wrong_schema_version(self):
        doc = good()
        doc["schema_version"] = 2
        self.assertNotEqual(problems(doc), [])

    def test_cross_file_catalog(self):
        hosts = good()["hosts"]
        check.problems.clear()
        check.check_cross(hosts, {"tags": {"tag:server": {"role": "production"}}})
        self.assertEqual(check.problems, [])
        check.check_cross(hosts, {"tags": {"tag:other": {"role": "production"}}})
        self.assertNotEqual(check.problems, [])
        check.problems.clear()
        check.check_cross(hosts, {"tags": {"tag:server": {"role": "agent"}}})
        self.assertNotEqual(check.problems, [])

    def test_a_marker_tag_may_sit_beside_the_role_tag_and_an_external_tag_may_not(self):
        hosts = good()["hosts"]
        hosts[next(iter(hosts))]["tags"] = ["tag:server", "tag:marker"]
        catalog = {"tag:server": {"role": "production"}, "tag:marker": {"role": "capability"}, "tag:outside": {"role": "external"}}
        check.problems.clear()
        check.check_cross(hosts, {"tags": catalog})
        self.assertEqual(check.problems, [])
        hosts[next(iter(hosts))]["tags"] = ["tag:server", "tag:outside"]
        check.check_cross(hosts, {"tags": catalog})
        self.assertNotEqual(check.problems, [])
        check.problems.clear()
        hosts[next(iter(hosts))]["tags"] = ["tag:marker"]
        check.check_cross(hosts, {"tags": catalog})
        self.assertTrue([p for p in check.problems if "at least one tag with the production role" in p])
        check.problems.clear()


if __name__ == "__main__":
    unittest.main(verbosity=1)
