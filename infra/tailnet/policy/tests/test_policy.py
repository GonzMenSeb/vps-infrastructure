import copy
import datetime
import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
POLICY = HERE.parent
TOOLS = POLICY / "tools"
ACCESS = POLICY.parent / "access.yml"
FIXTURES = POLICY.parents[2] / "tests" / "fixtures" / "tailnet-policy"
sys.path.insert(0, str(TOOLS))

import tailnet_policy as tp  # noqa: E402

TODAY = datetime.date(2026, 12, 20)


def real():
    return tp.load_access(ACCESS)


def codes(findings):
    return {f.code for f in findings}


def run_tool(name, *args):
    proc = subprocess.run(
        [sys.executable, "-I", str(TOOLS / name), *args], capture_output=True, text=True, check=False
    )
    return proc.returncode, proc.stdout, proc.stderr


class SelectorTests(unittest.TestCase):
    def test_wildcard_covers_everything(self):
        for q in ("group:a", "tag:a", "autogroup:member", "autogroup:tagged", "*"):
            self.assertTrue(tp.covers("*", q))

    def test_groups_and_tags_cover_only_themselves(self):
        self.assertTrue(tp.covers("tag:a", "tag:a"))
        self.assertFalse(tp.covers("tag:a", "tag:b"))
        self.assertFalse(tp.covers("group:a", "group:b"))
        self.assertFalse(tp.covers("group:a", "tag:a"))

    def test_autogroup_member_covers_groups_not_tags(self):
        self.assertTrue(tp.covers("autogroup:member", "group:a"))
        self.assertFalse(tp.covers("autogroup:member", "tag:a"))
        self.assertFalse(tp.covers("group:a", "autogroup:member"))

    def test_autogroup_tagged_covers_tags_not_groups(self):
        self.assertTrue(tp.covers("autogroup:tagged", "tag:a"))
        self.assertFalse(tp.covers("autogroup:tagged", "group:a"))
        self.assertFalse(tp.covers("autogroup:tagged", "autogroup:member"))

    def test_overlap_is_symmetric_and_catches_a_narrower_query(self):
        self.assertTrue(tp.overlaps("group:a", "autogroup:member"))
        self.assertTrue(tp.overlaps("autogroup:member", "group:a"))
        self.assertFalse(tp.overlaps("group:a", "tag:a"))

    def test_ports(self):
        self.assertTrue(tp.port_matches("*", 22))
        self.assertTrue(tp.port_matches(22, 22))
        self.assertFalse(tp.port_matches(22, 23))
        self.assertTrue(tp.port_matches("8000-8100", 8080))
        self.assertFalse(tp.port_matches("8000-8100", 22))

    def test_ip_entries(self):
        self.assertEqual(tp.ip_entries("tcp", [22, "8000-8100"]), ["tcp:22", "tcp:8000-8100"])
        self.assertEqual(tp.ip_entries("any", ["*"]), ["*"])


class OverlapTests(unittest.TestCase):
    NET = [{"id": "n", "src": ["group:a"], "dst": ["tag:t"], "proto": "tcp", "ports": [22], "legacy": False}]
    SSH = [{"id": "s", "src": ["group:a"], "dst": ["tag:t"], "users": ["ubuntu"], "action": "accept"}]

    def test_a_broader_query_is_not_covered_but_overlaps_for_network_rules(self):
        self.assertEqual(tp.match_network(self.NET, "autogroup:member", "tag:t", "tcp", 22), [])
        self.assertEqual(len(tp.match_network(self.NET, "autogroup:member", "tag:t", "tcp", 22, overlap=True)), 1)

    def test_a_broader_query_is_not_covered_but_overlaps_for_ssh_rules(self):
        self.assertEqual(tp.match_ssh(self.SSH, "*", "tag:t", "ubuntu"), [])
        self.assertEqual(len(tp.match_ssh(self.SSH, "*", "tag:t", "ubuntu", overlap=True)), 1)

    def test_a_deny_test_with_a_broader_source_fails_against_a_narrow_allow(self):
        access = real()
        access["tests"]["ssh_deny"].append({"src": "autogroup:member", "dst": "tag:agent", "user": "ubuntu"})
        findings, _, _ = tp.evaluate(access, (2,), TODAY)
        self.assertIn("ssh-deny-test-failed", codes(findings))

    def test_a_proto_any_rule_covers_every_protocol(self):
        rules = [{"id": "n", "src": ["*"], "dst": ["*"], "proto": "any", "ports": ["*"], "legacy": True}]
        for proto in ("tcp", "udp", "icmp"):
            self.assertEqual(len(tp.match_network(rules, "tag:a", "tag:b", proto, 1)), 1)


