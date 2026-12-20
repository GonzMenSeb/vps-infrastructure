#!/usr/bin/env python3
"""A stand-in for the Tailscale API in front of a Headscale lab server, for tests/tailnet-replace-lab.sh only.

It speaks the few API v2 calls the enrollment tools make (OAuth token, auth key, devices, rename, tags, expire,
delete, authorize) and executes them with `docker exec <headscale> headscale ...`. It exists so the real
tailnet_api.py, mint_key.py, TailscaleApiDriver and the enrollment playbook run end to end in the lab; it proves the
plumbing, not that the real API behaves the same. It binds to loopback, logs only method, path and verdicts (never a
secret, token or key) and checks that tokens carry the scope each call needs.
"""
import argparse
import json
import subprocess
import sys
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--hs-container", required=True)
parser.add_argument("--client-id", required=True)
parser.add_argument("--secret-file", required=True)
parser.add_argument("--portfile", required=True)
parser.add_argument("--log", required=True)
parser.add_argument("--suffix", default="lab.test")
args = parser.parse_args()
SECRET = open(args.secret_file).read().strip()
TOKENS = {}
LOCK = threading.Lock()


def headscale(*argv):
    done = subprocess.run(["docker", "exec", args.hs_container, "headscale", *argv, "-o", "json"], capture_output=True, text=True, timeout=60, check=False)
    if done.returncode != 0:
        raise RuntimeError(done.stdout.strip() or done.stderr.strip())
    return json.loads(done.stdout) if done.stdout.strip() else None


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if seconds and seconds > 0 else None


def device(node):
    expiry = (node.get("expiry") or {}).get("seconds") or 0
    seen = (node.get("last_seen") or {}).get("seconds") or 0
    return {
        "nodeId": str(node["id"]),
        "id": str(node["id"]),
        "name": "%s.%s" % (node.get("given_name") or node.get("name"), args.suffix),
        "hostname": node.get("name"),
        "tags": node.get("tags") or [],
        "authorized": True,
        "connectedToControl": bool(node.get("online")),
        "keyExpiryDisabled": not expiry,
        "expires": iso(expiry),
        "lastSeen": iso(seen),
    }


def log(line):
    with LOCK, open(args.log, "a") as handle:
        handle.write(line + "\n")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *unused):
        pass

    def reply(self, status, payload=None):
        data = b"" if payload is None else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def handle_any(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode() if length else ""
        path = urllib.parse.urlsplit(self.path).path
        verdict = self.route(path, body)
        log("%s %s %s" % (self.command, path, verdict))

    def route(self, path, body):
        if path == "/api/v2/oauth/token":
            form = dict(urllib.parse.parse_qsl(body))
            if form.get("grant_type") != "client_credentials" or form.get("client_id") != args.client_id or form.get("client_secret") != SECRET:
                self.reply(401, {"error": "invalid_client"})
                return "401"
            token = "lab-token-%d" % (len(TOKENS) + 1)
            TOKENS[token] = {"scopes": form.get("scope", "").split(), "tags": form.get("tags", "").split()}
            self.reply(200, {"access_token": token, "token_type": "Bearer", "expires_in": 3600, "scope": form.get("scope", "")})
            return "200 scopes=%s" % form.get("scope", "")
        grant = TOKENS.get(self.headers.get("Authorization", "")[7:])
        if grant is None:
            self.reply(401, {"message": "unauthorized"})
            return "401"
        data = json.loads(body) if body else {}
        parts = path.strip("/").split("/")
        try:
            if path == "/api/v2/tailnet/-/keys" and self.command == "POST":
                return self.need(grant, "auth_keys") or self.mint(grant, data)
            if path == "/api/v2/tailnet/-/devices" and self.command == "GET":
                return self.need(grant, "devices:core:read") or self.ok({"devices": [device(n) for n in (headscale("nodes", "list") or [])]})
            if parts[:3] == ["api", "v2", "device"] and len(parts) >= 4:
                node_id = parts[3]
                if len(parts) == 4 and self.command == "GET":
                    nodes = [n for n in (headscale("nodes", "list") or []) if str(n["id"]) == node_id]
                    if self.need(grant, "devices:core:read"):
                        return "403"
                    return self.ok(device(nodes[0])) if nodes else self.deny(404, "device not found")
                if self.need(grant, "devices:core"):
                    return "403"
                if len(parts) == 4 and self.command == "DELETE":
                    headscale("nodes", "delete", "-i", node_id, "--force")
                elif parts[4:] == ["name"]:
                    headscale("nodes", "rename", "-i", node_id, data["name"].split(".")[0])
                elif parts[4:] == ["tags"]:
                    headscale("nodes", "tag", "-i", node_id, "-t", ",".join(data["tags"]))
                elif parts[4:] == ["expire"]:
                    headscale("nodes", "expire", "-i", node_id)
                elif parts[4:] == ["authorized"]:
                    pass
                else:
                    return self.deny(404, "not found")
                return self.ok(None)
        except RuntimeError as exc:
            return self.deny(400, str(exc)[:200])
        return self.deny(404, "not found")

    def need(self, grant, scope):
        if scope in grant["scopes"] or (scope == "devices:core:read" and "devices:core" in grant["scopes"]):
            return None
        self.reply(403, {"message": "token lacks scope %s" % scope})
        return "403 missing %s" % scope

    def deny(self, status, message):
        self.reply(status, {"message": message})
        return str(status)

    def ok(self, payload):
        self.reply(200, payload)
        return "200"

    def mint(self, grant, data):
        create = data["capabilities"]["devices"]["create"]
        tags = create.get("tags") or []
        if create.get("reusable") or create.get("ephemeral") or len(tags) != 1 or tags != grant["tags"]:
            return self.deny(403, "tags not allowed for this token")
        made = headscale("preauthkeys", "create", "--user", "1", "--tags", tags[0], "--expiration", "%ds" % int(data["expirySeconds"]))
        create = dict(create, tags=tags)
        self.reply(200, {"id": "k%s" % made["id"], "key": made["key"], "expirySeconds": data["expirySeconds"], "capabilities": {"devices": {"create": create}}})
        return "200 key minted tag=%s ttl=%s" % (tags[0], data["expirySeconds"])

    do_GET = do_POST = do_DELETE = handle_any


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(args.portfile, "w") as handle:
    handle.write(str(server.server_address[1]))
try:
    server.serve_forever(poll_interval=0.2)
except KeyboardInterrupt:
    sys.exit(0)
