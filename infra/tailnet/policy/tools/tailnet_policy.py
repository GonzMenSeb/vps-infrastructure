import collections
import datetime
import hashlib
import json
import re
from pathlib import Path

import yaml

SCHEMA_VERSION = 1
ROLES = ("production", "agent", "ci", "candidate", "integration", "external", "capability", "retired")
PROTOS = ("tcp", "udp", "icmp", "any")
ACTIONS = ("accept", "check")
BUILTIN_SELECTORS = ("*", "autogroup:member", "autogroup:tagged")
OWNER_BUILTINS = ("autogroup:admin", "autogroup:owner")
NONROOT = "autogroup:nonroot"
TEST_KINDS = ("accept", "deny", "ssh_accept", "ssh_deny")
STAGES = (1, 2)

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]*$")
PERIOD_RE = re.compile(r"^([0-9]+[mh]|always)$")

TOP_KEYS = {
    "schema_version",
    "groups",
    "tags",
    "grants",
    "ssh_rules",
    "legacy_rules",
    "exceptions",
    "tests",
}
FORBIDDEN_FLOWS = (
    ("agent", "production", "agent-path"),
    ("agent", "personal", "agent-path"),
    ("candidate", "*", "candidate-source"),
    ("ci", "agent", "ci-path"),
    ("ci", "personal", "ci-path"),
    ("retired", "*", "retired-source"),
    ("*", "retired", "retired-target"),
    ("external", "ci", "external-path"),
    ("external", "candidate", "external-path"),
    ("external", "integration", "external-path"),
    ("external", "external", "external-path"),
    ("external", "personal", "external-path"),
    ("agent", "external", "external-target"),
    ("production", "external", "external-target"),
    ("ci", "external", "external-target"),
    ("integration", "external", "external-target"),
)

Finding = collections.namedtuple("Finding", "code message")


class AccessError(Exception):
    def __init__(self, findings):
        super().__init__("; ".join(f"[{f.code}] {f.message}" for f in findings))
        self.findings = findings


def load_access(path):
    return yaml.safe_load(Path(path).read_text())


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def kind(selector):
    if selector == "*":
        return "all"
    if selector.startswith("group:"):
        return "group"
    if selector.startswith("tag:"):
        return "tag"
    if selector in ("autogroup:member", "autogroup:tagged"):
        return selector
    if "@" in selector:
        return "user"
    return "unknown"


def covers(rule_selector, query_selector):
    if rule_selector == "*" or rule_selector == query_selector:
        return True
    if rule_selector == "autogroup:member":
        return kind(query_selector) in ("group", "user")
    if rule_selector == "autogroup:tagged":
        return kind(query_selector) == "tag"
    return False


def overlaps(a, b):
    if kind(a) == "group" and kind(b) == "group":
        return True
    return covers(a, b) or covers(b, a)


def any_pair(rule_selectors, query_selectors, relation):
    return any(relation(r, q) for r in rule_selectors for q in query_selectors)


def port_matches(spec, port):
    if spec == "*":
        return True
    text = str(spec)
    if "-" in text:
        low, high = text.split("-", 1)
        return int(low) <= port <= int(high)
    return int(text) == port


def proto_covers(rule_proto, proto):
    return rule_proto == "any" or rule_proto == proto


def ip_entries(proto, ports):
    if proto == "any":
        return ["*"]
    return [f"{proto}:{p}" for p in ports]


def network_rules(access, stage):
    rules = [_rule(g, False) for g in access.get("grants") or []]
    if stage == 1:
        rules += [_rule(g, True) for g in access.get("legacy_rules") or []]
    return rules


def _rule(g, legacy):
    return {
        "id": g["id"],
        "src": list(g["src"]),
        "dst": list(g["dst"]),
        "proto": g.get("proto", "tcp"),
        "ports": list(g["ports"]),
        "legacy": legacy,
    }


def ssh_rules(access):
    return [
        {
            "id": r["id"],
            "src": list(r["src"]),
            "dst": list(r["dst"]),
            "users": list(r["users"]),
            "action": r["action"],
            "check_period": r.get("check_period"),
        }
        for r in access.get("ssh_rules") or []
    ]


