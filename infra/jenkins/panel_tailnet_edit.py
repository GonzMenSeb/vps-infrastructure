#!/usr/bin/env python3
"""Validation and text-preserving edits for the panel-tailnet Jenkins job.

The admin panel sends one JSON request (the EDIT parameter, at most 8 KiB). This module validates it
against the files of the freshly fetched main and edits exactly one of them with line-level patches:

* kind "hosts" edits infra/tailnet/hosts.yml (a scalar or flow-list line of one managed host) and is
  committed straight to main. It may carry only the keys that cannot change who reaches the host
  (DIRECT_KEYS);
* kind "hosts_proposal" edits the same file but is pushed as a proposal branch for a person to merge.
  It must carry at least one key that can (ROUTED_KEYS: name, tags, SSH mode, shields up);
* kind "access" edits infra/tailnet/access.yml (blocks appended to, or removed from, one section) and is
  always a proposal.

Which path a key takes is decided here, by the key set alone, so a request that names a routed key on the
direct path is refused whatever the panel sent.

Neither file is ever re-dumped with a YAML library. After every edit the new text is parsed again and
must equal the same edit applied to the parsed old document, or nothing is written.

Commands (the request is read from the EDIT environment variable, never from argv):

    parse --out DIR             validate the request alone; write kind, id, base and actor to DIR
    apply --repo DIR --out DIR  validate against DIR's files and edit one of them in place; write file,
                                subject, body and result ("changed" or "unchanged") to DIR

Needs PyYAML (the Ansible interpreter has it). Messages start with their class ("invalid request",
"refused") and never echo values, only ids, the host key and key names.
"""
import argparse
import copy
import datetime
import json
import os
import re
import sys

import yaml

SCHEMA = 1
MAX_EDIT_BYTES = 8192
MAX_OPS = 6
HOSTS_FILE = "infra/tailnet/hosts.yml"
ACCESS_FILE = "infra/tailnet/access.yml"

