import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accessSchema, hostsSchema, projectionSchema, type Projection } from "../src/tailnet/types";
import { parseObserved, type PromSample, type TailnetObserved } from "../src/tailnet/observed";

const REPO = join(import.meta.dir, "..", "..");

export const REVISION = "a3f9c1e5b7d2480f9c6e1a2b3c4d5e6f70818293";
export const NOW = 1_766_200_000;
export const TODAY = "2026-12-20";

export function realProjection(rev = REVISION): Projection {
  const hosts = hostsSchema.parse(Bun.YAML.parse(readFileSync(join(REPO, "infra/tailnet/hosts.yml"), "utf8")));
  const access = accessSchema.parse(Bun.YAML.parse(readFileSync(join(REPO, "infra/tailnet/access.yml"), "utf8")));
  return projectionSchema.parse({ schema_version: 1, source_revision: rev, hosts, access });
}

export function sample(name: string, labels: Record<string, string>, value: number): PromSample {
  return { labels: { __name__: name, ...labels }, value };
}

export interface HostFixture {
  state?: string;
  at?: number;
  fp?: string;
  pinned?: boolean;
  identityOk?: boolean | null;
  keyDays?: number | null;
  warnDays?: number;
  critDays?: number;
  action?: string;
  settings?: Record<string, { ok?: boolean; desired: string; observed: string }>;
  sshMode?: string;
  peers?: [number, number];
}

export function hostSamples(host: string, f: HostFixture = {}): PromSample[] {
  const L = { host };
  const out: PromSample[] = [
    sample("tailnet_observed_timestamp_seconds", L, f.at ?? NOW - 60),
    sample("tailnet_observed_state", { ...L, state: f.state ?? "healthy" }, 1),
    sample("tailnet_node_info", { ...L, backend: "Running", version: "1.80.0", ssh_mode: f.sshMode ?? "tailscale" }, 1),
    sample("tailnet_identity_info", { ...L, node_id_fp: f.fp ?? "ab12cd34", pinned: f.pinned === false ? "0" : "1" }, 1),
    sample("tailnet_next_action_info", { ...L, action: f.action ?? "none" }, 1),
    sample("tailnet_key_expiry_warn_seconds", L, (f.warnDays ?? 30) * 86400),
    sample("tailnet_key_expiry_critical_seconds", L, (f.critDays ?? 7) * 86400),
    sample("tailnet_peers", { ...L, kind: "visible" }, f.peers?.[0] ?? 3),
    sample("tailnet_peers", { ...L, kind: "online" }, f.peers?.[1] ?? 3),
    sample("tailnet_health_warnings", L, 0),
  ];
  if (f.identityOk !== null) out.push(sample("tailnet_identity_ok", L, f.identityOk === false ? 0 : 1));
  if (f.keyDays !== null) out.push(sample("tailnet_key_expiry_seconds", L, (f.keyDays ?? 120) * 86400));
  for (const [setting, s] of Object.entries(f.settings ?? {})) {
    if (s.ok !== undefined) out.push(sample("tailnet_setting_ok", { ...L, setting }, s.ok ? 1 : 0));
    out.push(sample("tailnet_setting_info", { ...L, setting, desired: s.desired, observed: s.observed }, 1));
  }
  return out;
}

export function checkSamples(host: string, id: string, target: string, type: string, o: { ok: boolean; reason?: string; run: number; lastOk?: number | null; maxAge?: number; source?: string }): PromSample[] {
  const L = { host, check: id, target, type, ...(o.source ? { source: o.source } : {}) };
  const out = [
    sample("tailnet_check_ok", L, o.ok ? 1 : 0),
    sample("tailnet_check_last_run_timestamp_seconds", L, o.run),
    sample("tailnet_check_info", { ...L, reason: o.reason ?? (o.ok ? "ok" : "timeout") }, 1),
    sample("tailnet_check_max_age_seconds", L, o.maxAge ?? 900),
  ];
  if (o.lastOk !== null && (o.lastOk !== undefined || o.ok)) out.push(sample("tailnet_check_last_ok_timestamp_seconds", L, o.lastOk ?? o.run));
  return out;
}

export const observed = (...groups: PromSample[][]): TailnetObserved => parseObserved(groups.flat());

export function healthyObserved(): TailnetObserved {
  return observed(hostSamples("s1", { fp: "11aa22bb" }), hostSamples("w1", { fp: "33cc44dd", sshMode: "openssh" }));
}
