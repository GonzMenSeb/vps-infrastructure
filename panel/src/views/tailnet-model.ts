import { RECENT_CHANGE_MS, changeView, type ChangeRow, type ChangeView } from "../actions/tailnet";
import type { DesiredRead } from "../tailnet/desired";
import { PROTECTED_SOURCES } from "../tailnet/edit";
import { explain, hostTags, stage2Readiness } from "../tailnet/evaluate";
import { checkState, freshness, type CheckObs, type TailnetObserved } from "../tailnet/observed";
import { NEXT_ACTIONS, SETTING_LABEL, assessHost, attentionList, checkLabel, policyBehind, type Tone } from "../tailnet/status";
import type { Access, Host, Projection } from "../tailnet/types";
import { fmtAge, snapshotStatus, type SourceStatus } from "./model";
import type { Up } from "./layout";
import type * as VM from "./tailnet-vm";

export const TAILNET_PATH = "/tailnet";
export const TAILNET_TTL_MS = 15_000;

export interface TailnetCtx {
  now: number;
  csrf: string;
  up: Up;
  desired: DesiredRead;
  observed: TailnetObserved | null;
  observedStatus: SourceStatus;
  changes: ChangeRow[];
  writes: boolean;
  canSubmit: boolean;
  blockedReason: string | null;
  label: string | null;
  fresh: boolean;
  signedInMinutes: number | null;
  reauthHref: string;
  reviewMinutes: number;
  proposals: boolean;
  notice?: { ok: boolean; text: string } | null;
}

const nowSec = (c: TailnetCtx) => Math.floor(c.now / 1000);
const rev7 = (p: Projection | null) => (p ? p.source_revision.slice(0, 7) : "unknown");
const ROLE_LABEL: Record<string, string> = { production: "Production host", agent: "Agent host", ci: "CI host" };
const ROLE_BLURB: Record<string, string> = { production: "Public web host", agent: "Personal agent host", ci: "CI/CD host" };

export const badge = (tone: Tone, label: string, title?: string): VM.Badge => ({ tone, label, ...(title ? { title } : {}) });

export function frameOf(c: TailnetCtx, tab: VM.Tab, crumbs: VM.Crumb[]): VM.FrameVM {
  const active = c.changes.filter((r) => ["starting", "queued", "editing", "proposed", "merged", "deploying"].includes(r.stage)).length;
  let env: VM.Badge | null = null;
  if (!c.writes) env = badge("warn", "Writes off", "Reviews work; submitting is disabled until production writes are switched on.");
  else if (c.label) env = badge("info", c.label, "Changes go to this environment.");
  let banner: VM.FrameVM["banner"] = null;
  if (c.notice) banner = { tone: c.notice.ok ? "info" : "bad", title: c.notice.ok ? "Done" : "Not done", text: c.notice.text };
  else if (!c.desired.ok) banner = { tone: "bad", title: "Desired state is unavailable", text: c.desired.reason };
  else if (c.observedStatus.state === "stale") banner = { tone: "warn", title: "Tailnet observations could not be refreshed", text: `Showing data from ${fmtAge(c.observedStatus.ageMs)}${c.observedStatus.error ? ` (${c.observedStatus.error})` : ""}. Submitting changes is paused until they refresh.` };
  else if (c.observedStatus.state === "error" || c.observedStatus.state === "off") banner = { tone: "warn", title: "Tailnet observations are unavailable", text: "Rules and desired settings are current. Presence, drift and identities are unknown, and submitting changes is paused." };
  return { up: c.up, tab, crumbs: [{ label: "Tailnet", href: TAILNET_PATH }, ...crumbs], env, activeChanges: active, banner, csrf: c.csrf };
}

const hostsOf = (p: Projection) => Object.entries(p.hosts.hosts);

function checksFor(host: string, checks: CheckObs[]): CheckObs[] {
  return checks.filter((c) => c.host === host || c.target === host);
}

