import { describe, expect, test } from "bun:test";
import type { ChangeRow } from "../src/actions/tailnet";
import { checkState, freshness, parseObserved } from "../src/tailnet/observed";
import { assessHost, attentionList, policyState } from "../src/tailnet/status";
import { buildChanges, buildReview, buildSettings, buildWorkflow } from "../src/views/tailnet-flow-model";
import { buildAccess, buildDevices, hostStrip, type TailnetCtx } from "../src/views/tailnet-model";
import { reviewEdit } from "../src/tailnet/review";
import { NOW, REVISION, TODAY, checkSamples, hostSamples, observed, realProjection, sample, healthyObserved } from "./tailnet-helpers";

const p = { ...realProjection(), access_sha256: "ab".repeat(32) };
const ready = { ok: true as const, projection: p, readAt: NOW * 1000 };

function ctx(over: Partial<TailnetCtx> = {}): TailnetCtx {
  return {
    now: NOW * 1000,
    csrf: "csrf",
    up: { running: 1, total: 2 },
    desired: ready,
    observed: healthyObserved(),
    observedStatus: { key: "tailnet", label: "Tailnet observations", state: "fresh", ageMs: 5000, error: null },
    changes: [],
    writes: true,
    canSubmit: true,
    blockedReason: null,
    label: null,
    fresh: true,
    signedInMinutes: 3,
    reauthHref: "/auth/github?next=%2Ftailnet%2Fchanges",
    reviewMinutes: 15,
    proposals: true,
    ...over,
  };
}

describe("observation parsing", () => {
  test("reads every documented series and ignores hosts and labels that are not safe", () => {
    const o = parseObserved([
      ...hostSamples("s1", { fp: "11aa22bb", keyDays: 9, settings: { ssh_mode: { ok: false, desired: "tailscale", observed: "openssh" } } }),
      ...hostSamples("../etc", {}),
      sample("tailnet_observed_state", { host: "w1", state: "bogus" }, 1),
      sample("tailnet_identity_info", { host: "w1", node_id_fp: "not-hex!", pinned: "1" }, 1),
      sample("tailnet_policy_applied_info", { host: "s1", revision: "89c122b", access_sha256: "cd".repeat(32) }, 1),
      sample("tailnet_policy_applied_timestamp_seconds", { host: "s1" }, NOW - 100),
      sample("tailnet_policy_applied_info", { host: "s1", revision: "zzz", access_sha256: "short" }, 1),
    ]);
    expect(Object.keys(o.hosts).sort()).toEqual(["s1", "w1"]);
    expect(o.hosts.s1).toMatchObject({ state: "healthy", fp: "11aa22bb", pinned: true, identityOk: true, keyExpirySeconds: 9 * 86400, warnSeconds: 30 * 86400, criticalSeconds: 7 * 86400, peersOnline: 3 });
    expect(o.hosts.s1!.settings.ssh_mode).toEqual({ ok: false, desired: "tailscale", observed: "openssh" });
    expect(o.hosts.w1!.state).toBeNull();
    expect(o.hosts.w1!.fp).toBeNull();
    expect(o.applied).toEqual({ revision: "89c122b", appliedAt: NOW - 100, accessSha: "cd".repeat(32) });
  });

  test("a host with no key expiry series has no expiry and an unreadable setting stays unknown", () => {
    const o = observed(hostSamples("w1", { keyDays: null, settings: { tags: { desired: "tag:agent", observed: "tag:agent" } } }));
    expect(o.hosts.w1!.keyExpirySeconds).toBeNull();
    expect(o.hosts.w1!.settings.tags!.ok).toBeNull();
  });
});

