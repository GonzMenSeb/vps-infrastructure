#!/usr/bin/env python3
"""Replace a tailnet host without cloning node state: candidate, verify, retire, promote, verify, with abort and recover.

    replace.py plan --host s1 --mode reachable --candidate-host s1-new --old-fingerprint ab12cd34 \
        --peer ssh://operator@peer --old-runner ssh+sudo://ubuntu@s1 --candidate-runner ssh+sudo://ubuntu@s1-new \
        --peer-probe-host localhost
    replace.py candidate|verify-candidate|retire|promote|verify-canonical --run-id ID
    replace.py abort|recover --run-id ID          replace.py status [--run-id ID]

Run by hand from the operator's controller, never by CI, vps-deploy, the panel or a role. Every command that
changes anything needs a typed confirmation, supports --dry-run (prints the exact plan and changes nothing) and
refuses in a CI environment and without a terminal unless --yes-i-am-the-operator (lab runs). The state file
(0600, in a 0700 directory) holds device IDs, names and tags and never a key or a token: keep it private.
"""
import argparse
import json
import os
import re
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
import replace_drivers as drivers  # noqa: E402
import replace_hosts as hosts  # noqa: E402
import tailnet_api as api  # noqa: E402
from replace_state import (  # noqa: E402
    CANDIDATE_TAG,
    FORWARD,
    RETIRED_TAG,
    Refusal,
    StateError,
    StepFailed,
    Store,
    fingerprint,
    new_state,
    now_iso,
    pin_hash,
    state_root,
)

ME = "infra/tailnet/enroll/replace.py"
KEY_TTL = 600
LABEL = api.LABEL_SHAPE
HEX8 = re.compile(r"^[0-9a-f]{8}$")
SUBCOMMANDS = ("plan", "candidate", "verify-candidate", "retire", "promote", "verify-canonical", "abort", "recover", "status")
CHANGING = ("candidate", "retire", "promote", "abort", "recover")
LOST_RECOVER = (
    "recover is not available in lost mode: the old identity is gone. The only ways forward are to finish "
    "promote (the candidate becomes the canonical host) or to rebuild with a new plan; nothing here can bring "
    "the old device back."
)


class Context:
    def __init__(self, store, driver, playbooks, observer_source, **options):
        self.store = store
        self.driver = driver
        self.playbooks = playbooks
        self.observer_source = observer_source
        self.make_runner = hosts.parse_runner
        self.now = time.time
        self.sleep = time.sleep
        self.rand = lambda: os.urandom(2).hex()
        self.say = print
        self.confirm = None
        self.wait_seconds = 90
        self.interval = 3
        self.quiet_seconds = 600
        self.private_inventory = None
        self.ack = False
        for key, value in options.items():
            setattr(self, key, value)


def cmd_line(sub, run_id):
    return "%s %s --run-id %s" % (ME, sub, run_id)


def read_consumers(path):
    if not path:
        return None
    try:
        with open(path) as handle:
            labels = []
            for line in handle:
                line = line.strip()
                if line and not line.startswith("#"):
                    labels.append(re.split(r"[\s:|,]+", line, 1)[0][:40])
    except OSError:
        raise Refusal("the private inventory file cannot be read") from None
    return labels