class SshUserTests(unittest.TestCase):
    def test_only_listed_users_match(self):
        self.assertTrue(tp.user_matches(["ubuntu"], "ubuntu"))
        self.assertFalse(tp.user_matches(["ubuntu"], "root"))
        self.assertFalse(tp.user_matches(["ubuntu"], "deploy"))

    def test_nonroot_never_counts_as_root(self):
        self.assertTrue(tp.user_matches([tp.NONROOT], "ubuntu"))
        self.assertFalse(tp.user_matches([tp.NONROOT], "root"))

    def test_root_matches_only_when_listed(self):
        self.assertTrue(tp.user_matches(["root"], "root"))

    def test_real_policy_refuses_root_everywhere(self):
        access = real()
        rules = tp.ssh_rules(access)
        for dst in ("tag:agent", "tag:production", "tag:ci", "tag:candidate"):
            for src in ("group:operators", "group:admins"):
                self.assertEqual(tp.match_ssh(rules, src, dst, "root", overlap=True), [])


class RenderTests(unittest.TestCase):
    def test_stage_1_keeps_legacy_rules_and_stage_2_drops_them(self):
        access = real()
        one = tp.render_policy(access, 1)
        two = tp.render_policy(access, 2)
        self.assertEqual(len(one["grants"]), len(access["grants"]) + len(access["legacy_rules"]))
        self.assertEqual(len(two["grants"]), len(access["grants"]))
        self.assertIn(["*"], [g["ip"] for g in one["grants"]])
        self.assertNotIn(["*"], [g["ip"] for g in two["grants"]])

    def test_from_stage_filters_embedded_tests(self):
        access = real()
        one = tp.render_policy(access, 1)
        two = tp.render_policy(access, 2)
        self.assertFalse([t for t in one["tests"] if "deny" in t])
        self.assertTrue([t for t in two["tests"] if "deny"in t])
        self.assertEqual(len(one["sshTests"]), len(two["sshTests"]))

    def test_check_action_and_period_render(self):
        two = tp.render_policy(real(), 2)
        check = [r for r in two["ssh"] if r["action"] == "check"]
        self.assertEqual(check[0]["checkPeriod"], "12h")
        self.assertTrue([t for t in two["sshTests"] if "check" in t])

    def test_members_come_from_input_only(self):
        access = real()
        text = ACCESS.read_text()
        self.assertNotIn("members", text.replace("group members", ""))
        policy = tp.render_policy(access, 1, {"group:admins": ["member-x"]})
        self.assertEqual(policy["groups"]["group:admins"], ["member-x"])
        self.assertEqual(policy["groups"]["group:operators"], [])