describe("freshness and check states follow the contract", () => {
  test("900 s is the stale line and no series means not reporting", () => {
    const o = observed(hostSamples("s1", { at: NOW - 900 }), hostSamples("w1", { at: NOW - 901 }));
    expect(freshness(o.hosts.s1, NOW)).toBe("fresh");
    expect(freshness(o.hosts.w1, NOW)).toBe("stale");
    expect(freshness(undefined, NOW)).toBe("not_reporting");
  });

  test("verified, failed, stale, not run and untested are five different things", () => {
    const run = (o: Parameters<typeof checkSamples>[4]) => parseObserved(checkSamples("s1", "c1", "w1", "identity", o)).checks[0];
    expect(checkState(run({ ok: true, run: NOW - 10 }), NOW)).toBe("verified");
    expect(checkState(run({ ok: false, reason: "timeout", run: NOW - 10 }), NOW)).toBe("failed");
    expect(checkState(run({ ok: true, run: NOW - 5000, maxAge: 900 }), NOW)).toBe("stale");
    expect(checkState(run({ ok: false, reason: "timeout", run: NOW - 5000, maxAge: 900 }), NOW)).toBe("stale");
    expect(checkState(run({ ok: false, reason: "skipped", run: NOW - 10 }), NOW)).toBe("not_run");
    expect(checkState(undefined, NOW)).toBe("untested");
  });
});

describe("host status never claims health it cannot establish", () => {
  const h = p.hosts.hosts.s1!;
  const a = (o: ReturnType<typeof observed> | null) => assessHost("s1", h, o, o?.checks ?? [], NOW);

  test("healthy only with a fresh healthy observation", () => {
    expect(a(observed(hostSamples("s1"))).status).toEqual({ tone: "ok", label: "Healthy" });
    expect(a(null).status.tone).toBe("unknown");
    expect(a(observed(hostSamples("w1"))).status).toEqual({ tone: "unknown", label: "Not reporting" });
    const stale = a(observed(hostSamples("s1", { at: NOW - 2000 })));
    expect(stale.status.tone).toBe("stale");
    expect(stale.presence).toBe("unknown");
    expect(stale.nextAction).toBe("check_host_reporting");
  });

  test("offline, name conflict and identity mismatch are told apart", () => {
    expect(a(observed(hostSamples("s1", { state: "transient_outage", action: "wait_retry" }))).presence).toBe("offline");
    expect(a(observed(hostSamples("s1", { state: "name_conflict", action: "resolve_name_conflict" }))).status.label).toBe("Name conflict");
    expect(a(observed(hostSamples("s1", { state: "identity_mismatch", action: "investigate_identity" }))).status).toEqual({ tone: "bad", label: "Identity mismatch" });
  });

  test("drift lists the settings, and an expiring key warns before it turns critical", () => {
    const drift = a(observed(hostSamples("s1", { state: "drift", action: "fix_drift", settings: { ssh_mode: { ok: false, desired: "tailscale", observed: "openssh" } } })));
    expect(drift.status.label).toContain("Drift");
    expect(drift.mismatches).toEqual([{ setting: "ssh_mode", desired: "tailscale", observed: "openssh" }]);
    expect(a(observed(hostSamples("s1", { keyDays: 20 }))).status.tone).toBe("warn");
    expect(a(observed(hostSamples("s1", { keyDays: 3 }))).status.tone).toBe("bad");
    expect(a(observed(hostSamples("s1", { keyDays: null }))).key.text).toBe("No expiry");
  });
});