def active_tests(access, stage):
    tests = access.get("tests") or {}
    return {
        k: [dict(t) for t in tests.get(k) or [] if t.get("from_stage", 1) <= stage]
        for k in TEST_KINDS
    }


def render_policy(access, stage, members=None, isolated_login=None):
    def resolve(user):
        if user != "@isolated-login":
            return user
        if (not isinstance(isolated_login, str) or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", isolated_login)
                or isolated_login in ("root", "ubuntu")):
            raise ValueError("Supply a dedicated non-root local account for the isolated SSH pair.")
        return isolated_login

    members = members or {}
    tests = active_tests(access, stage)
    ssh = []
    for r in ssh_rules(access):
        entry = {"action": r["action"], "src": r["src"], "dst": r["dst"], "users": [resolve(u) for u in r["users"]]}
        if r["check_period"] is not None:
            entry["checkPeriod"] = r["check_period"]
        ssh.append(entry)
    policy_tests = [
        {"src": t["src"], "proto": t.get("proto", "tcp"), "accept": [f"{t['dst']}:{t['port']}"]}
        for t in tests["accept"]
    ] + [
        {"src": t["src"], "proto": t.get("proto", "tcp"), "deny": [f"{t['dst']}:{t['port']}"]}
        for t in tests["deny"]
    ]
    ssh_tests = [
        {
            "src": t["src"],
            "dst": [t["dst"]],
            ("check" if t.get("action", "accept") == "check" else "accept"): [resolve(t["user"])],
        }
        for t in tests["ssh_accept"]
    ] + [{"src": t["src"], "dst": [t["dst"]], "deny": [resolve(t["user"])]} for t in tests["ssh_deny"]]
    return {
        "groups": {g: list(members.get(g, [])) for g in access["groups"]},
        "tagOwners": {t: list(v["owners"]) for t, v in access["tags"].items()},
        "grants": [
            {"src": r["src"], "dst": r["dst"], "ip": ip_entries(r["proto"], r["ports"])}
            for r in network_rules(access, stage)
        ],
        "ssh": ssh,
        "tests": policy_tests,
        "sshTests": ssh_tests,
    }


def _is_str_list(value, non_empty=True):
    return (
        isinstance(value, list)
        and (bool(value) or not non_empty)
        and all(isinstance(v, str) and v for v in value)
    )


def _keys(findings, obj, where, required, optional=()):
    if not isinstance(obj, dict):
        findings.append(Finding("schema", f"{where}: must be a mapping"))
        return False
    missing = [k for k in required if k not in obj]
    unknown = [k for k in obj if k not in required and k not in optional]
    for k in missing:
        findings.append(Finding("schema", f"{where}: missing {k}"))
    for k in unknown:
        findings.append(Finding("schema", f"{where}: unknown key {k}"))
    return not missing and not unknown