class EvaluateTests(unittest.TestCase):
    def evaluate(self, access, stages=(1, 2)):
        return tp.evaluate(access, stages, TODAY)

    def test_stage_2_keeps_the_capy_route_and_does_not_retire_its_exceptions(self):
        findings, notes, _ = self.evaluate(real())
        self.assertEqual(findings, [])
        self.assertFalse([n for n in notes if "capy" in n])
        self.assertIn("stage 2 retires legacy rules: legacy-allow-all", notes)

    def test_an_integration_tag_needs_an_unexpired_exception(self):
        access = real()
        access["exceptions"] = [e for e in access["exceptions"] if e["rule"] != "capy-to-production-ssh"]
        findings, _, _ = self.evaluate(access)
        self.assertEqual(codes(findings), {"integration-without-exception"})
        findings, _, _ = tp.evaluate(real(), (1, 2), datetime.date(2030, 1, 1))
        self.assertIn("integration-without-exception", codes(findings))
        self.assertIn("exception-expired", codes(findings))

    def test_readiness_lists_hosts_that_still_carry_legacy_or_uncatalogued_tags(self):
        access = real()
        hosts = {"s1": ["tag:server"], "w1": ["tag:agent"], "j1": ["tag:ci", "tag:ghost"], "x1": []}
        self.assertEqual(
            tp.stage2_readiness(access, hosts), [("j1", ["tag:ghost"]), ("s1", ["tag:server"])]
        )
        self.assertEqual(tp.stage2_readiness(access, {"s1": ["tag:production"], "w1": ["tag:agent"]}), [])

    def test_real_policy_passes_both_stages(self):
        findings, notes, counts = self.evaluate(real())
        self.assertEqual(findings, [])
        self.assertTrue(any("retires" in n for n in notes))
        self.assertGreater(counts[2]["deny"], 10)
        self.assertGreater(counts[2]["ssh_deny"], 8)

    def test_every_matrix_row_is_denied_at_stage_2(self):
        access = real()
        net = tp.network_rules(access, 2)
        for src, dst in (
            ("tag:agent", "tag:production"),
            ("tag:agent", "tag:agent"),
            ("tag:ci", "tag:agent"),
            ("tag:candidate", "tag:production"),
            ("tag:production", "tag:agent"),
            ("group:operators", "tag:production"),
        ):
            self.assertEqual(tp.match_network(net, src, dst, "tcp", 22, overlap=True), [], (src, dst))

    def test_retired_devices_reach_nothing_and_nothing_reaches_them(self):
        access = real()
        net = tp.network_rules(access, 2)
        others = [t for t in access["tags"] if not access["tags"][t]["legacy"]] + list(access["groups"])
        for other in others:
            for port in (22, 443):
                self.assertEqual(tp.match_network(net, "tag:retired", other, "tcp", port, overlap=True), [], other)
                self.assertEqual(tp.match_network(net, other, "tag:retired", "tcp", port, overlap=True), [], other)
        for other in others:
            self.assertEqual(tp.match_ssh(tp.ssh_rules(access), other, "tag:retired", "ubuntu", overlap=True), [], other)
            self.assertEqual(tp.match_ssh(tp.ssh_rules(access), "tag:retired", other, "ubuntu", overlap=True), [], other)

    def test_capy_reaches_production_only(self):
        access = real()
        net = tp.network_rules(access, 2)
        for dst in list(access["tags"]) + list(access["groups"]):
            hits = [r["id"] for r in tp.match_network(net, "tag:capy", dst, "tcp", 22, overlap=True)]
            self.assertEqual(hits, ["capy-to-production-ssh"] if dst == "tag:production" else [], dst)
        self.assertEqual(tp.match_network(net, "tag:capy", "tag:production", "tcp", 443, overlap=True), [])
        ssh = tp.ssh_rules(access)
        for dst in list(access["tags"]):
            hits = [r["id"] for r in tp.match_ssh(ssh, "tag:capy", dst, "ubuntu", overlap=True)]
            self.assertEqual(hits, ["capy-ssh-production-user"] if dst == "tag:production" else [], dst)

    def test_only_admins_ci_and_capy_reach_production(self):
        access = real()
        net = tp.network_rules(access, 2)
        sources = [t for t in access["tags"] if t != "tag:production"] + list(access["groups"])
        allowed = {
            src
            for src in sources
            if tp.match_network(net, src, "tag:production", "tcp", 22, overlap=True)
        }
        self.assertEqual(allowed, {"group:admins", "tag:ci", "tag:capy"})

    def test_candidates_are_reachable_only_by_admins_and_reach_nothing(self):
        access = real()
        net = tp.network_rules(access, 2)
        for src in [t for t in access["tags"] if t != "tag:candidate"] + list(access["groups"]):
            hits = tp.match_network(net, src, "tag:candidate", "tcp", 22, overlap=True)
            self.assertEqual([r["id"] for r in hits], ["admins-ssh-candidate"] if src == "group:admins" else [], src)
        for dst in list(access["tags"]) + list(access["groups"]):
            self.assertEqual(tp.match_network(net, "tag:candidate", dst, "tcp", 22, overlap=True), [], dst)

    def test_no_wildcard_outside_legacy_rules(self):
        access = real()
        for section in ("grants", "ssh_rules"):
            for rule in access[section]:
                self.assertNotIn("*", rule["src"] + rule["dst"], rule["id"])

    def test_legacy_allow_all_masks_every_deny_at_stage_1(self):
        net = tp.network_rules(real(), 1)
        hits = tp.match_network(net, "tag:agent", "tag:production", "tcp", 22, overlap=True)
        self.assertEqual([r["id"] for r in hits], ["legacy-allow-all"])

    def test_ci_reaches_production_on_ssh_only(self):
        net = tp.network_rules(real(), 2)
        self.assertTrue(tp.match_network(net, "tag:ci", "tag:production", "tcp", 22))
        self.assertFalse(tp.match_network(net, "tag:ci", "tag:production", "tcp", 443, overlap=True))

    def test_expired_exception_is_an_error(self):
        access = real()
        findings, _, _ = tp.evaluate(access, (1,), datetime.date(2030, 1, 1))
        self.assertIn("exception-expired", codes(findings))

    def test_exception_licenses_a_forbidden_flow_only_while_valid(self):
        access = tp.load_access(FIXTURES / "exception-licenses-flow.yml")
        findings, _, _ = tp.evaluate(access, (1, 2), TODAY)
        self.assertEqual(findings, [])
        findings, _, _ = tp.evaluate(access, (1, 2), datetime.date(2100, 1, 1))
        self.assertIn("exception-expired", codes(findings))
        self.assertIn("agent-path", codes(findings))

    def test_wildcard_is_never_licensed_by_an_exception(self):
        access = real()
        access["grants"].append(
            {"id": "everything", "src": ["*"], "dst": ["tag:agent"], "proto": "tcp", "ports": [22]}
        )
        access["exceptions"].append(
            {"id": "bad", "rule": "everything", "reason": "should not help", "expires": "2099-01-01"}
        )
        findings, _, _ = self.evaluate(access)
        self.assertIn("wildcard", codes(findings))

    def test_agent_path_to_a_personal_group_is_rejected(self):
        access = real()
        access["grants"].append(
            {"id": "agent-to-operators", "src": ["tag:agent"], "dst": ["group:operators"], "proto": "tcp", "ports": [22]}
        )
        findings, _, _ = self.evaluate(access)
        self.assertIn("agent-path", codes(findings))

    def test_candidate_cannot_be_a_source(self):
        access = real()
        access["grants"].append(
            {"id": "candidate-out", "src": ["tag:candidate"], "dst": ["tag:ci"], "proto": "tcp", "ports": [22]}
        )
        findings, _, _ = self.evaluate(access)
        self.assertIn("candidate-source", codes(findings))

    def test_ssh_rule_with_root_is_rejected(self):
        access = real()
        access["ssh_rules"][0]["users"] = ["ubuntu", "root"]
        findings, _, _ = self.evaluate(access)
        self.assertIn("ssh-root", codes(findings))
        self.assertIn("ssh-deny-test-failed", codes(findings))

    def test_nonroot_rule_still_refuses_root(self):
        access = tp.load_access(FIXTURES / "nonroot-valid.yml")
        findings, _, _ = self.evaluate(access)
        self.assertEqual(findings, [])
        rules = tp.ssh_rules(access)
        self.assertTrue(tp.match_ssh(rules, "group:ops", "tag:worker", "ubuntu"))
        self.assertFalse(tp.match_ssh(rules, "group:ops", "tag:worker", "root", overlap=True))

    def test_ssh_needs_the_network_grant(self):
        access = real()
        access["grants"] = [g for g in access["grants"] if g["id"] != "operators-ssh-agent"]
        findings, _, _ = tp.evaluate(access, (2,), TODAY)
        self.assertIn("ssh-accept-test-failed", codes(findings))

    def test_ssh_check_action_must_match_the_test(self):
        access = real()
        for t in access["tests"]["ssh_accept"]:
            t.pop("action", None)
        findings, _, _ = self.evaluate(access)
        self.assertIn("ssh-accept-test-failed", codes(findings))

    def test_shape_errors_stop_evaluation(self):
        access = copy.deepcopy(real())
        access["tags"]["tag:agent"]["role"] = "nonsense"
        findings, notes, counts = self.evaluate(access)
        self.assertEqual(codes(findings), {"schema"})
        self.assertEqual(counts, {})

    def test_members_in_the_file_are_rejected(self):
        access = real()
        access["groups"]["group:admins"]["members"] = ["x"]
        findings, _, _ = self.evaluate(access)
        self.assertIn("schema", codes(findings))