describe("the attention list", () => {
  const mixed = observed(
    hostSamples("s1", { state: "name_conflict", action: "resolve_name_conflict", fp: "77aa88bb" }),
    hostSamples("w1", { state: "drift", action: "fix_drift", settings: { ssh_mode: { ok: false, desired: "openssh", observed: "tailscale" } } }),
    checkSamples("s1", "s1-sees-w1", "w1", "reachability", { ok: false, reason: "unreachable", run: NOW - 60 }),
    checkSamples("s1", "old-check", "w1", "identity", { ok: true, run: NOW - 9000 }),
    hostSamples("stranger", {}),
  );
  const items = attentionList(p, mixed, NOW, { observedError: null });

  test("blocking items come first and every item says what to do next", () => {
    expect(items.map((i) => i.severity)).toEqual([...items.map((i) => i.severity)].sort((x, y) => ({ bad: 0, warn: 1, info: 2 })[x] - ({ bad: 0, warn: 1, info: 2 })[y]));
    const titles = items.map((i) => i.title).join(" | ");
    expect(titles).toContain("s1: name conflict");
    expect(titles).toContain("w1: tailscale ssh differs");
    expect(titles).toContain("Check failed: s1-sees-w1");
    expect(titles).toContain("1 stale check");
    expect(titles).toContain("unexpected host");
    expect(items.find((i) => i.id === "s1:name_conflict")!.action!.href).toBe("/tailnet/workflow?host=s1");
    expect(items.find((i) => i.id === "w1:drift")!.action!.href).toBe("/tailnet/hosts/w1/settings");
    expect(items.find((i) => i.id === "check:s1-sees-w1")!.why).toContain("unreachable");
  });

  test("an outage yields one unavailable item and no verdicts", () => {
    const out = attentionList(p, null, NOW, { observedError: "HTTP 503" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "observer", severity: "bad", evidence: "HTTP 503" });
  });

  test("stage-2 blockers and the apply record are info, never alarms", () => {
    const quiet = attentionList(p, healthyObserved(), NOW, { observedError: null });
    expect(quiet.filter((i) => i.severity !== "info")).toEqual([]);
    expect(quiet.map((i) => i.id)).not.toContain("stage2");
    expect(quiet.map((i) => i.id)).toContain("applied:none");
    const legacy = structuredClone(p);
    legacy.hosts.hosts.s1!.tags = ["tag:server"];
    const blocked = attentionList(legacy, healthyObserved(), NOW, { observedError: null });
    expect(blocked.filter((i) => i.severity !== "info")).toEqual([]);
    expect(blocked.map((i) => i.id)).toContain("stage2");
  });
});

describe("applied, merged and not recorded are decided by the access hash", () => {
  test("equal hash is applied, a different one is merged-not-applied, none is no record", () => {
    expect(policyState(p, { revision: "89c122b", appliedAt: 1, accessSha: "ab".repeat(32) })).toBe("applied");
    expect(policyState(p, { revision: REVISION.slice(0, 7), appliedAt: 1, accessSha: "cd".repeat(32) })).toBe("merged_not_applied");
    expect(policyState(p, null)).toBe("no_record");
    expect(policyState({ ...p, access_sha256: undefined }, { revision: "89c122b", appliedAt: 1, accessSha: "ab".repeat(32) })).toBe("unknown");
  });

  test("a commit that does not touch access.yml does not flip the state", () => {
    const moved = { ...p, source_revision: "b".repeat(40) };
    expect(policyState(moved, { revision: "89c122b", appliedAt: 1, accessSha: "ab".repeat(32) })).toBe("applied");
  });
});

