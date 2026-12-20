"""Control-plane drivers for replace.py: the real Tailscale API, and Headscale for the lab only.

Both implement one interface and the workflow never branches on which one it has. A device is always
{"id", "name", "tags", "authorized", "online", "expired", "last_seen"} where id is the stable device ID that
`tailscale status --json` reports as Self.ID, and name is the MagicDNS label.
"""
import json
import os
import subprocess
import tempfile
import time

import tailnet_api as api


class DriverError(Exception):
    pass


class Driver:
    name = "driver"

    def list_devices(self):
        raise NotImplementedError

    def get_device(self, device_id):
        raise NotImplementedError

    def enroll_vars(self, tag, ttl, workdir):
        raise NotImplementedError

    def plan_enroll_vars(self, tag, ttl):
        raise NotImplementedError

    def set_tags(self, device_id, tags):
        raise NotImplementedError

    def set_name(self, device_id, name):
        raise NotImplementedError

    def expire(self, device_id):
        raise NotImplementedError

    def delete(self, device_id):
        raise NotImplementedError

    def authorize(self, device_id):
        raise NotImplementedError

    def describe(self):
        return {"driver": self.name}


class TailscaleApiDriver(Driver):
    name = "tailscale"

    def __init__(self, client):
        self.client = client

    def _guard(self, call, *args):
        try:
            return call(*args)
        except api.ApiError as exc:
            raise DriverError(self.client.redact(str(exc))) from None

    def list_devices(self):
        return self._guard(self.client.list_devices)

    def get_device(self, device_id):
        return self._guard(self.client.get_device, device_id)

    def enroll_vars(self, tag, ttl, workdir):
        return {"tailscale_enroll_key_tag": tag, "tailscale_enroll_key_ttl": int(ttl)}

    def plan_enroll_vars(self, tag, ttl):
        return self.enroll_vars(tag, ttl, None)

    def set_tags(self, device_id, tags):
        self._guard(self.client.set_tags, device_id, tags)

    def set_name(self, device_id, name):
        self._guard(self.client.set_name, device_id, name)

    def expire(self, device_id):
        self._guard(self.client.expire, device_id)

    def delete(self, device_id):
        self._guard(self.client.delete, device_id)

    def authorize(self, device_id):
        self._guard(self.client.authorize, device_id)


class HeadscaleDriver(Driver):
    name = "headscale"

    def __init__(self, container, user=1, control_url="", docker="docker", runner=None, now=None):
        self.container = container
        self.user = int(user)
        self.control_url = control_url
        self.docker = docker
        self._runner = runner or subprocess.run
        self._now = now or time.time

    def _headscale(self, *args):
        argv = [self.docker, "exec", self.container, "headscale", *args, "-o", "json"]
        try:
            done = self._runner(argv, capture_output=True, text=True, timeout=60, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise DriverError("headscale in %s did not answer (%s)" % (self.container, exc.__class__.__name__)) from None
        text = (done.stdout or "").strip()
        if done.returncode != 0:
            reason = text
            try:
                reason = json.loads(text).get("error", text)
            except (ValueError, AttributeError):
                reason = text or (done.stderr or "").strip()
            raise DriverError("headscale %s failed: %s" % (args[0] if args else "", _scrub(reason)[:200]))
        if not text:
            return None
        try:
            return json.loads(text)
        except ValueError:
            raise DriverError("headscale %s returned something that is not JSON" % (args[0] if args else "")) from None

    def _normalise(self, node):
        expiry = ((node.get("expiry") or {}).get("seconds")) or 0
        seen = ((node.get("last_seen") or {}).get("seconds")) or 0
        return {
            "id": str(node["id"]),
            "name": api.label_of(node.get("given_name") or node.get("name") or ""),
            "tags": sorted(node.get("tags") or []),
            "authorized": True,
            "online": bool(node.get("online")),
            "expired": 0 < expiry <= int(self._now()),
            "last_seen": seen if seen > 0 else None,
        }

    def list_devices(self):
        return [self._normalise(n) for n in (self._headscale("nodes", "list") or [])]

    def get_device(self, device_id):
        for device in self.list_devices():
            if device["id"] == str(device_id):
                return device
        return None

    def enroll_vars(self, tag, ttl, workdir):
        made = self._headscale("preauthkeys", "create", "--user", str(self.user), "--tags", tag, "--expiration", "%ds" % int(ttl))
        key = (made or {}).get("key")
        if not key:
            raise DriverError("headscale returned no pre-auth key")
        path = os.path.join(workdir, "enroll.key")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(key)
        values = self.plan_enroll_vars(tag, ttl)
        values["tailscale_enroll_key_file"] = path
        return values

    def plan_enroll_vars(self, tag, ttl):
        values = {"tailscale_enroll_key_file": "<a private file written at run time>", "tailscale_enroll_key_tag": tag, "tailscale_enroll_key_ttl": int(ttl)}
        if self.control_url:
            values["tailscale_control_url"] = self.control_url
        return values

    def set_tags(self, device_id, tags):
        self._headscale("nodes", "tag", "-i", str(device_id), "-t", ",".join(tags))

    def set_name(self, device_id, name):
        self._headscale("nodes", "rename", "-i", str(device_id), name)

    def expire(self, device_id):
        self._headscale("nodes", "expire", "-i", str(device_id))

    def delete(self, device_id):
        self._headscale("nodes", "delete", "-i", str(device_id), "--force")

    def authorize(self, device_id):
        return None

    def describe(self):
        return {"driver": self.name, "container": self.container, "user": self.user, "control_url": self.control_url}


def _scrub(text):
    return api.LEAKY.sub("[redacted]", str(text)).replace("\n", " ")


def private_workdir():
    base = os.environ.get("XDG_RUNTIME_DIR")
    if base and os.path.isdir(base) and os.access(base, os.W_OK):
        return tempfile.mkdtemp(prefix="tailnet-replace-", dir=base)
    return tempfile.mkdtemp(prefix="tailnet-replace-")