class ExplainTests(unittest.TestCase):
    def explain(self, *args, **kw):
        return tp.explain(real(), kw.pop("stage", 2), *args, **kw)

    def test_allowed_path_lists_rules(self):
        out = self.explain("group:operators", "tag:agent", "tcp", 22, "ubuntu")
        self.assertTrue(out["allowed"])
        self.assertEqual(out["network"], ["operators-ssh-agent"])
        self.assertEqual(out["ssh"], ["operators-ssh-agent-user"])
        self.assertTrue(out["uncertain"][0].startswith("group_membership"))

    def test_root_is_not_allowed(self):
        out = self.explain("group:operators", "tag:agent", "tcp", 22, "root")
        self.assertFalse(out["allowed"])
        self.assertEqual(out["ssh"], [])

    def test_denied_path_is_certain(self):
        out = self.explain("tag:agent", "tag:production", "tcp", 22)
        self.assertEqual(out, {"allowed": False, "network": [], "ssh": [], "exceptions": [], "uncertain": []})

    def test_legacy_rule_is_uncertain_at_stage_1(self):
        out = self.explain("tag:capy", "tag:production", "tcp", 22, stage=1)
        self.assertTrue(out["allowed"])
        self.assertEqual(out["network"], ["capy-to-production-ssh", "legacy-allow-all"])
        self.assertTrue(any(r.startswith("legacy_rule") for r in out["uncertain"]))

    def test_capy_route_survives_stage_2_with_its_exceptions(self):
        out = self.explain("tag:capy", "tag:production", "tcp", 22, "ubuntu")
        self.assertTrue(out["allowed"])
        self.assertEqual(out["network"], ["capy-to-production-ssh"])
        self.assertEqual(out["ssh"], ["capy-ssh-production-user"])
        self.assertEqual(out["exceptions"], ["capy-integration-route", "capy-integration-ssh"])
        self.assertEqual(out["uncertain"], [])
        root = self.explain("tag:capy", "tag:production", "tcp", 22, "root")
        self.assertFalse(root["allowed"])

    def test_a_host_still_carrying_the_legacy_tag_is_unreachable_at_stage_2(self):
        out = self.explain("tag:capy", "s1", "tcp", 22, hosts={"s1": ["tag:server"]})
        self.assertFalse(out["allowed"])

    def test_unmanaged_destination_is_uncertain(self):
        out = self.explain("tag:agent", "some-laptop", "tcp", 22)
        self.assertFalse(out["allowed"])
        self.assertTrue(any(r.startswith("non_managed_destination") for r in out["uncertain"]))

    def test_managed_host_resolves_to_its_tags(self):
        out = self.explain("group:admins", "s1", "tcp", 22, hosts={"s1": ["tag:production"]})
        self.assertTrue(out["allowed"])
        self.assertEqual(out["network"], ["admins-ssh-production"])

    def test_cli_prints_the_contract_shape(self):
        rc, out, _ = run_tool(
            "explain.py", "--stage", "2", "--src", "tag:ci", "--dst", "tag:production", "--port", "22"
        )
        self.assertEqual(rc, 0)
        result = json.loads(out)
        self.assertEqual(set(result), {"allowed", "network", "ssh", "exceptions", "uncertain"})
        self.assertTrue(result["allowed"])
        self.assertEqual(result["network"], ["ci-deploy-production"])


