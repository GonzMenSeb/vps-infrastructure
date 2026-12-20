import { z } from "zod";
import { covers, portMatches } from "./evaluate";
import type { Access, Exception, Host, NetTest, Projection, Rule, SshRule, SshTest } from "./types";

export const HOST_KEYS = ["name", "tags", "prefs.ssh.mode", "prefs.accept_dns", "prefs.shields_up", "key.warn_days", "key.critical_days"] as const;
export type HostKey = (typeof HOST_KEYS)[number];
export const LOCKOUT_KEYS: readonly HostKey[] = ["name", "prefs.ssh.mode", "prefs.accept_dns", "prefs.shields_up"];
export const ROUTED_KEYS: readonly HostKey[] = ["name", "tags", "prefs.ssh.mode", "prefs.shields_up"];
export const DIRECT_KEYS: readonly HostKey[] = ["prefs.accept_dns", "key.warn_days", "key.critical_days"];
export const PROTECTED_SOURCES = ["group:operators", "group:admins"] as const;
export const MAX_OPS = 6;
export const EXCEPTION_MAX_DAYS = 90;

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const RULE_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const USER_RE = /^[a-z_][a-z0-9_-]*$/;
const PERIOD_RE = /^([0-9]+[mh]|always)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const selectors = z.array(z.string().min(1).max(128)).min(1).max(4);
const printable = (max: number) => z.string().min(1).max(max).regex(/^[\x20-\x7e]+$/, "printable ASCII only");

const hostSet = z
  .object({
    name: z.string(),
    tags: z.array(z.string()).min(1).max(8),
    "prefs.ssh.mode": z.enum(["tailscale", "openssh"]),
    "prefs.accept_dns": z.boolean(),
    "prefs.shields_up": z.boolean(),
    "key.warn_days": z.number().int(),
    "key.critical_days": z.number().int(),
  })
  .partial()
  .strict();

export const hostEditSchema = z.object({ kind: z.literal("hosts"), host: z.string().min(1).max(32), set: hostSet, lockout_ack: z.boolean().default(false) }).strict();

const opSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_grant"), id: z.string(), description: printable(120).optional(), src: selectors, dst: selectors, proto: z.enum(["tcp", "udp"]), ports: z.array(z.number().int().min(1).max(65535)).min(1).max(8) }).strict(),
  z.object({ op: z.literal("add_ssh_rule"), id: z.string(), description: printable(120).optional(), src: selectors, dst: selectors, users: z.array(z.string()).min(1).max(3), action: z.enum(["accept", "check"]), check_period: z.string().optional() }).strict(),
  z.object({ op: z.literal("add_exception"), id: z.string(), rule: z.string(), reason: printable(200), expires: z.string() }).strict(),
  z.object({ op: z.literal("revoke"), rule: z.string().min(1).max(64) }).strict(),
]);

export const accessEditSchema = z.object({ kind: z.literal("access"), reason: printable(200), ops: z.array(opSchema).min(1).max(MAX_OPS) }).strict();
export const editSchema = z.union([hostEditSchema, accessEditSchema]);

export type HostEdit = z.infer<typeof hostEditSchema>;
export type AccessEdit = z.infer<typeof accessEditSchema>;
export type AccessOp = z.infer<typeof opSchema>;
export type Edit = HostEdit | AccessEdit;

export type Route = "main" | "proposal";

export const routeOf = (e: Edit): Route => (e.kind === "access" || Object.keys(e.set).some((k) => (ROUTED_KEYS as readonly string[]).includes(k)) ? "proposal" : "main");

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const clone = <T>(v: T): T => structuredClone(v);

export type Validated<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function parseEdit(raw: unknown): Validated<Edit> {
  const parsed = editSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const first = parsed.error.issues[0];
  const where = first ? first.path.join(".") : "";
  const keys = (first as { keys?: string[] } | undefined)?.keys;
  const detail = first?.code === "unrecognized_keys" && keys ? `${keys.join(", ")} cannot be changed from the panel` : first?.message ?? "invalid";
  return { ok: false, errors: [`The request is not a valid change${where ? ` (${where})` : ""}: ${detail}.`] };
}