class Replace:
    def __init__(self, ctx, state):
        self.c = ctx
        self.st = state

    def say(self, text):
        self.c.say(text)

    def save(self):
        self.c.store.save(self.st, self.c.now())

    def runner(self, role):
        spec = (self.st.get("runners") or {}).get(role)
        return self.c.make_runner(spec) if spec else None

    def need_runner(self, role):
        runner = self.runner(role)
        if runner is None:
            raise Refusal("this run has no %s runner; pass --%s" % (role, {"old": "old-runner", "peer": "peer", "candidate": "candidate-runner"}[role]))
        return runner

    def step(self, name):
        return self.st["steps"][name]

    def set_step(self, name, status, **detail):
        entry = self.step(name)
        entry["status"] = status
        entry["at"] = now_iso(self.c.now())
        if detail:
            entry["detail"] = detail

    def done(self, name):
        return self.step(name)["status"] == "done"

    def started(self, name):
        return self.step(name)["status"] != "pending"

    def phase(self):
        s = self.st["steps"]
        if s["recover"]["status"] == "done":
            return "recovered"
        if s["abort"]["status"] == "done":
            return "aborted"
        for name, label in (("verify_canonical", "verified"), ("promote", "promoted"), ("retire", "retired")):
            if s[name]["status"] == "done":
                return label
        if s["retire"]["status"] in ("running", "failed"):
            return "retiring"
        for name, label in (("verify_candidate", "candidate verified"), ("candidate", "candidate enrolled"), ("plan", "planned")):
            if s[name]["status"] == "done":
                return label
        return "new"

    def finished(self):
        return self.done("abort") or self.done("recover")

    def next_step(self):
        st = self.st
        if self.finished():
            return None
        for name in FORWARD:
            if self.step(name)["status"] != "done":
                return name
        return None

    def next_hint(self):
        name = self.next_step()
        run_id = self.st["run_id"]
        if name is None:
            if self.finished():
                return "finished: %s. Start a new `plan` for another attempt." % self.phase()
            return "finished: nothing left to run. Update the pin in vault.yml as printed by verify-canonical."
        sub = name.replace("_", "-")
        phrase = self.phrase(name)
        extra = "   (you will be asked to type: %s)" % phrase if phrase else ""
        return "next: %s%s" % (cmd_line(sub, run_id), extra)

    def phrase(self, name):
        host = self.st["host"]
        return {
            "candidate": "enroll %s-candidate" % host,
            "retire": "retire %s" % host,
            "promote": "promote %s" % host,
            "abort": "abort %s" % host,
            "recover": "recover %s" % host,
        }.get(name)

    def act(self, step, action, target, detail, fn, touches_old=False):
        entry = {"seq": len(self.st["journal"]) + 1, "step": step, "action": action, "target": target, "detail": detail, "status": "started", "at": now_iso(self.c.now())}
        self.st["journal"].append(entry)
        if touches_old:
            self.st["old_touched"] = True
        self.save()
        try:
            result = fn()
        except Exception as exc:
            text = api.LEAKY.sub("[redacted]", str(exc))
            entry["status"] = "failed"
            entry["error"] = text[:300]
            self.set_step(step, "failed")
            self.save()
            raise StepFailed("%s failed: %s" % (action, text[:1500])) from None
        entry["status"] = "ok"
        self.save()
        return result

    def confirm(self, step):
        phrase = self.phrase(step)
        if self.c.confirm is None:
            raise Refusal("a typed confirmation is required: %s" % phrase)
        self.c.confirm(phrase)

    def poll(self, check, what):
        deadline = self.c.now() + self.c.wait_seconds
        while True:
            problems = check()
            if not problems:
                return
            if self.c.now() >= deadline:
                raise StepFailed("%s: %s" % (what, "; ".join(problems)))
            self.c.sleep(self.c.interval)

    def poll_value(self, fetch, what):
        deadline = self.c.now() + self.c.wait_seconds
        while True:
            value = fetch()
            if value:
                return value
            if self.c.now() >= deadline:
                raise StepFailed("timed out waiting for %s" % what)
            self.c.sleep(self.c.interval)

    def find_by_name(self, name):
        found = [d for d in self.c.driver.list_devices() if d["name"] == name]
        if len(found) > 1:
            raise StepFailed("more than one device holds the name %s" % name)
        return found[0] if found else None

    def observed(self, role, name, tags):
        return hosts.observe(self.need_runner(role), {"name": name, "tags": list(tags)}, self.c.observer_source)

    def forbid_finished(self):
        if self.finished():
            raise Refusal("this run already ended (%s); start a new plan" % self.phase())

    def need(self, name):
        if not self.done(name):
            raise Refusal("%s has not completed; run: %s" % (name.replace("_", "-"), cmd_line(name.replace("_", "-"), self.st["run_id"])))

    def moved_past(self, name):
        later = FORWARD[FORWARD.index(name) + 1:]
        return any(self.started(step) for step in later)

    def write_derived(self, write=True):
        path = os.path.join(self.c.store.root, self.st["run_id"] + ".hosts.yml")
        if not write:
            return path
        self.c.store.ensure()
        text = hosts.derived_hosts_text(self.st["candidate_host"], self.st["desired"]["block"])
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(text)
        return path

    def desired_tags(self):
        return list(self.st["desired"]["tags"])

    def canonical(self):
        return self.st["canonical"]

    def old_id(self):
        return self.st["old"]["id"]

    def candidate_id(self):
        return (self.st.get("candidate") or {}).get("id")

    def candidate_vars(self, extra, write=True):
        host = self.st["candidate_host"]
        names = self.st["names"]
        values = {
            "tailscale_enroll_hosts": host,
            "tailscale_enroll_confirm": "enroll " + host,
            "tailscale_enroll_name": names["candidate"],
            "tailscale_hosts_file": self.write_derived(write),
            "tailscale_desired_override": {"name": names["candidate"], "tags": [CANDIDATE_TAG]},
            "tailscale_pin_node_id_sha256": "",
        }
        values.update(extra)
        if self.st.get("control_url"):
            values["tailscale_control_url"] = self.st["control_url"]
        return values

    def probe(self):
        probe = self.st.get("peer_probe") or {}
        if not probe.get("host"):
            raise Refusal("promote needs --peer-probe-host: an inventory host that may reach the promoted device over the tailnet (localhost when the controller is a tailnet device); the role only disarms its rollback after that peer confirms")
        return probe

    def promote_vars(self, write=True):
        probe = self.probe()
        values = {
            "tailscale_promote_host": self.st["candidate_host"],
            "tailscale_mode": "adopt",
            "tailscale_hosts_file": self.write_derived(write),
            "tailscale_desired_override": {"name": self.canonical(), "tags": self.desired_tags()},
            "tailscale_unlocked_settings": ["hostname"],
            "tailscale_pin_node_id_sha256": pin_hash(self.candidate_id()),
            "tailscale_vault_file": os.path.join(self.c.playbooks.ansible_dir, "vault.yml"),
            "tailscale_peer_probe_host": probe["host"],
            "tailscale_peer_probe_target": probe.get("target") or self.canonical(),
            "tailscale_peer_probe_port": int(probe.get("port") or 22),
        }
        if self.st.get("control_url"):
            values["tailscale_control_url"] = self.st["control_url"]
        return values

    def peer_evidence(self):
        runner = self.need_runner("peer")
        try:
            return runner, hosts.peer_view(runner)
        except hosts.HostError as exc:
            raise StepFailed("the peer cannot be read: %s" % exc) from None

    def snapshot_problems(self):
        old = self.st["old"]
        live = self.c.driver.get_device(old["id"])
        problems = []
        if live is None:
            return ["the old device is no longer in the control plane"]
        if live["name"] != old["name"]:
            problems.append("the old device is now named %s instead of %s" % (live["name"], old["name"]))
        if live["tags"] != old["tags"]:
            problems.append("the old device's tags changed (%s, was %s)" % (",".join(live["tags"]), ",".join(old["tags"])))
        return problems

    def old_host_problems(self, retired=False):
        problems = []
        runner = self.runner("old")
        if self.st["mode"] != "reachable":
            return problems
        accepted = ("healthy", "drift", "name_conflict") if retired else ("healthy", "drift")
        try:
            obs = hosts.observe(runner, {"name": self.canonical(), "tags": self.st["old"]["tags"]}, self.c.observer_source)
        except hosts.HostError as exc:
            return ["the old host cannot be reached: %s" % exc]
        if obs.get("state") not in accepted:
            problems.append("the old host is %s (%s), not healthy" % (obs.get("state"), obs.get("reason")))
        if (obs.get("identity") or {}).get("node_id_fp") != self.st["old"]["fp"]:
            problems.append("the old host reports a different device identity")
        return problems

    # ------------------------------------------------------------------ plan
    @classmethod
    def plan(cls, ctx, args):
        say = ctx.say
        host, mode, candidate_host = args.host, args.mode, args.candidate_host
        if args.candidate_host == args.host:
            raise Refusal("the candidate must be a different machine than the host it replaces")
        if mode not in ("reachable", "lost"):
            raise Refusal("--mode is reachable or lost")
        if not HEX8.match(args.old_fingerprint or ""):
            raise Refusal("--old-fingerprint is the first 8 hex characters of the pinned device hash (as tailnet_observe.py prints it)")
        try:
            desired = hosts.read_host(args.hosts_file, host)
            hosts.derived_hosts_text(candidate_host, [])
        except hosts.HostsError as exc:
            raise Refusal(str(exc)) from None
        canonical = desired["name"]
        if any(tag in (CANDIDATE_TAG, RETIRED_TAG) for tag in desired["tags"]):
            raise Refusal("the desired tags of %s include a replacement tag" % host)
        runners = {"peer": args.peer, "old": args.old_runner, "candidate": args.candidate_runner}
        if not args.peer or not args.candidate_runner:
            raise Refusal("--peer and --candidate-runner are required")
        if mode == "reachable" and not args.old_runner:
            raise Refusal("reachable mode needs --old-runner (how to reach the old host)")
        for role, spec in runners.items():
            if spec:
                try:
                    ctx.make_runner(spec)
                except hosts.HostError as exc:
                    raise Refusal("--%s: %s" % (role, exc)) from None
        rand = ctx.rand()
        stamp = time.strftime("%Y%m%d", time.gmtime(ctx.now()))
        slug = re.sub(r"[^a-z0-9-]", "-", host.lower())
        run_id = args.run_id or "%s-%s-%s" % (slug, stamp, rand)
        names = {"candidate": "%s-cand-%s" % (canonical, rand), "retired": "%s-retired-%s" % (canonical, stamp), "failed": "%s-failed-%s" % (canonical, ctx.rand())}
        for name in names.values():
            if not LABEL.match(name):
                raise Refusal("the planned name %s is not a valid MagicDNS label (the host name is too long)" % name)
        if ctx.store.exists(run_id):
            raise Refusal("a run with this id already exists")
        old, problems = cls.identify_old(ctx, canonical, args.old_fingerprint)
        if problems:
            raise Refusal(problems)
        devices = ctx.driver.list_devices()
        taken = [n for n in names.values() if any(d["name"] == n for d in devices)]
        if taken:
            raise Refusal("a planned name is already used by a device: %s" % ", ".join(taken))
        state = new_state(
            run_id,
            ctx.now(),
            host=host,
            canonical=canonical,
            mode=mode,
            candidate_host=candidate_host,
            driver=ctx.driver.describe(),
            runners=runners,
            names=names,
            desired={"name": canonical, "tags": desired["tags"], "block": desired["block"]},
            old={"id": old["id"], "fp": fingerprint(old["id"]), "name": old["name"], "tags": old["tags"], "authorized": old["authorized"], "snapshot_at": now_iso(ctx.now())},
            candidate=None,
            consumers=None,
            peer_probe={},
            control_url=args.control_url or (ctx.driver.describe().get("control_url") or ""),
        )
        set_probe(state, args)
        flow = cls(ctx, state)
        flow.preflight(args, old)
        flow.set_step("plan", "done", mode=mode)
        if args.dry_run:
            say("plan (dry run): nothing was saved. The checks above passed; a real run would record the snapshot of the old device (fp %s)." % state["old"]["fp"])
            return flow
        flow.save()
        say("plan: %s is replaced by candidate host %s (mode %s, driver %s)" % (canonical, candidate_host, mode, ctx.driver.name))
        say("  old device fp %s, name %s, tags %s: snapshot saved for recovery" % (state["old"]["fp"], state["old"]["name"], ",".join(state["old"]["tags"]) or "-"))
        say("  planned names: candidate %s, retired %s, failed (recovery only) %s" % (names["candidate"], names["retired"], names["failed"]))
        say("  tags after promotion (from hosts.yml): %s" % ",".join(desired["tags"]))
        if state["peer_probe"].get("host"):
            say("  promote will have the role confirm through the peer %s (port %s) before it disarms its rollback" % (state["peer_probe"]["host"], state["peer_probe"].get("port", 22)))
        else:
            say("  note: promote needs --peer-probe-host (an inventory host that can reach the promoted device); give it now or at promote")
        say("state: %s (PRIVATE: device IDs, names and tags; never commit or share it; it holds no keys)" % ctx.store.path(run_id))
        say(flow.next_hint())
        return flow

    @staticmethod
    def identify_old(ctx, canonical, old_fp):
        devices = ctx.driver.list_devices()
        by_name = [d for d in devices if d["name"] == canonical]
        by_fp = [d for d in devices if fingerprint(d["id"]) == old_fp]
        if len(by_name) > 1:
            return None, "more than one device holds the canonical name %s; resolve that in the admin console first" % canonical
        if by_name and fingerprint(by_name[0]["id"]) != old_fp:
            return None, "the canonical name %s is held by a different identity (fp %s, not the pinned %s); refusing to touch it" % (canonical, fingerprint(by_name[0]["id"]), old_fp)
        if not by_name and by_fp:
            return None, "the pinned device exists under another name (%s), so the canonical name is not its own; resolve the name conflict first" % by_fp[0]["name"]
        if not by_name:
            return None, "no device in the control plane matches %s and the pinned fingerprint; if the device was deleted, enroll the new host with the plain enrollment playbook instead" % canonical
        return by_name[0], None

    def preflight(self, args, old):
        st, say, ctx = self.st, self.say, self.c
        mode = st["mode"]
        peer = self.need_runner("peer")
        try:
            view = hosts.peer_view(peer)
        except hosts.HostError as exc:
            raise Refusal("the peer cannot be used: %s" % exc) from None
        if view.self_node["id"] == old["id"]:
            raise Refusal("the peer is the old device itself")
        if view.self_node["tags"] and any(t in (CANDIDATE_TAG, RETIRED_TAG) for t in view.self_node["tags"]):
            raise Refusal("the peer carries a replacement tag; use an established, authorized peer")
        seen = view.by_id(old["id"])
        if seen is None or seen["label"] != st["canonical"]:
            raise Refusal("the peer does not see the old device under %s" % st["canonical"])
        cand_runner = self.need_runner("candidate")
        try:
            cand = hosts.observe(cand_runner, {"name": st["canonical"], "tags": st["desired"]["tags"]}, ctx.observer_source)
        except hosts.HostError as exc:
            raise Refusal("the candidate host cannot be observed: %s" % exc) from None
        if cand.get("state") != "new_host":
            raise Refusal("the candidate host is %s (%s); it must be a new_host with no node state (never clone state; enroll a fresh machine)" % (cand.get("state"), cand.get("reason")))
        if mode == "reachable":
            if not old["online"]:
                raise Refusal("the control plane shows the old device offline; reachable mode needs a healthy old host (use lost mode only if the machine is gone)")
            if not seen["online"]:
                raise Refusal("the peer sees the old device offline")
            problems = self.old_host_problems()
            if problems:
                raise Refusal("; ".join(problems))
            say("old host: healthy, identity matches the pin (fp %s)" % st["old"]["fp"])
        else:
            reasons = []
            if old["online"]:
                reasons.append("the control plane shows the old device online")
            if seen["online"]:
                reasons.append("the peer sees the old device online")
            if old.get("last_seen") and ctx.now() - old["last_seen"] < ctx.quiet_seconds:
                reasons.append("the old device was seen %d seconds ago (quiet window %d)" % (ctx.now() - old["last_seen"], ctx.quiet_seconds))
            old_runner = self.runner("old")
            if old_runner is not None and hosts.answers(old_runner):
                reasons.append("the old host answers on its runner")
            if reasons:
                raise Refusal("lost mode refused, the old host is not gone: " + "; ".join(reasons) + ". A flapping device is never lost; use reachable mode or wait.")
            say("old host: not answering, offline in the control plane and for the peer, quiet for the window")
        say("peer: sees the old device under %s; candidate host: new_host (no node state)" % st["canonical"])
        if old["tags"] != st["desired"]["tags"]:
            say("note: the old device's tags (%s) differ from hosts.yml (%s); promotion applies hosts.yml's" % (",".join(old["tags"]) or "-", ",".join(st["desired"]["tags"])))
        labels = read_consumers(ctx.private_inventory)
        if labels is not None:
            st["consumers"] = len(labels)
            say("fixed-IP consumers in the private inventory: %d (%s). The new device gets a NEW tailnet address: re-point each one after promotion." % (len(labels), ", ".join(labels[:20]) or "none"))
        else:
            say("fixed-IP consumers: no private inventory given (TAILNET_PRIVATE_INVENTORY); the new device gets a NEW tailnet address, so re-point anything that uses the old one")

    # ------------------------------------------------------------- candidate
    def candidate(self, dry):
        st, say = self.st, self.say
        self.forbid_finished()
        self.need("plan")
        names = st["names"]
        if self.done("candidate"):
            if self.moved_past("candidate"):
                say("candidate: already enrolled earlier (device fp %s); the run has moved on, not re-checked." % st["candidate"]["fp"])
            else:
                problems = self.candidate_live_problems()
                if problems:
                    raise Refusal("the candidate was enrolled but: " + "; ".join(problems))
                say("candidate: already enrolled and verified live (%s, device fp %s). Nothing to do." % (names["candidate"], st["candidate"]["fp"]))
            say(self.next_hint())
            return
        try:
            obs = self.observed("candidate", names["candidate"], [CANDIDATE_TAG])
        except hosts.HostError as exc:
            raise Refusal("the candidate host cannot be observed: %s" % exc) from None
        existing = self.find_by_name(names["candidate"])
        resume = False
        if obs.get("state") == "new_host":
            if existing:
                raise Refusal("a device already holds the candidate name %s but the candidate host has no node state" % names["candidate"])
        elif obs.get("state") in ("healthy", "drift") and existing and fingerprint(existing["id"]) == (obs.get("identity") or {}).get("node_id_fp") and existing["id"] != self.old_id():
            resume = True
        else:
            raise Refusal("the candidate host is %s (%s); it must be a new_host" % (obs.get("state"), obs.get("reason")))
        playbook = "tailscale-enroll-playbook.yml"
        base = self.candidate_vars(self.c.driver.plan_enroll_vars(CANDIDATE_TAG, KEY_TTL), write=False)
        if dry:
            if resume:
                say("candidate (dry run): the candidate is already enrolled as %s (an earlier run was interrupted); a real run would record it and verify it." % names["candidate"])
            else:
                say("candidate (dry run): would mint one single-use key (tag %s, %d s) through the %s driver and enroll %s as %s:" % (CANDIDATE_TAG, KEY_TTL, self.c.driver.name, st["candidate_host"], names["candidate"]))
                say("  (cd %s && %s)" % (self.c.playbooks.ansible_dir, " ".join(self.c.playbooks.command(playbook, base))))
            say("  then it would check the new device: new ID, only tag %s, healthy on its host. Nothing was changed." % CANDIDATE_TAG)
            say("  required confirmation: %s" % self.phrase("candidate"))
            return
        self.confirm("candidate")
        self.set_step("candidate", "running")
        self.save()
        if not resume:
            def enroll():
                workdir = drivers.private_workdir()
                try:
                    values = self.candidate_vars(self.c.driver.enroll_vars(CANDIDATE_TAG, KEY_TTL, workdir))
                    code, tail = self.c.playbooks.run(playbook, values)
                finally:
                    shutil.rmtree(workdir, ignore_errors=True)
                if code != 0:
                    raise RuntimeError("ansible-playbook exited %d: %s" % (code, tail))

            self.act("candidate", "enroll", "candidate host", "tailscale-enroll-playbook as %s with tag %s" % (names["candidate"], CANDIDATE_TAG), enroll)
        device = self.poll_value(lambda: self.find_by_name(names["candidate"]), "the candidate to appear in the control plane")
        if device["id"] == self.old_id() or fingerprint(device["id"]) == st["old"]["fp"]:
            raise StepFailed("the candidate carries the old device's identity; never clone node state")
        if device["tags"] != [CANDIDATE_TAG]:
            raise StepFailed("the candidate carries tags %s instead of only %s" % (",".join(device["tags"]) or "none", CANDIDATE_TAG))
        if not device["authorized"]:
            self.act("candidate", "authorize", "candidate", "device fp %s" % fingerprint(device["id"]), lambda: self.c.driver.authorize(device["id"]))
        obs = self.observed("candidate", names["candidate"], [CANDIDATE_TAG])
        if obs.get("state") != "healthy" or (obs.get("identity") or {}).get("node_id_fp") != fingerprint(device["id"]):
            raise StepFailed("the candidate host reports %s (%s) or a different identity than the control plane" % (obs.get("state"), obs.get("reason")))
        st["candidate"] = {"id": device["id"], "fp": fingerprint(device["id"]), "name": names["candidate"]}
        self.set_step("candidate", "done", device_fp=st["candidate"]["fp"])
        self.save()
        say("candidate: enrolled as %s (device fp %s, only tag %s), healthy on its host, a new identity (old fp %s untouched)" % (names["candidate"], st["candidate"]["fp"], CANDIDATE_TAG, st["old"]["fp"]))
        say(self.next_hint())

    def candidate_live_problems(self):
        live = self.c.driver.get_device(self.candidate_id())
        if live is None:
            return ["the candidate device is gone from the control plane"]
        problems = []
        if live["name"] != self.st["names"]["candidate"]:
            problems.append("it is named %s" % live["name"])
        if live["tags"] != [CANDIDATE_TAG]:
            problems.append("its tags are %s" % (",".join(live["tags"]) or "none"))
        return problems

    # -------------------------------------------------------- verify-candidate
    def verify_candidate(self, dry):
        st, say = self.st, self.say
        self.forbid_finished()
        self.need("candidate")
        if self.done("verify_candidate") and self.moved_past("verify_candidate"):
            say("verify-candidate: already verified earlier (%s); the run has moved on, not re-checked." % json.dumps(self.step("verify_candidate").get("detail", {}), sort_keys=True))
            say(self.next_hint())
            return
        def check():
            problems = self.candidate_live_problems()
            problems += self.snapshot_problems()
            problems += self.candidate_peer_problems()
            if st["mode"] == "reachable":
                problems += self.old_host_problems()
            else:
                problems += self.lost_still_lost_problems()
            return problems

        if dry:
            say("verify-candidate (dry run): read-only; it would check from the peer that %s resolves to device fp %s with only tag %s, and that the old device is unchanged and healthy." % (st["names"]["candidate"], st["candidate"]["fp"], CANDIDATE_TAG))
            return
        self.set_step("verify_candidate", "running")
        try:
            self.poll(check, "the candidate is not verified")
        except StepFailed:
            self.set_step("verify_candidate", "failed")
            self.save()
            raise
        evidence = {"candidate_fp": st["candidate"]["fp"], "old_fp": st["old"]["fp"], "mode": st["mode"], "checked_at": now_iso(self.c.now())}
        self.set_step("verify_candidate", "done", **evidence)
        self.save()
        say("verify-candidate: from the peer, %s resolves to device fp %s with only tag %s; the old device (fp %s) is unchanged%s." % (st["names"]["candidate"], evidence["candidate_fp"], CANDIDATE_TAG, evidence["old_fp"], " and healthy" if st["mode"] == "reachable" else " and still gone"))
        say(self.next_hint())

    def candidate_peer_problems(self):
        st = self.st
        try:
            runner, view = self.peer_evidence()
        except StepFailed as exc:
            return [str(exc)]
        problems = []
        cand = view.by_id(self.candidate_id())
        if cand is None:
            problems.append("the peer does not see the candidate yet")
        else:
            if cand["label"] != st["names"]["candidate"]:
                problems.append("the peer sees the candidate as %s" % cand["label"])
            if cand["tags"] != [CANDIDATE_TAG]:
                problems.append("the peer sees the candidate with tags %s" % (",".join(cand["tags"]) or "none"))
            resolved = hosts.resolve(runner, view, st["names"]["candidate"])
            if resolved is None or resolved["id"] != self.candidate_id():
                problems.append("the candidate name does not resolve to the candidate from the peer")
        old = view.by_id(self.old_id())
        if old is None or old["label"] != self.canonical() or old["tags"] != st["old"]["tags"]:
            if st["mode"] == "reachable" or old is not None:
                problems.append("the peer no longer sees the old device unchanged under %s" % self.canonical())
        elif st["mode"] == "reachable" and not old["online"]:
            problems.append("the peer sees the old device offline")
        return problems

    def lost_still_lost_problems(self):
        live = self.c.driver.get_device(self.old_id())
        problems = []
        if live and live["online"]:
            problems.append("the old device is online again; this is no longer a lost host")
        runner = self.runner("old")
        if runner is not None and hosts.answers(runner):
            problems.append("the old host answers again; this is no longer a lost host")
        return problems

    # ---------------------------------------------------------------- retire
    def retire(self, dry):
        st, say, ctx = self.st, self.say, self.c
        self.forbid_finished()
        self.need("verify_candidate")
        names = st["names"]
        if self.done("retire") and self.moved_past("retire"):
            say("retire: already in effect earlier (old device fp %s is tag %s); the run has moved on, not re-checked." % (st["old"]["fp"], RETIRED_TAG))
            say(self.next_hint())
            return
        live = ctx.driver.get_device(self.old_id())
        if live is None:
            raise Refusal("the old device is no longer in the control plane")
        lost = st["mode"] == "lost"
        actions = []
        if live["tags"] != [RETIRED_TAG]:
            actions.append(("set_tags", "old device", "fp %s: tags %s -> %s" % (st["old"]["fp"], ",".join(live["tags"]) or "none", RETIRED_TAG), lambda: ctx.driver.set_tags(self.old_id(), [RETIRED_TAG])))
        if live["name"] != names["retired"]:
            actions.append(("set_name", "old device", "fp %s: name %s -> %s (releases %s)" % (st["old"]["fp"], live["name"], names["retired"], self.canonical()), lambda: ctx.driver.set_name(self.old_id(), names["retired"])))
        if lost and not live["expired"]:
            actions.append(("expire", "old device", "fp %s: expire the node key (the machine is gone)" % st["old"]["fp"], lambda: ctx.driver.expire(self.old_id())))
        pristine = live["tags"] == st["old"]["tags"] and live["name"] == st["old"]["name"]
        if pristine:
            problems = self.old_host_problems() if not lost else self.lost_still_lost_problems()
            if problems:
                raise Refusal("; ".join(problems))
            if not lost:
                runner, view = self.peer_evidence()
                if view.by_id(self.old_id()) is None:
                    raise Refusal("the peer no longer sees the old device")
        if not actions:
            self.poll(self.retire_problems, "retire is not in effect")
            self.set_step("retire", "done")
            self.save()
            say("retire: already in effect and verified (old device fp %s is tag %s, named %s, the canonical name is free). Nothing to do." % (st["old"]["fp"], RETIRED_TAG, names["retired"]))
            say(self.next_hint())
            return
        say("retire: the point of no easy return. It changes only the control plane (no logout, no delete%s):" % ("" if not lost else "; the key is expired because the machine is gone"))
        for action, target, detail, _ in actions:
            say("  - %s %s" % (action, detail))
        say("  afterwards: verify from the peer that %s is free and the old ID has no production tag. Undo with `recover` (reachable mode)." % self.canonical())
        if dry:
            say("  required confirmation: %s. Nothing was changed." % self.phrase("retire"))
            return
        self.confirm("retire")
        self.set_step("retire", "running")
        for action, target, detail, fn in actions:
            self.act("retire", action, target, detail, fn, touches_old=True)
        try:
            self.poll(self.retire_problems, "retire did not take effect")
        except StepFailed:
            self.set_step("retire", "failed")
            self.save()
            raise
        self.set_step("retire", "done")
        self.save()
        say("retire: old device fp %s is tag %s, named %s; %s is free and the peer shows no production path to the old ID." % (st["old"]["fp"], RETIRED_TAG, names["retired"], self.canonical()))
        say(self.next_hint())

    def retire_problems(self):
        st = self.st
        names = st["names"]
        problems = []
        live = self.c.driver.get_device(self.old_id())
        if live is None:
            problems.append("the old device vanished from the control plane")
        else:
            if live["tags"] != [RETIRED_TAG]:
                problems.append("the old device's tags are %s" % (",".join(live["tags"]) or "none"))
            if live["name"] != names["retired"]:
                problems.append("the old device is named %s" % live["name"])
            if st["mode"] == "lost" and not live["expired"]:
                problems.append("the old device's key is not expired yet")
        holders = [d for d in self.c.driver.list_devices() if d["name"] == self.canonical()]
        if holders:
            problems.append("the canonical name is still held by device fp %s" % fingerprint(holders[0]["id"]))
        try:
            runner, view = self.peer_evidence()
        except StepFailed as exc:
            return problems + [str(exc)]
        if view.by_label(self.canonical()):
            problems.append("the peer still resolves %s" % self.canonical())
        old = view.by_id(self.old_id())
        if old is not None and (set(old["tags"]) - {RETIRED_TAG}):
            problems.append("the peer still sees the old ID with tags %s" % ",".join(old["tags"]))
        return problems

    # --------------------------------------------------------------- promote
    def promote(self, dry):
        st, say, ctx = self.st, self.say, self.c
        self.forbid_finished()
        self.need("retire")
        names = st["names"]
        tags = self.desired_tags()
        self.probe()
        live = ctx.driver.get_device(self.candidate_id())
        if live is None:
            raise Refusal("the candidate device is gone from the control plane")
        if fingerprint(live["id"]) != st["candidate"]["fp"]:
            raise Refusal("the candidate device does not match the recorded identity")
        holders = [d for d in ctx.driver.list_devices() if d["name"] == self.canonical() and d["id"] != live["id"]]
        if holders:
            raise Refusal("the canonical name is held by another device (fp %s); promote needs it free" % fingerprint(holders[0]["id"]))
        actions = []
        if live["tags"] != tags:
            actions.append(("set_tags", "candidate", "fp %s: tags %s -> %s" % (st["candidate"]["fp"], ",".join(live["tags"]) or "none", ",".join(tags)), lambda: ctx.driver.set_tags(self.candidate_id(), tags)))
        if live["name"] != self.canonical():
            actions.append(("set_name", "candidate", "fp %s: name %s -> %s" % (st["candidate"]["fp"], live["name"], self.canonical()), lambda: ctx.driver.set_name(self.candidate_id(), self.canonical())))
        role_command = " ".join(ctx.playbooks.command("infra/tailnet/enroll/promote-playbook.yml", self.promote_vars(write=False)))
        if not actions and self.done("promote"):
            say("promote: already done (candidate fp %s carries %s and the name %s). Nothing to do." % (st["candidate"]["fp"], ",".join(tags), self.canonical()))
            say(self.next_hint())
            return
        say("promote: the candidate becomes %s:" % self.canonical())
        for action, target, detail, _ in actions:
            say("  - %s %s" % (action, detail))
        say("  - role adopt on %s: (cd %s && %s)" % (st["candidate_host"], ctx.playbooks.ansible_dir, role_command))
        if dry:
            say("  required confirmation: %s. Nothing was changed." % self.phrase("promote"))
            return
        self.confirm("promote")
        self.set_step("promote", "running")
        for action, target, detail, fn in actions:
            self.act("promote", action, target, detail, fn)
        self.wait_for_host_name()

        def role():
            code, tail = ctx.playbooks.run("infra/tailnet/enroll/promote-playbook.yml", self.promote_vars())
            if code != 0:
                raise RuntimeError("ansible-playbook exited %d: %s" % (code, tail))

        self.act("promote", "role_adopt", "candidate host", "tailscale role in adopt mode, hostname unlocked, pinned to the new device", role)
        obs = self.observed("candidate", self.canonical(), tags)
        if obs.get("state") != "healthy":
            self.set_step("promote", "failed")
            self.save()
            raise StepFailed("the candidate host reports %s (%s) after the role ran" % (obs.get("state"), obs.get("reason")))
        self.set_step("promote", "done")
        self.save()
        say("promote: candidate fp %s now carries %s and the name %s, healthy per the role's observer." % (st["candidate"]["fp"], ",".join(tags), self.canonical()))
        say(self.next_hint())

    def wait_for_host_name(self):
        def check():
            try:
                obs = self.observed("candidate", self.canonical(), self.desired_tags())
            except hosts.HostError as exc:
                return [str(exc)]
            seen = ((obs.get("settings") or {}).get("hostname") or {}).get("observed")
            return [] if seen == self.canonical() else ["the host still reports the name %s" % seen]

        try:
            self.poll(check, "the host has not picked up its new name")
        except StepFailed:
            self.say("note: the host has not shown the new name yet; the role run will converge it.")

    # ------------------------------------------------------ verify-canonical
    def verify_canonical(self, dry):
        st, say = self.st, self.say
        self.forbid_finished()
        self.need("promote")
        if dry:
            say("verify-canonical (dry run): read-only; it would check from the peer that %s resolves to device fp %s and that the old ID answers to no production name or tag." % (self.canonical(), st["candidate"]["fp"]))
            return
        self.set_step("verify_canonical", "running")
        try:
            self.poll(self.canonical_problems, "the canonical name is not verified")
        except StepFailed:
            self.set_step("verify_canonical", "failed")
            self.save()
            raise
        self.set_step("verify_canonical", "done", candidate_fp=st["candidate"]["fp"], old_fp=st["old"]["fp"])
        self.save()
        say("verify-canonical: from the peer, %s resolves to the NEW device (fp %s, tags %s); the old ID (fp %s) is retired and carries no production tag; the new host is healthy." % (self.canonical(), st["candidate"]["fp"], ",".join(self.desired_tags()), st["old"]["fp"]))
        say("")
        say("Do now:")
        say("  1. vault.yml: set vault_tailscale_%s_node_id_sha256 to %s (a hash, not a secret)" % (st["host"], pin_hash(self.candidate_id())))
        say("  2. re-point every fixed-IP exception and bookmark: the new device has a new tailnet address")
        if shutil.which("tailnet-check-record"):
            say("  3. record the result for the panel with tailnet-check-record")
        say("  - the old device (fp %s, %s) is kept, tagged %s; delete it in the admin console only after you no longer need the recovery path" % (st["old"]["fp"], st["names"]["retired"], RETIRED_TAG))
        say(self.next_hint())

    def canonical_problems(self):
        st = self.st
        problems = []
        cand = self.c.driver.get_device(self.candidate_id())
        old = self.c.driver.get_device(self.old_id())
        if cand is None or cand["name"] != self.canonical() or cand["tags"] != self.desired_tags():
            problems.append("the control plane does not show the candidate as %s with %s" % (self.canonical(), ",".join(self.desired_tags())))
        if old is not None and (old["name"] == self.canonical() or set(old["tags"]) - {RETIRED_TAG}):
            problems.append("the control plane still shows the old device under the canonical name or with a production tag")
        try:
            runner, view = self.peer_evidence()
        except StepFailed as exc:
            return problems + [str(exc)]
        holders = view.by_label(self.canonical())
        if len(holders) != 1 or holders[0]["id"] != self.candidate_id():
            problems.append("the peer does not see exactly the new device under %s" % self.canonical())
        else:
            if holders[0]["tags"] != self.desired_tags():
                problems.append("the peer sees the new device with tags %s" % (",".join(holders[0]["tags"]) or "none"))
            resolved = hosts.resolve(runner, view, self.canonical())
            if resolved is None or resolved["id"] != self.candidate_id():
                problems.append("%s does not resolve to the new device from the peer" % self.canonical())
        seen_old = view.by_id(self.old_id())
        if seen_old is not None and (seen_old["label"] == self.canonical() or set(seen_old["tags"]) - {RETIRED_TAG}):
            problems.append("the peer still sees the old ID under %s or with tags %s" % (seen_old["label"], ",".join(seen_old["tags"]) or "none"))
        try:
            obs = self.observed("candidate", self.canonical(), self.desired_tags())
        except hosts.HostError as exc:
            return problems + [str(exc)]
        if obs.get("state") != "healthy" or (obs.get("identity") or {}).get("node_id_fp") != st["candidate"]["fp"]:
            problems.append("the new host is %s (%s) per the role's observer" % (obs.get("state"), obs.get("reason")))
        return problems

    # ----------------------------------------------------------------- abort
    def abort(self, dry):
        st, say, ctx = self.st, self.say, self.c
        if self.done("abort"):
            say("abort: already done. Nothing to do.")
            return
        if self.finished():
            raise Refusal("this run already ended (%s)" % self.phase())
        if st["old_touched"]:
            raise Refusal("abort is not available: the old device was already changed (retire started). %s" % (
                "Run `%s` to restore it." % cmd_line("recover", st["run_id"]) if st["mode"] == "reachable"
                else "In lost mode the way forward is `%s`." % cmd_line("promote", st["run_id"])))
        names = st["names"]
        target = None
        if st.get("candidate"):
            target = ctx.driver.get_device(self.candidate_id())
        if target is None:
            target = self.find_by_name(names["candidate"])
        if target is not None:
            if fingerprint(target["id"]) == st["old"]["fp"] or target["id"] == self.old_id():
                raise Refusal("the candidate lookup resolved to the old device; refusing to delete it")
            if target["name"] != names["candidate"] or target["tags"] != [CANDIDATE_TAG]:
                raise Refusal("the device recorded as the candidate is named %s with tags %s; it is not the unmodified candidate, so abort will not delete it" % (target["name"], ",".join(target["tags"]) or "none"))
        say("abort: allowed because the old device was never changed.")
        if target is not None:
            say("  - delete the candidate device (fp %s, %s, tag %s); the old device (fp %s) is left alone" % (fingerprint(target["id"]), names["candidate"], CANDIDATE_TAG, st["old"]["fp"]))
        else:
            say("  - no candidate device exists in the control plane; only the run is closed")
        if dry:
            say("  required confirmation: %s. Nothing was changed." % self.phrase("abort"))
            return
        self.confirm("abort")
        self.set_step("abort", "running")
        if target is not None:
            self.act("abort", "delete", "candidate", "device fp %s" % fingerprint(target["id"]), lambda: ctx.driver.delete(target["id"]))
        problems = self.snapshot_problems()
        if st["mode"] == "reachable":
            problems += self.old_host_problems()
        if problems:
            self.set_step("abort", "failed")
            self.save()
            raise StepFailed("the candidate was removed but the old device does not look unchanged: " + "; ".join(problems))
        self.set_step("abort", "done")
        self.save()
        say("abort: candidate removed, old device (fp %s) verified unchanged. The candidate host's tailscaled state is disposable: wipe it or re-enroll it as a new host before reusing it." % st["old"]["fp"])
        say(self.next_hint())

    # --------------------------------------------------------------- recover
    def recover(self, dry):
        st, say, ctx = self.st, self.say, self.c
        if st["mode"] == "lost":
            raise Refusal(LOST_RECOVER)
        if self.done("recover"):
            problems = self.recovered_problems()
            if problems:
                raise StepFailed("recovery was recorded but: " + "; ".join(problems))
            say("recover: already done and verified. Nothing to do.")
            return
        if self.done("abort"):
            raise Refusal("this run was aborted before anything changed on the old device; there is nothing to recover")
        if not st["old_touched"]:
            raise Refusal("the old device was never changed; use `%s` to remove the candidate instead" % cmd_line("abort", st["run_id"]))
        names = st["names"]
        problems = self.old_host_problems(retired=True)
        if problems:
            raise Refusal("recovery needs the old host healthy with its original identity first: " + "; ".join(problems))
        snap = st["old"]
        old_live = ctx.driver.get_device(self.old_id())
        if old_live is None:
            raise Refusal("the old device is gone from the control plane; recovery is impossible")
        cand = ctx.driver.get_device(self.candidate_id()) if st.get("candidate") else None
        if cand is None and not st.get("candidate"):
            cand = self.find_by_name(names["candidate"])
        actions = []
        if cand is not None:
            if cand["tags"] != [RETIRED_TAG]:
                actions.append(("set_tags", "candidate", "fp %s: tags %s -> %s (production access ends first)" % (fingerprint(cand["id"]), ",".join(cand["tags"]) or "none", RETIRED_TAG), lambda: ctx.driver.set_tags(cand["id"], [RETIRED_TAG])))
            if cand["name"] != names["failed"]:
                actions.append(("set_name", "candidate", "fp %s: name %s -> %s (releases %s)" % (fingerprint(cand["id"]), cand["name"], names["failed"], self.canonical()), lambda: ctx.driver.set_name(cand["id"], names["failed"])))
        if old_live["name"] != snap["name"]:
            actions.append(("set_name", "old device", "fp %s: name %s -> %s" % (snap["fp"], old_live["name"], snap["name"]), lambda: ctx.driver.set_name(self.old_id(), snap["name"])))
        if old_live["tags"] != snap["tags"]:
            actions.append(("set_tags", "old device", "fp %s: tags %s -> %s" % (snap["fp"], ",".join(old_live["tags"]) or "none", ",".join(snap["tags"]) or "none"), lambda: ctx.driver.set_tags(self.old_id(), snap["tags"])))
        say("recover: restore the old device from the snapshot, then retire the candidate. Nothing is deleted:")
        for action, target, detail, _ in actions:
            say("  - %s %s" % (action, detail))
        if not actions:
            say("  - nothing left to change; verifying only")
        if dry:
            say("  required confirmation: %s. Nothing was changed." % self.phrase("recover"))
            return
        if actions:
            self.confirm("recover")
        self.set_step("recover", "running")
        for action, target, detail, fn in actions:
            self.act("recover", action, target, detail, fn, touches_old=True)
        try:
            self.poll(self.recovered_problems, "recovery did not take effect")
        except StepFailed:
            self.set_step("recover", "failed")
            self.save()
            raise
        self.set_step("recover", "done")
        self.save()
        say("recover: %s resolves to the OLD device again (fp %s, tags %s); the candidate is retired as %s (fp %s). The candidate host's tailscaled state is disposable: wipe it before reuse. Delete the retired candidate in the admin console when you no longer need it." % (self.canonical(), snap["fp"], ",".join(snap["tags"]), names["failed"], (st.get("candidate") or {}).get("fp", "n/a")))
        say(self.next_hint())

    def recovered_problems(self):
        st = self.st
        snap = st["old"]
        problems = []
        live = self.c.driver.get_device(self.old_id())
        if live is None or live["name"] != snap["name"] or live["tags"] != snap["tags"]:
            problems.append("the old device does not carry its snapshot name and tags yet")
        if st.get("candidate"):
            cand = self.c.driver.get_device(self.candidate_id())
            if cand is not None and (cand["name"] == self.canonical() or set(cand["tags"]) - {RETIRED_TAG}):
                problems.append("the candidate still has the canonical name or a production tag")
        try:
            runner, view = self.peer_evidence()
        except StepFailed as exc:
            return problems + [str(exc)]
        holders = view.by_label(self.canonical())
        if len(holders) != 1 or holders[0]["id"] != self.old_id():
            problems.append("the peer does not see exactly the OLD device under %s" % self.canonical())
        else:
            resolved = hosts.resolve(runner, view, self.canonical())
            if resolved is None or resolved["id"] != self.old_id():
                problems.append("%s does not resolve to the old device from the peer" % self.canonical())
            if holders[0]["tags"] != snap["tags"]:
                problems.append("the peer sees the old device with tags %s" % (",".join(holders[0]["tags"]) or "none"))
        if st.get("candidate"):
            seen = view.by_id(self.candidate_id())
            if seen is not None and (seen["label"] == self.canonical() or set(seen["tags"]) - {RETIRED_TAG}):
                problems.append("the peer still sees the candidate with a production name or tag")
        problems += self.old_host_problems(retired=True)
        if not problems:
            obs = hosts.observe(self.need_runner("old"), {"name": self.canonical(), "tags": snap["tags"]}, self.c.observer_source)
            if obs.get("state") != "healthy":
                problems.append("the old host is %s (%s) per the role's observer" % (obs.get("state"), obs.get("reason")))
        return problems

    # ---------------------------------------------------------------- status
    def status(self):
        st, say = self.st, self.say
        say("run %s: %s -> candidate host %s, mode %s, driver %s, phase %s" % (st["run_id"], st["canonical"], st["candidate_host"], st["mode"], (st.get("driver") or {}).get("driver"), self.phase()))
        say("  old device fp %s (%s), candidate fp %s, old device changed: %s" % (st["old"]["fp"], st["old"]["name"], (st.get("candidate") or {}).get("fp", "-"), "yes" if st["old_touched"] else "no"))
        for name in ("plan", "candidate", "verify_candidate", "retire", "promote", "verify_canonical", "abort", "recover"):
            entry = self.step(name)
            if entry["status"] != "pending":
                say("  %-17s %-8s %s" % (name.replace("_", "-"), entry["status"], entry.get("at") or ""))
        interrupted = [e for e in st["journal"] if e["status"] == "started"]
        failed = [e for e in st["journal"] if e["status"] == "failed"]
        if interrupted:
            last = interrupted[-1]
            say("  INTERRUPTED during %s (%s %s): the step is idempotent, run it again." % (last["step"].replace("_", "-"), last["action"], last["target"]))
        elif failed and self.step(failed[-1]["step"])["status"] == "failed":
            say("  last failure in %s (%s): %s" % (failed[-1]["step"].replace("_", "-"), failed[-1]["action"], failed[-1].get("error", "")))
        for name in FORWARD + ("abort", "recover"):
            if self.step(name)["status"] in ("running", "failed"):
                say("next: re-run %s" % cmd_line(name.replace("_", "-"), st["run_id"]))
                return
        say(self.next_hint())


