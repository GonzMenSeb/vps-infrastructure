#!/usr/bin/env python3
"""Write this host's tailnet observation and peer-check results for the node_exporter textfile collector.

Read-only toward Tailscale: it only runs `tailscale version`, `status --json`, `debug prefs` and `ping`.
It observes once, classifies the state with tailnet_observe, runs the timer checks listed in the
desired file, and replaces tailnet.prom atomically. Metric label values never carry a MagicDNS name,
address, key, node ID or tailnet name: only short host names, check ids and 8-hex fingerprints.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import tailnet_observe as observe
import tailnet_prom as prom

DEFAULT_DESIRED = "/etc/tailnet/desired.json"
DEFAULT_DIR = "/var/lib/node_exporter/textfile"
PROM_NAME = "tailnet.prom"
RUNNABLE_STATES = ("healthy", "drift", "name_conflict")
TIMER_TYPES = ("identity", "reachability", "key_expiry")
SAFE_VALUE = re.compile(r"[^A-Za-z0-9:_.,+-]")
HELP = {
    "tailnet_observed_timestamp_seconds": "Unix time of the latest tailnet observation.",
    "tailnet_observed_state": "1 for the current lifecycle state, 0 for every other.",
    "tailnet_node_info": "Daemon backend, client version and SSH mode as observed.",
    "tailnet_identity_info": "Short fingerprint of the device identity and whether it is pinned.",
    "tailnet_identity_ok": "1 when the device matches its pin, 0 when it does not; absent while unpinned.",
    "tailnet_key_expiry_seconds": "Seconds until the node key expires, negative once expired; absent without expiry.",
    "tailnet_key_expiry_warn_seconds": "Warn threshold of the key expiry policy in seconds.",
    "tailnet_key_expiry_critical_seconds": "Critical threshold of the key expiry policy in seconds.",
    "tailnet_setting_ok": "1 when an owned setting equals the desired state, 0 on drift.",
    "tailnet_setting_info": "Desired and observed value of every setting.",
    "tailnet_peers": "Peers in the netmap by kind: visible or online.",
    "tailnet_health_warnings": "Number of daemon health warnings.",
    "tailnet_next_action_info": "The next safe action for the current state.",
}


def clean(value, limit=64):
    text = SAFE_VALUE.sub("_", str(value))[:limit]
    return text or "unknown"


def fingerprint(value):
    return observe.sha256(value)[:8]


def load_desired(path):
    with open(path) as handle:
        doc = json.load(handle)
    doc.setdefault("desired", {})
    doc.setdefault("names", {})
    pins = doc.setdefault("pins", {})
    pins.setdefault("hosts", {})
    doc.setdefault("checks", [])
    return doc


def pins_for(raw, doc):
    status = raw.get("status") or {}
    self_node = status.get("Self") or {}
    wanted = {}
    pinned = doc["pins"]["hosts"].get(doc.get("host", ""), "")
    node_id = self_node.get("ID") or ""
    if pinned and node_id:
        digest = observe.sha256(node_id)
        wanted["node_id_sha256"] = digest if digest[:8] == pinned.lower() else pinned.lower() + "0" * 56
    elif pinned:
        wanted["node_id_sha256"] = pinned.lower() + "0" * 56
    tailnet_fp = doc["pins"].get("tailnet", "")
    tailnet = (status.get("CurrentTailnet") or {}).get("MagicDNSSuffix") or observe.suffix(self_node.get("DNSName"))
    if tailnet_fp and tailnet:
        digest = observe.sha256(tailnet.rstrip(".").lower())
        wanted["tailnet_sha256"] = digest if digest[:8] == tailnet_fp.lower() else tailnet_fp.lower() + "0" * 56
    elif tailnet_fp:
        wanted["tailnet_sha256"] = tailnet_fp.lower() + "0" * 56
    return wanted


def tailscale_ping(name, timeout=5):
    binary = shutil.which("tailscale")
    if binary is None:
        return "skipped"
    try:
        done = subprocess.run(
            [binary, "ping", "--c", "1", "--timeout=%ds" % timeout, name],
            capture_output=True,
            text=True,
            timeout=timeout + 10,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return "timeout"
    except OSError:
        return "skipped"
    if done.returncode == 0 and any(line.startswith("pong") for line in done.stdout.splitlines()):
        return "ok"
    return "unreachable"


def check_identity(check, raw, doc):
    target = check["target"]
    pin = doc["pins"]["hosts"].get(target, "")
    if not pin:
        return "skipped"
    name = doc["names"].get(target) or target
    status = raw.get("status") or {}
    nodes = [status.get("Self") or {}] + list((status.get("Peer") or {}).values())
    holder = next((node for node in nodes if observe.label(node.get("DNSName")) == name), None)
    if holder is None:
        return "unreachable"
    node_id = holder.get("ID") or ""
    if node_id and fingerprint(node_id) == pin.lower():
        return "ok"
    return "identity_mismatch"


def check_reachability(check, doc, ping):
    target = check["target"]
    name = doc["names"].get(target) or target
    if target == doc.get("host"):
        return "skipped"
    return ping(name)


def check_key_expiry(obs):
    state = obs["key"]["state"]
    if state in ("ok", "none"):
        return "ok"
    if state in ("warn", "critical", "expired"):
        return "key_expiring"
    return "skipped"


def run_checks(raw, obs, doc, now, ping, previous):
    results = []
    runnable = obs["state"] in RUNNABLE_STATES and bool(raw.get("status"))
    for check in doc["checks"]:
        if check.get("type") not in TIMER_TYPES or check.get("schedule", "timer") != "timer":
            continue
        kind = check["type"]
        target = check.get("target") or doc.get("host", "")
        entry = dict(check, target=target)
        if not runnable:
            reason = "skipped"
        elif kind == "identity":
            reason = check_identity(entry, raw, doc)
        elif kind == "reachability":
            reason = check_reachability(entry, doc, ping)
        else:
            reason = check_key_expiry(obs)
        prior = previous.get(check["id"], {})
        last_ok = now if reason == "ok" else prior.get("last_ok")
        results.append(
            {
                "id": check["id"],
                "type": kind,
                "target": target,
                "ok": reason == "ok",
                "reason": reason,
                "last_run": now,
                "last_ok": last_ok,
                "max_age": int(check.get("max_age", 900)),
            }
        )
    return results


def setting_text(setting, value):
    if value is None:
        return "unknown"
    if setting == "advertise_routes":
        return "none" if not value else "%d_routes" % len(value)
    if setting == "tags":
        return ",".join(value) if value else "none"
    if isinstance(value, bool):
        return "true" if value else "false"
    if value == "":
        return "none"
    return str(value)


def key_seconds(raw, obs, now):
    seconds = obs["key"]["expires_in_seconds"]
    if seconds is not None:
        return seconds
    if obs["state"] == "key_expired":
        expiry = observe.parse_time(((raw.get("status") or {}).get("Self") or {}).get("KeyExpiry"))
        if expiry is not None:
            return expiry - now
    return None


def render(obs, raw, doc, results, now):
    out = []

    def head(name):
        out.append("# HELP %s %s" % (name, HELP[name]))
        out.append("# TYPE %s gauge" % name)

    head("tailnet_observed_timestamp_seconds")
    out.append("tailnet_observed_timestamp_seconds %d" % now)
    head("tailnet_observed_state")
    for state in observe.STATES:
        out.append("tailnet_observed_state%s %d" % (prom.labels(state=state), 1 if obs["state"] == state else 0))
    settings = obs["settings"]
    head("tailnet_node_info")
    ssh_mode = (settings.get("ssh_mode") or {}).get("observed")
    out.append(
        "tailnet_node_info%s 1"
        % prom.labels(backend=clean(obs["backend"] or "none"), version=clean(obs["version"] or "unknown"), ssh_mode=clean(ssh_mode or "unknown"))
    )
    identity = obs["identity"]
    pinned = identity["pinned"] or identity["tailnet_pinned"]
    head("tailnet_identity_info")
    out.append("tailnet_identity_info%s 1" % prom.labels(node_id_fp=clean(identity["node_id_fp"] or "none"), pinned="1" if pinned else "0"))
    matches = [value for value in (identity["match"], identity["tailnet_match"]) if value is not None]
    if matches:
        head("tailnet_identity_ok")
        out.append("tailnet_identity_ok %d" % (1 if all(matches) else 0))
    seconds = key_seconds(raw, obs, now)
    if seconds is not None:
        head("tailnet_key_expiry_seconds")
        out.append("tailnet_key_expiry_seconds %d" % seconds)
    policy = doc["desired"].get("key") or {}
    if policy.get("warn_days") is not None and policy.get("critical_days") is not None:
        head("tailnet_key_expiry_warn_seconds")
        out.append("tailnet_key_expiry_warn_seconds %d" % (int(policy["warn_days"]) * 86400))
        head("tailnet_key_expiry_critical_seconds")
        out.append("tailnet_key_expiry_critical_seconds %d" % (int(policy["critical_days"]) * 86400))
    owned = [(name, info) for name, info in settings.items() if info["owned"] and info["ok"] is not None]
    if owned:
        head("tailnet_setting_ok")
        for name, info in owned:
            out.append("tailnet_setting_ok%s %d" % (prom.labels(setting=name), 1 if info["ok"] else 0))
    if settings:
        head("tailnet_setting_info")
        for name in observe.SETTINGS:
            info = settings.get(name)
            if info is None:
                continue
            desired = setting_text(name, info["desired"]) if info["owned"] else "unowned"
            out.append(
                "tailnet_setting_info%s 1"
                % prom.labels(setting=name, desired=clean(desired), observed=clean(setting_text(name, info["observed"])))
            )
    if obs["backend"] == "Running":
        head("tailnet_peers")
        for kind in ("visible", "online"):
            out.append("tailnet_peers%s %d" % (prom.labels(kind=kind), obs["peers"][kind]))
    if obs["backend"] is not None:
        head("tailnet_health_warnings")
        out.append("tailnet_health_warnings %d" % obs["health_warnings"])
    head("tailnet_next_action_info")
    out.append("tailnet_next_action_info%s 1" % prom.labels(action=obs["next_action"]))
    text = "\n".join(out) + "\n"
    return text + prom.render_checks(results)


def unknown_obs(now, doc):
    return {
        "schema": observe.SCHEMA,
        "observed_at": now,
        "name": doc["desired"].get("name", ""),
        "state": "unknown",
        "reason": "classifier_failed",
        "next_action": observe.NEXT_ACTION["unknown"],
        "backend": None,
        "version": None,
        "identity": {"pinned": False, "node_id_fp": None, "match": None, "tailnet_pinned": False, "tailnet_match": None},
        "key": {"expiry_enabled": None, "expires_in_seconds": None, "state": "unknown"},
        "settings": {},
        "plan": [],
        "peers": {"visible": 0, "online": 0},
        "health_warnings": 0,
        "warnings": ["classifier_failed"],
    }


def build(raw, doc, now, ping=tailscale_ping, previous=None):
    try:
        obs = observe.classify(raw, doc["desired"], pins_for(raw, doc), now)
    except Exception:
        obs, raw = unknown_obs(now, doc), {}
    results = run_checks(raw, obs, doc, now, ping, previous or {})
    return obs, results, render(obs, raw, doc, results, now)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--desired", default=DEFAULT_DESIRED)
    parser.add_argument("--textfile-dir", default=DEFAULT_DIR)
    parser.add_argument("--timeout", type=int, default=15)
    parser.add_argument("--raw", help="classify a recorded capture instead of running the CLI")
    parser.add_argument("--stdout", action="store_true", help="print instead of writing the textfile")
    args = parser.parse_args(argv)
    doc = load_desired(args.desired)
    if args.raw:
        with open(args.raw) as handle:
            raw = json.load(handle)
    else:
        raw = observe.capture(args.timeout)
    path = os.path.join(args.textfile_dir, PROM_NAME)
    try:
        with open(path) as handle:
            previous = prom.parse_checks(handle.read())
    except OSError:
        previous = {}
    now = int(time.time())
    _, _, text = build(raw, doc, now, previous=previous)
    if args.stdout:
        sys.stdout.write(text)
        return 0
    prom.write_atomic(args.textfile_dir, PROM_NAME, text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
