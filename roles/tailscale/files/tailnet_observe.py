#!/usr/bin/env python3
"""Observe one host's tailnet state and classify it against the desired state.

Read-only: it runs `tailscale status --json` and `tailscale debug prefs`, never anything that
changes the daemon. Input (JSON on stdin): {"desired": {...}, "pins": {...}, "retries": 3,
"retry_delay": 5, "timeout": 15, "now": <epoch>, "expose_pin": false}. Output: one JSON object.
With --raw FILE it classifies a recorded capture instead of running the CLI.
"""
import hashlib
import json
import shutil
import subprocess
import sys
import time
from datetime import datetime

SCHEMA = 1
SETTINGS = (
    "hostname",
    "tags",
    "ssh_mode",
    "accept_dns",
    "accept_routes",
    "advertise_routes",
    "advertise_exit_node",
    "exit_node",
    "shields_up",
    "key_expiry",
)
ALWAYS_OWNED = {"hostname", "tags", "key_expiry"}
CONVERGIBLE = {
    "hostname",
    "ssh_mode",
    "accept_dns",
    "accept_routes",
    "advertise_routes",
    "advertise_exit_node",
    "exit_node",
    "shields_up",
}
LOCKOUT_PRONE = {"hostname", "ssh_mode", "accept_dns", "shields_up", "exit_node"}
PREF_KEYS = {
    "ssh_mode": ("ssh", "mode"),
    "accept_dns": ("accept_dns",),
    "accept_routes": ("accept_routes",),
    "advertise_routes": ("advertise_routes",),
    "advertise_exit_node": ("advertise_exit_node",),
    "exit_node": ("exit_node",),
    "shields_up": ("shields_up",),
}
DEFAULT_ROUTES = {"0.0.0.0/0", "::/0"}
NEXT_ACTION = {
    "healthy": "none",
    "drift": "fix_drift",
    "not_installed": "install_package",
    "daemon_down": "restore_daemon",
    "new_host": "enroll_new_host",
    "key_expired": "reauthenticate_expired_key",
    "pending_approval": "approve_device",
    "stopped": "start_tailscale",
    "transient_outage": "wait_retry",
    "name_conflict": "resolve_name_conflict",
    "identity_mismatch": "investigate_identity",
    "unknown": "investigate_identity",
}
STATES = tuple(NEXT_ACTION)


def sha256(value):
    return hashlib.sha256(value.encode()).hexdigest()


def run(argv, timeout):
    try:
        done = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except OSError as exc:
        return None, exc.__class__.__name__
    if done.returncode != 0:
        return None, "exit_%d" % done.returncode
    return done.stdout, None


def capture(timeout):
    binary = shutil.which("tailscale")
    raw = {"binary": binary is not None, "version": None, "status": None, "status_error": None, "prefs": None, "unit_active": None}
    if binary is None:
        return raw
    out, _ = run([binary, "version"], timeout)
    raw["version"] = out.splitlines()[0] if out else None
    out, err = run([binary, "status", "--json"], timeout)
    if out is None:
        raw["status_error"] = err
    else:
        try:
            raw["status"] = json.loads(out)
        except ValueError:
            raw["status_error"] = "bad_json"
    out, _ = run([binary, "debug", "prefs"], timeout)
    if out is not None:
        try:
            raw["prefs"] = json.loads(out)
        except ValueError:
            raw["prefs"] = None
    if shutil.which("systemctl"):
        out, _ = run(["systemctl", "is-active", "tailscaled"], timeout)
        raw["unit_active"] = out is not None and out.strip() == "active"
    return raw


def label(dns_name):
    return (dns_name or "").split(".")[0].lower()


def suffix(dns_name):
    parts = (dns_name or "").rstrip(".").split(".", 1)
    return parts[1].lower() if len(parts) == 2 else ""


def parse_time(value):
    if not value or value.startswith("0001-"):
        return None
    base = value.replace("Z", "+00:00")
    if "." in base:
        head, rest = base.split(".", 1)
        tz = rest[next((i for i, c in enumerate(rest) if not c.isdigit()), len(rest)):]
        base = head + tz
    try:
        return int(datetime.fromisoformat(base).timestamp())
    except ValueError:
        return None


def desired_pref(desired, setting):
    path = PREF_KEYS.get(setting)
    if path is None:
        return False, None
    node = desired.get("prefs") or {}
    for key in path:
        if not isinstance(node, dict) or key not in node:
            return False, None
        node = node[key]
    return True, node