class CliTests(unittest.TestCase):
    def test_evaluate_succeeds_on_the_real_policy(self):
        rc, out, _ = run_tool("evaluate.py")
        self.assertEqual(rc, 0, out)
        self.assertIn("0 error(s)", out)

    def test_evaluate_exits_1_on_a_broken_fixture(self):
        rc, out, _ = run_tool("evaluate.py", "--access", str(FIXTURES / "wildcard-grant.yml"))
        self.assertEqual(rc, 1)
        self.assertIn("[wildcard]", out)

    def test_evaluate_exits_2_on_a_missing_file(self):
        rc, _, err = run_tool("evaluate.py", "--access", str(FIXTURES / "nope.yml"))
        self.assertEqual(rc, 2)
        self.assertIn("cannot read input", err)

    def test_stage_2_flags_a_test_that_needs_a_legacy_rule(self):
        path = str(FIXTURES / "stage2-depends-on-legacy.yml")
        self.assertEqual(run_tool("evaluate.py", "--access", path, "--stage", "1")[0], 0)
        self.assertEqual(run_tool("evaluate.py", "--access", path, "--stage", "2")[0], 1)

    def test_render_policy_cli_matches_the_library(self):
        members = FIXTURES / "members-access.json"
        rc, out, _ = run_tool("render_policy.py", "--stage", "2", "--members", str(members))
        self.assertEqual(rc, 0)
        expected = tp.render_policy(real(), 2, json.loads(members.read_text()))
        self.assertEqual(json.loads(out), expected)

    def test_render_policy_rejects_members_for_an_unknown_group(self):
        bad = HERE / "unknown-members.json"
        bad.write_text('{"group:ghost": ["member-ghost-1"]}')
        try:
            rc, _, err = run_tool("render_policy.py", "--members", str(bad))
        finally:
            bad.unlink()
        self.assertEqual(rc, 2)
        self.assertIn("group:ghost", err)

    def test_overlapping_members_only_warn(self):
        shared = HERE / "shared-members.json"
        shared.write_text('{"group:admins": ["member-x"], "group:operators": ["member-x"]}')
        try:
            rc, out, _ = run_tool("evaluate.py", "--members", str(shared))
        finally:
            shared.unlink()
        self.assertEqual(rc, 0)
        self.assertIn("WARN 1 member(s)", out)
        self.assertNotIn("member-x", out)


