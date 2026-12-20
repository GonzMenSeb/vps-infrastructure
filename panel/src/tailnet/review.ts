import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { applyAccessEdit, applyHostEdit, affectedHosts, canonical, parseEdit, PROTECTED_SOURCES, routeOf, validateAccessEdit, validateHostEdit, LOCKOUT_KEYS, ROUTED_KEYS, type AccessEdit, type Edit, type HostEdit, type HostKey } from "./edit";
import { evaluate, explain, hostTags } from "./evaluate";
import type { TailnetObserved } from "./observed";
import type { Finding, Projection, Stage } from "./types";

export type Severity = "block" | "ack" | "info";

export interface Warning {
  code: string;
  severity: Severity;
  text: string;
}

export interface Effect {
  status: "new" | "lost" | "still_allowed" | "already_allowed" | "changed";
  text: string;
  via?: string[];
}

export interface DiffLine {
  path: string;
  before: string;
  after: string;
}

export interface Review {
  edit: Edit;
  editHash: string;
  kind: Edit["kind"];
  route: "main" | "proposal";
  revision: string;
  bind: Record<string, string | null>;
  headline: string;
  summary: string[];
  diff: DiffLine[];
  effects: Effect[];
  warnings: Warning[];
  needsAck: boolean;
  blocked: string[];
  tests: { before: number; after: number; findings: Finding[]; newFindings: Finding[] };
  revert: Edit | null;
}

export type Reviewed = { ok: true; review: Review } | { ok: false; errors: string[] };

const SETTING_COPY: Record<HostKey, (host: string, before: unknown, after: unknown) => { headline: string; effect: string }> = {
  name: (h, b, a) => ({ headline: `Rename ${h} from ${b} to ${a}`, effect: `The MagicDNS name changes, so anything that reaches ${h} by its old name stops resolving. Hosts and scripts that use ${b} must be updated first.` }),
  tags: (h, b, a) => ({ headline: `Change ${h} tags to ${(a as string[]).join(", ")}`, effect: `This changes which tags ${h} should carry (now ${(b as string[]).join(", ")}). Tags are applied from the controller, never by a routine deploy, so the device keeps its current tags until it is promoted and the page shows drift until then.` }),
  "prefs.ssh.mode": (h, _b, a) => ({
    headline: `Switch SSH on ${h} to ${a === "tailscale" ? "Tailscale SSH" : "OpenSSH"}`,
    effect: a === "tailscale" ? `Tailscale SSH takes over logins to ${h} on the tailnet address. Open sessions end when the daemon restarts.` : `Tailscale SSH is switched off on ${h}; logins use OpenSSH over the tailnet address. Open Tailscale SSH sessions end when the daemon restarts.`,
  }),
  "prefs.accept_dns": (h, _b, a) => ({ headline: `${a ? "Accept" : "Stop accepting"} tailnet DNS on ${h}`, effect: a ? `${h} resolves tailnet names through MagicDNS.` : `${h} stops using MagicDNS, so tailnet names no longer resolve on it.` }),
  "prefs.shields_up": (h, _b, a) => ({ headline: `Turn shields ${a ? "up" : "down"} on ${h}`, effect: a ? `${h} refuses every incoming tailnet connection, including SSH from an operator.` : `${h} accepts incoming tailnet connections that the policy allows.` }),
  "key.warn_days": (h, b, a) => ({ headline: `Warn ${a} days before ${h}'s key expires`, effect: `The key-expiry warning for ${h} moves from ${b} to ${a} days. No device setting changes.` }),
  "key.critical_days": (h, b, a) => ({ headline: `Mark ${h}'s key critical ${a} days before expiry`, effect: `The critical threshold for ${h} moves from ${b} to ${a} days. No device setting changes.` }),
};

const show = (v: unknown) => (Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? String(v) : String(v ?? ""));

const label = (p: Projection, sel: string) => {
  const hosts = Object.entries(p.hosts.hosts)
    .filter(([, h]) => h.tags.includes(sel))
    .map(([k]) => k);
  return hosts.length ? `${sel} (${hosts.join(", ")})` : sel;
};

const fingerprint = (o: TailnetObserved | null, host: string): string | null => o?.hosts[host]?.fp ?? null;

export const editHash = (e: Edit) => createHash("sha256").update(canonical(e)).digest("hex");

function lockoutLines(before: Projection, after: Projection): string[] {
  const out: string[] = [];
  const tagsBefore = hostTags(before.hosts);
  const tagsAfter = hostTags(after.hosts);
  for (const host of Object.keys(tagsAfter)) {
    for (const src of PROTECTED_SOURCES) {
      for (const stage of [1, 2] as Stage[]) {
        const was = explain(before.access, stage, src, host, "tcp", 22, null, tagsBefore).allowed;
        const now = explain(after.access, stage, src, host, "tcp", 22, null, tagsAfter).allowed;
        if (was && !now) {
          out.push(`${src} would lose SSH (tcp/22) to ${host}${stage === 2 ? " once the legacy allow-all is retired" : ""}.`);
          break;
        }
      }
    }
  }
  return out;
}