def make_confirm(args, stdin=None, read=input):
    stdin = stdin or sys.stdin

    def confirm(phrase):
        if args.confirm is not None:
            if args.confirm != phrase:
                raise Refusal("the typed confirmation does not match; it must be exactly: %s" % phrase)
            return
        if not stdin.isatty():
            raise Refusal("a typed confirmation needs a terminal; pass --confirm '%s' from the operator's shell" % phrase)
        reply = read("type '%s' to continue: " % phrase)
        if reply.strip() != phrase:
            raise Refusal("the typed confirmation did not match; nothing was changed")

    return confirm


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refusal(message)


def parse(argv):
    parser = Parser(prog="replace.py", allow_abbrev=False)
    subs = parser.add_subparsers(dest="command", parser_class=lambda **kw: Parser(allow_abbrev=False, **kw))
    common = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    common.add_argument("--run-id")
    common.add_argument("--peer")
    common.add_argument("--old-runner")
    common.add_argument("--candidate-runner")
    common.add_argument("--peer-probe-host")
    common.add_argument("--peer-probe-port", type=int)
    common.add_argument("--peer-probe-target")
    common.add_argument("--driver", choices=("tailscale", "headscale"))
    common.add_argument("--headscale-container")
    common.add_argument("--headscale-user", type=int)
    common.add_argument("--control-url")
    common.add_argument("--ansible-dir")
    common.add_argument("--hosts-file")
    common.add_argument("--observer")
    common.add_argument("--wait-seconds", type=int)
    common.add_argument("--lost-quiet-seconds", type=int)
    common.add_argument("--confirm")
    common.add_argument("--dry-run", action="store_true")
    common.add_argument("--yes-i-am-the-operator", action="store_true")
    for name in SUBCOMMANDS:
        sub = subs.add_parser(name, parents=[common])
        if name == "plan":
            sub.add_argument("--host", required=True)
            sub.add_argument("--mode", required=True)
            sub.add_argument("--candidate-host", required=True)
            sub.add_argument("--old-fingerprint", required=True)
    args = parser.parse_args(argv)
    if not args.command:
        raise Refusal("a subcommand is required: %s" % ", ".join(SUBCOMMANDS))
    return args


