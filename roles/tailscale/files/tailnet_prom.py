"""Shared vocabulary and textfile helpers for the tailnet reporting scripts.

Used by tailnet_report.py (the timer) and tailnet-check-record (the sudo wrapper), so both
write the same check series with the same HELP text: node_exporter's textfile collector
merges families of the same name across files and rejects differing HELP.
"""
import os
import re
import stat
import tempfile

REASONS = (
    "ok",
    "timeout",
    "unreachable",
    "identity_mismatch",
    "ssh_refused",
    "root_allowed",
    "session_lost",
    "skipped",
    "key_expiring",
)
TYPES = ("identity", "reachability", "key_expiry", "ssh", "session")
REVISION_RE = re.compile(r"[0-9a-f]{7,40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
NAME_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")

FAMILIES = (
    ("tailnet_check_ok", "1 when the latest run of the peer check succeeded, 0 when it did not (reason skipped: not run)."),
    ("tailnet_check_last_run_timestamp_seconds", "Unix time of the latest run of the peer check."),
    ("tailnet_check_last_ok_timestamp_seconds", "Unix time of the last successful run of the peer check."),
    ("tailnet_check_info", "The reason of the latest run of the peer check."),
    ("tailnet_check_max_age_seconds", "Seconds after which a result of the peer check is stale."),
    ("tailnet_policy_applied_info", "The git revision and the access.yml hash of the policy the protected apply last wrote."),
    ("tailnet_policy_applied_timestamp_seconds", "Unix time at which the protected apply last wrote the policy."),
)
CHECK_LINE = re.compile(r"^(tailnet_check_[a-z_]+)\{([^{}]*)\} ([0-9]+)$")
POLICY_INFO_LINE = re.compile(r"^tailnet_policy_applied_info\{([^{}]*)\} 1$")
POLICY_TIME_LINE = re.compile(r"^tailnet_policy_applied_timestamp_seconds ([0-9]+)$")
LABEL = re.compile(r'([a-z_][a-z0-9_]*)="([^"\\]*)"')


def esc(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def labels(**pairs):
    return "{" + ",".join('%s="%s"' % (key, esc(value)) for key, value in pairs.items()) + "}"


def family_header(name):
    for family, text in FAMILIES:
        if family == name:
            return ["# HELP %s %s" % (name, text), "# TYPE %s gauge" % name]
    raise KeyError(name)


def render_checks(results, source=None):
    results = sorted(results, key=lambda item: item["id"])
    if not results:
        return ""
    lines = []

    def series(name, rows):
        if rows:
            lines.extend(family_header(name))
            lines.extend(rows)

    def tag(item, **extra):
        pairs = {"check": item["id"], "target": item["target"], "type": item["type"]}
        pairs.update(extra)
        if source:
            pairs["source"] = source
        return labels(**pairs)

    series("tailnet_check_ok", ["tailnet_check_ok%s %d" % (tag(item), 1 if item["ok"] else 0) for item in results])
    series("tailnet_check_last_run_timestamp_seconds", ["tailnet_check_last_run_timestamp_seconds%s %d" % (tag(item), item["last_run"]) for item in results])
    series(
        "tailnet_check_last_ok_timestamp_seconds",
        ["tailnet_check_last_ok_timestamp_seconds%s %d" % (tag(item), item["last_ok"]) for item in results if item.get("last_ok")],
    )
    series("tailnet_check_info", ["tailnet_check_info%s 1" % tag(item, reason=item["reason"]) for item in results])
    series("tailnet_check_max_age_seconds", ["tailnet_check_max_age_seconds%s %d" % (tag(item), item["max_age"]) for item in results])
    return "\n".join(lines) + "\n"


def parse_checks(text):
    found = {}
    for line in (text or "").splitlines():
        match = CHECK_LINE.match(line)
        if not match:
            continue
        name, raw_labels, value = match.group(1), match.group(2), int(match.group(3))
        pairs = dict(LABEL.findall(raw_labels))
        cid = pairs.get("check")
        if not cid or not ID_RE.match(cid):
            continue
        item = found.setdefault(cid, {"id": cid})
        item["target"] = pairs.get("target", item.get("target", ""))
        item["type"] = pairs.get("type", item.get("type", ""))
        if name == "tailnet_check_ok":
            item["ok"] = value == 1
        elif name == "tailnet_check_last_run_timestamp_seconds":
            item["last_run"] = value
        elif name == "tailnet_check_last_ok_timestamp_seconds":
            item["last_ok"] = value
        elif name == "tailnet_check_max_age_seconds":
            item["max_age"] = value
        elif name == "tailnet_check_info":
            item["reason"] = pairs.get("reason", "")
    complete = {}
    for cid, item in found.items():
        if {"ok", "last_run", "reason", "target", "type"} <= set(item) and item["reason"] in REASONS and item["type"] in TYPES:
            item.setdefault("max_age", 0)
            complete[cid] = item
    return complete


def render_policy(policy):
    if not policy:
        return ""
    lines = family_header("tailnet_policy_applied_info")
    lines.append("tailnet_policy_applied_info%s 1" % labels(revision=policy["revision"], access_sha256=policy["access_sha256"]))
    lines.extend(family_header("tailnet_policy_applied_timestamp_seconds"))
    lines.append("tailnet_policy_applied_timestamp_seconds %d" % policy["applied_at"])
    return "\n".join(lines) + "\n"


def parse_policy(text):
    pairs = None
    applied_at = None
    for line in (text or "").splitlines():
        match = POLICY_INFO_LINE.match(line)
        if match:
            pairs = dict(LABEL.findall(match.group(1)))
            continue
        match = POLICY_TIME_LINE.match(line)
        if match:
            applied_at = int(match.group(1))
    if pairs is None or applied_at is None or applied_at <= 0:
        return None
    revision, access_sha256 = pairs.get("revision", ""), pairs.get("access_sha256", "")
    if not REVISION_RE.fullmatch(revision) or not SHA256_RE.fullmatch(access_sha256):
        return None
    return {"revision": revision, "access_sha256": access_sha256, "applied_at": applied_at}


def read_text(path, limit=1 << 20):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return ""
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return ""
        with os.fdopen(fd, "rb", closefd=False) as handle:
            return handle.read(limit).decode("utf-8", "replace")
    finally:
        os.close(fd)


def write_atomic(directory, name, text, mode=0o644):
    handle, tmp = tempfile.mkstemp(prefix=".tailnet.", dir=directory)
    try:
        os.fchmod(handle, mode)
        with os.fdopen(handle, "w") as out:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, os.path.join(directory, name))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
