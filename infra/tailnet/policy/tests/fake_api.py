#!/usr/bin/env python3
import argparse
import hashlib
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

TOKEN = "fake-access-token-0001"


def make_handler(cfg):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def record(self, body, extra=None):
            entry = {
                "method": self.command,
                "path": urlparse(self.path).path,
                "query": urlparse(self.path).query,
                "bearer": self.headers.get("Authorization") == f"Bearer {TOKEN}",
                "content_type": self.headers.get("Content-Type", ""),
                "body_sha256": hashlib.sha256(body).hexdigest(),
                "body_bytes": len(body),
            }
            entry.update(extra or {})
            with cfg.lock, open(cfg.log, "a") as fh:
                fh.write(json.dumps(entry, sort_keys=True) + "\n")

        def send(self, code, payload, raw=False):
            data = payload if raw else json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            path = urlparse(self.path).path
            if path == "/api/v2/oauth/token":
                form = parse_qs(body.decode())
                ok = (
                    form.get("client_id") == [cfg.client_id]
                    and form.get("client_secret") == [cfg.client_secret]
                    and form.get("grant_type") == ["client_credentials"]
                )
                self.record(body, {"fields": sorted(form), "scope": (form.get("scope") or [""])[0], "granted": ok})
                if not ok:
                    return self.send(401, {"error": "invalid_client"})
                return self.send(200, {"access_token": TOKEN, "token_type": "Bearer", "expires_in": 3600})
            if path.endswith("/acl/validate"):
                self.record(body)
                if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    return self.send(401, {"message": "unauthorized"})
                try:
                    json.loads(body)
                except ValueError:
                    return self.send(400, {"message": "invalid policy"})
                if cfg.reject_validate:
                    return self.send(
                        400, {"message": "test(s) failed", "data": [{"user": "synthetic", "errors": ["synthetic test failure"]}]}
                    )
                return self.send(200, {})
            self.record(body)
            return self.send(404, {"message": "not found"})

        def do_GET(self):
            path = urlparse(self.path).path
            self.record(b"")
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                return self.send(401, {"message": "unauthorized"})
            if path.endswith("/acl"):
                if cfg.acl_status != 200:
                    return self.send(cfg.acl_status, {"message": "synthetic failure"})
                return self.send(200, Path(cfg.live_policy).read_bytes(), raw=True)
            return self.send(404, {"message": "not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port-file", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--client-id", default="fake-client-id")
    parser.add_argument("--client-secret", default="fake-client-secret")
    parser.add_argument("--live-policy", required=True)
    parser.add_argument("--reject-validate", action="store_true")
    parser.add_argument("--acl-status", type=int, default=200)
    cfg = parser.parse_args()
    cfg.lock = threading.Lock()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(cfg))
    Path(cfg.port_file).write_text(str(server.server_address[1]))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