def build_driver(args, env, stored):
    kind = args.driver or (stored or {}).get("driver") or "tailscale"
    if kind == "headscale":
        container = args.headscale_container or (stored or {}).get("container")
        if not container:
            raise Refusal("--driver headscale needs --headscale-container")
        return drivers.HeadscaleDriver(container, args.headscale_user or (stored or {}).get("user") or 1, args.control_url or (stored or {}).get("control_url") or "")
    try:
        return drivers.TailscaleApiDriver(api.Client.from_env(env))
    except api.ApiError as exc:
        raise Refusal(str(exc)) from None


def build_context(args, env, stored=None):
    store = Store(state_root(env))
    driver = build_driver(args, env, stored)
    ansible_dir = args.ansible_dir or REPO
    observer = args.observer or os.path.join(REPO, "roles/tailscale/files/tailnet_observe.py")
    try:
        with open(observer) as handle:
            source = handle.read()
    except OSError:
        raise Refusal("the role's observer cannot be read") from None
    ctx = Context(store, driver, hosts.Playbooks(ansible_dir, env, operator_ack=args.yes_i_am_the_operator), source, confirm=make_confirm(args), ack=args.yes_i_am_the_operator)
    ctx.private_inventory = env.get("TAILNET_PRIVATE_INVENTORY") or None
    if args.wait_seconds is not None:
        ctx.wait_seconds = args.wait_seconds
    if args.lost_quiet_seconds is not None:
        ctx.quiet_seconds = args.lost_quiet_seconds
    return ctx