function accessEffects(before: Projection, after: Projection, edit: AccessEdit): Effect[] {
  const out: Effect[] = [];
  const tagsBefore = hostTags(before.hosts);
  const tagsAfter = hostTags(after.hosts);
  const byId = new Map([...(before.access.grants ?? []), ...(before.access.ssh_rules ?? [])].map((r) => [r.id, r]));
  for (const op of edit.ops) {
    if (op.op === "add_grant") {
      for (const s of op.src) for (const d of op.dst) for (const port of op.ports) {
        const was = explain(before.access, 2, s, d, op.proto, port, null, tagsBefore);
        out.push(was.allowed ? { status: "already_allowed", text: `${label(after, s)} can already reach ${label(after, d)} on ${op.proto}/${port}.`, via: was.network } : { status: "new", text: `${label(after, s)} gains ${op.proto}/${port} to ${label(after, d)}.` });
      }
    } else if (op.op === "add_ssh_rule") {
      for (const s of op.src) for (const d of op.dst) for (const u of op.users) out.push({ status: "new", text: `${label(after, s)} may log in to ${label(after, d)} as ${u} (${op.action === "check" ? `re-checked every ${op.check_period}` : "no re-check"}).` });
    } else if (op.op === "add_exception") {
      out.push({ status: "changed", text: `${op.rule} is licensed until ${op.expires}: ${op.reason}.` });
    } else {
      const r = byId.get(op.rule);
      if (!r) continue;
      if ("ports" in r) {
        for (const s of r.src) for (const d of r.dst) for (const port of r.ports.map(Number).filter((n) => Number.isInteger(n))) {
          const now2 = explain(after.access, 2, s, d, r.proto ?? "tcp", port, null, tagsAfter);
          const now1 = explain(after.access, 1, s, d, r.proto ?? "tcp", port, null, tagsAfter);
          if (now2.allowed) out.push({ status: "still_allowed", text: `${label(before, s)} can still reach ${label(before, d)} on ${r.proto ?? "tcp"}/${port}, through ${now2.network.join(", ")}.`, via: now2.network });
          else if (now1.allowed) out.push({ status: "lost", text: `${label(before, s)} loses ${r.proto ?? "tcp"}/${port} to ${label(before, d)} once the legacy allow-all is retired; ${now1.network.join(", ")} still permits it today.`, via: now1.network });
          else out.push({ status: "lost", text: `${label(before, s)} loses ${r.proto ?? "tcp"}/${port} to ${label(before, d)}.` });
        }
      } else {
        for (const s of r.src) for (const d of r.dst) for (const u of r.users) {
          const now2 = explain(after.access, 2, s, d, "tcp", 22, u, tagsAfter);
          out.push(now2.allowed ? { status: "still_allowed", text: `${label(before, s)} can still log in to ${label(before, d)} as ${u}, through ${now2.ssh.join(", ")}.`, via: now2.ssh } : { status: "lost", text: `${label(before, s)} loses SSH login to ${label(before, d)} as ${u}.` });
        }
      }
    }
  }
  return out;
}

function accessDiff(edit: AccessEdit, p: Projection): DiffLine[] {
  const out: DiffLine[] = [];
  const byId = new Map([...(p.access.grants ?? []), ...(p.access.ssh_rules ?? [])].map((r) => [r.id, r]));
  for (const op of edit.ops) {
    if (op.op === "add_grant") out.push({ path: `grants.${op.id}`, before: "", after: `${op.src.join(", ")} → ${op.dst.join(", ")} ${op.proto}/${op.ports.join(",")}` });
    else if (op.op === "add_ssh_rule") out.push({ path: `ssh_rules.${op.id}`, before: "", after: `${op.src.join(", ")} → ${op.dst.join(", ")} as ${op.users.join(", ")} (${op.action}${op.check_period ? ` ${op.check_period}` : ""})` });
    else if (op.op === "add_exception") out.push({ path: `exceptions.${op.id}`, before: "", after: `${op.rule} until ${op.expires}` });
    else {
      const r = byId.get(op.rule);
      const was = r ? ("ports" in r ? `${r.src.join(", ")} → ${r.dst.join(", ")} ${r.proto ?? "tcp"}/${r.ports.join(",")}` : `${r.src.join(", ")} → ${r.dst.join(", ")} as ${r.users.join(", ")}`) : op.rule;
      out.push({ path: `${r && "ports" in r ? "grants" : "ssh_rules"}.${op.rule}`, before: was, after: "" });
    }
  }
  return out;
}