REQUEST_ID_RE = re.compile(r"[a-z0-9]{8,40}")
BASE_RE = re.compile(r"[0-9a-f]{7,40}")
RULE_ID_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,47}")
MAGICDNS_RE = re.compile(r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?")
USER_RE = re.compile(r"[a-z_][a-z0-9_-]*")
PERIOD_RE = re.compile(r"[0-9]+[mh]|always")
DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")

EDITABLE = ("name", "tags", "prefs.ssh.mode", "prefs.accept_dns", "prefs.shields_up", "key.warn_days", "key.critical_days")
ROUTED_KEYS = ("name", "tags", "prefs.ssh.mode", "prefs.shields_up")
DIRECT_KEYS = ("prefs.accept_dns", "key.warn_days", "key.critical_days")
HOSTS_KINDS = ("hosts", "hosts_proposal")
LOCKOUT_PRONE = ("name", "prefs.ssh.mode", "prefs.accept_dns", "prefs.shields_up")
SSH_MODES = ("tailscale", "openssh")
UNSAFE_TAG_ROLES = ("candidate", "retired")
MAX_TAGS = 8
MAX_DAYS = 3650

COMMON_KEYS = ("schema", "id", "kind", "actor", "base")
HOSTS_KEYS = COMMON_KEYS + ("host", "set", "lockout_ack")
ACCESS_KEYS = COMMON_KEYS + ("reason", "ops")
OP_KEYS = {
    "add_grant": ("op", "id", "description", "src", "dst", "proto", "ports"),
    "add_ssh_rule": ("op", "id", "description", "src", "dst", "users", "action", "check_period"),
    "add_exception": ("op", "id", "rule", "reason", "expires"),
    "revoke": ("op", "rule"),
}
OP_REQUIRED = {
    "add_grant": ("op", "id", "src", "dst", "proto", "ports"),
    "add_ssh_rule": ("op", "id", "src", "dst", "users", "action"),
    "add_exception": ("op", "id", "rule", "reason", "expires"),
    "revoke": ("op", "rule"),
}
MAX_SELECTORS = 4
MAX_PORTS = 8
MAX_USERS = 3
MAX_TEXT = 200
MAX_EXCEPTION_DAYS = 90
PROTECTED_SOURCES = ("group:operators", "group:admins")
NEVER_USERS = ("root", "*", "autogroup:nonroot")
LIST_SECTIONS = ("grants", "ssh_rules", "legacy_rules", "exceptions")
TEST_KINDS = ("accept", "deny", "ssh_accept", "ssh_deny")


class EditError(Exception):
    pass


def invalid(message):
    return EditError("invalid request: " + message)


def refused(message):
    return EditError("refused: " + message)


def layout(message):
    return EditError("unsupported layout: " + message)


def shown(value, limit=48):
    text = value if isinstance(value, str) else type(value).__name__
    text = "".join(c if c.isprintable() and c not in '"\\' else "?" for c in text)
    if len(text) > limit:
        text = text[:limit] + "..."
    return '"' + text + '"'


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def is_text(value, low=1, high=MAX_TEXT):
    return isinstance(value, str) and low <= len(value) <= high and value.isprintable()


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise invalid("duplicate key " + shown(key))
        out[key] = value
    return out


def _reject_constant(_name):
    raise invalid("a number is not finite")


def parse_request(raw):
    """Turns the raw EDIT bytes into a checked request dict; raises EditError."""
    if not isinstance(raw, bytes):
        raw = raw.encode("utf-8")
    if len(raw) > MAX_EDIT_BYTES:
        raise invalid("EDIT is larger than %d bytes" % MAX_EDIT_BYTES)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise invalid("EDIT is not valid UTF-8") from None
    try:
        req = json.loads(text, object_pairs_hook=_no_duplicate_keys, parse_constant=_reject_constant)
    except EditError:
        raise
    except (ValueError, RecursionError):
        raise invalid("EDIT is not valid JSON") from None
    if not isinstance(req, dict):
        raise invalid("EDIT must be a JSON object")
    if not is_int(req.get("schema")) or req["schema"] != SCHEMA:
        raise invalid("schema must be %d" % SCHEMA)
    kind = req.get("kind")
    if kind not in HOSTS_KINDS + ("access",):
        raise invalid("kind must be hosts, hosts_proposal or access")
    allowed = HOSTS_KEYS if kind in HOSTS_KINDS else ACCESS_KEYS
    for key in req:
        if key not in allowed:
            raise invalid("unknown key " + shown(key))
    required = COMMON_KEYS + (("host", "set") if kind in HOSTS_KINDS else ("reason", "ops"))
    for key in required:
        if key not in req:
            raise invalid("missing key " + key)
    if not isinstance(req["id"], str) or not REQUEST_ID_RE.fullmatch(req["id"]):
        raise invalid("id must match [a-z0-9]{8,40}")
    if not is_text(req["actor"], 1, 64):
        raise invalid("actor must be 1 to 64 printable characters")
    if not isinstance(req["base"], str) or not BASE_RE.fullmatch(req["base"]):
        raise invalid("base must be 7 to 40 lowercase hex characters")
    if kind in HOSTS_KINDS:
        if not isinstance(req["host"], str) or not req["host"]:
            raise invalid("host must be a host key")
        if not isinstance(req["set"], dict) or not req["set"]:
            raise invalid("set must name at least one key")
        if "lockout_ack" in req and not isinstance(req["lockout_ack"], bool):
            raise invalid("lockout_ack must be true or false")
        check_route(kind, req["set"])
    else:
        if not is_text(req["reason"]):
            raise invalid("reason must be 1 to %d printable characters" % MAX_TEXT)
        ops = req["ops"]
        if not isinstance(ops, list) or not 1 <= len(ops) <= MAX_OPS:
            raise invalid("ops must hold 1 to %d operations" % MAX_OPS)
        for number, op in enumerate(ops, 1):
            check_op_shape(number, op)
    return req


def check_route(kind, wanted):
    routed = [key for key in ROUTED_KEYS if key in wanted]
    if kind == "hosts" and routed:
        raise refused("%s can change who reaches the host, so it needs a proposal (kind hosts_proposal), not a direct commit" % ", ".join(routed))
    if kind == "hosts_proposal" and not routed:
        raise refused("a proposal must carry at least one of %s; %s go straight to main as kind hosts" % (", ".join(ROUTED_KEYS), ", ".join(DIRECT_KEYS)))


def check_op_shape(number, op):
    where = "op %d" % number
    if not isinstance(op, dict) or op.get("op") not in OP_KEYS:
        raise invalid("%s: op must be one of %s" % (where, ", ".join(OP_KEYS)))
    name = op["op"]
    for key in op:
        if key not in OP_KEYS[name]:
            raise invalid("%s: unknown key %s" % (where, shown(key)))
    for key in OP_REQUIRED[name]:
        if key not in op:
            raise invalid("%s: %s needs %s" % (where, name, key))


def today_utc():
    return datetime.datetime.now(datetime.timezone.utc).date()


def _load(text, what):
    try:
        return yaml.safe_load(text)
    except yaml.YAMLError:
        raise invalid("%s does not parse as YAML" % what) from None


def _lookup(entry, dotted):
    cur = entry
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None, False
        cur = cur[part]
    return cur, True


def same_value(a, b):
    return type(a) is type(b) and a == b


def plan_hosts(req, hosts_doc, access_doc):
    """Validates a hosts request against the fetched documents.

    Returns the changes that differ from the current file, as an ordered list of (key, new value).
    """
    hosts = hosts_doc.get("hosts") if isinstance(hosts_doc, dict) else None
    if not isinstance(hosts, dict):
        raise invalid("hosts.yml has no hosts map")
    host = req["host"]
    if host not in hosts or not isinstance(hosts[host], dict):
        raise refused("not a managed host: " + shown(host))
    entry = hosts[host]
    wanted = req["set"]
    for key in wanted:
        if key not in EDITABLE:
            raise refused("%s cannot be edited by the panel" % shown(key))
    catalog = access_doc.get("tags") if isinstance(access_doc, dict) else None
    if not isinstance(catalog, dict):
        raise invalid("access.yml has no tag catalog")
    for key, value in wanted.items():
        check_host_value(key, value, entry, catalog)
    current = {}
    for key in wanted:
        value, found = _lookup(entry, key)
        if not found:
            raise refused("host %s does not set %s; the panel edits only keys that exist" % (shown(host), key))
        current[key] = value
    if "key.warn_days" in wanted or "key.critical_days" in wanted:
        warn = wanted["key.warn_days"] if "key.warn_days" in wanted else _lookup(entry, "key.warn_days")[0]
        crit = wanted["key.critical_days"] if "key.critical_days" in wanted else _lookup(entry, "key.critical_days")[0]
        if not (is_int(warn) and is_int(crit) and warn > crit > 0):
            raise invalid("key.warn_days must be greater than key.critical_days, both positive")
    changes = [(key, wanted[key]) for key in EDITABLE if key in wanted and not same_value(wanted[key], current[key])]
    risky = [key for key, _ in changes if key in LOCKOUT_PRONE]
    if risky and req.get("lockout_ack") is not True:
        raise refused("changing %s can lock operators out; lockout_ack must be true" % ", ".join(risky))
    return changes


def check_host_value(key, value, entry, catalog):
    if key == "name":
        if not isinstance(value, str) or not MAGICDNS_RE.fullmatch(value):
            raise invalid("name must be a MagicDNS label")
    elif key == "tags":
        check_host_tags(value, entry, catalog)
    elif key == "prefs.ssh.mode":
        if not isinstance(value, str) or value not in SSH_MODES:
            raise invalid("prefs.ssh.mode must be tailscale or openssh")
    elif key in ("prefs.accept_dns", "prefs.shields_up"):
        if not isinstance(value, bool):
            raise invalid("%s must be true or false" % key)
    elif not is_int(value) or not 1 <= value <= MAX_DAYS:
        raise invalid("%s must be a whole number of days from 1 to %d" % (key, MAX_DAYS))


def check_host_tags(value, entry, catalog):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_TAGS:
        raise invalid("tags must hold 1 to %d tags" % MAX_TAGS)
    if not all(isinstance(t, str) for t in value) or len(set(value)) != len(value):
        raise invalid("tags must be distinct strings")
    for tag in value:
        info = catalog.get(tag)
        if not isinstance(info, dict):
            raise refused("%s is not in the tag catalog" % shown(tag))
        if info.get("role") in UNSAFE_TAG_ROLES:
            raise refused("%s is reserved for the replacement workflow" % shown(tag))
        if info.get("role") == "external":
            raise refused("%s is for hosts the playbooks do not manage and cannot be set on a managed host" % shown(tag))
    if not any(catalog[t].get("role") == entry.get("role") for t in value):
        raise refused("tags must include one whose catalog role is the host's role")


def apply_hosts(doc, host, changes):
    new = copy.deepcopy(doc)
    entry = new["hosts"][host]
    for key, value in changes:
        parts = key.split(".")
        cur = entry
        for part in parts[:-1]:
            cur = cur[part]
        cur[parts[-1]] = copy.deepcopy(value)
    return new


def split_lines(text):
    if "\r" in text:
        raise layout("carriage returns")
    if not text.endswith("\n"):
        raise layout("the file does not end with a newline")
    lines = text.split("\n")
    for line in lines:
        if "\t" in line[: len(line) - len(line.lstrip())]:
            raise layout("indentation with tabs")
    return lines


def _indent(line):
    return len(line) - len(line.lstrip(" "))


def _is_content(line):
    stripped = line.strip()
    return bool(stripped) and not stripped.startswith("#")


def _block_end(lines, idx):
    base = _indent(lines[idx])
    j = idx + 1
    while j < len(lines):
        if lines[j].strip() and _indent(lines[j]) <= base:
            break
        j += 1
    return j


def _child_indent(lines, parent):
    end = _block_end(lines, parent)
    for j in range(parent + 1, end):
        if _is_content(lines[j]):
            return _indent(lines[j])
    raise layout("%s has no indented block" % lines[parent].strip())


def _find_child(lines, parent, key, optional=False):
    if parent is None:
        lo, hi, indent = 0, len(lines), 0
    else:
        lo, hi, indent = parent + 1, _block_end(lines, parent), _child_indent(lines, parent)
    pattern = re.compile("^" + " " * indent + re.escape(key) + r":(?:[ \t]|$)")
    hits = [j for j in range(lo, hi) if pattern.match(lines[j])]
    if not hits and optional:
        return None
    if len(hits) != 1:
        raise layout("%s must occur exactly once, found %d" % (key, len(hits)))
    return hits[0]


def locate(lines, path):
    idx = None
    for key in path:
        idx = _find_child(lines, idx, key)
    return idx


def _value_span(rest):
    if rest.startswith('"'):
        j = 1
        while j < len(rest):
            if rest[j] == "\\":
                j += 2
                continue
            if rest[j] == '"':
                return j + 1
            j += 1
        raise layout("an unterminated string")
    if rest.startswith("'"):
        j = 1
        while j < len(rest):
            if rest[j] == "'":
                if rest[j + 1 : j + 2] == "'":
                    j += 2
                    continue
                return j + 1
            j += 1
        raise layout("an unterminated string")
    if rest.startswith("["):
        end = rest.find("]")
        if end < 0 or any(c in rest[1:end] for c in "\"'#[{"):
            raise layout("a flow list this editor does not handle")
        return end + 1
    if not rest or rest[0] in "{|>&*!%@`#,?-":
        raise layout("a value this editor does not handle")
    comment = re.search(r"[ \t]#", rest)
    plain = rest[: comment.start()] if comment else rest
    return len(plain.rstrip())


def scalar_text(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if is_int(value):
        return str(value)
    if isinstance(value, str):
        if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", value):
            try:
                if yaml.safe_load(value) == value:
                    return value
            except yaml.YAMLError:
                pass
        return json.dumps(value, ensure_ascii=False)
    raise layout("a value of type " + type(value).__name__)


def flow_item_text(value):
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9:._-]*", value):
        try:
            if yaml.safe_load("[%s]" % value) == [value]:
                return value
        except yaml.YAMLError:
            pass
        return json.dumps(value, ensure_ascii=False)
    return json.dumps(value, ensure_ascii=False) if isinstance(value, str) else scalar_text(value)


def flow_text(items):
    return "[" + ", ".join(flow_item_text(i) for i in items) + "]"


def replace_value(line, key, new):
    match = re.match("^( *" + re.escape(key) + r":)([ \t]+)(.*)$", line)
    if not match:
        raise layout("%s has no inline value" % key)
    head, gap, rest = match.groups()
    span = _value_span(rest)
    tail = rest[span:]
    if not re.fullmatch(r"[ \t]*(#.*)?", tail):
        raise layout("text after the value of " + key)
    is_flow = rest.startswith("[")
    if isinstance(new, list) != is_flow:
        raise layout("%s changes between a list and a scalar" % key)
    return head + gap + (flow_text(new) if is_flow else scalar_text(new)) + tail


def edit_hosts_text(text, host, changes):
    lines = split_lines(text)
    for key, value in changes:
        path = ["hosts", host] + key.split(".")
        idx = locate(lines, path)
        lines[idx] = replace_value(lines[idx], path[-1], value)
    return "\n".join(lines)


def _all_ids(doc):
    ids = set()
    for section in LIST_SECTIONS:
        for item in doc.get(section) or []:
            ids.add(item["id"])
    return ids


def _declared(doc):
    return set(doc.get("groups") or {}) | set(doc.get("tags") or {})


def _selector_list(doc, value, where):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SELECTORS:
        raise invalid("%s must hold 1 to %d selectors" % (where, MAX_SELECTORS))
    if not all(isinstance(s, str) for s in value) or len(set(value)) != len(value):
        raise invalid("%s must hold distinct strings" % where)
    for selector in value:
        if selector == "*" or selector.startswith("autogroup:"):
            raise refused("%s: %s is a wildcard selector" % (where, shown(selector)))
        if selector not in _declared(doc):
            raise refused("%s: %s is not a declared group or tag" % (where, shown(selector)))
        tag = (doc.get("tags") or {}).get(selector)
        if tag is not None and tag.get("legacy") is True:
            raise refused("%s: %s is a legacy tag" % (where, shown(selector)))
    return list(value)


def _new_id(doc, value, where):
    if not isinstance(value, str) or not RULE_ID_RE.fullmatch(value):
        raise invalid("%s: id must match [a-z0-9][a-z0-9-]{0,47}" % where)
    if value in _all_ids(doc):
        raise refused("%s: the id %s is already in use" % (where, value))
    return value


def _description(value, where):
    if not is_text(value):
        raise invalid("%s: description must be 1 to %d printable characters" % (where, MAX_TEXT))
    return value


def _list_at(doc, path, create=False):
    if path[0] == "tests":
        if doc.get("tests") is None:
            if not create:
                return []
            doc["tests"] = {}
        holder, key = doc["tests"], path[1]
    else:
        holder, key = doc, path[0]
    if holder.get(key) is None:
        if not create:
            return []
        holder[key] = []
    return holder[key]


def apply_primitive(doc, primitive):
    action, path, payload = primitive
    items = _list_at(doc, path, create=action == "append")
    if action == "append":
        items.append(copy.deepcopy(payload))
        return
    if action == "delete_id":
        keep = [i for i in items if i.get("id") != payload]
    else:
        keep = [i for i in items if i != payload]
    if len(keep) == len(items):
        raise layout("nothing to remove at " + ".".join(path))
    items[:] = keep


def expand_ops(doc, ops, today):
    """Validates the operations in order, each against the document as the one before leaves it.

    Returns (primitives, new document). The primitives are the only vocabulary the text editor knows:
    ("append", path, item), ("delete_id", path, id) and ("delete_item", path, item).
    """
    work = copy.deepcopy(doc)
    primitives = []
    added = set()

    def emit(action, path, payload):
        primitive = (action, path, payload)
        apply_primitive(work, primitive)
        primitives.append(primitive)

    for number, op in enumerate(ops, 1):
        where = "op %d (%s)" % (number, op["op"])
        if op["op"] == "add_grant":
            add_grant(work, op, where, emit)
            added.add(op["id"])
        elif op["op"] == "add_ssh_rule":
            add_ssh_rule(work, op, where, emit)
            added.add(op["id"])
        elif op["op"] == "add_exception":
            add_exception(work, op, where, emit, today)
        else:
            revoke(work, op, where, emit, added)
    return primitives, work


def _tests_of(work, kind):
    return (work.get("tests") or {}).get(kind) or []


def add_grant(work, op, where, emit):
    rule_id = _new_id(work, op["id"], where)
    src = _selector_list(work, op["src"], where + " src")
    dst = _selector_list(work, op["dst"], where + " dst")
    if not isinstance(op["proto"], str) or op["proto"] not in ("tcp", "udp"):
        raise invalid("%s: proto must be tcp or udp" % where)
    ports = op["ports"]
    if not isinstance(ports, list) or not 1 <= len(ports) <= MAX_PORTS or not all(is_int(p) and 1 <= p <= 65535 for p in ports) or len(set(ports)) != len(ports):
        raise invalid("%s: ports must be 1 to %d distinct integers from 1 to 65535" % (where, MAX_PORTS))
    item = {"id": rule_id}
    if "description" in op:
        item["description"] = _description(op["description"], where)
    item.update({"src": src, "dst": dst, "proto": op["proto"], "ports": list(ports)})
    emit("append", ("grants",), item)
    test = {"src": src[0], "dst": dst[0], "proto": op["proto"], "port": ports[0]}
    if test not in _tests_of(work, "accept"):
        emit("append", ("tests", "accept"), test)


def known_users(work):
    users = set()
    for rule in work.get("ssh_rules") or []:
        users.update(u for u in rule["users"] if isinstance(u, str))
    return users - set(NEVER_USERS)


def add_ssh_rule(work, op, where, emit):
    rule_id = _new_id(work, op["id"], where)
    src = _selector_list(work, op["src"], where + " src")
    dst = _selector_list(work, op["dst"], where + " dst")
    users = op["users"]
    if not isinstance(users, list) or not 1 <= len(users) <= MAX_USERS or not all(isinstance(u, str) for u in users) or len(set(users)) != len(users):
        raise invalid("%s: users must hold 1 to %d distinct user names" % (where, MAX_USERS))
    for user in users:
        if user in NEVER_USERS:
            raise refused("%s: %s can never be a login user" % (where, shown(user)))
        if not USER_RE.fullmatch(user):
            raise invalid("%s: %s is not a plain user name" % (where, shown(user)))
        if user not in known_users(work):
            raise refused("%s: %s is not a user that an existing ssh rule already lists" % (where, shown(user)))
    action = op["action"]
    if not isinstance(action, str) or action not in ("accept", "check"):
        raise invalid("%s: action must be accept or check" % where)
    period = op.get("check_period")
    if action == "check":
        if not isinstance(period, str) or not PERIOD_RE.fullmatch(period):
            raise invalid("%s: check needs check_period such as 12h or always" % where)
    elif "check_period" in op:
        raise invalid("%s: check_period needs action check" % where)
    item = {"id": rule_id}
    if "description" in op:
        item["description"] = _description(op["description"], where)
    item.update({"src": src, "dst": dst, "users": list(users), "action": action})
    if action == "check":
        item["check_period"] = period
    emit("append", ("ssh_rules",), item)
    accept = {"src": src[0], "dst": dst[0], "user": users[0]}
    if action == "check":
        accept["action"] = "check"
    if accept not in _tests_of(work, "ssh_accept"):
        emit("append", ("tests", "ssh_accept"), accept)
    for s in src:
        for d in dst:
            deny = {"src": s, "dst": d, "user": "root"}
            if deny not in _tests_of(work, "ssh_deny"):
                emit("append", ("tests", "ssh_deny"), deny)


def add_exception(work, op, where, emit, today):
    exc_id = _new_id(work, op["id"], where)
    rule = op["rule"]
    rule_ids = {r["id"] for section in ("grants", "ssh_rules") for r in work.get(section) or []}
    if not isinstance(rule, str) or rule not in rule_ids:
        raise refused("%s: %s is not a grant or ssh rule (add the rule in an earlier op)" % (where, shown(rule)))
    if not is_text(op["reason"]):
        raise invalid("%s: reason must be 1 to %d printable characters" % (where, MAX_TEXT))
    expires = op["expires"]
    if not isinstance(expires, str) or not DATE_RE.fullmatch(expires):
        raise invalid("%s: expires must be an ISO date (YYYY-MM-DD)" % where)
    try:
        date = datetime.date.fromisoformat(expires)
    except ValueError:
        raise invalid("%s: expires is not a real date" % where) from None
    if date <= today:
        raise refused("%s: expires must be in the future" % where)
    if date > today + datetime.timedelta(days=MAX_EXCEPTION_DAYS):
        raise refused("%s: expires must be at most %d days from today" % (where, MAX_EXCEPTION_DAYS))
    emit("append", ("exceptions",), {"id": exc_id, "rule": rule, "reason": op["reason"], "expires": expires})


def covers(rule_selector, query):
    if rule_selector == "*" or rule_selector == query:
        return True
    if rule_selector == "autogroup:member":
        return query.startswith("group:") or "@" in query
    if rule_selector == "autogroup:tagged":
        return query.startswith("tag:")
    return False


def _port_matches(spec, port):
    if spec == "*":
        return True
    text = str(spec)
    if "-" in text:
        low, high = text.split("-", 1)
        return int(low) <= port <= int(high)
    return int(text) == port


def grant_satisfies(rule, test):
    return (
        any(covers(s, test["src"]) for s in rule["src"])
        and any(covers(d, test["dst"]) for d in rule["dst"])
        and rule.get("proto", "tcp") in ("any", test.get("proto", "tcp"))
        and any(_port_matches(p, test["port"]) for p in rule["ports"])
    )


def ssh_satisfies(rule, test):
    users = rule["users"]
    return (
        any(covers(s, test["src"]) for s in rule["src"])
        and any(covers(d, test["dst"]) for d in rule["dst"])
        and (test["user"] in users or ("autogroup:nonroot" in users and test["user"] != "root"))
        and rule["action"] == test.get("action", "accept")
    )


def revoke(work, op, where, emit, added):
    rule_id = op["rule"]
    if not isinstance(rule_id, str):
        raise invalid("%s: rule must be a rule id" % where)
    if rule_id in added:
        raise invalid("%s: a request cannot revoke a rule it adds" % where)
    if any(r["id"] == rule_id for r in work.get("legacy_rules") or []):
        raise refused("%s: %s is a legacy rule; the panel never revokes those" % (where, shown(rule_id)))
    section = next((s for s in ("grants", "ssh_rules") if any(r["id"] == rule_id for r in work.get(s) or [])), None)
    if section is None:
        raise refused("%s: %s is not a grant or ssh rule" % (where, shown(rule_id)))
    rule = next(r for r in work[section] if r["id"] == rule_id)
    for exc in list(work.get("exceptions") or []):
        if exc["rule"] == rule_id:
            emit("delete_id", ("exceptions",), exc["id"])
    emit("delete_id", (section,), rule_id)
    kind, satisfies = ("accept", grant_satisfies) if section == "grants" else ("ssh_accept", ssh_satisfies)
    remaining = work.get(section) or []
    for test in list(_tests_of(work, kind)):
        if satisfies(rule, test) and not any(satisfies(r, test) for r in remaining) and test["src"] not in PROTECTED_SOURCES:
            emit("delete_item", ("tests", kind), test)


def _header(line, name):
    match = re.match("^( *)" + re.escape(name) + r":[ \t]*(\[\])?[ \t]*(#.*)?$", line)
    if not match:
        raise layout("%s has an inline value this editor does not handle" % name)
    return match.group(1), bool(match.group(2)), match.group(3)


def _find_list(lines, path, create):
    if path[0] == "tests":
        return _find_child(lines, _find_child(lines, None, "tests"), path[1])
    idx = _find_child(lines, None, path[0], optional=True)
    if idx is None and create:
        tests = _find_child(lines, None, "tests", optional=True)
        idx = len(lines) - 1 if tests is None else tests
        lines[idx:idx] = [path[0] + ":", ""]
    return idx


def _items(lines, hdr):
    end = _block_end(lines, hdr)
    first = next((j for j in range(hdr + 1, end) if _is_content(lines[j])), None)
    if first is None:
        return []
    indent = _indent(lines[first])
    starts = []
    for j in range(hdr + 1, end):
        if not _is_content(lines[j]) or _indent(lines[j]) != indent:
            continue
        if not re.match(r"^ *-(?:[ \t]|$)", lines[j]):
            raise layout("a list that this editor does not handle")
        starts.append(j)
    out = []
    for n, start in enumerate(starts):
        stop = starts[n + 1] if n + 1 < len(starts) else end
        while stop > start + 1 and (not lines[stop - 1].strip() or (not _is_content(lines[stop - 1]) and _indent(lines[stop - 1]) <= indent)):
            stop -= 1
        out.append((start, stop, indent))
    return out


def _parse_item(lines, start, stop, indent):
    parsed = yaml.safe_load("\n".join(line[indent:] for line in lines[start:stop]))
    if not isinstance(parsed, list) or len(parsed) != 1 or not isinstance(parsed[0], dict):
        raise layout("a list item that is not a mapping")
    return parsed[0]


def render_item(path, item, indent):
    pad = " " * indent
    if path[0] == "tests":
        return [pad + "- " + render_test(path[1], item)]
    keys = {
        "grants": ("id", "description", "src", "dst", "proto", "ports"),
        "ssh_rules": ("id", "description", "src", "dst", "users", "action", "check_period"),
        "exceptions": ("id", "rule", "reason", "expires"),
    }[path[0]]
    out = []
    for key in keys:
        if key not in item:
            continue
        value = item[key]
        if isinstance(value, list):
            text = flow_text(value)
        elif key in ("description", "reason", "expires"):
            text = json.dumps(value, ensure_ascii=False)
        else:
            text = scalar_text(value)
        out.append("%s%s%s: %s" % (pad, "- " if not out else "  ", key, text))
    return out


def render_test(kind, item):
    order = {
        "accept": ("src", "dst", "proto", "port"),
        "ssh_accept": ("src", "dst", "user", "action"),
        "ssh_deny": ("src", "dst", "user"),
    }[kind]
    parts = []
    for key in order:
        if key in item:
            text = json.dumps(item[key]) if key in ("src", "dst") else scalar_text(item[key])
            parts.append("%s: %s" % (key, text))
    return "{" + ", ".join(parts) + "}"


def _append(lines, path, item):
    hdr = _find_list(lines, path, create=True)
    pad, is_empty_flow, comment = _header(lines[hdr], path[-1])
    if is_empty_flow:
        lines[hdr] = pad + path[-1] + ":" + ("  " + comment if comment else "")
    items = _items(lines, hdr)
    if items:
        indent, at = items[0][2], items[-1][1]
    else:
        indent, at = len(pad) + 2, hdr + 1
    lines[at:at] = render_item(path, item, indent)


def _delete(lines, path, matcher):
    hdr = _find_list(lines, path, create=False)
    if hdr is None:
        raise layout("nothing to remove at " + ".".join(path))
    items = _items(lines, hdr)
    doomed = [(s, e) for s, e, ind in items if matcher(_parse_item(lines, s, e, ind))]
    if not doomed:
        raise layout("nothing to remove at " + ".".join(path))
    for start, stop in reversed(doomed):
        del lines[start:stop]
    if len(doomed) == len(items):
        pad, _, comment = _header(lines[hdr], path[-1])
        lines[hdr] = pad + path[-1] + ": []" + ("  " + comment if comment else "")


def edit_access_text(text, primitives):
    lines = split_lines(text)
    for action, path, payload in primitives:
        if action == "append":
            _append(lines, path, payload)
        elif action == "delete_id":
            _delete(lines, path, lambda item, wanted=payload: item.get("id") == wanted)
        else:
            _delete(lines, path, lambda item, wanted=payload: item == wanted)
    return "\n".join(lines)


def normalized(doc):
    out = copy.deepcopy(doc)
    for section in LIST_SECTIONS:
        if not out.get(section):
            out.pop(section, None)
    tests = out.get("tests")
    if isinstance(tests, dict):
        for kind in TEST_KINDS:
            if not tests.get(kind):
                tests.pop(kind, None)
    return out


def verify_text(new_text, expected, what):
    try:
        parsed = yaml.safe_load(new_text)
    except yaml.YAMLError:
        raise EditError("edit check failed: the edited %s does not parse" % what) from None
    if normalized(parsed) != normalized(expected):
        raise EditError("edit check failed: the edited %s does not equal the requested document" % what)


def _read(repo, relative):
    try:
        with open(os.path.join(repo, relative), encoding="utf-8", newline="") as handle:
            return handle.read()
    except OSError:
        raise invalid("%s is missing from the checkout" % relative) from None


def _write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def run_hosts(req, repo):
    old_text = _read(repo, HOSTS_FILE)
    old = _load(old_text, "hosts.yml")
    changes = plan_hosts(req, old, _load(_read(repo, ACCESS_FILE), "access.yml"))
    if not changes:
        return None
    new_text = edit_hosts_text(old_text, req["host"], changes)
    verify_text(new_text, apply_hosts(old, req["host"], changes), "hosts.yml")
    names = ",".join(key for key, _ in changes)
    subject = "panel: tailnet %s %s (%s)" % (req["host"], names, req["id"])
    if req["kind"] == "hosts_proposal":
        subject = "panel: tailnet proposal %s (%s %s)" % (req["id"], req["host"], names)
    return (
        HOSTS_FILE,
        new_text,
        subject,
        "requested-by: %s" % req["actor"],
        "host %s keys %s" % (req["host"], names),
    )


def run_access(req, repo, today):
    old_text = _read(repo, ACCESS_FILE)
    old = _load(old_text, "access.yml")
    if not isinstance(old, dict):
        raise invalid("access.yml is not a mapping")
    primitives, expected = expand_ops(old, req["ops"], today)
    new_text = edit_access_text(old_text, primitives)
    verify_text(new_text, expected, "access.yml")
    if new_text == old_text:
        return None
    names = ",".join(dict.fromkeys(op["op"] for op in req["ops"]))
    return (
        ACCESS_FILE,
        new_text,
        "panel: tailnet proposal %s (%s)" % (req["id"], names),
        "requested-by: %s\nreason: %s" % (req["actor"], req["reason"]),
        "ops %s" % names,
    )


def read_request():
    raw = os.environb.get(b"EDIT")
    if not raw:
        raise invalid("EDIT is empty")
    return parse_request(raw)


def command_parse(args):
    req = read_request()
    os.makedirs(args.out, exist_ok=True)
    for key in ("kind", "id", "base", "actor"):
        _write(os.path.join(args.out, key), req[key] + "\n")
    print("request %s is a well-formed %s request" % (req["id"], req["kind"]))


def command_apply(args):
    req = read_request()
    outcome = run_hosts(req, args.repo) if req["kind"] in HOSTS_KINDS else run_access(req, args.repo, today_utc())
    os.makedirs(args.out, exist_ok=True)
    if outcome is None:
        _write(os.path.join(args.out, "result"), "unchanged\n")
        print("request %s changes nothing" % req["id"])
        return
    relative, new_text, subject, body, summary = outcome
    _write(os.path.join(args.repo, relative), new_text)
    _write(os.path.join(args.out, "file"), relative + "\n")
    _write(os.path.join(args.out, "subject"), subject + "\n")
    _write(os.path.join(args.out, "body"), body + "\n")
    _write(os.path.join(args.out, "result"), "changed\n")
    print("request %s: %s" % (req["id"], summary))


def main(argv=None):
    parser = argparse.ArgumentParser(description="panel-tailnet request validation and edits")
    sub = parser.add_subparsers(dest="command", required=True)
    parse = sub.add_parser("parse")
    parse.add_argument("--out", required=True)
    apply = sub.add_parser("apply")
    apply.add_argument("--repo", required=True)
    apply.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    try:
        {"parse": command_parse, "apply": command_apply}[args.command](args)
    except EditError as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
