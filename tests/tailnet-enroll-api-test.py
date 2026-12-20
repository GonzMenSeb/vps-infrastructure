#!/usr/bin/env python3
"""Offline tests for infra/tailnet/enroll/tailnet_api.py and mint_key.py against a fake Tailscale API on loopback.

No network and no credential: the fake server issues its own synthetic tokens and keys. The checks that matter most
are the refusals (nothing may reach the server) and that the client secret, the access tokens and the minted keys
never leave the one request that needs them.
"""
import importlib.util
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TS = "tskey" + "-"
ROOT = pathlib.Path(__file__).resolve().parent.parent
ENROLL = ROOT / "infra/tailnet/enroll"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


api = load("tailnet_api", ENROLL / "tailnet_api.py")
mint = load("mint_key", ENROLL / "mint_key.py")

CLIENT_ID = "k-synthetic-client"
SECRET = TS + "client-SYNTHETICSECRET0123456789abcdef"
KEY = TS + "auth-SYNTHETICKEY0123456789abcdef"


class Fake:
    def __init__(self):
        self.log = []
        self.tokens = {}
        self.devices = {}
        self.keys = {}
        self.reusable_reply = False
        self.wrong_tags_reply = False
        self.echo_secret_in_error = False
        self.no_key_reply = False
        self.counter = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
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
                entry = {"method": self.command, "path": self.path, "auth": self.headers.get("Authorization", ""), "body": body}
                outer.log.append(entry)
                path = urllib.parse.urlsplit(self.path).path
                if path == "/api/v2/oauth/token":
                    form = dict(urllib.parse.parse_qsl(body))
                    if form.get("grant_type") != "client_credentials" or form.get("client_id") != CLIENT_ID or form.get("client_secret") != SECRET:
                        message = "bad client " + form.get("client_secret", "") if outer.echo_secret_in_error else "bad client"
                        return self.reply(401, {"error": "invalid_client", "error_description": message})
                    outer.counter += 1
                    token = TS + "api-SYNTHETICTOKEN%04d" % outer.counter
                    outer.tokens[token] = {"scopes": form.get("scope", "").split(), "tags": form.get("tags", "").split()}
                    return self.reply(200, {"access_token": token, "token_type": "Bearer", "expires_in": 3600, "scope": form.get("scope", "")})
                bearer = self.headers.get("Authorization", "")
                grant = outer.tokens.get(bearer[7:]) if bearer.startswith("Bearer ") else None
                if grant is None:
                    return self.reply(401, {"message": "unauthorized"})
                need = outer.need(self.command, path)
                if need is None:
                    return self.reply(404, {"message": "not found"})
                if need not in grant["scopes"] and not (need == "devices:core:read" and "devices:core" in grant["scopes"]):
                    msg = "token lacks scope %s" % need
                    if outer.echo_secret_in_error:
                        msg += " for " + bearer
                    return self.reply(403, {"message": msg})
                return outer.route(self, self.command, path, body, grant)

            do_GET = do_POST = do_DELETE = handle_any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = "http://127.0.0.1:%d" % self.server.server_address[1]
        threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    @staticmethod
    def need(method, path):
        if path == "/api/v2/tailnet/-/keys" and method == "POST":
            return "auth_keys"
        if path.startswith("/api/v2/tailnet/-/keys/") and method == "DELETE":
            return "auth_keys"
        if path == "/api/v2/tailnet/-/devices" and method == "GET":
            return "devices:core:read"
        if path.startswith("/api/v2/device/"):
            if method == "GET":
                return "devices:core:read"
            return "devices:core"
        return None

    def route(self, handler, method, path, body, grant):
        data = json.loads(body) if body else {}
        if path == "/api/v2/tailnet/-/keys":
            create = data["capabilities"]["devices"]["create"]
            if grant["tags"] and sorted(create["tags"]) != sorted(grant["tags"]):
                return handler.reply(403, {"message": "tags not allowed for this token"})
            reply_create = dict(create)
            if self.reusable_reply:
                reply_create["reusable"] = True
            if self.wrong_tags_reply:
                reply_create["tags"] = ["tag:production"]
            self.keys["kSYNTHETIC1"] = {"request": data, "revoked": False}
            payload = {"id": "kSYNTHETIC1", "key": KEY, "capabilities": {"devices": {"create": reply_create}}, "expirySeconds": data["expirySeconds"]}
            if self.no_key_reply:
                payload.pop("key")
            return handler.reply(200, payload)
        if path.startswith("/api/v2/tailnet/-/keys/") and method == "DELETE":
            key_id = path.rsplit("/", 1)[1]
            if key_id in self.keys:
                self.keys[key_id]["revoked"] = True
            return handler.reply(200)
        if path == "/api/v2/tailnet/-/devices":
            return handler.reply(200, {"devices": list(self.devices.values())})
        parts = path.split("/")
        device = self.devices.get(parts[4])
        if device is None:
            return handler.reply(404, {"message": "device not found"})
        if len(parts) == 5 and method == "GET":
            return handler.reply(200, device)
        if len(parts) == 5 and method == "DELETE":
            del self.devices[parts[4]]
            return handler.reply(200)
        action = parts[5]
        if action == "name":
            device["name"] = data["name"] + ".tail-synthetic.example"
        elif action == "tags":
            device["tags"] = data["tags"]
        elif action == "expire":
            device["expires"] = "2020-01-01T00:00:00Z"
        elif action == "authorized":
            device["authorized"] = data["authorized"]
        return handler.reply(200)

    def secret_exposure(self, value):
        return [e["method"] + " " + e["path"] for e in self.log if value in e["path"] or value in e["auth"] or (value in e["body"] and e["path"] != "/api/v2/oauth/token")]