describe("Devices", () => {
  test("a healthy tailnet is one calm line plus one line per host", () => {
    const vm = buildDevices(ctx(), {});
    expect(vm.summary.badge.tone).toBe("ok");
    expect(vm.summary.text).toBe("Everything is in order");
    expect(vm.hosts.map((h) => h.id)).toEqual(["s1", "w1"]);
    expect(vm.hosts.every((h) => h.status.label === "Healthy")).toBe(true);
    expect(vm.frame.env).toBeNull();
    expect(vm.sources.map((s) => s.label)).toEqual(["Desired", "Observed", "Peer checks"]);
  });

  test("writes off shows the chip; unknown data is never summarized as OK", () => {
    expect(buildDevices(ctx({ writes: false }), {}).frame.env).toMatchObject({ tone: "warn", label: "Writes off" });
    const down = buildDevices(ctx({ observed: null, observedStatus: { key: "tailnet", label: "x", state: "error", ageMs: null, error: "HTTP 503" } }), {});
    expect(down.summary.badge.tone).toBe("unknown");
    expect(down.summary.text).not.toContain("in order");
    expect(down.frame.banner).toMatchObject({ tone: "warn" });
    expect(down.hosts.every((h) => h.status.tone === "unknown")).toBe(true);
  });

  test("desired state that cannot be read is a banner, not a crash", () => {
    const vm = buildDevices(ctx({ desired: { ok: false, reason: "The desired-state projection is not on this host yet." } }), {});
    expect(vm.hosts).toEqual([]);
    expect(vm.frame.banner).toMatchObject({ tone: "bad", title: "Desired state is unavailable" });
  });

  test("an unowned or unreadable setting is shown as such, and no address, key or tailnet name appears", () => {
    const vm = buildDevices(ctx({ observed: observed(hostSamples("s1", { settings: { ssh_mode: { desired: "unowned", observed: "tailscale" } } }), hostSamples("w1")) }), { open: "s1" });
    const s1 = vm.hosts[0]!;
    expect(s1.open).toBe(true);
    expect(s1.settings.find((r) => r.label === "Tailscale SSH")!.state).toBe("unowned");
    const text = JSON.stringify(vm);
    expect(text).not.toMatch(/100\.\d+\.\d+\.\d+|\.ts\.net|tskey|authkey/i);
  });

  test("at most three actions are shown until asked", () => {
    const o = observed(...["s1", "w1"].map((h) => hostSamples(h, { state: "drift", action: "fix_drift", keyDays: 3, settings: { ssh_mode: { ok: false, desired: "a", observed: "b" } } })));
    const few = buildDevices(ctx({ observed: o }), {});
    expect(few.attention).toHaveLength(3);
    expect(few.attentionMore).toBeGreaterThan(0);
    expect(buildDevices(ctx({ observed: o }), { all: true }).attentionMore).toBe(0);
  });
});

describe("the strip on the Hosts page", () => {
  test("only a managed host gets one, and it never calls an unknown or stale host healthy", () => {
    expect(hostStrip(p, healthyObserved(), "w1", NOW)).toMatchObject({ badge: { tone: "ok", label: "Healthy" }, href: "/tailnet?open=w1" });
    expect(hostStrip(p, healthyObserved(), "jenkins", NOW)).toBeNull();
    expect(hostStrip(null, healthyObserved(), "w1", NOW)).toBeNull();
    expect(hostStrip(p, null, "w1", NOW)!.badge.tone).toBe("unknown");
    const stale = hostStrip(p, observed(hostSamples("w1", { at: NOW - 2000 })), "w1", NOW)!;
    expect(stale.badge.tone).toBe("stale");
    expect(stale.detail).toContain("older than 15 minutes");
    const drift = hostStrip(p, observed(hostSamples("w1", { state: "drift", action: "fix_drift", settings: { ssh_mode: { ok: false, desired: "openssh", observed: "tailscale" } } })), "w1", NOW)!;
    expect(drift.badge.tone).toBe("warn");
    expect(drift.detail).toContain("Tailscale SSH: repository openssh, observed tailscale");
  });
});