class ReadinessCliTests(unittest.TestCase):
    def run_with_hosts(self, text, *args):
        path = HERE / "synthetic-hosts.yml"
        path.write_text(text)
        try:
            return run_tool("evaluate.py", "--hosts", str(path), *args)
        finally:
            path.unlink()

    def test_unready_hosts_are_a_note_not_an_error(self):
        rc, out, _ = self.run_with_hosts("hosts:\n  s1: {tags: [tag:server]}\n  w1: {tags: [tag:agent]}\n")
        self.assertEqual(rc, 0, out)
        line = [ln for ln in out.splitlines() if ln.startswith("READINESS")][0]
        self.assertIn("NOT ready", line)
        self.assertIn("s1 carries tag:server", line)
        self.assertNotIn("w1", line)
        self.assertIn("peer checks passed", line)

    def test_ready_hosts_are_reported(self):
        rc, out, _ = self.run_with_hosts("hosts:\n  s1: {tags: [tag:production]}\n  w1: {tags: [tag:agent]}\n")
        self.assertEqual(rc, 0)
        self.assertIn("READINESS every managed host", out)

    def test_stage_1_prints_no_readiness_note(self):
        rc, out, _ = self.run_with_hosts("hosts:\n  s1: {tags: [tag:server]}\n", "--stage", "1")
        self.assertEqual(rc, 0)
        self.assertNotIn("READINESS", out)

    def test_a_missing_hosts_file_is_skipped_silently(self):
        rc, out, _ = run_tool("evaluate.py", "--hosts", str(HERE / "no-such-hosts.yml"))
        self.assertEqual(rc, 0)
        self.assertNotIn("READINESS", out)

    def test_an_unreadable_hosts_file_is_a_note(self):
        rc, out, _ = self.run_with_hosts("hosts: [1, 2]\n")
        self.assertEqual(rc, 0)
        self.assertIn("READINESS hosts.yml could not be read", out)


class DiffTests(unittest.TestCase):
    def diff(self, live, desired):
        tmp = HERE / "diff-tmp"
        tmp.mkdir(exist_ok=True)
        try:
            (tmp / "live.json").write_text(json.dumps(live))
            (tmp / "desired.json").write_text(json.dumps(desired))
            return run_tool("diff_policy.py", str(tmp / "live.json"), str(tmp / "desired.json"))
        finally:
            for f in tmp.iterdir():
                f.unlink()
            tmp.rmdir()

    def test_members_are_masked(self):
        rc, out, _ = self.diff(
            {"groups": {"group:a": ["member-one", "member-two"]}, "acls": []},
            {"groups": {"group:a": ["member-one"]}, "acls": [], "grants": []},
        )
        self.assertEqual(rc, 1)
        self.assertNotIn("member-one", out)
        self.assertNotIn("member-two", out)
        self.assertIn("2 members", out)
        self.assertIn("1 members", out)

    def test_identical_policies_report_no_difference(self):
        rc, out, _ = self.diff({"groups": {"group:a": ["m"]}}, {"groups": {"group:a": ["m"]}})
        self.assertEqual(rc, 0)
        self.assertIn("no difference", out)


if __name__ == "__main__":
    unittest.main()
