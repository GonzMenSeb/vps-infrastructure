import { describe, expect, test } from "bun:test";
import { evaluate, explain, hostTags } from "../src/tailnet/evaluate";
import { DIRECT_KEYS, HOST_KEYS, ROUTED_KEYS, applyAccessEdit, applyHostEdit, parseEdit, routeOf, validateAccessEdit, validateHostEdit } from "../src/tailnet/edit";
import { checkBinding, reviewEdit, tokenFor } from "../src/tailnet/review";
import { REVISION, TODAY, healthyObserved, realProjection } from "./tailnet-helpers";

const p = realProjection();
const SECRET = "0123456789abcdef0123456789abcdef";

describe("evaluator parity with the repository policy", () => {
  test("the capability tag is a catalogued marker that no rule uses, and the evaluator rejects a rule that does", () => {
    const tag = p.access.tags["tag:agent-capable"]!;
    expect([tag.role, tag.owners, tag.legacy]).toEqual(["capability", ["group:admins"], false]);
    for (const r of [...(p.access.grants ?? []), ...(p.access.ssh_rules ?? [])]) expect([...r.src, ...r.dst]).not.toContain("tag:agent-capable");
    for (const side of ["src", "dst"] as const) {
      const access = structuredClone(p.access);
      access.grants!.push({ id: "marker-grant", src: ["group:admins"], dst: ["tag:production"], proto: "tcp", ports: [22], [side]: ["tag:agent-capable"] });
      expect(evaluate(access, [2], TODAY).findings.map((f) => f.code)).toContain("capability-in-rule");
    }
  });

  test("the real access.yml passes its own tests at both stages", () => {
    const r = evaluate(p.access, [1, 2], TODAY);
    expect(r.findings).toEqual([]);
    expect(r.counts[1]).toEqual({ accept: 16, deny: 0, ssh_accept: 15, ssh_deny: 37 });
    expect(r.counts[2]).toEqual({ accept: 16, deny: 52, ssh_accept: 15, ssh_deny: 37 });
  });

  test("operators reach the agent host over SSH as ubuntu, and not as root", () => {
    const tags = hostTags(p.hosts);
    const ok = explain(p.access, 2, "group:operators", "w1", "tcp", 22, "ubuntu", tags);
    expect(ok.allowed).toBe(true);
    expect(ok.network).toEqual(["operators-ssh-agent"]);
    expect(ok.ssh).toEqual(["operators-ssh-agent-user"]);
    expect(ok.uncertain.join(" ")).toContain("group_membership");
    expect(explain(p.access, 2, "group:operators", "w1", "tcp", 22, "root", tags).allowed).toBe(false);
  });

  test("the agent host reaches production only through the dated server-mesh exception once the legacy allow-all is retired", () => {
    const tags = hostTags(p.hosts);
    const meshed = explain(p.access, 2, "w1", "s1", "tcp", 22, "ubuntu", tags);
    expect(meshed.allowed).toBe(true);
    expect(meshed.network).toEqual(["server-mesh-ssh"]);
    expect(meshed.ssh).toEqual(["server-mesh-ssh-user"]);
    expect(meshed.exceptions).toEqual(["server-mesh-route", "server-mesh-ssh"]);
    expect(explain(p.access, 2, "w1", "s1", "tcp", 22, "root", tags).allowed).toBe(false);
    expect(explain(p.access, 2, "w1", "s1", "tcp", 443, null, tags).allowed).toBe(false);
    expect(explain(p.access, 2, "tag:ci", "w1", "tcp", 22, null, tags).allowed).toBe(false);
    const stage1 = explain(p.access, 1, "tag:ci", "w1", "tcp", 22, null, tags);
    expect(stage1.allowed).toBe(true);
    expect(stage1.uncertain.join(" ")).toContain("legacy_rule");
  });

  test("the server mesh ends with its exceptions: after 2027-03-31 the agent-to-production path is rejected again", () => {
    const last = evaluate(p.access, [1, 2], "2027-03-31");
    expect(last.findings).toEqual([]);
    const after = evaluate(p.access, [1, 2], "2027-04-01");
    const codes = new Set(after.findings.map((f) => f.code));
    for (const code of ["exception-expired", "agent-path", "external-path", "external-target"]) expect(codes.has(code)).toBe(true);
  });

  test("two groups may share a member, so a group deny holds only if no group can reach the target", () => {
    const access = structuredClone(p.access);
    access.tests!.deny!.push({ src: "group:operators", dst: "tag:production", proto: "tcp", port: 22, from_stage: 2 });
    const r = evaluate(access, [2], TODAY);
    expect(r.findings.map((f) => f.code)).toContain("deny-test-failed");
  });
});