export function inverseOf(p: Projection, edit: Edit): Edit | null {
  if (edit.kind === "hosts") {
    const h = Object.hasOwn(p.hosts.hosts, edit.host) ? p.hosts.hosts[edit.host]! : null;
    if (!h) return null;
    const cur: Record<string, unknown> = { name: h.name, tags: h.tags, "prefs.ssh.mode": h.prefs.ssh.mode, "prefs.accept_dns": h.prefs.accept_dns, "prefs.shields_up": h.prefs.shields_up, "key.warn_days": h.key.warn_days, "key.critical_days": h.key.critical_days };
    const set: Record<string, unknown> = {};
    for (const k of Object.keys(edit.set)) if (JSON.stringify(cur[k]) !== JSON.stringify((edit.set as Record<string, unknown>)[k])) set[k] = cur[k];
    return Object.keys(set).length ? { kind: "hosts", host: edit.host, set: set as HostEdit["set"], lockout_ack: LOCKOUT_KEYS.some((k) => k in set) } : null;
  }
  const byId = new Map([...(p.access.grants ?? []), ...(p.access.ssh_rules ?? [])].map((r) => [r.id, r]));
  const ops: AccessEdit["ops"] = [];
  const protectedSource = (src: string[]) => src.some((x) => (PROTECTED_SOURCES as readonly string[]).includes(x));
  for (const op of [...edit.ops].reverse()) {
    if (op.op === "add_grant" || op.op === "add_ssh_rule") {
      if (protectedSource(op.src)) return null;
      ops.push({ op: "revoke", rule: op.id });
    } else if (op.op === "revoke") {
      const r = byId.get(op.rule);
      if (!r) return null;
      if ("ports" in r) {
        if (r.proto === "tcp" || r.proto === "udp") ops.push({ op: "add_grant", id: r.id, ...(r.description ? { description: r.description } : {}), src: r.src, dst: r.dst, proto: r.proto, ports: r.ports.filter((x): x is number => typeof x === "number") });
        else return null;
      } else ops.push({ op: "add_ssh_rule", id: r.id, ...(r.description ? { description: r.description } : {}), src: r.src, dst: r.dst, users: r.users, action: r.action, ...(r.check_period ? { check_period: r.check_period } : {}) });
      const licences = (p.access.exceptions ?? []).filter((e) => e.rule === r.id);
      if (licences.length) return null;
    }
  }
  return ops.length ? { kind: "access", reason: `Revert: ${edit.reason}`.slice(0, 200), ops } : null;
}