def check_shape(access):
    findings = []

    def bad(message):
        findings.append(Finding("schema", message))

    if not isinstance(access, dict):
        return [Finding("schema", "access file must be a mapping")]
    for k in access:
        if k not in TOP_KEYS:
            bad(f"unknown top-level key {k}")
    if access.get("schema_version") != SCHEMA_VERSION:
        bad(f"schema_version must be {SCHEMA_VERSION}")
    for section in ("groups", "tags"):
        if not isinstance(access.get(section), dict) or not access.get(section):
            bad(f"{section}: must be a non-empty mapping")
    for section in ("grants", "ssh_rules", "legacy_rules", "exceptions"):
        if access.get(section) is not None and not isinstance(access[section], list):
            bad(f"{section}: must be a list")
    if findings:
        return findings

    for name, value in access["groups"].items():
        if not isinstance(name, str) or not name.startswith("group:"):
            bad(f"groups: {name} must start with group:")
        if value is not None:
            _keys(findings, value, f"groups.{name}", (), ("description",))
            if isinstance(value, dict) and "members" in value:
                bad(f"groups.{name}: members are private and never listed here")
    for name, value in access["tags"].items():
        where = f"tags.{name}"
        if not isinstance(name, str) or not name.startswith("tag:"):
            bad(f"{where}: must start with tag:")
        if not _keys(findings, value, where, ("role", "owners", "legacy"), ("description",)):
            continue
        if value["role"] not in ROLES:
            bad(f"{where}: role must be one of {', '.join(ROLES)}")
        if not _is_str_list(value["owners"]):
            bad(f"{where}: owners must be a non-empty list of strings")
        if not isinstance(value["legacy"], bool):
            bad(f"{where}: legacy must be true or false")

    seen = set()

    def unique(rule_id, where):
        if not isinstance(rule_id, str) or not ID_RE.match(rule_id):
            bad(f"{where}: id must match {ID_RE.pattern}")
        elif rule_id in seen:
            bad(f"{where}: duplicate id {rule_id}")
        seen.add(rule_id)

    for section in ("grants", "legacy_rules"):
        for i, r in enumerate(access.get(section) or []):
            where = f"{section}[{i}]"
            if not _keys(findings, r, where, ("id", "src", "dst", "ports"), ("description", "proto")):
                continue
            unique(r["id"], where)
            where = f"{section}.{r['id']}"
            for side in ("src", "dst"):
                if not _is_str_list(r[side]):
                    bad(f"{where}: {side} must be a non-empty list of strings")
            if r.get("proto", "tcp") not in PROTOS:
                bad(f"{where}: proto must be one of {', '.join(PROTOS)}")
            ports = r["ports"]
            if not isinstance(ports, list) or not ports:
                bad(f"{where}: ports must be a non-empty list")
                continue
            for p in ports:
                if isinstance(p, bool) or not (
                    isinstance(p, int) or (isinstance(p, str) and re.match(r"^(\*|[0-9]+(-[0-9]+)?)$", p))
                ):
                    bad(f"{where}: port {p!r} must be a number, a range such as 8000-8100, or *")
            if r.get("proto", "tcp") == "any" and ports != ["*"]:
                bad(f"{where}: proto any needs ports [*]")
    for i, r in enumerate(access.get("ssh_rules") or []):
        where = f"ssh_rules[{i}]"
        if not _keys(
            findings, r, where, ("id", "src", "dst", "users", "action"), ("description", "check_period")
        ):
            continue
        unique(r["id"], where)
        where = f"ssh_rules.{r['id']}"
        for side in ("src", "dst", "users"):
            if not _is_str_list(r[side]):
                bad(f"{where}: {side} must be a non-empty list of strings")
        if r["action"] not in ACTIONS:
            bad(f"{where}: action must be accept or check")
        if "check_period" in r:
            if r["action"] != "check":
                bad(f"{where}: check_period needs action check")
            if not isinstance(r["check_period"], str) or not PERIOD_RE.match(r["check_period"]):
                bad(f"{where}: check_period must look like 12h or always")
    for i, e in enumerate(access.get("exceptions") or []):
        where = f"exceptions[{i}]"
        if not _keys(findings, e, where, ("id", "rule", "reason", "expires")):
            continue
        if not isinstance(e["id"], str) or not ID_RE.match(e["id"]):
            bad(f"{where}: id must match {ID_RE.pattern}")
        if not isinstance(e["rule"], str) or not isinstance(e["reason"], str) or not e["reason"].strip():
            bad(f"{where}: rule and a non-empty reason are required")
        if not isinstance(e["expires"], str):
            bad(f"{where}: expires must be a quoted ISO date")
        else:
            try:
                datetime.date.fromisoformat(e["expires"])
            except ValueError:
                bad(f"{where}: expires must be an ISO date")
    tests = access.get("tests") or {}
    if not isinstance(tests, dict):
        bad("tests: must be a mapping")
        return findings
    for k in tests:
        if k not in TEST_KINDS:
            bad(f"tests: unknown kind {k}")
    for k in TEST_KINDS:
        cases = tests.get(k) or []
        if not isinstance(cases, list):
            bad(f"tests.{k}: must be a list")
            continue
        for i, t in enumerate(cases):
            where = f"tests.{k}[{i}]"
            if k in ("accept", "deny"):
                ok = _keys(findings, t, where, ("src", "dst", "port"), ("proto", "from_stage"))
            else:
                ok = _keys(findings, t, where, ("src", "dst", "user"), ("action", "from_stage"))
            if not ok:
                continue
            for side in ("src", "dst"):
                if not isinstance(t[side], str) or not t[side]:
                    bad(f"{where}: {side} must be a selector string")
            if k in ("accept", "deny"):
                if isinstance(t["port"], bool) or not isinstance(t["port"], int):
                    bad(f"{where}: port must be a single number")
                if t.get("proto", "tcp") not in ("tcp", "udp", "icmp"):
                    bad(f"{where}: proto must be tcp, udp or icmp")
            else:
                if not isinstance(t["user"], str) or not t["user"]:
                    bad(f"{where}: user must be a string")
                if t.get("action", "accept") not in ACTIONS:
                    bad(f"{where}: action must be accept or check")
                if k == "ssh_deny" and "action" in t:
                    bad(f"{where}: action only applies to ssh_accept")
            if t.get("from_stage", 1) not in STAGES or isinstance(t.get("from_stage", 1), bool):
                bad(f"{where}: from_stage must be 1 or 2")
    return findings