function lastVerified(host: string, p: Projection, checks: CheckObs[], now: number): { badge: VM.Badge; text: string } {
  const defined = (p.hosts.checks ?? []).filter((c) => c.target === host || c.source === host);
  const seen = checks.filter((c) => (c.target === host || (c.host === host && !c.target)) && ["identity", "reachability", "ssh", "session"].includes(c.type));
  const ok = seen.filter((c) => c.lastOk !== null).sort((a, b) => (b.lastOk ?? 0) - (a.lastOk ?? 0))[0];
  const latest = seen.sort((a, b) => (b.lastRun ?? 0) - (a.lastRun ?? 0))[0];
  if (!defined.length && !seen.length) return { badge: badge("untested", "Allowed, not tested", "Policy allows it; no check covers it."), text: "No peer check is defined for this host." };
  if (!latest) return { badge: badge("untested", "Allowed, not tested"), text: "Policy allows it; no peer has tried it." };
  const st = checkState(latest, now);
  const l = checkLabel[st];
  const when = ok?.lastOk ? `last success ${fmtAge((now - ok.lastOk) * 1000)} (${ok.id})` : "no success yet";
  return { badge: badge(l.tone, l.label), text: `${latest.id}: ${st === "failed" ? `failed, ${(latest.reason ?? "unknown").replace(/_/g, " ")}` : when}` };
}

function settingRows(h: Host, o: TailnetObserved | null, id: string): VM.SettingRow[] {
  const obs = o?.hosts[id];
  return (Object.keys(SETTING_LABEL) as (keyof typeof SETTING_LABEL)[]).map((k) => {
    const s = obs?.settings[k];
    const label = SETTING_LABEL[k];
    if (!s) return { label, desired: desiredOf(h, k), observed: "unknown", state: "unknown" };
    if (s.desired === "unowned") return { label, desired: "unowned", observed: s.observed ?? "unknown", state: "unowned" };
    return { label, desired: s.desired ?? desiredOf(h, k), observed: s.observed ?? "unknown", state: s.ok === true ? "match" : s.ok === false ? "drift" : "unknown" };
  });
}

function desiredOf(h: Host, k: string): string {
  switch (k) {
    case "hostname": return h.name;
    case "tags": return [...h.tags].sort().join(", ");
    case "ssh_mode": return h.prefs.ssh.mode;
    case "accept_dns": return String(h.prefs.accept_dns ?? "unowned");
    case "shields_up": return String(h.prefs.shields_up ?? "unowned");
    case "key_expiry": return h.key.expiry;
    default: return "unowned";
  }
}

const sourceBadges = (st: SourceStatus, now: number): VM.Badge[] => {
  if (st.state === "fresh") return [badge("ok", `Fresh · ${fmtAge(st.ageMs)}`)];
  if (st.state === "stale") return [badge("stale", `Stale · ${fmtAge(st.ageMs)}`, st.error ?? undefined)];
  if (st.state === "loading") return [badge("unknown", "Loading")];
  void now;
  return [badge("bad", st.state === "error" ? "Unavailable" : "Not configured", st.error ?? undefined)];
};

const LEGEND: VM.Badge[] = [
  badge("ok", "Online", "Reported connected at observation time."),
  badge("off", "Offline", "Reported disconnected. Never replaced automatically."),
  badge("unknown", "Unknown", "No fresh observation; not guessed."),
  badge("untested", "Allowed, not tested", "Policy permits it; nobody has tried it."),
  badge("stale", "Stale", "Older than its max age; not a pass, not a failure."),
  badge("lock", "Not testable here", "Personal and employer devices are outside host administration."),
];

export interface DevicesQuery {
  open?: string;
  details?: boolean;
  all?: boolean;
}

