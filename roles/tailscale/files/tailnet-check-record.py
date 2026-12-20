#!/usr/bin/python3 -I
"""Record one operator result from a client, as root, through sudo.

Protocol: no arguments; one JSON object on stdin, at most 2048 bytes, of one of two kinds.

A peer-check result:
{"schema": 1, "kind": "check", "check": "<id>", "type": "<type>", "target": "<host>", "ok": true,
 "reason": "ok", "ran_at": <epoch seconds>}. The id, type and target must match a line of the
rendered allowlist (/etc/tailnet/check-ids), the reason must belong to the vocabulary and agree
with ok, and ran_at may be at most 300 seconds ahead of this host's clock and not older than the
result already recorded.

The apply of the access policy, sent by `make record-applied`:
{"schema": 1, "kind": "policy_applied", "revision": "<7 to 40 hex>", "applied_at": <epoch seconds>,
 "access_sha256": "<64 hex>"}. applied_at may be at most 300 seconds ahead of this host's clock and
not older than the apply already recorded; the same time with different content is refused.

The only file it ever replaces is tailnet_recorded.prom, which holds both: a record of one kind
keeps what the other kind recorded.
"""
import fcntl
import json
import os
import sys
import time

sys.path.insert(0, "/usr/local/lib/tailnet")
sys.path.append(os.path.dirname(os.path.realpath(__file__)))

import tailnet_prom as prom

ALLOWLIST = "/etc/tailnet/check-ids"
TEXTFILE_DIR = "/var/lib/node_exporter/textfile"
PROM_NAME = "tailnet_recorded.prom"
MAX_BYTES = 2048
FUTURE_SLACK = 300
KEYS = {"schema", "kind", "check", "type", "target", "ok", "reason", "ran_at"}
POLICY_KEYS = {"schema", "kind", "revision", "applied_at", "access_sha256"}
SOURCE = "operator"


class Rejected(Exception):
    pass


def reject(message):
    raise Rejected(message)


