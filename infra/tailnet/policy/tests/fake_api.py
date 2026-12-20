#!/usr/bin/env python3
import argparse
import hashlib
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

READ_TOKEN = "fake-access-token-read"
WRITE_TOKEN = "fake-access-token-write"


class State:
    def __init__(self, cfg):
        self.cfg = cfg
        self.lock = threading.Lock()
        self.policy = Path(cfg.live_policy).read_bytes()
        self.etag_n = 1
        self.gets = 0
        self.writes = 0
        self.fail_gets = cfg.fail_gets
        self.drift_after_next_get = False

    @property
    def etag(self):
        return f'"etag-{self.etag_n}"'

    def bump(self, marker):
        self.etag_n += 1
        self.policy = json.dumps({"acls": [], "marker": marker}).encode()


def make_handler(state):
    cfg = state.cfg

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def record(self, body, extra=None):
            auth = self.headers.get("Authorization", "")
            entry = {
                "method": self.command,
                "path": urlparse(self.path).path,
                "query": urlparse(self.path).query,
                "bearer": auth in (f"Bearer {READ_TOKEN}", f"Bearer {WRITE_TOKEN}"),
                "write_token": auth == f"Bearer {WRITE_TOKEN}",
                "content_type": self.headers.get("Content-Type", ""),
                "if_match": self.headers.get("If-Match", ""),
                "body_sha256": hashlib.sha256(body).hexdigest(),
                "body_bytes": len(body),
            }
            entry.update(extra or {})
            with state.lock, open(cfg.log, "a") as fh:
                fh.write(json.dumps(entry, sort_keys=True) + "\n")

        def send(self, code, payload, raw=False, headers=None):
            data = payload if raw else json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(data)

        def authorized(self, write=False):
            auth = self.headers.get("Authorization", "")
            return auth == f"Bearer {WRITE_TOKEN}" if write else auth in (f"Bearer {READ_TOKEN}", f"Bearer {WRITE_TOKEN}")

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            path = urlparse(self.path).path
            if path == "/__control/bump":
                with state.lock:
                    state.bump("bumped")
                return self.send(200, {"etag": state.etag})
            if path == "/__control/touch":
                with state.lock:
                    state.etag_n += 1
                return self.send(200, {"etag": state.etag})
            if path == "/__control/fail-gets":
                with state.lock:
                    state.fail_gets = body.strip() == b"on"
                return self.send(200, {})
            if path == "/__control/drift-after-next-get":
                with state.lock:
                    state.drift_after_next_get = True
                return self.send(200, {})
            if path == "/api/v2/oauth/token":
                form = parse_qs(body.decode())
                ok = (
                    form.get("client_id") == [cfg.client_id]
                    and form.get("client_secret") == [cfg.client_secret]
                    and form.get("grant_type") == ["client_credentials"]
                )
                scope = (form.get("scope") or [""])[0]
                self.record(body, {"fields": sorted(form), "scope": scope, "granted": ok})
                if not ok:
                    return self.send(401, {"error": "invalid_client"})
                token = READ_TOKEN if scope == "policy_file:read" else WRITE_TOKEN
                return self.send(200, {"access_token": token, "token_type": "Bearer", "expires_in": 3600})
            if path.endswith("/acl/validate"):
                self.record(body)
                if not self.authorized():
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
            if path.endswith("/acl"):
                if not self.authorized(write=True):
                    self.record(body, {"outcome": "unauthorized"})
                    return self.send(403 if self.authorized() else 401, {"message": "write scope required"})
                try:
                    json.loads(body)
                except ValueError:
                    self.record(body, {"outcome": "invalid"})
                    return self.send(400, {"message": "invalid policy"})
                with state.lock:
                    wanted = self.headers.get("If-Match")
                    if cfg.write_status != 200:
                        outcome = "refused"
                    elif wanted is not None and wanted != state.etag:
                        outcome = "precondition-failed"
                    else:
                        state.policy = body
                        state.etag_n += 1
                        state.writes += 1
                        outcome = "written"
                    etag = state.etag
                self.record(body, {"outcome": outcome})
                if outcome == "refused":
                    return self.send(cfg.write_status, {"message": "synthetic refusal"})
                if outcome == "precondition-failed":
                    return self.send(412, {"message": "precondition failed"})
                return self.send(200, {}, headers={"ETag": etag})
            self.record(body)
            return self.send(404, {"message": "not found"})

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/__control/state":
                with state.lock:
                    return self.send(200, {"etag": state.etag, "writes": state.writes, "gets": state.gets})
            if path == "/__control/policy":
                with state.lock:
                    return self.send(200, state.policy, raw=True)
            self.record(b"")
            if not self.authorized():
                return self.send(401, {"message": "unauthorized"})
            if path.endswith("/acl"):
                with state.lock:
                    state.gets += 1
                    failing = state.fail_gets or cfg.acl_status != 200
                    policy, etag = state.policy, state.etag
                    if state.drift_after_next_get:
                        state.drift_after_next_get = False
                        state.bump("drifted")
                if failing:
                    return self.send(
                        cfg.acl_status if cfg.acl_status != 200 else 500,
                        {"message": "synthetic failure"},
                        headers={"ETag": etag} if cfg.error_with_etag else {},
                    )
                if cfg.garbage_body:
                    return self.send(200, b"not json at all", raw=True, headers={} if cfg.no_etag else {"ETag": etag})
                return self.send(200, policy, raw=True, headers={} if cfg.no_etag else {"ETag": etag})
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
    parser.add_argument("--fail-gets", action="store_true")
    parser.add_argument("--write-status", type=int, default=200)
    parser.add_argument("--no-etag", action="store_true")
    parser.add_argument("--error-with-etag", action="store_true")
    parser.add_argument("--garbage-body", action="store_true")
    cfg = parser.parse_args()
    state = State(cfg)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    Path(cfg.port_file).write_text(str(server.server_address[1]))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