def declared_selectors(access):
    return set(BUILTIN_SELECTORS) | set(access["groups"]) | set(access["tags"])


def all_rules(access):
    return (
        [(s, r) for s in ("grants", "legacy_rules") for r in access.get(s) or []]
        + [("ssh_rules", r) for r in access.get("ssh_rules") or []]
    )


def selector_classes(access, selector):
    k = kind(selector)
    if k == "all":
        return set(ROLES) | {"personal"}
    if k == "autogroup:tagged":
        return set(ROLES)
    if k in ("autogroup:member", "group", "user"):
        return {"personal"}
    if k == "tag" and selector in access["tags"]:
        return {access["tags"][selector]["role"]}
    return set()


def exception_index(access, today):
    findings, active = [], {}
    rule_ids = {r["id"] for _, r in all_rules(access)}
    seen = set()
    for e in access.get("exceptions") or []:
        if e["id"] in seen:
            findings.append(Finding("schema", f"exceptions: duplicate id {e['id']}"))
        seen.add(e["id"])
        if e["rule"] not in rule_ids:
            findings.append(
                Finding("exception-missing-rule", f"exception {e['id']} points at {e['rule']}, which does not exist")
            )
            continue
        if datetime.date.fromisoformat(e["expires"]) < today:
            findings.append(
                Finding("exception-expired", f"exception {e['id']} for {e['rule']} expired on {e['expires']}")
            )
            continue
        active.setdefault(e["rule"], []).append(e["id"])
    return findings, active


def check_static(access, today):
    findings = check_shape(access)
    if findings:
        return findings, {}
    declared = declared_selectors(access)
    for name, t in access["tags"].items():
        for owner in t["owners"]:
            if owner not in access["groups"] and owner not in OWNER_BUILTINS:
                findings.append(Finding("undeclared-selector", f"tags.{name}: owner {owner} is not a declared group"))
    for section, r in all_rules(access):
        for side in ("src", "dst"):
            for s in r[side]:
                if s not in declared:
                    findings.append(
                        Finding("undeclared-selector", f"{section}.{r['id']}: {side} {s} is not declared")
                    )
    tests = access.get("tests") or {}
    for k in TEST_KINDS:
        for t in tests.get(k) or []:
            for side in ("src", "dst"):
                if t[side] not in declared:
                    findings.append(
                        Finding("undeclared-selector", f"tests.{k}: {side} {t[side]} is not declared")
                    )
    exc_findings, active = exception_index(access, today)
    findings += exc_findings
    for r in access.get("ssh_rules") or []:
        if r["id"] == "isolated-login":
            if (r["users"] != ["@isolated-login"] or r["src"] != ["tag:isolated-client"]
                    or r["dst"] != ["tag:isolated-target"] or r["action"] != "accept"):
                findings.append(Finding("isolated-scope", "The private login requires the exact isolated pair."))
            else:
                continue
        for u in r["users"]:
            if u == "root" or u == "*":
                findings.append(Finding("ssh-root", f"ssh_rules.{r['id']}: users must not contain {u}"))
            elif u != NONROOT and not USER_RE.match(u):
                findings.append(Finding("ssh-user", f"ssh_rules.{r['id']}: {u} is not a plain user name or {NONROOT}"))
    for section, r in all_rules(access):
        if section == "legacy_rules":
            continue
        for side in ("src", "dst"):
            for s in r[side]:
                if s in access["tags"] and access["tags"][s]["role"] == "capability":
                    findings.append(
                        Finding("capability-in-rule", f"{section}.{r['id']}: {side} uses capability tag {s}, which is a marker and grants nothing")
                    )
        for side in ("src", "dst"):
            if "*" in r[side]:
                findings.append(
                    Finding("wildcard", f"{section}.{r['id']}: {side} must not contain * outside legacy_rules")
                )
        licensed = r["id"] in active
        if not licensed:
            findings += _flow_findings(access, section, r)
    return findings, active