export function buildDevices(c: TailnetCtx, q: DevicesQuery): VM.DevicesVM {
  const frame = frameOf(c, "devices", [{ label: "Devices" }]);
  const empty = { frame, summary: { badge: badge("unknown", "Unknown"), text: "Desired state unavailable", note: "" }, detailsOpen: false, detailsHref: TAILNET_PATH, sources: [], legend: LEGEND, attention: [], attentionMore: 0, attentionMoreHref: TAILNET_PATH, hosts: [], outsideNote: OUTSIDE, workflowHref: "/tailnet/workflow" };
  if (!c.desired.ok) return empty;
  const p = c.desired.projection;
  const sec = nowSec(c);
  const err = c.observedStatus.error;
  const all = attentionList(p, c.observed, sec, { observedError: err });
  const real = all.filter((a) => a.severity !== "info");
  const limit = q.all ? all.length : 3;
  const shown = all.slice(0, limit);
  const tone: Tone = !c.observed ? "unknown" : real.some((a) => a.severity === "bad") ? "bad" : real.length ? "warn" : "ok";
  const text = !c.observed ? "Showing no current observations" : real.length ? `${real.length} thing${real.length > 1 ? "s" : ""} need${real.length > 1 ? "" : "s"} attention` : "Everything is in order";
  const obsNote = c.observedStatus.ageMs !== null ? `Observed ${fmtAge(c.observedStatus.ageMs)}` : "Not observed";
  const checks = c.observed?.checks ?? [];
  const failed = checks.filter((x) => checkState(x, sec) === "failed").length;
  const staleN = checks.filter((x) => checkState(x, sec) === "stale").length;
  const defined = p.hosts.checks?.length ?? 0;
  const hosts: VM.HostLineVM[] = hostsOf(p).map(([id, h]) => {
    const a = assessHost(id, h, c.observed, checks, sec);
    const o = c.observed?.hosts[id];
    const lv = lastVerified(id, p, checks, sec);
    const facts: VM.FactRow[] = [
      { k: "MagicDNS name", v: h.name, mono: true },
      { k: "Presence", v: a.presence === "online" ? "Online" : a.presence === "offline" ? "Offline" : `Unknown${a.ageSec !== null ? ` · last observation ${fmtAge(a.ageSec * 1000)}` : ""}`, badge: a.presence === "online" ? badge("ok", "Online") : a.presence === "offline" ? badge("off", "Offline") : badge("unknown", a.fresh === "stale" ? "Stale" : "Unknown") },
      { k: "Key expiry", v: a.key.text, badge: badge(a.key.tone, a.key.text) },
      { k: "Last verified", v: lv.text, badge: lv.badge },
      { k: "Identity", v: o?.fp ? `${o.fp} · ${o.pinned ? (o.identityOk === false ? "pin does not match" : "pinned") : "not pinned"}` : "unknown", mono: true },
      { k: "Tailscale", v: o ? `${o.backend ?? "unknown"} ${o.version ?? ""}`.trim() : "unknown" },
      { k: "Peers online", v: o && o.peersVisible !== null ? `${o.peersOnline ?? 0} of ${o.peersVisible} visible` : "unknown" },
      { k: "Apply mode", v: h.apply },
    ];
    const next = a.nextAction !== "none" ? (NEXT_ACTIONS[a.nextAction] ?? null) : null;
    return {
      id,
      name: h.name,
      roleLabel: ROLE_LABEL[h.role] ?? h.role,
      blurb: ROLE_BLURB[h.role] ?? h.role,
      status: badge(a.status.tone, a.status.label, a.fresh === "stale" ? "Last known state; the observation is older than 15 minutes." : undefined),
      open: q.open === id,
      facts,
      mismatches: a.mismatches.map((m) => `${SETTING_LABEL[m.setting]}: repository ${m.desired}, observed ${m.observed}`),
      settings: settingRows(h, c.observed, id),
      nextStep: next ? { title: next.title, text: next.text } : null,
      applyNote: h.apply === "observe" ? "Observe mode: the role never changes this host. A change made here updates what is shown as desired." : "Adopted: the next deploy converges the settings listed as owned.",
      settingsHref: `/tailnet/hosts/${id}/settings`,
      explainHref: `/tailnet/access?src=group:operators&dst=${id}`,
      replaceHref: `/tailnet/workflow?host=${id}`,
    };
  });
  return {
    frame,
    summary: { badge: badge(tone, !c.observed ? "Unknown" : real.length ? "Attention" : "OK"), text, note: `${obsNote} · repository ${rev7(p)}` },
    detailsOpen: Boolean(q.details),
    detailsHref: q.details ? TAILNET_PATH : `${TAILNET_PATH}?details=1`,
    sources: [
      { label: "Desired", value: `Repository main @ ${rev7(p)}`, badges: [badge("ok", "Read")] },
      { label: "Observed", value: "Tailnet series in Prometheus", badges: sourceBadges(c.observedStatus, c.now) },
      { label: "Peer checks", value: defined ? `${defined} defined` : "None defined", badges: [failed ? badge("bad", `${failed} failed`) : badge("ok", "None failed"), ...(staleN ? [badge("stale", `${staleN} stale`)] : [])] },
    ],
    legend: LEGEND,
    attention: shown.map((a) => ({ id: a.id, severity: a.severity, title: a.title, why: a.why, detail: a.detail, evidence: a.evidence, action: a.action, alt: a.alt })),
    attentionMore: Math.max(0, all.length - limit),
    attentionMoreHref: `${TAILNET_PATH}?all=1`,
    hosts,
    outsideNote: OUTSIDE,
    workflowHref: "/tailnet/workflow",
  };
}

