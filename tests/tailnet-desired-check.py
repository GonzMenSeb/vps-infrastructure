#!/usr/bin/env python3
"""Validates the desired tailnet state: infra/tailnet/hosts.yml and, when it exists, access.yml.

Exits non-zero with one line per problem. Needs PyYAML (Ansible's own interpreter has it).
"""
import ipaddress
import pathlib
import re
import sys

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
HOSTS = ROOT / "infra/tailnet/hosts.yml"
ACCESS = ROOT / "infra/tailnet/access.yml"
INVENTORY = ROOT / "inventory.yml"
ROLES = {"production", "agent", "ci"}
CHECK_TYPES = {"identity", "reachability", "key_expiry", "ssh", "session"}
NAME_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
TAG_RE = re.compile(r"^tag:[a-z0-9-]+$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
HOST_KEYS = {"kind", "role", "name", "tags", "apply", "prefs", "key"}
PREF_KEYS = {"ssh", "accept_dns", "accept_routes", "advertise_routes", "advertise_exit_node", "exit_node", "shields_up"}
DOC_NETS = [ipaddress.ip_network(spec) for spec in ((0xC0000200, 24), (0xC6336400, 24), (0xCB007100, 24), (0x7F000000, 8), (0, 8))]
TAILNET_SUFFIX = ".".join(("", "ts", "net"))
KEY_PREFIX = "tskey" + "-"
IPV4_RE = re.compile(r"(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])")
EMAIL_RE = re.compile(r"[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")
problems = []


def bad(message):
    problems.append(message)


def load(path):
    try:
        return yaml.safe_load(path.read_text())
    except (OSError, yaml.YAMLError) as exc:
        bad("%s: cannot read (%s)" % (path.relative_to(ROOT), exc.__class__.__name__))
        return None


def hygiene(path):
    text = path.read_text()
    for match in IPV4_RE.findall(text):
        try:
            addr = ipaddress.ip_address(match)
        except ValueError:
            continue
        if not any(addr in net for net in DOC_NETS):
            bad("%s: a real-looking address (%s)" % (path.relative_to(ROOT), match))
    if EMAIL_RE.search(text):
        bad("%s: an email address" % path.relative_to(ROOT))
    if TAILNET_SUFFIX in text or KEY_PREFIX in text:
        bad("%s: a tailnet name or key" % path.relative_to(ROOT))


def check_hosts(doc, inventory_hosts):
    if not isinstance(doc, dict) or doc.get("schema_version") != 1:
        bad("hosts.yml: schema_version must be 1")
        return {}
    extra = set(doc) - {"schema_version", "tailnet", "hosts", "checks"}
    if extra:
        bad("hosts.yml: unknown top-level keys %s" % sorted(extra))
    hosts = doc.get("hosts")
    if not isinstance(hosts, dict) or not hosts:
        bad("hosts.yml: hosts must be a non-empty map")
        return {}
    for key, host in hosts.items():
        where = "hosts.%s" % key
        if key not in inventory_hosts:
            bad("%s: not an inventory host" % where)
        if not isinstance(host, dict):
            bad("%s: must be a map" % where)
            continue
        if set(host) - HOST_KEYS:
            bad("%s: unknown keys %s" % (where, sorted(set(host) - HOST_KEYS)))
        if host.get("kind") != "managed":
            bad("%s: kind must be managed (personal clients and external hosts never appear here)" % where)
        if host.get("role") not in ROLES:
            bad("%s: role must be one of %s" % (where, sorted(ROLES)))
        if not NAME_RE.match(str(host.get("name", ""))):
            bad("%s: name is not a valid MagicDNS label" % where)
        tags = host.get("tags")
        if not isinstance(tags, list) or not tags or not all(isinstance(t, str) and TAG_RE.match(t) for t in tags):
            bad("%s: tags must be a non-empty list of tag:<name>" % where)
        if host.get("apply") not in ("observe", "adopt"):
            bad("%s: apply must be observe or adopt" % where)
        prefs = host.get("prefs")
        if not isinstance(prefs, dict):
            bad("%s: prefs must be a map" % where)
            continue
        if set(prefs) - PREF_KEYS:
            bad("%s.prefs: unknown keys %s" % (where, sorted(set(prefs) - PREF_KEYS)))
        if not isinstance(prefs.get("ssh"), dict) or prefs["ssh"].get("mode") not in ("tailscale", "openssh"):
            bad("%s.prefs.ssh.mode must be tailscale or openssh" % where)
        for name in ("accept_dns", "accept_routes", "advertise_exit_node", "shields_up"):
            if name in prefs and not isinstance(prefs[name], bool):
                bad("%s.prefs.%s must be a boolean" % (where, name))
        if "advertise_routes" in prefs:
            routes = prefs["advertise_routes"]
            if not isinstance(routes, list):
                bad("%s.prefs.advertise_routes must be a list" % where)
            else:
                for route in routes:
                    try:
                        ipaddress.ip_network(str(route))
                    except ValueError:
                        bad("%s.prefs.advertise_routes: %r is not a CIDR" % (where, route))
        if prefs.get("exit_node", "") != "":
            bad("%s.prefs.exit_node: only the empty value (no exit node) is supported" % where)
        key = host.get("key")
        if not isinstance(key, dict) or key.get("expiry") not in ("enabled", "disabled"):
            bad("%s.key.expiry must be enabled or disabled" % where)
        else:
            warn, crit = key.get("warn_days"), key.get("critical_days")
            if not (isinstance(warn, int) and isinstance(crit, int) and warn > crit > 0):
                bad("%s.key: warn_days must be greater than critical_days, both positive integers" % where)
    seen = set()
    for check in doc.get("checks") or []:
        cid = check.get("id", "")
        where = "checks.%s" % cid
        if not ID_RE.match(str(cid)) or cid in seen:
            bad("%s: id missing, malformed or duplicated" % where)
        seen.add(cid)
        if check.get("type") not in CHECK_TYPES:
            bad("%s: type must be one of %s" % (where, sorted(CHECK_TYPES)))
        if check.get("source") not in set(hosts) | {"operator"}:
            bad("%s: source must be a managed host or operator" % where)
        if check.get("type") != "key_expiry" and check.get("target") not in hosts:
            bad("%s: target must be a managed host" % where)
        if check.get("type") in ("ssh", "session") and not check.get("user"):
            bad("%s: ssh and session checks name the login user" % where)
        if check.get("schedule") not in ("timer", "manual"):
            bad("%s: schedule must be timer or manual" % where)
        if check.get("schedule") == "timer" and check.get("source") == "operator":
            bad("%s: a timer cannot run on operator" % where)
        if not (isinstance(check.get("max_age"), int) and check["max_age"] >= 60):
            bad("%s: max_age must be an integer of at least 60 seconds" % where)
    return hosts


def check_cross(hosts, access):
    if not isinstance(access, dict):
        return
    catalog = access.get("tags") or {}
    for key, host in hosts.items():
        for tag in host.get("tags") or []:
            if tag not in catalog:
                bad("hosts.%s: %s is not in the tag catalog of access.yml" % (key, tag))
            elif catalog[tag].get("role") not in (host.get("role"), "integration", "capability"):
                bad("hosts.%s: %s belongs to role %s, not %s" % (key, tag, catalog[tag].get("role"), host.get("role")))
        if host.get("tags") and not any((catalog.get(tag) or {}).get("role") == host.get("role") for tag in host["tags"]):
            bad("hosts.%s: needs at least one tag with the %s role" % (key, host.get("role")))


def main():
    inventory = load(INVENTORY) or {}
    inventory_hosts = set(((inventory.get("all") or {}).get("hosts") or {}).keys())
    if not HOSTS.exists():
        bad("infra/tailnet/hosts.yml is missing")
    else:
        hygiene(HOSTS)
        hosts = check_hosts(load(HOSTS), inventory_hosts)
        if ACCESS.exists() and hosts:
            hygiene(ACCESS)
            check_cross(hosts, load(ACCESS))
    for line in problems:
        print(line)
    if problems:
        sys.exit(1)
    print("tailnet desired state: ok")


if __name__ == "__main__":
    main()
