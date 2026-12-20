"""Private, resumable run state for replace.py.

One JSON file per run in ${XDG_STATE_HOME:-~/.local/state}/tailnet-replace (directory 0700, file 0600, written
atomically). It holds device IDs, names, tags, step results and timestamps, and never a key or a token, so it is
private (an old device ID is a recovery handle) and is never committed or shared.
"""
import contextlib
import fcntl
import hashlib
import json
import os
import re
import tempfile
import time

import tailnet_api as api

SCHEMA = 1
STEPS = ("plan", "candidate", "verify_candidate", "retire", "promote", "verify_canonical", "abort", "recover")
FORWARD = ("plan", "candidate", "verify_candidate", "retire", "promote", "verify_canonical")
RUN_ID = re.compile(r"^[a-z0-9][a-z0-9-]{3,80}$")
RETIRED_TAG = "tag:retired"
CANDIDATE_TAG = "tag:candidate"
JOURNAL_LIMIT = 400


class Refusal(Exception):
    pass


class StepFailed(Exception):
    pass


class StateError(Exception):
    pass


def fingerprint(device_id):
    return hashlib.sha256(str(device_id).encode()).hexdigest()[:8]


def pin_hash(device_id):
    return hashlib.sha256(str(device_id).encode()).hexdigest()


def state_root(env=None):
    env = os.environ if env is None else env
    base = env.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(base, "tailnet-replace")


def now_iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def new_state(run_id, now, **fields):
    state = {
        "schema": SCHEMA,
        "run_id": run_id,
        "created_at": now_iso(now),
        "updated_at": now_iso(now),
        "old_touched": False,
        "steps": {name: {"status": "pending", "at": None} for name in STEPS},
        "journal": [],
    }
    state.update(fields)
    return state


class Store:
    def __init__(self, root):
        self.root = root

    def ensure(self):
        if os.path.lexists(self.root):
            info = os.stat(self.root)
            if not os.path.isdir(self.root) or info.st_mode & 0o077 or info.st_uid != os.geteuid():
                raise StateError("the state directory must be a directory of yours that nobody else can read (chmod 700)")
        else:
            os.makedirs(self.root, mode=0o700, exist_ok=True)
            os.chmod(self.root, 0o700)

    def path(self, run_id):
        if not RUN_ID.match(run_id or ""):
            raise StateError("not a valid run id")
        return os.path.join(self.root, run_id + ".json")

    def exists(self, run_id):
        return os.path.exists(self.path(run_id))

    def runs(self):
        if not os.path.isdir(self.root):
            return []
        return sorted(name[:-5] for name in os.listdir(self.root) if name.endswith(".json") and RUN_ID.match(name[:-5]))

    def load(self, run_id):
        try:
            with open(self.path(run_id)) as handle:
                state = json.load(handle)
        except FileNotFoundError:
            raise StateError("no such run; `replace.py status` lists the runs") from None
        except ValueError:
            raise StateError("the state file is not valid JSON; do not edit it by hand") from None
        if state.get("schema") != SCHEMA:
            raise StateError("the state file has an unknown schema")
        return state

    def save(self, state, now):
        state["updated_at"] = now_iso(now)
        state["journal"] = state["journal"][-JOURNAL_LIMIT:]
        text = json.dumps(state, indent=2, sort_keys=True) + "\n"
        if api.LEAKY.search(text):
            raise StateError("refusing to write key or token material into the state file")
        self.ensure()
        fd, tmp = tempfile.mkstemp(prefix=".run-", suffix=".tmp", dir=self.root)
        try:
            with os.fdopen(fd, "w") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.path(state["run_id"]))
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise
        directory = os.open(self.root, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    @contextlib.contextmanager
    def lock(self, run_id):
        self.ensure()
        fd = os.open(os.path.join(self.root, run_id + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise StateError("another replace.py is working on this run right now") from None
            yield
        finally:
            os.close(fd)