const OUTSIDE = "Personal devices and externally managed hosts are never listed here. They only appear as the source or destination of an access rule.";

export const PORTS: Record<string, { label: string; port: number }> = { ssh: { label: "SSH", port: 22 }, https: { label: "HTTPS", port: 443 }, http: { label: "HTTP", port: 80 } };

export interface AccessQ {
  src?: string;
  dst?: string;
  service?: string;
  port?: string;
  user?: string;
  panel?: string;
  why?: boolean;
  from?: string;
}

const accessHref = (q: VM.AccessQuery, extra: Record<string, string> = {}) => {
  const u = new URLSearchParams({ src: q.src, dst: q.dst, service: q.service, ...(q.port ? { port: q.port } : {}), ...(q.user ? { user: q.user } : {}), ...extra });
  return `/tailnet/access?${u.toString()}`;
};

function selectorOptions(p: Projection, kind: "src" | "dst"): VM.Option[] {
  const hosts = hostsOf(p).map(([id]) => ({ value: id, label: `${id} (managed host)` }));
  const groups = Object.keys(p.access.groups).map((g) => ({ value: g, label: g === "group:operators" ? "Operator devices (group:operators)" : g }));
  const tags = Object.entries(p.access.tags)
    .filter(([, t]) => !t.legacy && t.role !== "retired" && t.role !== "capability")
    .map(([k, t]) => ({ value: k, label: `${k} (${t.role})` }));
  return kind === "src" ? [...hosts, ...groups, ...tags] : [...hosts, ...tags];
}

const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

function siblings(p: Projection, rule: { id: string; src: string[]; dst: string[]; users?: string[] }): string[] {
  if (rule.users) return [];
  return (p.access.ssh_rules ?? []).filter((r) => sameSet(r.src, rule.src) && sameSet(r.dst, rule.dst) && !r.src.some((s) => (PROTECTED_SOURCES as readonly string[]).includes(s))).map((r) => r.id);
}

function ruleRow(p: Projection, r: Access["grants"] extends (infer R)[] | undefined ? R : never, section: "grants" | "ssh_rules" | "legacy_rules", c: TailnetCtx): VM.RuleRowVM {
  const a = p.access;
  const rule = r as unknown as { id: string; description?: string; src: string[]; dst: string[]; proto?: string; ports?: (string | number)[]; users?: string[]; action?: string };
  const exc = (a.exceptions ?? []).filter((e) => e.rule === rule.id);
  const protectedRule = rule.src.some((s) => (PROTECTED_SOURCES as readonly string[]).includes(s)) && section !== "legacy_rules";
  const flow = `${rule.src.join(", ")} → ${rule.dst.join(", ")} · ${rule.users ? `SSH as ${rule.users.join(", ")}${rule.action === "check" ? " (re-checked)" : ""}` : `${rule.proto ?? "tcp"}/${(rule.ports ?? []).join(",")}`}`;
  const kind: VM.Badge = section === "legacy_rules" ? badge("stale", "Legacy", "Superseded broad access; removed by the rollout.") : exc.length ? badge("warn", "Exception", "Licensed by a dated exception.") : protectedRule ? badge("info", "Core rule") : badge("info", "Scoped rule");
  const pending = c.changes.find((x) => x.kind === "access" && ["starting", "queued", "editing", "proposed", "merged"].includes(x.stage));
  const canRevoke = section !== "legacy_rules" && !protectedRule;
  return {
    id: rule.id,
    title: rule.description ?? rule.id,
    flow,
    kind,
    protected: protectedRule,
    meta: exc.length ? `Expires ${exc.map((e) => e.expires).join(", ")} · ${exc[0]!.reason}` : null,
    locked: protectedRule ? "Removing or narrowing this rule could lock operators out, so the panel does not offer it." : section === "legacy_rules" ? "Legacy rules are removed by the rollout, not from the panel." : null,
    revokeReview: canRevoke ? { action: "/tailnet/review", fields: { kind: "access", op: "revoke", rule: [rule.id, ...siblings(p, rule)].join(","), reason: `Revoke ${[rule.id, ...siblings(p, rule)].join(" and ")}`.slice(0, 120) } } : null,
    explainHref: null,
    pending: pending ? `Change #${pending.id} is open` : null,
  };
}