def _flow_findings(access, section, r):
    findings = []
    where = f"{section}.{r['id']}"
    src_classes = set().union(*(selector_classes(access, s) for s in r["src"]))
    dst_classes = set().union(*(selector_classes(access, s) for s in r["dst"]))
    for s, d, code in FORBIDDEN_FLOWS:
        if (s in src_classes or (s == "*" and src_classes)) and (d in dst_classes or (d == "*" and dst_classes)):
            who = "a source with role " + s if s != "*" else "any source"
            what = "any destination" if d == "*" else "a " + d + " destination" if d == "retired" else d
            findings.append(Finding(code, f"{where}: gives {who} a path to {what}"))
    for side in ("src", "dst"):
        for s in r[side]:
            if s in access["tags"] and access["tags"][s]["legacy"]:
                findings.append(
                    Finding("legacy-tag-in-use", f"{where}: {side} uses legacy tag {s} without an unexpired exception")
                )
            if s in access["tags"] and access["tags"][s]["role"] == "integration":
                findings.append(
                    Finding(
                        "integration-without-exception",
                        f"{where}: {side} uses integration tag {s} without an unexpired exception",
                    )
                )
    return findings


def match_network(rules, src, dst, proto, port, overlap=False):
    relation = overlaps if overlap else covers
    src, dst = _as_list(src), _as_list(dst)
    return [
        r
        for r in rules
        if any_pair(r["src"], src, relation)
        and any_pair(r["dst"], dst, relation)
        and proto_covers(r["proto"], proto)
        and any(port_matches(p, port) for p in r["ports"])
    ]


def user_matches(users, user):
    return user in users or (NONROOT in users and user != "root")


def match_ssh(rules, src, dst, user, overlap=False):
    relation = overlaps if overlap else covers
    src, dst = _as_list(src), _as_list(dst)
    return [
        r
        for r in rules
        if any_pair(r["src"], src, relation)
        and any_pair(r["dst"], dst, relation)
        and user_matches(r["users"], user)
    ]


def _as_list(value):
    return list(value) if isinstance(value, (list, tuple)) else [value]


def ssh_permits(net, ssh, src, dst, user):
    network = match_network(net, src, dst, "tcp", 22)
    rules = match_ssh(ssh, src, dst, user)
    return (rules if network else []), network