def pairs_hook(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        reject("duplicate key")
    return dict(pairs)


def read_allowlist(handle):
    allowed = {}
    for line in handle.read().splitlines():
        parts = line.split()
        if len(parts) != 4 or not parts[3].isdigit():
            continue
        cid, kind, target, max_age = parts[0], parts[1], parts[2], int(parts[3])
        if prom.ID_RE.match(cid) and kind in prom.TYPES and prom.NAME_RE.match(target):
            allowed[cid] = {"type": kind, "target": target, "max_age": max_age}
    return allowed


def shape(raw, now):
    if len(raw) > MAX_BYTES:
        reject("input too large")
    try:
        text = raw.decode("utf-8")
        doc = json.loads(text, object_pairs_hook=pairs_hook)
    except (UnicodeDecodeError, ValueError, RecursionError):
        reject("not valid JSON")
    if not isinstance(doc, dict):
        reject("not an object")
    if doc.get("kind") == "policy_applied":
        return shape_policy(doc, now)
    if set(doc) != KEYS:
        reject("fields do not match the schema")
    if type(doc["schema"]) is not int or doc["schema"] != 1:
        reject("unsupported schema")
    if doc["kind"] != "check":
        reject("unsupported kind")
    for field in ("check", "type", "target", "reason"):
        if not isinstance(doc[field], str):
            reject("%s is not a string" % field)
    if type(doc["ok"]) is not bool:
        reject("ok is not a boolean")
    if type(doc["ran_at"]) is not int:
        reject("ran_at is not an integer")
    if doc["type"] not in prom.TYPES:
        reject("unknown type")
    if doc["reason"] not in prom.REASONS:
        reject("unknown reason")
    if doc["ok"] != (doc["reason"] == "ok"):
        reject("reason does not agree with ok")
    if doc["ran_at"] <= 0:
        reject("ran_at is not positive")
    if doc["ran_at"] > now + FUTURE_SLACK:
        reject("ran_at is in the future")
    return doc


def shape_policy(doc, now):
    if set(doc) != POLICY_KEYS:
        reject("fields do not match the schema")
    if type(doc["schema"]) is not int or doc["schema"] != 1:
        reject("unsupported schema")
    for field in ("revision", "access_sha256"):
        if not isinstance(doc[field], str):
            reject("%s is not a string" % field)
    if not prom.REVISION_RE.fullmatch(doc["revision"]):
        reject("revision is not a git revision")
    if not prom.SHA256_RE.fullmatch(doc["access_sha256"]):
        reject("access_sha256 is not a sha256")
    if type(doc["applied_at"]) is not int:
        reject("applied_at is not an integer")
    if doc["applied_at"] <= 0:
        reject("applied_at is not positive")
    if doc["applied_at"] > now + FUTURE_SLACK:
        reject("applied_at is in the future")
    return doc


def authorize(doc, allowed):
    entry = allowed.get(doc["check"])
    if entry is None:
        reject("unknown check id")
    if doc["type"] != entry["type"]:
        reject("type does not match the check")
    if doc["target"] != entry["target"]:
        reject("target does not match the check")
    return entry


def merge(previous, allowed, doc, entry):
    current = {cid: item for cid, item in previous.items() if cid in allowed}
    for cid, item in current.items():
        item["max_age"] = allowed[cid]["max_age"]
    old = current.get(doc["check"])
    if old is not None and doc["ran_at"] < old["last_run"]:
        reject("older than the recorded result")
    last_ok = doc["ran_at"] if doc["ok"] else (old or {}).get("last_ok")
    current[doc["check"]] = {
        "id": doc["check"],
        "type": doc["type"],
        "target": doc["target"],
        "ok": doc["ok"],
        "reason": doc["reason"],
        "last_run": doc["ran_at"],
        "last_ok": last_ok,
        "max_age": entry["max_age"],
    }
    return list(current.values())


def merge_policy(previous, doc):
    if previous is not None:
        if doc["applied_at"] < previous["applied_at"]:
            reject("older than the recorded apply")
        same = doc["revision"] == previous["revision"] and doc["access_sha256"] == previous["access_sha256"]
        if doc["applied_at"] == previous["applied_at"] and not same:
            reject("conflicts with the apply recorded at the same time")
    return {"revision": doc["revision"], "access_sha256": doc["access_sha256"], "applied_at": doc["applied_at"]}


def record(raw, allowlist_path=ALLOWLIST, textfile_dir=TEXTFILE_DIR, now=None):
    now = int(time.time()) if now is None else now
    doc = shape(raw, now)
    with open(allowlist_path) as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        path = os.path.join(textfile_dir, PROM_NAME)
        text = prom.read_text(path)
        checks = list(prom.parse_checks(text).values())
        policy = prom.parse_policy(text)
        if doc["kind"] == "policy_applied":
            policy = merge_policy(policy, doc)
            name = doc["revision"]
        else:
            allowed = read_allowlist(handle)
            entry = authorize(doc, allowed)
            checks = merge({item["id"]: item for item in checks}, allowed, doc, entry)
            name = doc["check"]
        prom.write_atomic(textfile_dir, PROM_NAME, prom.render_checks(checks, source=SOURCE) + prom.render_policy(policy))
    return name


def main(argv, stdin=None):
    if len(argv) > 1:
        sys.stderr.write("tailnet-check-record: no arguments are accepted\n")
        return 2
    source = stdin if stdin is not None else sys.stdin.buffer
    raw = source.read(MAX_BYTES + 1)
    try:
        record(raw)
    except Rejected as exc:
        sys.stderr.write("tailnet-check-record: rejected: %s\n" % exc)
        return 2
    except OSError as exc:
        sys.stderr.write("tailnet-check-record: cannot write: %s\n" % exc.__class__.__name__)
        return 3
    sys.stdout.write("recorded\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