def apply_overrides(flow, args):
    runners = flow.st.setdefault("runners", {})
    for role, value in (("peer", args.peer), ("old", args.old_runner), ("candidate", args.candidate_runner)):
        if value:
            hosts.parse_runner(value)
            runners[role] = value
    set_probe(flow.st, args)
    if args.control_url:
        flow.st["control_url"] = args.control_url


def set_probe(state, args):
    probe = state.setdefault("peer_probe", {})
    for key, value in (("host", args.peer_probe_host), ("port", args.peer_probe_port), ("target", args.peer_probe_target)):
        if value is None:
            continue
        if key == "host" and not hosts.HOST.match(value):
            raise Refusal("--peer-probe-host is an inventory host name")
        if key == "port" and not 0 < value < 65536:
            raise Refusal("--peer-probe-port is a TCP port")
        if key == "target" and not re.match(r"^[A-Za-z0-9][A-Za-z0-9.:-]{0,100}$", value):
            raise Refusal("--peer-probe-target is a tailnet name or address")
        probe[key] = value


def main(argv=None, env=None, build=None, out=None, err=None, terminal=None):
    argv = sys.argv[1:] if argv is None else argv
    env = dict(os.environ) if env is None else env
    out = out or sys.stdout
    err = err or sys.stderr
    say = lambda text: print(text, file=out)  # noqa: E731
    try:
        args = parse(argv)
        build = build or build_context
        if args.command in CHANGING:
            reason = api.operator_refusal(env, args.yes_i_am_the_operator, terminal)
            if reason:
                raise Refusal(reason)
        if args.command == "plan":
            args.hosts_file = args.hosts_file or os.path.join(REPO, "infra/tailnet/hosts.yml")
            ctx = build(args, env, None)
            ctx.say = say
            Replace.plan(ctx, args)
            return 0
        if args.command == "status" and not args.run_id:
            store = Store(state_root(env))
            runs = store.runs()
            say("%d run(s) in %s" % (len(runs), store.root))
            for run_id in runs:
                state = store.load(run_id)
                flow = Replace(Context(store, None, None, ""), state)
                say("  %s  %s -> %s  %s" % (run_id, state["canonical"], state["candidate_host"], flow.phase()))
            return 0
        if not args.run_id:
            raise Refusal("--run-id is required (`replace.py status` lists the runs)")
        store = Store(state_root(env))
        state = store.load(args.run_id)
        if args.command == "status":
            flow = Replace(Context(store, None, None, "", say=say), state)
            flow.status()
            return 0
        with store.lock(args.run_id):
            state = store.load(args.run_id)
            ctx = build(args, env, state.get("driver"))
            ctx.say = say
            flow = Replace(ctx, state)
            apply_overrides(flow, args)
            method = {"verify-candidate": "verify_candidate", "verify-canonical": "verify_canonical"}.get(args.command, args.command)
            getattr(flow, method)(args.dry_run)
        return 0
    except Refusal as exc:
        err.write("replace: refused: %s\n" % exc)
        return 3
    except StepFailed as exc:
        err.write("replace: failed: %s\n" % api.LEAKY.sub("[redacted]", str(exc)))
        err.write("replace: the step is safe to re-run; `replace.py status --run-id ...` says what to do next\n")
        return 1
    except (StateError, hosts.HostError, drivers.DriverError) as exc:
        err.write("replace: error: %s\n" % api.LEAKY.sub("[redacted]", str(exc)))
        return 1
    except BrokenPipeError:
        return 1


if __name__ == "__main__":
    sys.exit(main())
