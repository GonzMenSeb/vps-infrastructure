import type { PromClient } from "../collectors/prometheus";
import type { SourceOptions, Store } from "../store";

export const STALE_AFTER_SECONDS = 900;
export const SETTING_IDS = ["hostname", "tags", "ssh_mode", "accept_dns", "accept_routes", "advertise_routes", "advertise_exit_node", "exit_node", "shields_up", "key_expiry"] as const;
export type SettingId = (typeof SETTING_IDS)[number];

export const STATES = ["healthy", "drift", "not_installed", "daemon_down", "new_host", "key_expired", "pending_approval", "stopped", "transient_outage", "name_conflict", "identity_mismatch", "unknown"] as const;
export type HostState = (typeof STATES)[number];

export const CHECK_REASONS = ["ok", "timeout", "unreachable", "identity_mismatch", "ssh_refused", "root_allowed", "session_lost", "key_expiring", "skipped"] as const;

export interface SettingObs {
  ok: boolean | null;
  desired: string | null;
  observed: string | null;
}

export interface HostObs {
  host: string;
  observedAt: number | null;
  state: HostState | null;
  nextAction: string | null;
  backend: string | null;
  version: string | null;
  sshMode: string | null;
  fp: string | null;
  pinned: boolean | null;
  identityOk: boolean | null;
  keyExpirySeconds: number | null;
  warnSeconds: number | null;
  criticalSeconds: number | null;
  peersVisible: number | null;
  peersOnline: number | null;
  healthWarnings: number | null;
  settings: Partial<Record<SettingId, SettingObs>>;
}

export interface CheckObs {
  id: string;
  host: string;
  type: string;
  target: string;
  source: string | null;
  ok: boolean | null;
  reason: string | null;
  lastRun: number | null;
  lastOk: number | null;
  maxAge: number | null;
}

export interface PolicyApplied {
  revision: string;
  appliedAt: number | null;
  accessSha: string;
}

export interface TailnetObserved {
  hosts: Record<string, HostObs>;
  checks: CheckObs[];
  applied: PolicyApplied | null;
}

export const OBSERVED_QUERY = '{__name__=~"tailnet_.+"}';

const emptyHost = (host: string): HostObs => ({
  host,
  observedAt: null,
  state: null,
  nextAction: null,
  backend: null,
  version: null,
  sshMode: null,
  fp: null,
  pinned: null,
  identityOk: null,
  keyExpirySeconds: null,
  warnSeconds: null,
  criticalSeconds: null,
  peersVisible: null,
  peersOnline: null,
  healthWarnings: null,
  settings: {},
});

const HOST_RE = /^[a-z][a-z0-9-]{0,31}$/;
const isState = (s: string): s is HostState => (STATES as readonly string[]).includes(s);
const isSetting = (s: string): s is SettingId => (SETTING_IDS as readonly string[]).includes(s);
const bool = (v: number) => (Number.isFinite(v) ? v >= 1 : null);
const num = (v: number) => (Number.isFinite(v) ? v : null);

export interface PromSample {
  labels: Record<string, string>;
  value: number;
}

