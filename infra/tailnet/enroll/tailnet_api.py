"""Tailscale API v2 client for explicit enrollment and host replacement. Standard library only.

It is used by mint_key.py and replace.py, both run by hand from a trusted controller. Nothing that CI,
vps-deploy, the panel or a role runs may import or call it. The OAuth client secret is read from a file
(or an inherited descriptor), is never placed in argv, the environment, a log or an error, and every
message that leaves this module goes through Redactor.
"""
import json
import os
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

DEFAULT_BASE = "https://api.tailscale.com"
CI_VARS = ("CI", "JENKINS_URL", "BUILD_ID", "GITHUB_ACTIONS")
SCOPE_AUTH_KEYS = "auth_keys"
SCOPE_DEVICES_READ = "devices:core:read"
SCOPE_DEVICES_WRITE = "devices:core"
MAX_KEY_TTL = 3600
KEY_DESCRIPTION = "vpsi single-use enrollment"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
CLIENT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
SECRET_SHAPE = re.compile(r"^[^\s]{8,512}$")
KEY_SHAPE = re.compile(r"^[^\s]{8,512}$")
TAG_SHAPE = re.compile(r"^tag:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
LABEL_SHAPE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
LEAKY = re.compile(r"(?:tskey|hskey)-[A-Za-z0-9_-]{6,}|[Bb]earer\s+[A-Za-z0-9._~+/=-]{6,}")


class ApiError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class Redactor:
    def __init__(self):
        self._literals = set()

    def add(self, value):
        if value and len(value) >= 6:
            self._literals.add(value)

    def __call__(self, text):
        text = str(text)
        for literal in sorted(self._literals, key=len, reverse=True):
            text = text.replace(literal, "[redacted]")
        return LEAKY.sub("[redacted]", text)


def label_of(name):
    return (name or "").strip().rstrip(".").split(".")[0].lower()


def ci_markers(env=None):
    env = os.environ if env is None else env
    found = []
    for name in CI_VARS:
        value = (env.get(name) or "").strip()
        if not value or (name == "CI" and value.lower() in ("0", "false", "no")):
            continue
        found.append(name)
    return found


def _process_info(pid):
    try:
        with open("/proc/%d/stat" % pid) as handle:
            data = handle.read()
        fields = data[data.rindex(")") + 2:].split()
        return int(fields[1]), int(fields[4]) != 0
    except (OSError, ValueError, IndexError):
        pass
    try:
        fields = subprocess.run(["ps", "-o", "ppid=,tty=", "-p", str(pid)], capture_output=True, text=True, timeout=5, check=False).stdout.split()
        return int(fields[0]), fields[1] not in ("?", "??", "-")
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def ancestor_has_terminal(process_info=None):
    process_info = process_info or _process_info
    pid = os.getppid()
    for _ in range(40):
        if pid <= 1:
            return False
        info = process_info(pid)
        if info is None:
            return False
        parent, has_tty = info
        if has_tty:
            return True
        pid = parent
    return False


def has_terminal():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            if stream is not None and stream.isatty():
                return True
        except (ValueError, OSError):
            continue
    try:
        os.close(os.open("/dev/tty", os.O_RDWR))
        return True
    except OSError:
        return ancestor_has_terminal()


def operator_refusal(env=None, yes_flag=False, terminal=None):
    env = os.environ if env is None else env
    markers = ci_markers(env)
    if markers:
        return "this does not run in a CI environment (%s is set); it runs only from the operator's controller" % ", ".join(markers)
    if yes_flag or env.get("TAILNET_OPERATOR_ACK") == "1":
        return None
    if not (terminal or has_terminal)():
        return "this does not run without a terminal; run it from the operator's shell, or pass --yes-i-am-the-operator for a lab run"
    return None


def read_secret(env=None):
    env = os.environ if env is None else env
    path = env.get("TAILNET_ENROLL_CLIENT_SECRET_FILE", "")
    fd_text = env.get("TAILNET_ENROLL_CLIENT_SECRET_FD", "")
    if bool(path) == bool(fd_text):
        raise ApiError("set exactly one of TAILNET_ENROLL_CLIENT_SECRET_FILE and TAILNET_ENROLL_CLIENT_SECRET_FD")
    fd = None
    opened_here = False
    try:
        if path:
            fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
            opened_here = True
        else:
            if not fd_text.isdigit():
                raise ApiError("TAILNET_ENROLL_CLIENT_SECRET_FD must be a descriptor number")
            fd = int(fd_text)
        info = os.fstat(fd)
        if os.isatty(fd):
            raise ApiError("the client secret descriptor is a terminal; give a file or a pipe")
        if stat.S_ISREG(info.st_mode):
            if info.st_mode & 0o077:
                raise ApiError("the client secret file must not be readable by group or others (chmod 600)")
            if info.st_uid != os.geteuid():
                raise ApiError("the client secret file must be owned by the user running this")
        elif not (stat.S_ISFIFO(info.st_mode) or stat.S_ISSOCK(info.st_mode)):
            raise ApiError("the client secret must be a regular file or a pipe")
        data = b""
        while len(data) <= 4096:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            data += chunk
    except OSError as exc:
        raise ApiError("cannot read the client secret (%s)" % exc.__class__.__name__) from None
    finally:
        if opened_here and fd is not None:
            os.close(fd)
    secret = data.decode("utf-8", "replace").strip()
    if not SECRET_SHAPE.match(secret):
        raise ApiError("the client secret is empty or not a single token")
    return secret


def read_credentials(env=None):
    env = os.environ if env is None else env
    client_id = (env.get("TAILNET_ENROLL_CLIENT_ID") or "").strip()
    if not CLIENT_ID.match(client_id):
        raise ApiError("TAILNET_ENROLL_CLIENT_ID is not set to a client id")
    return client_id, read_secret(env)


def _check_base(base):
    parts = urllib.parse.urlsplit(base)
    host = parts.hostname or ""
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        raise ApiError("TAILNET_API_BASE must be a bare origin")
    if parts.scheme == "https" and host:
        return base.rstrip("/"), False
    if parts.scheme == "http" and host in LOOPBACK:
        return base.rstrip("/"), True
    raise ApiError("TAILNET_API_BASE must be https (http is accepted only for a loopback test server)")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _iso(value):
    if not value or str(value).startswith("0001-"):
        return None
    try:
        return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


def device_from_api(raw, now=None):
    now = int(now if now is not None else time.time())
    expires = _iso(raw.get("expires"))
    disabled = bool(raw.get("keyExpiryDisabled"))
    return {
        "id": str(raw.get("nodeId") or raw.get("id") or ""),
        "name": label_of(raw.get("name") or raw.get("hostname") or ""),
        "tags": sorted(raw.get("tags") or []),
        "authorized": raw.get("authorized") is not False,
        "online": bool(raw.get("connectedToControl")),
        "expired": bool(expires) and not disabled and expires <= now,
        "last_seen": _iso(raw.get("lastSeen")),
    }


class Client:
    def __init__(self, client_id, secret, base=None, timeout=20, env=None):
        env = os.environ if env is None else env
        self.base, loopback = _check_base(base or env.get("TAILNET_API_BASE") or DEFAULT_BASE)
        self.client_id = client_id
        self._secret = secret
        self.timeout = timeout
        self.redact = Redactor()
        self.redact.add(secret)
        handlers = [_NoRedirect()]
        if loopback:
            handlers.append(urllib.request.ProxyHandler({}))
        self._opener = urllib.request.build_opener(*handlers)
        self._tokens = {}

    @classmethod
    def from_env(cls, env=None):
        env = os.environ if env is None else env
        client_id, secret = read_credentials(env)
        return cls(client_id, secret, env=env)

    def _send(self, method, path, token=None, body=None, form=None, attempts=1):
        headers = {"Accept": "application/json", "User-Agent": "vpsi-tailnet-enroll/1"}
        data = None
        if form is not None:
            data = urllib.parse.urlencode(form).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        elif method == "POST":
            data = b""
        if token:
            headers["Authorization"] = "Bearer " + token
        shown = path.split("?")[0]
        last = None
        for attempt in range(attempts):
            request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
            try:
                with self._opener.open(request, timeout=self.timeout) as response:
                    raw = response.read(4 * 1024 * 1024)
                    status = response.status
            except urllib.error.HTTPError as exc:
                text = ""
                try:
                    detail = json.loads(exc.read(2048).decode("utf-8", "replace"))
                    text = str(detail.get("message") or detail.get("error_description") or detail.get("error") or "")[:200]
                except (ValueError, AttributeError):
                    pass
                last = ApiError(self.redact("%s %s: HTTP %d%s" % (method, shown, exc.code, ": " + text if text else "")), exc.code)
                if exc.code >= 500 and attempt + 1 < attempts:
                    time.sleep(1)
                    continue
                raise last from None
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                reason = getattr(exc, "reason", exc)
                last = ApiError(self.redact("%s %s: %s" % (method, shown, reason.__class__.__name__)))
                if attempt + 1 < attempts:
                    time.sleep(1)
                    continue
                raise last from None
            if not raw.strip():
                return {}
            try:
                return json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                raise ApiError("%s %s: HTTP %d with a body that is not JSON" % (method, shown, status)) from None
        raise last

    def token(self, scopes, tags=None):
        cache_key = (tuple(scopes), tuple(tags or ()))
        cached = self._tokens.get(cache_key)
        if cached and cached[1] > time.time() + 60:
            return cached[0]
        form = {"grant_type": "client_credentials", "client_id": self.client_id, "client_secret": self._secret, "scope": " ".join(scopes)}
        if tags:
            form["tags"] = " ".join(tags)
        reply = self._send("POST", "/api/v2/oauth/token", form=form)
        access = reply.get("access_token") if isinstance(reply, dict) else None
        if not access:
            raise ApiError("the token endpoint returned no access token")
        self.redact.add(access)
        self._tokens[cache_key] = (access, time.time() + int(reply.get("expires_in") or 3600))
        return access

    def _call(self, method, path, scopes, tags=None, body=None, attempts=1):
        return self._send(method, path, token=self.token(scopes, tags), body=body, attempts=attempts)

    def mint_auth_key(self, tag, expiry_seconds, preauthorized=True):
        body = {
            "capabilities": {"devices": {"create": {"reusable": False, "ephemeral": False, "preauthorized": bool(preauthorized), "tags": [tag]}}},
            "expirySeconds": int(expiry_seconds),
            "description": KEY_DESCRIPTION,
        }
        reply = self._call("POST", "/api/v2/tailnet/-/keys", [SCOPE_AUTH_KEYS], [tag], body)
        key = reply.get("key") if isinstance(reply, dict) else None
        if not key or not KEY_SHAPE.match(key):
            raise ApiError("the API returned no usable key")
        self.redact.add(key)
        return {"id": str(reply.get("id") or ""), "key": key, "capabilities": reply.get("capabilities") or {}}

    def revoke_key(self, key_id):
        self._call("DELETE", "/api/v2/tailnet/-/keys/" + urllib.parse.quote(key_id, safe=""), [SCOPE_AUTH_KEYS])

    def list_devices(self):
        reply = self._call("GET", "/api/v2/tailnet/-/devices?fields=default", [SCOPE_DEVICES_READ], attempts=2)
        return [device_from_api(item) for item in (reply.get("devices") or [])]

    def get_device(self, device_id):
        try:
            reply = self._call("GET", "/api/v2/device/%s?fields=default" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_READ], attempts=2)
        except ApiError as exc:
            if exc.status == 404:
                return None
            raise
        return device_from_api(reply)

    def set_name(self, device_id, name):
        self._call("POST", "/api/v2/device/%s/name" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_WRITE], body={"name": name})

    def set_tags(self, device_id, tags):
        self._call("POST", "/api/v2/device/%s/tags" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_WRITE], body={"tags": list(tags)})

    def expire(self, device_id):
        self._call("POST", "/api/v2/device/%s/expire" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_WRITE])

    def delete(self, device_id):
        self._call("DELETE", "/api/v2/device/%s" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_WRITE])

    def authorize(self, device_id):
        self._call("POST", "/api/v2/device/%s/authorized" % urllib.parse.quote(device_id, safe=""), [SCOPE_DEVICES_WRITE], body={"authorized": True})