class Base(unittest.TestCase):
    def setUp(self):
        self.fake = Fake()
        self.addCleanup(self.fake.close)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.secret_file = pathlib.Path(self.tmp.name) / "secret"
        self.secret_file.write_text(SECRET + "\n")
        os.chmod(self.secret_file, 0o600)
        self.allowed = pathlib.Path(self.tmp.name) / "allowed-tags"
        self.allowed.write_text("tag:candidate\ntag:production\ntag:agent\ntag:ci\n")
        self.env = {"TAILNET_ENROLL_CLIENT_ID": CLIENT_ID, "TAILNET_ENROLL_CLIENT_SECRET_FILE": str(self.secret_file), "TAILNET_API_BASE": self.fake.base}

    def run_mint(self, argv, env=None, terminal=lambda: True):
        out, err = io.StringIO(), io.StringIO()
        code = mint.main(argv, env=dict(self.env if env is None else env), allowed_path=str(self.allowed), terminal=terminal, out=out, err=err)
        return code, out.getvalue(), err.getvalue()

    def client(self):
        return api.Client(CLIENT_ID, SECRET, env=self.env)

    def assert_nothing_sent(self):
        self.assertEqual(self.fake.log, [], "a refusal must not reach the API")


class MintKey(Base):
    def test_prints_only_the_key_and_asks_for_one_single_use_key(self):
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "600"])
        self.assertEqual((code, out, err), (0, KEY + "\n", ""))
        body = self.fake.keys["kSYNTHETIC1"]["request"]
        self.assertEqual(body["capabilities"]["devices"]["create"], {"reusable": False, "ephemeral": False, "preauthorized": True, "tags": ["tag:candidate"]})
        self.assertEqual(body["expirySeconds"], 600)
        self.assertLessEqual(len(body["description"]), 50)

    def test_the_token_is_narrowed_to_the_key_scope_and_tag(self):
        self.run_mint(["--tag", "tag:agent", "--expiry-seconds", "60"])
        token_request = dict(urllib.parse.parse_qsl(self.fake.log[0]["body"]))
        self.assertEqual((token_request["grant_type"], token_request["scope"], token_request["tags"]), ("client_credentials", "auth_keys", "tag:agent"))

    def test_preauthorization_can_be_switched_off(self):
        self.run_mint(["--tag", "tag:ci", "--expiry-seconds", "60", "--no-preauthorized"])
        self.assertFalse(self.fake.keys["kSYNTHETIC1"]["request"]["capabilities"]["devices"]["create"]["preauthorized"])

    def test_dry_run_prints_the_plan_and_sends_nothing(self):
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "600", "--dry-run"])
        self.assertEqual(code, 0)
        self.assertIn("tag=tag:candidate expiry_seconds=600 reusable=false ephemeral=false", out)
        self.assertNotIn(KEY, out + err)
        self.assert_nothing_sent()

    def test_refusals_never_reach_the_api(self):
        cases = {
            "ttl above an hour": ["--tag", "tag:candidate", "--expiry-seconds", "3601"],
            "ttl far above": ["--tag", "tag:candidate", "--expiry-seconds", "7776000"],
            "ttl zero": ["--tag", "tag:candidate", "--expiry-seconds", "0"],
            "ttl negative": ["--tag", "tag:candidate", "--expiry-seconds", "-5"],
            "ttl words": ["--tag", "tag:candidate", "--expiry-seconds", "ten"],
            "ttl missing": ["--tag", "tag:candidate"],
            "tag missing": ["--expiry-seconds", "60"],
            "tag outside the list": ["--tag", "tag:server", "--expiry-seconds", "60"],
            "retired is never minted": ["--tag", "tag:retired", "--expiry-seconds", "60"],
            "not a tag": ["--tag", "candidate", "--expiry-seconds", "60"],
            "two tags": ["--tag", "tag:candidate", "--tag", "tag:agent", "--expiry-seconds", "60"],
            "comma tags": ["--tag", "tag:candidate,tag:agent", "--expiry-seconds", "60"],
            "reusable": ["--tag", "tag:candidate", "--expiry-seconds", "60", "--reusable"],
            "ephemeral": ["--tag", "tag:candidate", "--expiry-seconds", "60", "--ephemeral"],
            "unknown flag": ["--tag", "tag:candidate", "--expiry-seconds", "60", "--force"],
            "abbreviated flag": ["--tag", "tag:candidate", "--expiry-seconds", "60", "--reus"],
        }
        for label, argv in cases.items():
            with self.subTest(label):
                code, out, err = self.run_mint(argv)
                self.assertEqual((code, out), (2, ""), label)
                self.assertEqual(len(err.strip().splitlines()), 1, err)
                self.assertTrue(err.startswith("mint_key: refused: "), err)
        self.assert_nothing_sent()

    def test_ttl_boundary_is_one_hour(self):
        code, out, _ = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "3600"])
        self.assertEqual((code, out), (0, KEY + "\n"))
        self.assertEqual(self.fake.keys["kSYNTHETIC1"]["request"]["expirySeconds"], 3600)

    def test_a_ci_environment_is_refused_even_with_the_operator_flag(self):
        for name in api.CI_VARS:
            with self.subTest(name):
                env = dict(self.env, **{name: "true" if name == "CI" else "https://ci.example.invalid/job/1"})
                code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60", "--yes-i-am-the-operator"], env=env)
                self.assertEqual((code, out), (2, ""))
                self.assertIn("CI environment", err)
                self.assertIn(name, err)
        code, _, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=dict(self.env, TAILNET_OPERATOR_ACK="1", BUILD_ID="7"))
        self.assertEqual(code, 2)
        self.assert_nothing_sent()

    def test_ci_false_is_not_ci(self):
        code, out, _ = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=dict(self.env, CI="false"))
        self.assertEqual((code, out), (0, KEY + "\n"))

    def test_no_terminal_is_refused_unless_the_operator_says_so(self):
        argv = ["--tag", "tag:candidate", "--expiry-seconds", "60"]
        code, out, err = self.run_mint(argv, terminal=lambda: False)
        self.assertEqual((code, out), (2, ""))
        self.assertIn("without a terminal", err)
        self.assert_nothing_sent()
        code, out, _ = self.run_mint(argv + ["--yes-i-am-the-operator"], terminal=lambda: False)
        self.assertEqual((code, out), (0, KEY + "\n"))

    def test_secret_file_permissions(self):
        for mode in (0o640, 0o604, 0o644, 0o660, 0o666, 0o700 | 0o070):
            with self.subTest(oct(mode)):
                os.chmod(self.secret_file, mode)
                code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
                self.assertEqual((code, out), (2, ""))
                self.assertIn("must not be readable by group or others", err)
                self.assertNotIn(SECRET, err)
        self.assert_nothing_sent()
        for mode in (0o600, 0o400):
            os.chmod(self.secret_file, mode)
            code, out, _ = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
            self.assertEqual((code, out), (0, KEY + "\n"))

    def test_credential_problems_name_the_variable_and_never_the_value(self):
        for label, env in {
            "no id": {k: v for k, v in self.env.items() if k != "TAILNET_ENROLL_CLIENT_ID"},
            "bad id": dict(self.env, TAILNET_ENROLL_CLIENT_ID="a b"),
            "no secret": {k: v for k, v in self.env.items() if k != "TAILNET_ENROLL_CLIENT_SECRET_FILE"},
            "both secrets": dict(self.env, TAILNET_ENROLL_CLIENT_SECRET_FD="3"),
            "missing file": dict(self.env, TAILNET_ENROLL_CLIENT_SECRET_FILE=str(self.secret_file) + ".absent"),
        }.items():
            with self.subTest(label):
                code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=env)
                self.assertEqual((code, out), (2, ""))
                self.assertNotIn(SECRET, err)
                self.assertEqual(len(err.strip().splitlines()), 1)
        empty = pathlib.Path(self.tmp.name) / "empty"
        empty.write_text("")
        os.chmod(empty, 0o600)
        code, _, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=dict(self.env, TAILNET_ENROLL_CLIENT_SECRET_FILE=str(empty)))
        self.assertEqual(code, 2)
        self.assert_nothing_sent()

    def test_secret_from_a_descriptor(self):
        read_end, write_end = os.pipe()
        os.write(write_end, (SECRET + "\n").encode())
        os.close(write_end)
        self.addCleanup(lambda: os.close(read_end))
        env = {k: v for k, v in self.env.items() if k != "TAILNET_ENROLL_CLIENT_SECRET_FILE"}
        env["TAILNET_ENROLL_CLIENT_SECRET_FD"] = str(read_end)
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=env)
        self.assertEqual((code, out, err), (0, KEY + "\n", ""))

    def test_the_secret_and_tokens_stay_inside_the_requests_that_need_them(self):
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
        self.assertEqual(code, 0)
        for value in (SECRET, TS + "api-SYNTHETICTOKEN0001"):
            self.assertNotIn(value, out + err)
        self.assertEqual(self.fake.secret_exposure(SECRET), [])
        self.assertEqual([e["path"] for e in self.fake.log if SECRET in e["body"]], ["/api/v2/oauth/token"])
        self.assertEqual([e["method"] + " " + e["path"] for e in self.fake.log if "SYNTHETICTOKEN" in e["auth"]], ["POST /api/v2/tailnet/-/keys"])

    def test_errors_are_one_line_and_redacted(self):
        self.fake.echo_secret_in_error = True
        env = dict(self.env)
        wrong = pathlib.Path(self.tmp.name) / "wrong"
        wrong.write_text(TS + "client-WRONGSECRET0123456789\n")
        os.chmod(wrong, 0o600)
        env["TAILNET_ENROLL_CLIENT_SECRET_FILE"] = str(wrong)
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"], env=env)
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(len(err.strip().splitlines()), 1)
        self.assertNotIn("WRONGSECRET", err)
        self.assertIn("HTTP 401", err)

    def test_a_forbidden_reply_echoing_the_token_is_redacted(self):
        self.fake.echo_secret_in_error = True
        client = self.client()
        with self.assertRaises(api.ApiError) as raised:
            client._call("GET", "/api/v2/tailnet/-/devices", ["dns:read"])
        text = str(raised.exception)
        self.assertIn("HTTP 403", text)
        self.assertNotIn("SYNTHETICTOKEN", text)
        self.assertNotIn(SECRET, text)

    def test_a_reusable_reply_is_refused_revoked_and_not_printed(self):
        self.fake.reusable_reply = True
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
        self.assertEqual((code, out), (2, ""))
        self.assertNotIn(KEY, err)
        self.assertTrue(self.fake.keys["kSYNTHETIC1"]["revoked"])

    def test_a_reply_with_other_tags_is_refused_and_revoked(self):
        self.fake.wrong_tags_reply = True
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
        self.assertEqual((code, out), (2, ""))
        self.assertTrue(self.fake.keys["kSYNTHETIC1"]["revoked"])

    def test_a_reply_without_a_key_fails_cleanly(self):
        self.fake.no_key_reply = True
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("no usable key", err)

    def test_a_dead_server_is_a_one_line_error(self):
        self.fake.close()
        code, out, err = self.run_mint(["--tag", "tag:candidate", "--expiry-seconds", "60"])
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(len(err.strip().splitlines()), 1)
        self.assertNotIn(SECRET, err)

    def test_the_real_script_end_to_end_as_a_subprocess(self):
        env = dict(os.environ, **self.env)
        for name in api.CI_VARS:
            env.pop(name, None)
        env["TAILNET_OPERATOR_ACK"] = "1"
        done = subprocess.run([str(ENROLL / "mint_key.py"), "--tag", "tag:candidate", "--expiry-seconds", "300"], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL, check=False)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, KEY + "\n", ""))
        self.assertTrue(os.access(ENROLL / "mint_key.py", os.X_OK))
        for refusal in (["--tag", "tag:candidate", "--expiry-seconds", "86400"], ["--tag", "tag:server", "--expiry-seconds", "60"]):
            done = subprocess.run([str(ENROLL / "mint_key.py")] + refusal, env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL, check=False)
            self.assertEqual((done.returncode, done.stdout), (2, ""))
        done = subprocess.run([str(ENROLL / "mint_key.py"), "--tag", "tag:candidate", "--expiry-seconds", "60"], env=dict(env, TAILNET_OPERATOR_ACK="", CI="true"), capture_output=True, text=True, stdin=subprocess.DEVNULL, check=False)
        self.assertEqual(done.returncode, 2)