const ruleIds = (a: Access) => new Set([...(a.grants ?? []), ...(a.ssh_rules ?? []), ...(a.legacy_rules ?? [])].map((r) => r.id));
const allIds = (a: Access) => new Set([...ruleIds(a), ...(a.exceptions ?? []).map((e) => e.id)]);

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export interface ValidateCtx {
  today: string;
}

export function validateHostEdit(p: Projection, edit: HostEdit): Validated<{ before: Record<string, unknown>; after: Record<string, unknown>; host: Host }> {
  const host = Object.hasOwn(p.hosts.hosts, edit.host) ? p.hosts.hosts[edit.host]! : undefined;
  if (!host) return { ok: false, errors: [`${edit.host} is not a managed host, so it cannot be changed here.`] };
  const keys = Object.keys(edit.set) as HostKey[];
  if (keys.length === 0) return { ok: false, errors: ["Nothing is changed."] };
  const errors: string[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const get = (k: HostKey): unknown => {
    switch (k) {
      case "name": return host.name;
      case "tags": return host.tags;
      case "prefs.ssh.mode": return host.prefs.ssh.mode;
      case "prefs.accept_dns": return host.prefs.accept_dns;
      case "prefs.shields_up": return host.prefs.shields_up;
      case "key.warn_days": return host.key.warn_days;
      case "key.critical_days": return host.key.critical_days;
    }
  };
  for (const k of keys) {
    const next = edit.set[k];
    if (get(k) === undefined) {
      errors.push(`${edit.host} does not set ${k}; the panel edits only keys that already exist.`);
      continue;
    }
    if (JSON.stringify(next) === JSON.stringify(get(k))) continue;
    before[k] = get(k);
    after[k] = next;
  }
  if (errors.length) return { ok: false, errors };
  if (Object.keys(after).length === 0) return { ok: false, errors: ["Nothing is changed: the values already equal the desired state."] };
  if ("name" in after && !NAME_RE.test(String(after.name))) errors.push("The host name must be a MagicDNS label (lower-case letters, digits and hyphens).");
  if ("tags" in after) {
    const tags = after.tags as string[];
    if (new Set(tags).size !== tags.length) errors.push("A tag is listed twice.");
    for (const t of tags) {
      const entry = Object.hasOwn(p.access.tags, t) ? p.access.tags[t] : undefined;
      if (!entry) errors.push(`${t} is not in the approved tag catalog.`);
      else if (entry.role === "candidate" || entry.role === "retired") errors.push(`${t} belongs to the replacement workflow and cannot be set here.`);
      else if (entry.role === "external") errors.push(`${t} is for hosts these playbooks do not manage and cannot be set on a managed host.`);
    }
    if (!tags.some((t) => p.access.tags[t]?.role === host.role)) errors.push(`${edit.host} needs at least one tag with the ${host.role} role.`);
  }
  const warn = Number("key.warn_days" in after ? after["key.warn_days"] : host.key.warn_days);
  const crit = Number("key.critical_days" in after ? after["key.critical_days"] : host.key.critical_days);
  if (("key.warn_days" in after || "key.critical_days" in after) && !(warn > crit && crit > 0 && warn <= 365)) errors.push("Key expiry days must satisfy 365 >= warn > critical > 0.");
  const prone = LOCKOUT_KEYS.filter((k) => k in after);
  if (prone.length && !edit.lockout_ack) errors.push(`Changing ${prone.join(", ")} can cut the route an operator uses. Acknowledge the lockout risk to continue.`);
  return errors.length ? { ok: false, errors } : { ok: true, value: { before, after, host } };
}

export function applyHostEdit(p: Projection, edit: HostEdit): Projection {
  const next = clone(p);
  const h = next.hosts.hosts[edit.host]!;
  const s = edit.set;
  if (s.name !== undefined) h.name = s.name;
  if (s.tags !== undefined) h.tags = [...s.tags];
  if (s["prefs.ssh.mode"] !== undefined) h.prefs.ssh.mode = s["prefs.ssh.mode"];
  if (s["prefs.accept_dns"] !== undefined) h.prefs.accept_dns = s["prefs.accept_dns"];
  if (s["prefs.shields_up"] !== undefined) h.prefs.shields_up = s["prefs.shields_up"];
  if (s["key.warn_days"] !== undefined) h.key.warn_days = s["key.warn_days"];
  if (s["key.critical_days"] !== undefined) h.key.critical_days = s["key.critical_days"];
  return next;
}

function checkSelectors(a: Access, label: string, list: string[], errors: string[]): void {
  for (const s of list) {
    if (s === "*" || s.startsWith("autogroup:")) errors.push(`${label}: ${s} is too broad; name a group or a tag.`);
    else if (!(s in a.groups) && !(s in a.tags)) errors.push(`${label}: ${s} is not a declared group or tag.`);
    else if (a.tags[s]?.legacy) errors.push(`${label}: ${s} is a legacy tag scheduled for removal.`);
  }
}

export function validateAccessEdit(p: Projection, edit: AccessEdit, ctx: ValidateCtx): Validated<AccessEdit> {
  const a = p.access;
  const errors: string[] = [];
  const known = allIds(a);
  const added = new Set<string>();
  const addedRules = new Set<string>();
  const existingSshUsers = new Set((a.ssh_rules ?? []).flatMap((r) => r.users));
  const ceiling = isoDate(new Date(Date.parse(`${ctx.today}T00:00:00Z`) + EXCEPTION_MAX_DAYS * 86_400_000));
  const revoked = new Set<string>();
  for (const [i, op] of edit.ops.entries()) {
    const at = `Change ${i + 1}`;
    if (op.op === "add_grant" || op.op === "add_ssh_rule" || op.op === "add_exception") {
      if (!RULE_ID_RE.test(op.id)) errors.push(`${at}: the id must be lower-case letters, digits and hyphens.`);
      else if (known.has(op.id) || added.has(op.id)) errors.push(`${at}: ${op.id} already exists.`);
      added.add(op.id);
    }
    if (op.op === "add_grant") {
      checkSelectors(a, at, [...op.src, ...op.dst], errors);
      if (new Set(op.ports).size !== op.ports.length) errors.push(`${at}: ports must be distinct.`);
      addedRules.add(op.id);
    } else if (op.op === "add_ssh_rule") {
      checkSelectors(a, at, [...op.src, ...op.dst], errors);
      if (new Set(op.users).size !== op.users.length) errors.push(`${at}: users must be distinct.`);
      for (const u of op.users) {
        if (u === "root" || u === "*" || u === "autogroup:nonroot") errors.push(`${at}: ${u} is never allowed as an SSH account.`);
        else if (!USER_RE.test(u) || !existingSshUsers.has(u)) errors.push(`${at}: ${u} is not an account an existing SSH rule already uses.`);
      }
      if (op.action === "check" && !(op.check_period && PERIOD_RE.test(op.check_period))) errors.push(`${at}: a check rule needs a re-check period such as 12h.`);
      if (op.action === "accept" && op.check_period) errors.push(`${at}: only a check rule takes a period.`);
      addedRules.add(op.id);
    } else if (op.op === "add_exception") {
      const target = [...(a.grants ?? []), ...(a.ssh_rules ?? [])].map((r) => r.id).concat([...addedRules]);
      if (!target.includes(op.rule)) errors.push(`${at}: ${op.rule} is not a rule.`);
      if (!DATE_RE.test(op.expires) || Number.isNaN(Date.parse(`${op.expires}T00:00:00Z`))) errors.push(`${at}: the expiry must be a date.`);
      else if (op.expires <= ctx.today) errors.push(`${at}: the expiry must be in the future.`);
      else if (op.expires > ceiling) errors.push(`${at}: an exception lasts at most ${EXCEPTION_MAX_DAYS} days.`);
    } else {
      const isLegacy = (a.legacy_rules ?? []).some((r) => r.id === op.rule);
      const isRule = [...(a.grants ?? []), ...(a.ssh_rules ?? [])].some((r) => r.id === op.rule);
      if (isLegacy) errors.push(`${at}: ${op.rule} is a legacy rule; it is removed by the rollout, not from the panel.`);
      else if (!isRule) errors.push(`${at}: ${op.rule} is not a grant or SSH rule.`);
      else if (revoked.has(op.rule)) errors.push(`${at}: ${op.rule} is revoked twice.`);
      revoked.add(op.rule);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: edit };
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

const grantSatisfies = (r: Rule, t: NetTest) =>
  r.src.some((s) => covers(s, t.src)) && r.dst.some((d) => covers(d, t.dst)) && ["any", t.proto ?? "tcp"].includes(r.proto ?? "tcp") && r.ports.some((p) => portMatches(p, t.port));

const sshSatisfies = (r: SshRule, t: SshTest) =>
  r.src.some((s) => covers(s, t.src)) && r.dst.some((d) => covers(d, t.dst)) && (r.users.includes(t.user) || (r.users.includes("autogroup:nonroot") && t.user !== "root")) && r.action === (t.action ?? "accept");

export function applyAccessEdit(p: Projection, edit: AccessEdit): Projection {
  const next = clone(p);
  const a = next.access;
  a.grants ??= [];
  a.ssh_rules ??= [];
  a.exceptions ??= [];
  a.tests ??= {};
  const t = a.tests;
  t.accept ??= [];
  t.ssh_accept ??= [];
  t.ssh_deny ??= [];
  const protectedSrc = (s: string) => (PROTECTED_SOURCES as readonly string[]).includes(s);
  for (const op of edit.ops) {
    if (op.op === "add_grant") {
      a.grants.push({ id: op.id, ...(op.description ? { description: op.description } : {}), src: [...op.src], dst: [...op.dst], proto: op.proto, ports: [...op.ports] });
      const test: NetTest = { src: op.src[0]!, dst: op.dst[0]!, proto: op.proto, port: op.ports[0]! };
      if (!t.accept.some((x) => same(x, test))) t.accept.push(test);
    } else if (op.op === "add_ssh_rule") {
      a.ssh_rules.push({ id: op.id, ...(op.description ? { description: op.description } : {}), src: [...op.src], dst: [...op.dst], users: [...op.users], action: op.action, ...(op.action === "check" ? { check_period: op.check_period } : {}) });
      const accept: SshTest = { src: op.src[0]!, dst: op.dst[0]!, user: op.users[0]!, ...(op.action === "check" ? { action: "check" as const } : {}) };
      if (!t.ssh_accept.some((x) => same(x, accept))) t.ssh_accept.push(accept);
      for (const s of op.src) for (const d of op.dst) {
        const deny: SshTest = { src: s, dst: d, user: "root" };
        if (!t.ssh_deny.some((x) => same(x, deny))) t.ssh_deny.push(deny);
      }
    } else if (op.op === "add_exception") {
      a.exceptions.push({ id: op.id, rule: op.rule, reason: op.reason, expires: op.expires });
    } else {
      const grant = a.grants.find((r) => r.id === op.rule);
      const ssh = grant ? undefined : a.ssh_rules.find((r) => r.id === op.rule);
      a.exceptions = a.exceptions.filter((e) => e.rule !== op.rule);
      if (grant) {
        a.grants = a.grants.filter((r) => r.id !== op.rule);
        t.accept = t.accept.filter((x) => !(grantSatisfies(grant, x) && !a.grants!.some((r) => grantSatisfies(r, x)) && !protectedSrc(x.src)));
      } else if (ssh) {
        a.ssh_rules = a.ssh_rules.filter((r) => r.id !== op.rule);
        t.ssh_accept = t.ssh_accept.filter((x) => !(sshSatisfies(ssh, x) && !a.ssh_rules!.some((r) => sshSatisfies(r, x)) && !protectedSrc(x.src)));
      }
    }
  }
  return next;
}

export function affectedHosts(p: Projection, edit: Edit): string[] {
  if (edit.kind === "hosts") return [edit.host];
  const sel = new Set<string>();
  const byId = new Map([...(p.access.grants ?? []), ...(p.access.ssh_rules ?? [])].map((r) => [r.id, r]));
  for (const op of edit.ops) {
    if (op.op === "revoke") {
      const r = byId.get(op.rule);
      if (r) [...r.src, ...r.dst].forEach((s) => sel.add(s));
    } else if (op.op === "add_grant" || op.op === "add_ssh_rule") [...op.src, ...op.dst].forEach((s) => sel.add(s));
  }
  return Object.entries(p.hosts.hosts)
    .filter(([, h]) => h.tags.some((t) => sel.has(t)))
    .map(([k]) => k)
    .sort();
}