describe("host edits", () => {
  const base = { kind: "hosts" as const, host: "w1", lockout_ack: false };

  test("a plain key-expiry change is valid and leaves other settings alone", () => {
    const edit = parseEdit({ ...base, set: { "key.warn_days": 21 } });
    expect(edit.ok).toBe(true);
    if (!edit.ok || edit.value.kind !== "hosts") throw new Error("parse");
    const v = validateHostEdit(p, edit.value);
    expect(v.ok).toBe(true);
    const next = applyHostEdit(p, edit.value);
    expect(next.hosts.hosts.w1!.key.warn_days).toBe(21);
    expect(next.hosts.hosts.w1!.prefs).toEqual(p.hosts.hosts.w1!.prefs);
    expect(p.hosts.hosts.w1!.key.warn_days).toBe(30);
  });

  test("a host that is not in hosts.yml is rejected, so personal clients and external hosts stay out", () => {
    for (const host of ["phone", "laptop", "__proto__", "constructor", "w1 ", ""]) {
      const edit = parseEdit({ ...base, host, set: { "key.warn_days": 21 } });
      if (!edit.ok) continue;
      expect(validateHostEdit(p, edit.value as never).ok).toBe(false);
    }
    const r = reviewEdit(p, healthyObserved(), { ...base, host: "phone", set: { "key.warn_days": 21 } }, TODAY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("not a managed host");
  });

  test("protected and unlisted keys cannot be named", () => {
    for (const key of ["apply", "kind", "role", "prefs.exit_node", "prefs.advertise_routes", "key.expiry", "checks", "__proto__"]) {
      const edit = parseEdit({ ...base, set: { [key]: "x" } });
      expect(edit.ok).toBe(false);
    }
    expect(parseEdit({ ...base, set: { "key.warn_days": 21 }, extra: 1 }).ok).toBe(false);
  });

  test("lockout-prone settings need the acknowledgement and show a warning", () => {
    const without = reviewEdit(p, healthyObserved(), { ...base, set: { "prefs.ssh.mode": "tailscale" } }, TODAY);
    expect(without.ok).toBe(false);
    const withAck = reviewEdit(p, healthyObserved(), { ...base, set: { "prefs.ssh.mode": "tailscale" }, lockout_ack: true }, TODAY);
    expect(withAck.ok).toBe(true);
    if (!withAck.ok) return;
    expect(withAck.review.needsAck).toBe(true);
    expect(withAck.review.warnings.map((w) => w.code)).toContain("potential_lockout");
    expect(withAck.review.warnings.map((w) => w.code)).toContain("observe_only");
    expect(withAck.review.route).toBe("proposal");
  });

  test("the path a key takes is decided by the key set: name, tags, SSH mode and shields go to GitHub, DNS and key thresholds go straight to main", () => {
    const route = (set: Record<string, unknown>) => {
      const r = reviewEdit(p, healthyObserved(), { ...base, set, lockout_ack: true }, TODAY);
      if (!r.ok) throw new Error(r.errors.join(" "));
      return r.review.route;
    };
    expect(route({ name: "w1b" })).toBe("proposal");
    expect(route({ tags: ["tag:agent", "tag:capy"] })).toBe("proposal");
    expect(route({ "prefs.ssh.mode": "tailscale" })).toBe("proposal");
    expect(route({ "prefs.shields_up": true })).toBe("proposal");
    expect(route({ "prefs.accept_dns": false })).toBe("main");
    expect(route({ "key.warn_days": 21 })).toBe("main");
    expect(route({ "key.warn_days": 40, "key.critical_days": 10 })).toBe("main");
    expect(route({ "key.warn_days": 21, "prefs.shields_up": true })).toBe("proposal");
    expect(routeOf({ kind: "access", reason: "x", ops: [{ op: "revoke", rule: "ci-deploy-production" }] })).toBe("proposal");
    expect([...ROUTED_KEYS, ...DIRECT_KEYS].sort()).toEqual([...HOST_KEYS].sort());
    expect(ROUTED_KEYS.filter((k) => (DIRECT_KEYS as readonly string[]).includes(k))).toEqual([]);
  });

  test("a proposal says why it needs GitHub; a direct change says it applies on the next deploy", () => {
    const text = (set: Record<string, unknown>) => {
      const r = reviewEdit(p, healthyObserved(), { ...base, set, lockout_ack: true }, TODAY);
      if (!r.ok) throw new Error("review");
      return r.review.warnings.map((w) => `${w.code}:${w.text}`).join("\n");
    };
    expect(text({ name: "w1b" })).toContain("needs_approval:name can change who reaches w1");
    expect(text({ "key.warn_days": 21 })).not.toContain("needs_approval");
  });

  test("tags must come from the catalog and keep the host's role", () => {
    const bad = (tags: string[]) => reviewEdit(p, healthyObserved(), { ...base, set: { tags } }, TODAY);
    expect(bad(["tag:made-up"]).ok).toBe(false);
    expect(bad(["tag:candidate"]).ok).toBe(false);
    expect(bad(["tag:retired", "tag:agent"]).ok).toBe(false);
    expect(bad(["tag:ci"]).ok).toBe(false);
    expect(bad(["tag:agent", "tag:agent-capable"]).ok).toBe(false);
    expect(bad(["tag:agent-capable"]).ok).toBe(false);
    expect(bad(["tag:agent", "tag:external"]).ok).toBe(false);
    expect(bad(["tag:agent"]).ok).toBe(true);
  });

  test("a marker tag may sit beside the role tag on any managed host, never alone, and an external tag may not", () => {
    const on = (host: string, tags: string[]) => reviewEdit(p, healthyObserved(), { kind: "hosts", host, lockout_ack: false, set: { tags } }, TODAY);
    expect(on("s1", ["tag:production", "tag:agent-capable"]).ok).toBe(true);
    expect(on("s1", ["tag:agent-capable"]).ok).toBe(false);
    const external = on("s1", ["tag:production", "tag:external"]);
    expect(external.ok).toBe(false);
    if (!external.ok) expect(external.errors.join(" ")).toContain("do not manage");
  });

  test("a key the host does not set cannot be created from the panel", () => {
    const bare = realProjection();
    delete bare.hosts.hosts.w1!.prefs.shields_up;
    const r = reviewEdit(bare, healthyObserved(), { ...base, set: { "prefs.shields_up": true }, lockout_ack: true }, TODAY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("does not set");
  });

  test("warn must exceed critical and a name must be a MagicDNS label", () => {
    expect(reviewEdit(p, healthyObserved(), { ...base, set: { "key.warn_days": 5 } }, TODAY).ok).toBe(false);
    expect(reviewEdit(p, healthyObserved(), { ...base, set: { name: "Bad Name" }, lockout_ack: true }, TODAY).ok).toBe(false);
  });
});

describe("access edits", () => {
  const rev = (ops: unknown[]) => reviewEdit(p, healthyObserved(), { kind: "access", reason: "test", ops }, TODAY);
  const grant = { op: "add_grant", id: "admins-https-agent", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [8443] };

  test("adding a scoped grant passes the policy tests and states the new privilege", () => {
    const r = rev([grant]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.review.blocked).toEqual([]);
    expect(r.review.route).toBe("proposal");
    expect(r.review.effects[0]!.status).toBe("new");
    expect(r.review.tests.findings).toEqual([]);
  });

  test("the edit adds exactly one accept test for the grant, as the policy gate requires", () => {
    const edit = parseEdit({ kind: "access", reason: "t", ops: [grant] });
    if (!edit.ok || edit.value.kind !== "access") throw new Error("parse");
    const next = applyAccessEdit(p, edit.value);
    expect(next.access.tests!.accept!.length).toBe(p.access.tests!.accept!.length + 1);
    expect(next.access.grants!.at(-1)!.id).toBe("admins-https-agent");
    expect(p.access.grants!.length).toBe(next.access.grants!.length - 1);
  });

  test("a check rule gets a check test and a duplicate test is not added twice", () => {
    const check = { op: "add_ssh_rule", id: "operators-check-agent", src: ["group:operators"], dst: ["tag:agent"], users: ["ubuntu"], action: "check", check_period: "12h" };
    const edit = parseEdit({ kind: "access", reason: "t", ops: [check] });
    if (!edit.ok || edit.value.kind !== "access") throw new Error("parse");
    const next = applyAccessEdit(p, edit.value);
    expect(next.access.tests!.ssh_accept!.at(-1)).toEqual({ src: "group:operators", dst: "tag:agent", user: "ubuntu", action: "check" });
    expect(evaluate(next.access, [1, 2], TODAY).findings).toEqual([]);
    const again = parseEdit({ kind: "access", reason: "t", ops: [{ op: "add_grant", id: "ops-ssh-agent-again", src: ["group:operators"], dst: ["tag:agent"], proto: "tcp", ports: [22] }] });
    if (!again.ok || again.value.kind !== "access") throw new Error("parse");
    expect(applyAccessEdit(p, again.value).access.tests!.accept!.length).toBe(p.access.tests!.accept!.length);
  });

  test("wildcards, legacy tags, undeclared selectors and root logins are rejected", () => {
    expect(rev([{ ...grant, src: ["*"] }]).ok).toBe(false);
    expect(rev([{ ...grant, src: ["autogroup:member"] }]).ok).toBe(false);
    expect(rev([{ ...grant, dst: ["tag:server"] }]).ok).toBe(false);
    expect(rev([{ ...grant, dst: ["tag:nothing"] }]).ok).toBe(false);
    const ssh = { op: "add_ssh_rule", id: "ci-ssh-production", src: ["tag:ci"], dst: ["tag:production"], users: ["root"], action: "accept" };
    expect(rev([ssh]).ok).toBe(false);
    expect(rev([{ ...ssh, users: ["autogroup:nonroot"] }]).ok).toBe(false);
    expect(rev([{ ...ssh, users: ["ubuntu"] }]).ok).toBe(true);
    expect(rev([{ ...ssh, users: ["newuser"] }]).ok).toBe(false);
  });

  test("an existing id, an oversized batch and unknown fields are rejected", () => {
    expect(rev([{ ...grant, id: "operators-ssh-agent" }]).ok).toBe(false);
    expect(rev(Array.from({ length: 7 }, (_, i) => ({ ...grant, id: `g-${i}` }))).ok).toBe(false);
    expect(rev([{ ...grant, extra: true }]).ok).toBe(false);
    expect(rev([{ ...grant, ports: [] }]).ok).toBe(false);
  });

  test("revoking the only route for operators is blocked as a lockout", () => {
    const r = rev([{ op: "revoke", rule: "operators-ssh-agent" }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.review.blocked.length).toBeGreaterThan(0);
    expect(r.review.warnings.some((w) => w.code === "lockout")).toBe(true);
    expect(r.review.warnings.some((w) => w.code.startsWith("policy_"))).toBe(true);
  });

  test("a legacy rule cannot be revoked from the panel", () => {
    expect(rev([{ op: "revoke", rule: "legacy-allow-all" }]).ok).toBe(false);
  });

  test("revoking the grant alone leaves an SSH rule with no network path, which the tests refuse", () => {
    const r = rev([{ op: "revoke", rule: "capy-to-production-ssh" }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.review.blocked.join(" ")).toContain("ssh_accept");
  });

  test("revoking the Capy grant and its SSH rule removes their exceptions and passes the tests", () => {
    const r = rev([{ op: "revoke", rule: "capy-to-production-ssh" }, { op: "revoke", rule: "capy-ssh-production-user" }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.review.blocked).toEqual([]);
    expect(r.review.effects.some((e) => e.status === "lost" || e.status === "still_allowed")).toBe(true);
  });

  test("an exception lasts at most 90 days and must lie in the future", () => {
    const edit = (expires: string) => parseEdit({ kind: "access", reason: "t", ops: [{ op: "add_exception", id: "e1", rule: "capy-to-production-ssh", reason: "r", expires }] });
    const v = (expires: string) => {
      const e = edit(expires);
      if (!e.ok || e.value.kind !== "access") throw new Error("parse");
      return validateAccessEdit(p, e.value, { today: TODAY });
    };
    expect(v("2026-12-19").ok).toBe(false);
    expect(v("2027-06-30").ok).toBe(false);
    expect(v("2027-01-31").ok).toBe(true);
  });
});

describe("reviewed revert", () => {
  const rev = (ops: unknown[]) => {
    const r = reviewEdit(p, healthyObserved(), { kind: "access", reason: "t", ops }, TODAY);
    if (!r.ok) throw new Error(r.errors.join(" "));
    return r.review;
  };

  test("a scoped grant is reverted by revoking it; a grant for operators or admins is not offered a panel revert", () => {
    const ci = rev([{ op: "add_grant", id: "ci-8443", src: ["tag:ci"], dst: ["tag:production"], proto: "tcp", ports: [8443] }]);
    expect(ci.blocked).toEqual([]);
    expect(ci.revert).toMatchObject({ kind: "access", ops: [{ op: "revoke", rule: "ci-8443" }] });
    const admins = rev([{ op: "add_grant", id: "admins-443", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [443] }]);
    expect(admins.revert).toBeNull();
  });

  test("revoking a grant is reverted by adding it back, and one licensed by an exception has no panel revert", () => {
    const ci = rev([{ op: "revoke", rule: "ci-deploy-production" }]);
    expect(ci.revert).toMatchObject({ ops: [{ op: "add_grant", id: "ci-deploy-production", src: ["tag:ci"], dst: ["tag:production"], proto: "tcp", ports: [22] }] });
    expect(rev([{ op: "revoke", rule: "capy-to-production-ssh" }, { op: "revoke", rule: "capy-ssh-production-user" }]).revert).toBeNull();
  });
});

describe("review binding", () => {
  const edit = { kind: "hosts", host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false };
  const make = (proj = p, obs = healthyObserved()) => {
    const r = reviewEdit(proj, obs, edit, TODAY);
    if (!r.ok) throw new Error("review");
    return r.review;
  };

  test("a fresh token matches the same review", () => {
    const token = tokenFor(SECRET, "operator-a", make(), 1000, 60_000);
    expect(checkBinding(SECRET, token, "operator-a", make(), 2000).ok).toBe(true);
  });

  test("a new revision, a changed device identity, another actor, a tampered token or an old one is stale", () => {
    const token = tokenFor(SECRET, "operator-a", make(), 1000, 60_000);
    const moved = make(realProjection("b".repeat(40)));
    const a = checkBinding(SECRET, token, "operator-a", moved, 2000);
    expect(!a.ok && a.reason).toBe("revision");
    const swapped = healthyObserved();
    swapped.hosts.w1!.fp = "deadbeef";
    const b = checkBinding(SECRET, token, "operator-a", make(p, swapped), 2000);
    expect(!b.ok && b.reason).toBe("identity");
    const c = checkBinding(SECRET, token, "operator-b", make(), 2000);
    expect(!c.ok && c.reason).toBe("actor");
    expect(checkBinding(SECRET, `${token}x`, "operator-a", make(), 2000).ok).toBe(false);
    expect(checkBinding(SECRET, token, "operator-a", make(), 70_000).ok).toBe(false);
    const other = reviewEdit(p, healthyObserved(), { ...edit, set: { "key.warn_days": 22 } }, TODAY);
    if (!other.ok) throw new Error("review");
    const d = checkBinding(SECRET, token, "operator-a", other.review, 2000);
    expect(!d.ok && d.reason).toBe("edit");
    expect(REVISION).toHaveLength(40);
  });
});