def observed_settings(status, prefs, self_node):
    prefs = prefs or {}
    routes = prefs.get("AdvertiseRoutes") or []
    exit_ad = DEFAULT_ROUTES.issubset(set(routes))
    out = {
        "hostname": label(self_node.get("DNSName")) or None,
        "tags": sorted(self_node.get("Tags") or []),
        "ssh_mode": None if "RunSSH" not in prefs else ("tailscale" if prefs["RunSSH"] else "openssh"),
        "accept_dns": prefs.get("CorpDNS"),
        "accept_routes": prefs.get("RouteAll"),
        "advertise_routes": sorted(r for r in routes if r not in DEFAULT_ROUTES) if "AdvertiseRoutes" in prefs else None,
        "advertise_exit_node": exit_ad if "AdvertiseRoutes" in prefs else None,
        "exit_node": None if "ExitNodeID" not in prefs else ("set" if (prefs.get("ExitNodeID") or prefs.get("ExitNodeIP")) else ""),
        "shields_up": prefs.get("ShieldsUp"),
        "key_expiry": "enabled" if self_node.get("KeyExpiry") and not str(self_node.get("KeyExpiry")).startswith("0001-") else "disabled",
    }
    return out


def flag_for(setting, value):
    if setting == "hostname":
        return "--hostname=%s" % value
    if setting == "ssh_mode":
        return "--ssh=%s" % ("true" if value == "tailscale" else "false")
    if setting == "accept_dns":
        return "--accept-dns=%s" % str(bool(value)).lower()
    if setting == "accept_routes":
        return "--accept-routes=%s" % str(bool(value)).lower()
    if setting == "advertise_routes":
        return "--advertise-routes=%s" % ",".join(value or [])
    if setting == "advertise_exit_node":
        return "--advertise-exit-node=%s" % str(bool(value)).lower()
    if setting == "exit_node":
        return "--exit-node="
    if setting == "shields_up":
        return "--shields-up=%s" % str(bool(value)).lower()
    return None