describe("Access", () => {
  const ask = (q: Record<string, string>, c = ctx()) => buildAccess(c, q);

  test("operators reach the agent host over SSH as ubuntu: allowed, not live-tested", () => {
    const vm = ask({ src: "group:operators", dst: "w1", service: "ssh", user: "ubuntu" });
    expect(vm.verdict.tone).toBe("warn");
    expect(vm.verdict.title).toBe("Allowed, not live-tested");
    expect(vm.verdict.rules.map((r) => r.id)).toEqual(["operators-ssh-agent", "operators-ssh-agent-user"]);
    expect(vm.verdict.uncertain.join(" ")).toContain("group");
    expect(vm.showUser).toBe(true);
  });

  test("root is blocked, a path nobody permits is blocked, and a legacy-only path says so", () => {
    expect(ask({ src: "group:operators", dst: "w1", service: "ssh", user: "root" }).verdict.title).toBe("Blocked");
    expect(ask({ src: "tag:ci", dst: "w1", service: "ssh", user: "ubuntu" }).verdict.title).toBe("Blocked");
    expect(ask({ src: "w1", dst: "s1", service: "ssh", user: "root" }).verdict.title).toBe("Blocked");
    const legacy = ask({ src: "w1", dst: "s1", service: "https" });
    expect(legacy.verdict.title).toBe("Allowed today only by a legacy rule");
    expect(legacy.verdict.rules.map((r) => r.id)).toContain("legacy-allow-all");
  });

  test("a live check turns the verdict confirmed, failed or stale", () => {
    const q = { src: "group:operators", dst: "w1", service: "ssh", user: "ubuntu" };
    const base = [hostSamples("s1"), hostSamples("w1")];
    const confirmed = ask(q, ctx({ observed: observed(...base, checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: true, run: NOW - 60, source: "operator", maxAge: 86400 })) }));
    expect(confirmed.verdict).toMatchObject({ tone: "ok", title: "Allowed and confirmed" });
    const failed = ask(q, ctx({ observed: observed(...base, checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: false, reason: "ssh_refused", run: NOW - 60, source: "operator", maxAge: 86400 })) }));
    expect(failed.verdict).toMatchObject({ tone: "bad", title: "Allowed, but the live check failed" });
    const stale = ask(q, ctx({ observed: observed(...base, checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: true, run: NOW - 200000, source: "operator", maxAge: 86400 })) }));
    expect(stale.verdict.tone).toBe("warn");
    expect(stale.verdict.title).toContain("stale");
  });

  test("unknown selectors fall back to defaults and cannot smuggle a name into the page", () => {
    const vm = ask({ src: "<script>", dst: "phone", service: "telnet", user: "root; rm" });
    expect(vm.query.src).toBe("group:operators");
    expect(vm.query.service).toBe("ssh");
    expect(vm.query.user).toBe("ubuntu");
    expect(vm.destinations.map((o) => o.value)).not.toContain("phone");
  });

  test("the rules list marks protected, legacy and exception-licensed rules and offers revoke only where allowed", () => {
    const vm = ask({ panel: "rules" });
    const byId = Object.fromEntries(vm.rules.rows.map((r) => [r.id, r]));
    expect(byId["operators-ssh-agent"]).toMatchObject({ protected: true, revokeReview: null });
    expect(byId["legacy-allow-all"]!.revokeReview).toBeNull();
    expect(byId["capy-to-production-ssh"]!.kind.label).toBe("Exception");
    expect(byId["ci-deploy-production"]!.revokeReview).toMatchObject({ action: "/tailnet/review", fields: { kind: "access", op: "revoke", rule: "ci-deploy-production" } });
    expect(byId["capy-to-production-ssh"]!.revokeReview!.fields.rule).toBe("capy-to-production-ssh,capy-ssh-production-user");
    expect(byId["capy-ssh-production-user"]!.revokeReview!.fields.rule).toBe("capy-ssh-production-user");
  });

  test("what can a source reach lists the allowed paths and the blocked destinations", () => {
    const vm = ask({ panel: "reach", from: "group:operators" });
    expect(vm.reach.rows.map((r) => `${r.destination}:${r.service}`)).toContain("w1:SSH as ubuntu");
    expect(vm.reach.blocked.length).toBeGreaterThan(0);
  });

  test("an open access proposal is noted on the page", () => {
    const row = { id: 4, kind: "access", stage: "proposed" } as ChangeRow;
    expect(ask({}, ctx({ changes: [row] })).pendingNote).toContain("#4");
  });
});