class Terminal(unittest.TestCase):
    def test_an_ancestor_with_a_terminal_counts(self):
        table = {os.getppid(): (500, False), 500: (400, False), 400: (300, True), 300: (1, False)}
        self.assertTrue(api.ancestor_has_terminal(lambda pid: table.get(pid)))

    def test_no_terminal_anywhere_in_the_chain(self):
        table = {os.getppid(): (500, False), 500: (400, False), 400: (1, False)}
        self.assertFalse(api.ancestor_has_terminal(lambda pid: table.get(pid)))
        self.assertFalse(api.ancestor_has_terminal(lambda pid: None))

    def test_a_loop_in_the_chain_ends(self):
        self.assertFalse(api.ancestor_has_terminal(lambda pid: (pid, False)))

    @unittest.skipUnless(sys.platform.startswith("linux"), "needs /proc and a pty")
    def test_a_command_started_without_its_own_session_under_a_terminal_sees_it(self):
        import pty

        code = "import sys; sys.path.insert(0, %r); import tailnet_api as a; print(a.has_terminal())" % str(ENROLL)
        pid, fd = pty.fork()
        if pid == 0:
            done = subprocess.run([sys.executable, "-I", "-c", code], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
            os._exit(0 if done.stdout.strip() == b"True" else 7)
        _, status = os.waitpid(pid, 0)
        os.close(fd)
        self.assertEqual(os.waitstatus_to_exitcode(status), 0)


class AllowList(unittest.TestCase):
    def test_the_shipped_list_is_exactly_the_four_enrollment_tags(self):
        self.assertEqual(sorted(mint.load_allowed(mint.ALLOWED_FILE)), ["tag:agent", "tag:candidate", "tag:ci", "tag:production"])

    def test_a_malformed_list_is_refused(self):
        with tempfile.NamedTemporaryFile("w", suffix="-tags") as handle:
            handle.write("tag:ok\nnot-a-tag\n")
            handle.flush()
            with self.assertRaises(mint.Refused):
                mint.load_allowed(handle.name)
        with self.assertRaises(mint.Refused):
            mint.load_allowed("/nonexistent/allowed-tags")

    def test_every_allowed_tag_is_in_the_policy_catalog_when_the_policy_exists(self):
        access = ROOT / "infra/tailnet/access.yml"
        if not access.exists():
            self.skipTest("infra/tailnet/access.yml is not in this tree yet")
        import yaml

        catalog = yaml.safe_load(access.read_text())["tags"]
        for tag in mint.load_allowed(mint.ALLOWED_FILE):
            self.assertIn(tag, catalog)
            self.assertFalse(catalog[tag].get("legacy"), tag)


class Client(Base):
    def seed(self):
        self.fake.devices = {
            "nOLD1CNTRL": {"nodeId": "nOLD1CNTRL", "id": "1", "name": "s1.tail-synthetic.example", "hostname": "s1", "tags": ["tag:production", "tag:agent"], "authorized": True, "connectedToControl": True, "keyExpiryDisabled": True},
            "nGONE1CNTRL": {"nodeId": "nGONE1CNTRL", "id": "2", "name": "w1.tail-synthetic.example", "tags": [], "authorized": False, "connectedToControl": False, "lastSeen": "2026-12-01T10:00:00Z", "expires": "2020-01-01T00:00:00Z"},
        }

    def test_list_and_get_normalise_devices_and_use_the_read_scope(self):
        self.seed()
        client = self.client()
        devices = {d["id"]: d for d in client.list_devices()}
        self.assertEqual(devices["nOLD1CNTRL"], {"id": "nOLD1CNTRL", "name": "s1", "tags": ["tag:agent", "tag:production"], "authorized": True, "online": True, "expired": False, "last_seen": None})
        self.assertEqual((devices["nGONE1CNTRL"]["online"], devices["nGONE1CNTRL"]["authorized"], devices["nGONE1CNTRL"]["expired"]), (False, False, True))
        self.assertEqual(devices["nGONE1CNTRL"]["last_seen"], 1796119200)
        self.assertEqual(client.get_device("nOLD1CNTRL")["name"], "s1")
        self.assertIsNone(client.get_device("nNOPE"))
        scopes = {tuple(t["scopes"]) for t in self.fake.tokens.values()}
        self.assertEqual(scopes, {("devices:core:read",)})

    def test_writes_use_the_write_scope_and_the_documented_shapes(self):
        self.seed()
        client = self.client()
        client.set_tags("nOLD1CNTRL", ["tag:retired"])
        client.set_name("nOLD1CNTRL", "s1-retired-20261220")
        client.authorize("nGONE1CNTRL")
        client.expire("nGONE1CNTRL")
        self.assertEqual(client.get_device("nOLD1CNTRL")["tags"], ["tag:retired"])
        self.assertEqual(client.get_device("nOLD1CNTRL")["name"], "s1-retired-20261220")
        self.assertTrue(client.get_device("nGONE1CNTRL")["authorized"])
        client.delete("nGONE1CNTRL")
        self.assertNotIn("nGONE1CNTRL", self.fake.devices)
        shapes = [(e["method"], e["path"], json.loads(e["body"]) if e["body"] else None) for e in self.fake.log if e["path"].startswith("/api/v2/device/") and e["method"] != "GET"]
        self.assertEqual(shapes, [
            ("POST", "/api/v2/device/nOLD1CNTRL/tags", {"tags": ["tag:retired"]}),
            ("POST", "/api/v2/device/nOLD1CNTRL/name", {"name": "s1-retired-20261220"}),
            ("POST", "/api/v2/device/nGONE1CNTRL/authorized", {"authorized": True}),
            ("POST", "/api/v2/device/nGONE1CNTRL/expire", None),
            ("DELETE", "/api/v2/device/nGONE1CNTRL", None),
        ])
        write_tokens = [t for t in self.fake.tokens.values() if "devices:core" in t["scopes"]]
        self.assertTrue(write_tokens)
        self.assertEqual(self.fake.secret_exposure(SECRET), [])

    def test_a_missing_scope_is_a_clear_error(self):
        client = self.client()
        with self.assertRaises(api.ApiError) as raised:
            client._call("POST", "/api/v2/tailnet/-/keys", ["devices:core:read"], body={"capabilities": {"devices": {"create": {"tags": []}}}})
        self.assertEqual(raised.exception.status, 403)
        self.assertIn("scope auth_keys", str(raised.exception))

    def test_the_client_does_not_follow_redirects_or_speak_plain_http_off_loopback(self):
        for base in ("http://example.invalid", "ftp://example.invalid", "https://user:pw@hostname", "https://example.invalid/api", "https://example.invalid?x=1"):
            with self.subTest(base):
                with self.assertRaises(api.ApiError):
                    api.Client(CLIENT_ID, SECRET, base=base)
        api.Client(CLIENT_ID, SECRET, base="https://api.tailscale.com")
        api.Client(CLIENT_ID, SECRET, base="http://127.0.0.1:1")

    def test_default_base_is_the_public_api_and_overridable(self):
        self.assertEqual(api.Client(CLIENT_ID, SECRET, env={}).base, "https://api.tailscale.com")
        self.assertEqual(api.Client(CLIENT_ID, SECRET, env={"TAILNET_API_BASE": self.fake.base}).base, self.fake.base)

    def test_redactor_covers_literals_bearers_and_key_shapes(self):
        redact = api.Redactor()
        redact.add("literal-secret-value")
        text = redact("x literal-secret-value Bearer abcdefghijkl " + TS + "auth-ABCDEFGH-xyz y")
        for leaked in ("literal-secret-value", "abcdefghijkl", "ABCDEFGH"):
            self.assertNotIn(leaked, text)

    def test_label_helper(self):
        self.assertEqual(api.label_of("S1.tail-synthetic.example."), "s1")
        self.assertEqual(api.label_of(""), "")


if __name__ == "__main__":
    unittest.main()