export function reviewEdit(p: Projection, observed: TailnetObserved | null, raw: unknown, today: string): Reviewed {
  const parsed = parseEdit(raw);
  if (!parsed.ok) return parsed;
  const edit = parsed.value;
  const warnings: Warning[] = [];
  const effects: Effect[] = [];
  const summary: string[] = [];
  let diff: DiffLine[] = [];
  let headline = "";
  let after: Projection;
  let needsAck = false;
  if (edit.kind === "hosts") {
    const v = validateHostEdit(p, edit);
    if (!v.ok) return { ok: false, errors: v.errors };
    after = applyHostEdit(p, edit);
    const host = v.value.host;
    const keys = Object.keys(v.value.after) as HostKey[];
    for (const k of keys) {
      const c = SETTING_COPY[k](edit.host, v.value.before[k], v.value.after[k]);
      summary.push(c.headline);
      effects.push({ status: "changed", text: c.effect });
      diff.push({ path: `hosts.${edit.host}.${k}`, before: show(v.value.before[k]), after: show(v.value.after[k]) });
    }
    headline = summary.length === 1 ? summary[0]! : `Change ${keys.length} settings on ${edit.host}`;
    const prone = LOCKOUT_KEYS.filter((k) => keys.includes(k));
    if (prone.length) {
      needsAck = true;
      warnings.push({ code: "potential_lockout", severity: "ack", text: `Potential lockout: ${prone.join(", ")} can cut the route an operator uses to ${edit.host}. Keep a second route open before you apply.` });
    }
    const proposal = routeOf(edit) === "proposal";
    if (proposal) warnings.push({ code: "needs_approval", severity: "info", text: `${keys.filter((k) => (ROUTED_KEYS as readonly string[]).includes(k)).join(", ")} can change who reaches ${edit.host}, so this is sent as a proposal. Nothing applies until you approve and merge it on GitHub and the deploy runs.` });
    if (host.apply === "observe") warnings.push({ code: "observe_only", severity: "info", text: `${edit.host} is in observe mode: this changes what the panel shows as desired. Nothing changes on the host until it is adopted by hand.` });
    else warnings.push({ code: "applies_on_deploy", severity: "info", text: `${edit.host} is adopted: ${proposal ? "after the merge, " : ""}the next deploy converges the setting on the host.` });
    if (keys.includes("tags")) warnings.push({ code: "tags_controller", severity: "info", text: "Tags are applied from the controller. This only changes the desired tags; the page shows drift until the device is promoted." });
  } else {
    const v = validateAccessEdit(p, edit, { today });
    if (!v.ok) return { ok: false, errors: v.errors };
    after = applyAccessEdit(p, edit);
    diff = accessDiff(edit, p);
    for (const d of diff) summary.push(d.before ? `Revoke ${d.path.split(".")[1]}` : `Add ${d.path.split(".")[1]}`);
    headline = summary.length === 1 ? summary[0]! : `${summary.length} access changes`;
    effects.push(...accessEffects(p, after, edit));
    for (const f of effects.filter((e) => e.status === "still_allowed")) warnings.push({ code: "still_allowed", severity: "info", text: f.text });
    for (const l of lockoutLines(p, after)) warnings.push({ code: "lockout", severity: "block", text: `Lockout blocked: ${l}` });
    warnings.push({ code: "needs_approval", severity: "info", text: "Access changes are sent as a proposal. Nothing applies until the proposal is approved and merged on GitHub and applied from the controller." });
  }
  const today0 = today;
  const before = evaluate(p.access, [1, 2], today0);
  const post = evaluate(after.access, [1, 2], today0);
  const seen = new Set(before.findings.map((f) => `${f.code}\u0000${f.message}`));
  const newFindings = post.findings.filter((f) => !seen.has(`${f.code}\u0000${f.message}`));
  for (const f of post.findings) warnings.push({ code: `policy_${f.code}`, severity: "block", text: `Policy tests fail: ${f.message}` });
  const sum = (c: Record<number, Record<string, number>>) => Object.values(c).reduce((n, k) => n + Object.values(k).reduce((a, b) => a + b, 0), 0);
  const blocked = warnings.filter((w) => w.severity === "block").map((w) => w.text);
  const fpHosts = affectedHosts(p, edit);
  const bind: Record<string, string | null> = {};
  for (const h of fpHosts) bind[h] = fingerprint(observed, h);
  return {
    ok: true,
    review: {
      edit,
      editHash: editHash(edit),
      kind: edit.kind,
      route: routeOf(edit),
      revision: p.source_revision,
      bind,
      headline,
      summary,
      diff,
      effects,
      warnings,
      needsAck,
      blocked,
      tests: { before: sum(before.counts), after: sum(post.counts), findings: post.findings, newFindings },
      revert: inverseOf(p, edit),
    },
  };
}

export interface ReviewToken {
  v: 1;
  actor: string;
  rev: string;
  hash: string;
  fps: Record<string, string | null>;
  exp: number;
}

const sign = (secret: string, body: string) => createHmac("sha256", secret).update(`tailnet-review:${body}`).digest("base64url");

export function signReview(secret: string, t: ReviewToken): string {
  const body = Buffer.from(JSON.stringify(t)).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

export function verifyReview(secret: string, token: string, now: number): ReviewToken | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const want = Buffer.from(sign(secret, body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, "base64url").toString()) as ReviewToken;
    return t.v === 1 && typeof t.exp === "number" && t.exp > now ? t : null;
  } catch {
    return null;
  }
}

export function tokenFor(secret: string, actor: string, r: Review, now: number, ttlMs: number): string {
  return signReview(secret, { v: 1, actor, rev: r.revision, hash: r.editHash, fps: r.bind, exp: now + ttlMs });
}

export type Binding = { ok: true } | { ok: false; reason: "invalid" | "actor" | "edit" | "revision" | "identity"; message: string };

export function checkBinding(secret: string, token: string, actor: string, current: Review, now: number): Binding {
  const t = verifyReview(secret, token, now);
  if (!t) return { ok: false, reason: "invalid", message: "The review has expired or is not valid. Review the change again." };
  if (t.actor !== actor) return { ok: false, reason: "actor", message: "This review belongs to another session. Review the change again." };
  if (t.hash !== current.editHash) return { ok: false, reason: "edit", message: "The change differs from the one that was reviewed. Review it again." };
  if (t.rev !== current.revision) return { ok: false, reason: "revision", message: "The tailnet configuration changed since you reviewed it. Review the change again." };
  for (const [h, fp] of Object.entries(current.bind)) {
    if ((t.fps[h] ?? null) !== fp) return { ok: false, reason: "identity", message: `The observed identity of ${h} changed since you reviewed it. Review the change again.` };
  }
  if (Object.keys(t.fps).length !== Object.keys(current.bind).length) return { ok: false, reason: "identity", message: "The affected hosts changed since you reviewed it. Review the change again." };
  return { ok: true };
}