describe("Settings, Review, Changes and the workflow", () => {
  test("settings are the desired values; an unknown host has no page", () => {
    const vm = buildSettings(ctx(), "w1", null)!;
    expect(vm.form.values).toMatchObject({ sshMode: "openssh", acceptDns: true, shieldsUp: false, warnDays: 30, criticalDays: 7, tags: ["tag:agent", "tag:agent-capable"] });
    expect(vm.form.applyNote).toContain("observe mode");
    expect(vm.form.locked.map((l) => l.label)).toContain("Apply mode");
    expect(buildSettings(ctx(), "phone", null)).toBeNull();
    expect(buildSettings(ctx(), "__proto__", null)).toBeNull();
  });

  test("drift on a host is explained on its settings page", () => {
    const o = observed(hostSamples("s1"), hostSamples("w1", { state: "drift", action: "fix_drift", settings: { ssh_mode: { ok: false, desired: "openssh", observed: "tailscale" } } }));
    expect(buildSettings(ctx({ observed: o }), "w1", null)!.form.drift).toContain("tailscale");
  });

  const review = (edit: unknown) => {
    const r = reviewEdit(p, healthyObserved(), edit, TODAY);
    if (!r.ok) throw new Error(r.errors.join(" "));
    return r.review;
  };

  test("the review sheet reports why it cannot be submitted, in order of importance", () => {
    const r = review({ kind: "hosts", host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false });
    expect(buildReview(ctx(), r, { token: "t", revertOf: null }).canSubmit).toBe(true);
    expect(buildReview(ctx({ writes: false, canSubmit: false, blockedReason: "Production writes are off." }), r, { token: "t", revertOf: null }).disabledReason).toBe("Production writes are off.");
    expect(buildReview(ctx({ fresh: false }), r, { token: "t", revertOf: null }).disabledReason).toContain("Sign in again");
    expect(buildReview(ctx({ observedStatus: { key: "tailnet", label: "x", state: "stale", ageMs: 600000, error: "x" } }), r, { token: "t", revertOf: null }).disabledReason).toContain("fresh tailnet observations");
    const blocked = review({ kind: "access", reason: "tidy", ops: [{ op: "revoke", rule: "operators-ssh-agent" }] });
    const vm = buildReview(ctx(), blocked, { token: "t", revertOf: null });
    expect(vm.canSubmit).toBe(false);
    expect(vm.blocked.join(" ")).toContain("Lockout blocked");
    expect(vm.route).toBe("proposal");
    expect(vm.approval.text).toContain("GitHub");
  });

  test("the review carries the exact edit and the pinned identities", () => {
    const vm = buildReview(ctx(), review({ kind: "hosts", host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false }), { token: "tok", revertOf: 7 });
    expect(vm.form).toMatchObject({ action: "/tailnet/submit", token: "tok", revertOf: 7 });
    expect(JSON.parse(vm.form.edit)).toMatchObject({ kind: "hosts", host: "w1" });
    expect(vm.pinned).toMatchObject({ revision: REVISION.slice(0, 7), hosts: [{ host: "w1", fp: "33cc44dd" }] });
    expect(vm.title).toBe("Revert change #7");
  });

  const row = (over: Partial<ChangeRow>): ChangeRow => ({
    id: 1, created_at: NOW * 1000 - 60000, updated_at: NOW * 1000, actor: "operator-a", kind: "hosts", route: "main", token: "abcdef1234", headline: "Warn 21 days before w1's key expires", revision: REVISION, hosts: "w1", edit: "{}", diff: "[]", revert: null, reverts: null, observe: 1, stage: "queued", queue_id: 1, build: null, ref: null, branch: null, deploy_build: null, done_at: null, merged_at: null, applied_at: null, applied_revision: null, verified_at: null, verification: null, message: null, ...over,
  });

  test("queued, applied, verified and failed are separate pills", () => {
    const states = (stage: ChangeRow["stage"], extra: Partial<ChangeRow> = {}) => buildChanges(ctx({ changes: [row({ stage, ...extra })] })).latest!;
    expect(states("editing").pills).toMatchObject({ queued: { label: "Queued", tone: "info" }, applied: { tone: "untested" }, failed: { tone: "off" } });
    expect(states("applied", { verification: "failed", message: "Check x failed: timeout." }).pills.verified).toMatchObject({ tone: "warn", label: "Not verified" });
    expect(states("verified").pills).toMatchObject({ applied: { tone: "ok" }, verified: { tone: "ok" } });
    expect(states("failed", { message: "stale: changed on main" }).pills.failed.tone).toBe("bad");
    expect(states("failed", { message: "stale: changed on main" }).banners[0]!.text).toContain("stale");
  });

  test("a proposal waiting for GitHub and a merge waiting for the controller say what they wait for", () => {
    const p1 = buildChanges(ctx({ changes: [row({ kind: "access", stage: "proposed", branch: "panel/tailnet-abcdef12", ref: "1".repeat(40), hosts: "" })] })).latest!;
    expect(p1.waiting!.title).toContain("GitHub");
    expect(p1.facts.map((f) => f.k)).toContain("Proposal");
    const p2 = buildChanges(ctx({ changes: [row({ kind: "access", stage: "merged", hosts: "" })] })).latest!;
    expect(p2.waiting!.title).toContain("controller");
  });

  test("history, known-good revision, recovery and merged-not-applied", () => {
    const vm = buildChanges(ctx({ changes: [row({ id: 3, stage: "queued" }), row({ id: 2, stage: "verified", revision: "c".repeat(40) }), row({ id: 1, stage: "failed", message: "x" })], observed: { ...healthyObserved(), applied: { revision: "89c122b", appliedAt: NOW, accessSha: "cd".repeat(32) } } }));
    expect(vm.latest!.id).toBe(3);
    expect(vm.history.map((h) => h.id)).toEqual([2, 1]);
    expect(vm.knownGood).toBe("ccccccc");
    expect(vm.mergedNotApplied).toContain("waiting for the controller");
    expect(vm.recovery.length).toBeGreaterThan(2);
    expect(buildChanges(ctx()).idle).toBe(true);
  });

  test("a revert is only offered for an applied or verified change that has one", () => {
    const r = JSON.stringify({ kind: "hosts", host: "w1", set: { "key.warn_days": 30 }, lockout_ack: false });
    const v = (stage: ChangeRow["stage"], revert: string | null) => buildChanges(ctx({ changes: [row({ stage, revert })] })).latest!.canRevert;
    expect(v("applied", r)).toBe(true);
    expect(v("verified", r)).toBe(true);
    expect(v("queued", r)).toBe(false);
    expect(v("applied", null)).toBe(false);
  });

  test("the workflow shows state and the next safe step, never a command", () => {
    const o = observed(hostSamples("s1", { state: "name_conflict", action: "resolve_name_conflict", fp: "77aa88bb" }), hostSamples("w1"));
    const vm = buildWorkflow(ctx({ observed: o }), {})!;
    expect(vm.host).toBe("s1");
    expect(vm.mode.id).toBe("replace");
    expect(vm.steps.find((s) => s.state === "current")!.label).toBe("Pick the candidate");
    expect(vm.current.rows.map((r) => r.k)).toEqual(vm.candidate.rows.map((r) => r.k));
    expect(vm.candidate.rows.find((r) => r.k === "Fingerprint")!.v).toBe("77aa88bb");
    expect(vm.preflight.find((x) => x.label === "The name is free")!.tone).toBe("bad");
    const text = JSON.stringify(vm);
    expect(text).not.toMatch(new RegExp(["replace", "\\.py|mint", "_key|tailscale up|ansible-playbook|infra/tailnet/", "enroll"].join("")));
    expect(vm.neverAuto).toContain("never triggers a replacement");
    expect(buildWorkflow(ctx(), { host: "w1" })!.mode.id).toBe("none");
    expect(buildWorkflow(ctx(), { host: "phone" })!.host).toBe("s1");
  });
});