export function parseObserved(samples: PromSample[]): TailnetObserved {
  const hosts: Record<string, HostObs> = {};
  const checks = new Map<string, CheckObs>();
  let applied: PolicyApplied | null = null;
  const appliedAt = samples.find((s) => s.labels.__name__ === "tailnet_policy_applied_timestamp_seconds");
  const get = (host: string) => (hosts[host] ??= emptyHost(host));
  for (const s of samples) {
    const l = s.labels;
    const name = l.__name__ ?? "";
    if (name.startsWith("tailnet_check_")) {
      const id = l.check;
      const host = l.host ?? "";
      if (!id || !l.type || !HOST_RE.test(host)) continue;
      const key = `${host}\u0000${id}`;
      const c = checks.get(key) ?? { id, host, type: l.type, target: l.target ?? "", source: l.source ?? null, ok: null, reason: null, lastRun: null, lastOk: null, maxAge: null };
      if (name === "tailnet_check_ok") c.ok = bool(s.value);
      else if (name === "tailnet_check_last_run_timestamp_seconds") c.lastRun = num(s.value);
      else if (name === "tailnet_check_last_ok_timestamp_seconds") c.lastOk = num(s.value);
      else if (name === "tailnet_check_max_age_seconds") c.maxAge = num(s.value);
      else if (name === "tailnet_check_info") c.reason = l.reason ?? null;
      if (l.source) c.source = l.source;
      checks.set(key, c);
      continue;
    }
    if (name === "tailnet_policy_applied_info") {
      if (l.revision && /^[0-9a-f]{7,40}$/.test(l.revision) && /^[0-9a-f]{64}$/.test(l.access_sha256 ?? "") && s.value >= 1) applied = { revision: l.revision, appliedAt: appliedAt ? num(appliedAt.value) : null, accessSha: l.access_sha256! };
      continue;
    }
    const host = l.host ?? "";
    if (!HOST_RE.test(host)) continue;
    const h = get(host);
    switch (name) {
      case "tailnet_observed_timestamp_seconds":
        h.observedAt = num(s.value);
        break;
      case "tailnet_observed_state":
        if (isState(l.state ?? "") && s.value >= 1) h.state = l.state as HostState;
        break;
      case "tailnet_node_info":
        h.backend = l.backend ?? null;
        h.version = l.version ?? null;
        h.sshMode = l.ssh_mode ?? null;
        break;
      case "tailnet_identity_info":
        h.fp = l.node_id_fp && /^[0-9a-f]{8}$/.test(l.node_id_fp) ? l.node_id_fp : null;
        h.pinned = l.pinned === "1";
        break;
      case "tailnet_identity_ok":
        h.identityOk = bool(s.value);
        break;
      case "tailnet_key_expiry_seconds":
        h.keyExpirySeconds = num(s.value);
        break;
      case "tailnet_key_expiry_warn_seconds":
        h.warnSeconds = num(s.value);
        break;
      case "tailnet_key_expiry_critical_seconds":
        h.criticalSeconds = num(s.value);
        break;
      case "tailnet_peers":
        if (l.kind === "visible") h.peersVisible = num(s.value);
        else if (l.kind === "online") h.peersOnline = num(s.value);
        break;
      case "tailnet_health_warnings":
        h.healthWarnings = num(s.value);
        break;
      case "tailnet_next_action_info":
        if (s.value >= 1 && /^[a-z_]{1,48}$/.test(l.action ?? "")) h.nextAction = l.action ?? null;
        break;
      case "tailnet_setting_ok":
        if (isSetting(l.setting ?? "")) h.settings[l.setting as SettingId] = { ...(h.settings[l.setting as SettingId] ?? { desired: null, observed: null }), ok: bool(s.value) };
        break;
      case "tailnet_setting_info":
        if (isSetting(l.setting ?? "")) h.settings[l.setting as SettingId] = { ok: h.settings[l.setting as SettingId]?.ok ?? null, desired: l.desired ?? null, observed: l.observed ?? null };
        break;
    }
  }
  return { hosts, checks: [...checks.values()].sort((a, b) => a.host.localeCompare(b.host) || a.id.localeCompare(b.id)), applied };
}

export async function fetchObserved(client: PromClient, signal?: AbortSignal): Promise<TailnetObserved> {
  const samples = await client.instant(OBSERVED_QUERY, signal);
  return parseObserved(samples.map((s) => ({ labels: s.labels, value: s.value })));
}

export const TAILNET_SOURCES = { observed: "tailnet:observed" } as const;
export const TAILNET_TTL = { observedMs: 15_000 } as const;

export function registerTailnetSources(store: Store, client: PromClient, base: Omit<SourceOptions, "ttlMs">, ttlMs: number = TAILNET_TTL.observedMs): void {
  store.register(TAILNET_SOURCES.observed, (signal) => fetchObserved(client, signal), { ...base, ttlMs });
}

export type Freshness = "fresh" | "stale" | "not_reporting";

export function freshness(h: HostObs | undefined, now: number): Freshness {
  if (!h || h.observedAt === null) return "not_reporting";
  return now - h.observedAt > STALE_AFTER_SECONDS ? "stale" : "fresh";
}

export type CheckState = "verified" | "failed" | "stale" | "not_run" | "untested";

export function checkState(c: CheckObs | undefined, now: number): CheckState {
  if (!c || c.lastRun === null) return "untested";
  if (c.ok === false && c.reason === "skipped") return "not_run";
  if (c.maxAge !== null && now - c.lastRun > c.maxAge) return "stale";
  return c.ok ? "verified" : "failed";
}