def check_stage(access, stage, active):
    findings, notes = [], []
    net = network_rules(access, stage)
    ssh = ssh_rules(access)
    tests = active_tests(access, stage)
    counts = {k: len(v) for k, v in tests.items()}

    for i, t in enumerate(tests["accept"]):
        label = f"accept {t['src']} -> {t['dst']} {t.get('proto', 'tcp')}/{t['port']}"
        if not match_network(net, t["src"], t["dst"], t.get("proto", "tcp"), t["port"]):
            findings.append(Finding("accept-test-failed", f"stage {stage}: {label} is not allowed by any rule"))
    for t in tests["deny"]:
        label = f"deny {t['src']} -> {t['dst']} {t.get('proto', 'tcp')}/{t['port']}"
        hits = match_network(net, t["src"], t["dst"], t.get("proto", "tcp"), t["port"], overlap=True)
        if hits:
            ids = ", ".join(r["id"] for r in hits)
            hint = ""
            if any(r["legacy"] for r in hits) and t.get("from_stage", 1) == 1:
                hint = "; a legacy rule allows it, so the test belongs to from_stage 2"
            findings.append(Finding("deny-test-failed", f"stage {stage}: {label} is allowed by {ids}{hint}"))
    for t in tests["ssh_accept"]:
        label = f"ssh_accept {t['src']} -> {t['dst']} as {t['user']}"
        rules, network = ssh_permits(net, ssh, t["src"], t["dst"], t["user"])
        want = t.get("action", "accept")
        if not rules:
            reason = "no ssh rule lists that user" if network else "the network policy does not allow tcp/22"
            findings.append(Finding("ssh-accept-test-failed", f"stage {stage}: {label} is not allowed: {reason}"))
        elif not any(r["action"] == want for r in rules):
            findings.append(
                Finding("ssh-accept-test-failed", f"stage {stage}: {label} needs action {rules[0]['action']}, not {want}")
            )
    for t in tests["ssh_deny"]:
        label = f"ssh_deny {t['src']} -> {t['dst']} as {t['user']}"
        hits = match_ssh(ssh, t["src"], t["dst"], t["user"], overlap=True)
        if hits:
            ids = ", ".join(r["id"] for r in hits)
            findings.append(Finding("ssh-deny-test-failed", f"stage {stage}: {label} is allowed by {ids}"))

    findings += _contradictions(tests, stage)

    for r in access.get("grants") or []:
        if not any(
            any(m["id"] == r["id"] for m in match_network(net, t["src"], t["dst"], t.get("proto", "tcp"), t["port"]))
            for t in tests["accept"]
        ):
            findings.append(Finding("untested-rule", f"stage {stage}: grant {r['id']} has no accept test that uses it"))
    for r in ssh:
        if not any(
            any(m["id"] == r["id"] for m in match_ssh(ssh, t["src"], t["dst"], t["user"]))
            for t in tests["ssh_accept"]
        ):
            findings.append(Finding("untested-rule", f"stage {stage}: ssh rule {r['id']} has no ssh_accept test that uses it"))
        for s in r["src"]:
            for d in r["dst"]:
                if not any(t["src"] == s and t["dst"] == d and t["user"] == "root" for t in tests["ssh_deny"]):
                    findings.append(
                        Finding("missing-root-test", f"stage {stage}: ssh rule {r['id']} needs an ssh_deny root test for {s} -> {d}")
                    )

    if stage == 2:
        if any(r["legacy"] for r in net):
            findings.append(Finding("stage2-legacy-rendered", "stage 2 still renders a legacy rule"))
        retired = [r["id"] for r in access.get("legacy_rules") or []]
        if retired:
            notes.append(f"stage 2 retires legacy rules: {', '.join(retired)}")
        for rule_id, ids in sorted(active.items()):
            if rule_id in retired:
                notes.append(f"stage 2 retires exception {', '.join(ids)} with its rule {rule_id}")
        in_use = sorted(
            {
                s
                for section, r in all_rules(access)
                if section != "legacy_rules"
                for side in ("src", "dst")
                for s in r[side]
                if s in access["tags"] and access["tags"][s]["legacy"]
            }
        )
        if in_use:
            notes.append(f"legacy tags still used under an exception: {', '.join(in_use)}")
        owned = sorted(t for t, v in access["tags"].items() if v["legacy"])
        if owned:
            notes.append(f"legacy tags still owned for devices that carry them: {', '.join(owned)}")
    return findings, notes, counts