export function buildAccess(c: TailnetCtx, q: AccessQ): VM.AccessVM {
  const frame = frameOf(c, "access", [{ label: "Access" }]);
  const blank: VM.AccessVM = {
    frame,
    query: { src: "", dst: "", service: "ssh", port: "", user: "ubuntu" },
    sources: [],
    destinations: [],
    services: [],
    users: [],
    showUser: true,
    showPort: false,
    verdict: { tone: "unknown", glyph: "?", title: "Desired state unavailable", reason: c.desired.ok ? "" : c.desired.reason, rules: [], evidence: [], uncertain: [], noRuleNote: null },
    whyOpen: false,
    whyHref: "/tailnet/access",
    panel: "none",
    panelHrefs: { reach: "/tailnet/access?panel=reach", rules: "/tailnet/access?panel=rules", add: "/tailnet/access?panel=add" },
    reachFrom: "",
    reachSources: [],
    reach: { rows: [], blocked: [] },
    rules: { rows: [], note: "" },
    add: { action: "/tailnet/review", sources: [], destinations: [], users: [], note: "" },
    pendingNote: null,
  };
  if (!c.desired.ok) return blank;
  const p = c.desired.projection;
  const sec = nowSec(c);
  const hostIds = hostsOf(p).map(([id]) => id);
  const sources = selectorOptions(p, "src");
  const destinations = selectorOptions(p, "dst");
  const known = (v: string | undefined, opts: VM.Option[]) => (v && opts.some((o) => o.value === v) ? v : undefined);
  const src = known(q.src, sources) ?? "group:operators";
  const agent = hostsOf(p).find(([, h]) => h.role === "agent")?.[0];
  const dst = known(q.dst, destinations) ?? agent ?? hostIds[0] ?? "";
  const service = q.service && (q.service in PORTS || q.service === "port") ? q.service : "ssh";
  const portNum = service === "port" ? Number(q.port) : PORTS[service]!.port;
  const users = [...new Set([...(p.access.ssh_rules ?? []).flatMap((r) => r.users), "root"])].filter((u) => !u.startsWith("autogroup:"));
  const user = q.user && users.includes(q.user) ? q.user : "ubuntu";
  const query: VM.AccessQuery = { src, dst, service, port: service === "port" && q.port ? q.port : "", user };
  const tagsMap = hostTags(p.hosts);
  const ssh = service === "ssh";
  const validPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  let verdict: VM.VerdictVM;
  if (!validPort || src === dst) {
    verdict = { tone: "unknown", glyph: "?", title: "Pick a source, a destination and a service", reason: !validPort ? "Enter a port between 1 and 65535." : "The source and destination must differ.", rules: [], evidence: [], uncertain: [], noRuleNote: null };
  } else {
    const ex2 = explain(p.access, 2, src, dst, "tcp", portNum, ssh ? user : null, tagsMap);
    const ex1 = explain(p.access, 1, src, dst, "tcp", portNum, ssh ? user : null, tagsMap);
    const effective = ex2.allowed ? ex2 : ex1;
    const all = [...(p.access.grants ?? []), ...(p.access.ssh_rules ?? []), ...(p.access.legacy_rules ?? [])];
    const sectionOf = (id: string) => ((p.access.legacy_rules ?? []).some((r) => r.id === id) ? "legacy_rules" : (p.access.ssh_rules ?? []).some((r) => r.id === id) ? "ssh_rules" : "grants");
    const matched = [...effective.network, ...effective.ssh];
    const rows = matched.flatMap((id) => {
      const r = all.find((x) => x.id === id);
      return r ? [ruleRow(p, r as never, sectionOf(id), c)] : [];
    });
    const srcHost = hostIds.includes(src) ? src : src === "group:operators" ? "operator" : null;
    const live = srcHost && hostIds.includes(dst) ? (c.observed?.checks ?? []).filter((k) => (k.source ?? k.host) === srcHost && k.target === dst && k.type === (ssh ? "ssh" : "reachability")) : [];
    const latest = live.sort((a, b) => (b.lastRun ?? 0) - (a.lastRun ?? 0))[0];
    const st = latest ? checkState(latest, sec) : "untested";
    const age = latest?.lastRun ? fmtAge((sec - latest.lastRun) * 1000) : "";
    const ids = matched.join(", ");
    const untestable = !srcHost || !hostIds.includes(dst);
    let v: Pick<VM.VerdictVM, "tone" | "glyph" | "title" | "reason">;
    if (!ex2.allowed && ex1.allowed) v = { tone: "warn", glyph: "◇", title: "Allowed today only by a legacy rule", reason: `${ids} permits it now and is scheduled for removal. No other rule permits it, so it is blocked once the legacy rules are retired.` };
    else if (ex2.allowed) {
      if (st === "failed") v = { tone: "bad", glyph: "✕", title: "Allowed, but the live check failed", reason: `Allowed by ${ids}. The last attempt, ${age}, did not get through (${(latest!.reason ?? "unknown").replace(/_/g, " ")}).` };
      else if (st === "verified") v = { tone: "ok", glyph: "✓", title: "Allowed and confirmed", reason: `Allowed by ${ids}. A live check passed ${age}.` };
      else if (st === "stale") v = { tone: "warn", glyph: "⏱", title: "Allowed; confirmation is stale", reason: `Allowed by ${ids}. The last live check ran ${age}, longer ago than its limit.` };
      else v = { tone: "warn", glyph: "◇", title: "Allowed, not live-tested", reason: `Allowed by ${ids}. ${untestable ? "This path cannot be tested from the panel." : "Policy allows it; no check has tried it."}` };
    } else v = { tone: "unknown", glyph: "⊘", title: "Blocked", reason: "No rule permits it. Grants are additive, so no match means not allowed." };
    const exceptions = effective.exceptions.map((id) => (p.access.exceptions ?? []).find((e) => e.id === id)).filter((e): e is NonNullable<typeof e> => Boolean(e));
    verdict = {
      ...v,
      rules: rows,
      evidence: [
        { k: "Policy", v: `access.yml at ${rev7(p)} (stage ${ex2.allowed ? "2" : "1"} view)` },
        { k: "Network rules", v: effective.network.join(", ") || "none" },
        ...(ssh ? [{ k: "SSH rules", v: effective.ssh.join(", ") || "none" }] : []),
        ...(exceptions.length ? [{ k: "Exceptions", v: exceptions.map((e) => `${e.id} until ${e.expires}`).join(", ") }] : []),
        { k: "Live check", v: latest ? `${latest.id}: ${checkLabel[st].label.toLowerCase()} ${age}` : untestable ? "Not testable here" : "None has run" },
      ],
      uncertain: [...new Set(effective.uncertain)].map((u) => u.replace(/^[a-z_]+: /, "")),
      noRuleNote: matched.length ? (matched.length > 1 ? `Matched by ${matched.length} rules: removing one does not remove the access while another still matches.` : null) : `No rule connects ${src} to ${dst} for ${ssh ? `SSH as ${user}` : `${PORTS[service]?.label ?? "tcp"}/${portNum}`}.`,
    };
  }
  const from = known(q.from, sources) ?? src;
  const reachRows: VM.ReachRow[] = [];
  const blocked: string[] = [];
  for (const d of destinations.map((o) => o.value).filter((x) => x !== from)) {
    let any = false;
    for (const [sv, def] of Object.entries(PORTS)) {
      const users2 = sv === "ssh" ? users.filter((u) => explain(p.access, 2, from, d, "tcp", 22, u, tagsMap).allowed) : [""];
      const ex = explain(p.access, 2, from, d, "tcp", def.port, sv === "ssh" ? (users2[0] ?? "ubuntu") : null, tagsMap);
      if (!ex.allowed) continue;
      any = true;
      const srcHost = hostIds.includes(from) ? from : from === "group:operators" ? "operator" : null;
      const lk = srcHost ? (c.observed?.checks ?? []).find((k) => (k.source ?? k.host) === srcHost && k.target === d && k.type === (sv === "ssh" ? "ssh" : "reachability")) : undefined;
      const st = lk ? checkState(lk, sec) : "untested";
      reachRows.push({ destination: d, service: sv === "ssh" ? `SSH as ${users2.join(", ")}` : `${def.label} (${def.port})`, allowedBy: [...ex.network, ...ex.ssh], evidence: !hostIds.includes(d) || !srcHost ? badge("lock", "Not testable here") : badge(checkLabel[st].tone, checkLabel[st].label), href: accessHref({ ...query, src: from, dst: d, service: sv, user: users2[0] ?? "ubuntu" }) });
    }
    if (!any) blocked.push(d);
  }
  const rulesRows = [
    ...(p.access.grants ?? []).map((r) => ruleRow(p, r as never, "grants", c)),
    ...(p.access.ssh_rules ?? []).map((r) => ruleRow(p, r as never, "ssh_rules", c)),
    ...(p.access.legacy_rules ?? []).map((r) => ruleRow(p, r as never, "legacy_rules", c)),
  ];
  const panel = q.panel === "reach" || q.panel === "rules" || q.panel === "add" ? q.panel : "none";
  const pend = c.changes.find((x) => x.kind === "access" && ["starting", "queued", "editing", "proposed", "merged"].includes(x.stage));
  const addSources = Object.keys(p.access.groups).map((g) => ({ value: g, label: g })).concat(Object.entries(p.access.tags).filter(([, t]) => !t.legacy && t.role !== "retired" && t.role !== "capability").map(([k]) => ({ value: k, label: `${k}${hostsOf(p).filter(([, h]) => h.tags.includes(k)).length ? ` (${hostsOf(p).filter(([, h]) => h.tags.includes(k)).map(([id]) => id).join(", ")})` : ""}` })));
  const addDst = addSources.filter((o) => o.value.startsWith("tag:"));
  return {
    frame,
    query,
    sources,
    destinations,
    services: [...Object.entries(PORTS).map(([k, v]) => ({ value: k, label: `${v.label} (${v.port})` })), { value: "port", label: "Other TCP port" }],
    users: users.map((u) => ({ value: u, label: u === "root" ? "root" : u })),
    showUser: ssh,
    showPort: service === "port",
    verdict,
    whyOpen: Boolean(q.why),
    whyHref: q.why ? accessHref(query, q.panel ? { panel: q.panel } : {}) : accessHref(query, { why: "1", ...(q.panel ? { panel: q.panel } : {}) }),
    panel,
    panelHrefs: { reach: accessHref(query, { panel: "reach" }), rules: accessHref(query, { panel: "rules" }), add: accessHref(query, { panel: "add" }) },
    reachFrom: from,
    reachSources: sources.filter((o) => o.value === "group:operators" || hostIds.includes(o.value)),
    reach: { rows: reachRows, blocked },
    rules: { rows: rulesRows, note: `${rulesRows.length} rules · exceptions expire on their own` },
    add: { action: "/tailnet/review", sources: addSources, destinations: addDst, users: users.filter((u) => u !== "root").map((u) => ({ value: u, label: u })), note: "Wildcards, legacy tags, root and new accounts are never available from the panel. An access change is sent as a proposal you approve on GitHub." },
    pendingNote: pend ? `Change #${pend.id} is open. Only one access proposal can be open at a time.` : null,
  };
}

export { slug, stage2Readiness, policyBehind, freshness };

export function hostStrip(p: Projection | null, obs: TailnetObserved | null, host: string, nowSec: number): import("./model").HostTailnetStrip | null {
  if (!p || !Object.hasOwn(p.hosts.hosts, host)) return null;
  const a = assessHost(host, p.hosts.hosts[host]!, obs, obs?.checks ?? [], nowSec);
  const next = a.nextAction !== "none" ? NEXT_ACTIONS[a.nextAction]?.title : null;
  const detail = a.fresh === "fresh" ? (a.mismatches[0] ? `${SETTING_LABEL[a.mismatches[0].setting]}: repository ${a.mismatches[0].desired}, observed ${a.mismatches[0].observed}` : next ?? "Matches the repository") : a.fresh === "stale" ? "The last observation is older than 15 minutes" : "No fresh observation";
  return { badge: { tone: a.status.tone, label: a.status.label }, detail, href: `/tailnet?open=${encodeURIComponent(host)}` };
}