def classify(raw, desired, pins, now, expose_pin=False):
    desired = desired or {}
    pins = pins or {}
    name = (desired.get("name") or "").lower()
    status = raw.get("status")
    prefs = raw.get("prefs")
    obs = {
        "schema": SCHEMA,
        "observed_at": now,
        "name": name,
        "state": "unknown",
        "reason": "",
        "next_action": "investigate_identity",
        "backend": None,
        "version": None,
        "identity": {"pinned": bool(pins.get("node_id_sha256")), "node_id_fp": None, "match": None, "tailnet_pinned": bool(pins.get("tailnet_sha256")), "tailnet_match": None},
        "key": {"expiry_enabled": None, "expires_in_seconds": None, "state": "unknown"},
        "settings": {},
        "plan": [],
        "peers": {"visible": 0, "online": 0},
        "health_warnings": 0,
        "warnings": [],
    }
    if raw.get("version"):
        obs["version"] = raw["version"].split("-")[0].strip()

    def done(state, reason):
        obs["state"] = state
        obs["reason"] = reason
        obs["next_action"] = NEXT_ACTION[state]
        return obs

    if not raw.get("binary"):
        return done("not_installed", "no_binary")
    if status is None:
        if raw.get("unit_active"):
            return done("transient_outage", "daemon_unresponsive")
        return done("daemon_down", raw.get("status_error") or "no_status")

    backend = status.get("BackendState") or ""
    obs["backend"] = backend
    if status.get("Version") and not obs["version"]:
        obs["version"] = status["Version"].split("-")[0]
    self_node = status.get("Self") or {}
    peers = status.get("Peer") or {}
    obs["peers"] = {"visible": len(peers), "online": sum(1 for p in peers.values() if p.get("Online"))}
    obs["health_warnings"] = len(status.get("Health") or [])
    if obs["health_warnings"]:
        obs["warnings"].append("health_warnings")

    node_id = self_node.get("ID") or ""
    tailnet = (status.get("CurrentTailnet") or {}).get("MagicDNSSuffix") or suffix(self_node.get("DNSName"))
    mismatch = None
    if node_id:
        digest = sha256(node_id)
        obs["identity"]["node_id_fp"] = digest[:8]
        if expose_pin:
            obs["identity"]["node_id_sha256"] = digest
        if pins.get("node_id_sha256"):
            obs["identity"]["match"] = digest == pins["node_id_sha256"].lower()
            if not obs["identity"]["match"]:
                mismatch = "node_id"
        else:
            obs["warnings"].append("identity_unpinned")
    if tailnet:
        tdigest = sha256(tailnet.rstrip(".").lower())
        if expose_pin:
            obs["identity"]["tailnet_sha256"] = tdigest
        if pins.get("tailnet_sha256"):
            obs["identity"]["tailnet_match"] = tdigest == pins["tailnet_sha256"].lower()
            if not obs["identity"]["tailnet_match"]:
                mismatch = mismatch or "tailnet"
        else:
            obs["warnings"].append("tailnet_unpinned")
    if mismatch:
        return done("identity_mismatch", mismatch)

    have_key = bool(status.get("HaveNodeKey"))
    if backend == "NeedsLogin":
        if have_key:
            return done("key_expired", "expired" if self_node.get("Expired") else "needs_login")
        return done("new_host", "no_node_key")
    if backend == "NeedsMachineAuth":
        return done("pending_approval", "needs_machine_auth")
    if backend == "Stopped":
        return done("stopped", "stopped")
    if backend != "Running":
        return done("transient_outage", "backend_" + (backend.lower() or "empty"))

    expiry = parse_time(self_node.get("KeyExpiry"))
    key = obs["key"]
    key["expiry_enabled"] = expiry is not None
    key_policy = desired.get("key") or {}
    if expiry is None:
        key["state"] = "none"
    else:
        remaining = expiry - now
        key["expires_in_seconds"] = remaining
        warn = int(key_policy.get("warn_days", 30)) * 86400
        crit = int(key_policy.get("critical_days", 7)) * 86400
        key["state"] = "expired" if remaining <= 0 else "critical" if remaining <= crit else "warn" if remaining <= warn else "ok"
        if key["state"] in ("warn", "critical", "expired"):
            obs["warnings"].append("key_" + key["state"])

    observed = observed_settings(status, prefs, self_node)
    want = {
        "hostname": name or None,
        "tags": sorted(desired.get("tags") or []),
        "key_expiry": (key_policy.get("expiry") or None),
    }
    for setting in SETTINGS:
        if setting in ALWAYS_OWNED:
            owned, value = True, want[setting]
        else:
            owned, value = desired_pref(desired, setting)
        if setting == "advertise_routes" and owned:
            value = sorted(value or [])
        have = observed[setting]
        ok = None
        if owned and value is not None:
            ok = None if have is None else have == value
        obs["settings"][setting] = {
            "owned": bool(owned and value is not None),
            "convergible": setting in CONVERGIBLE,
            "lockout_prone": setting in LOCKOUT_PRONE,
            "desired": value if owned else None,
            "observed": have,
            "ok": ok,
        }
    if not self_node.get("Online", True):
        return done("transient_outage", "control_unreachable")

    own_label = label(self_node.get("DNSName"))
    host_pref = (prefs or {}).get("Hostname") or self_node.get("HostName") or ""
    if name and own_label and own_label != name and host_pref.lower() == name:
        obs["settings"]["hostname"]["ok"] = False
        return done("name_conflict", "suffixed_name" if own_label.startswith(name + "-") else "renamed_by_control")

    drifted = [s for s, v in obs["settings"].items() if v["owned"] and v["ok"] is False]
    for setting in drifted:
        info = obs["settings"][setting]
        if info["convergible"]:
            obs["plan"].append({
                "setting": setting,
                "flag": flag_for(setting, info["desired"]),
                "previous": previous_flag(setting, info["observed"], prefs),
                "lockout_prone": info["lockout_prone"],
            })
    if drifted:
        return done("drift", ",".join(drifted))
    return done("healthy", "ok")


def previous_flag(setting, observed, prefs):
    if setting == "hostname":
        return "--hostname=%s" % ((prefs or {}).get("Hostname") or "")
    if setting == "exit_node":
        return None
    return flag_for(setting, observed)


def main(argv):
    raw_file = None
    if "--raw" in argv:
        raw_file = argv[argv.index("--raw") + 1]
    request = json.load(sys.stdin) if not sys.stdin.isatty() else {}
    desired = request.get("desired") or {}
    pins = request.get("pins") or {}
    timeout = int(request.get("timeout", 15))
    retries = int(request.get("retries", 0))
    delay = float(request.get("retry_delay", 5))
    expose = bool(request.get("expose_pin", False))
    attempt = 0
    while True:
        if raw_file:
            with open(raw_file) as handle:
                raw = json.load(handle)
        else:
            raw = capture(timeout)
        now = int(request.get("now") or time.time())
        obs = classify(raw, desired, pins, now, expose)
        if obs["state"] != "transient_outage" or attempt >= retries or raw_file:
            break
        attempt += 1
        time.sleep(delay)
    obs["attempts"] = attempt + 1
    json.dump(obs, sys.stdout, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv[1:])