def _contradictions(tests, stage):
    findings = []
    for a in tests["accept"]:
        for d in tests["deny"]:
            if (
                overlaps(a["src"], d["src"])
                and overlaps(a["dst"], d["dst"])
                and a.get("proto", "tcp") == d.get("proto", "tcp")
                and a["port"] == d["port"]
            ):
                findings.append(
                    Finding(
                        "test-contradiction",
                        f"stage {stage}: accept and deny both cover {a['src']} -> {a['dst']} {a['port']}",
                    )
                )
    for a in tests["ssh_accept"]:
        for d in tests["ssh_deny"]:
            if overlaps(a["src"], d["src"]) and overlaps(a["dst"], d["dst"]) and a["user"] == d["user"]:
                findings.append(
                    Finding(
                        "test-contradiction",
                        f"stage {stage}: ssh_accept and ssh_deny both cover {a['src']} -> {a['dst']} as {a['user']}",
                    )
                )
    return findings


def evaluate(access, stages, today):
    findings, active = check_static(access, today)
    notes, counts = [], {}
    if any(f.code == "schema" for f in findings):
        return findings, notes, counts
    for stage in stages:
        stage_findings, stage_notes, stage_counts = check_stage(access, stage, active)
        findings += stage_findings
        notes += stage_notes
        counts[stage] = stage_counts
    seen, unique = set(), []
    for f in findings:
        if f not in seen:
            seen.add(f)
            unique.append(f)
    return unique, notes, counts


def load_hosts(path):
    if not path or not Path(path).is_file():
        return None
    data = yaml.safe_load(Path(path).read_text()) or {}
    hosts = data.get("hosts") or {}
    if not isinstance(hosts, dict):
        raise ValueError("hosts must be a mapping")
    return {name: list((h or {}).get("tags") or []) for name, h in hosts.items()}


def stage2_readiness(access, hosts):
    not_ready = []
    for name, tags in sorted(hosts.items()):
        bad = [t for t in tags if t not in access["tags"] or access["tags"][t]["legacy"]]
        if bad:
            not_ready.append((name, bad))
    return not_ready


def group_overlap(members):
    operators = set(members.get("group:operators", []))
    admins = set(members.get("group:admins", []))
    return len(operators & admins)


def explain(access, stage, src, dst, proto, port, user=None, hosts=None):
    hosts = hosts or {}
    uncertain = []
    group_flag = False
    selectors = {}
    for side, value in (("src", src), ("dst", dst)):
        if value in hosts:
            selectors[side] = list(hosts[value])
            if not selectors[side]:
                uncertain.append(f"non_managed_destination: host {value} carries no tags")
        else:
            selectors[side] = [value]
            k = kind(value)
            if k == "unknown" or (k in ("group", "tag") and value not in declared_selectors(access)):
                uncertain.append(f"non_managed_destination: {value} is not a declared tag, group or managed host")
            group_flag = group_flag or k in ("group", "user")
    net = network_rules(access, stage)
    matches = match_network(net, selectors["src"], selectors["dst"], proto, port)
    ssh_matches = []
    allowed = bool(matches)
    if user is not None:
        ssh_matches, _ = ssh_permits(net, ssh_rules(access), selectors["src"], selectors["dst"], user)
        allowed = allowed and bool(ssh_matches)
    ssh_ids = [r["id"] for r in ssh_matches]
    matched_ids = [r["id"] for r in matches] + ssh_ids
    for r in matches + ssh_matches:
        if r.get("legacy"):
            uncertain.append(f"legacy_rule: {r['id']} is a legacy rule scheduled for removal")
        group_flag = group_flag or any(kind(s) == "group" for s in r["src"] + r["dst"])
    if group_flag:
        uncertain.insert(0, "group_membership: the answer depends on members of a group, which are private")
    return {
        "allowed": allowed,
        "network": [r["id"] for r in matches],
        "ssh": ssh_ids,
        "exceptions": [e["id"] for e in access.get("exceptions") or [] if e["rule"] in matched_ids],
        "uncertain": list(dict.fromkeys(uncertain)),
    }


def dump_json(value, indent=None):
    return json.dumps(value, indent=indent, sort_keys=True, separators=None if indent else (",", ":"))
