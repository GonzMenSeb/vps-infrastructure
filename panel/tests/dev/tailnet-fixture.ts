import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { applyAccessEdit, applyHostEdit, parseEdit } from "../../src/tailnet/edit";
import type { FakeJenkins } from "./jenkins-fixture";
import type { PromSample } from "../../src/tailnet/observed";
import { accessSchema, hostsSchema, projectionSchema, type Projection } from "../../src/tailnet/types";
import { checkSamples, hostSamples, sample } from "../tailnet-helpers";

export type Scenario = "mixed" | "clear" | "outage";

const REPO = join(import.meta.dir, "..", "..", "..");
const sha = (n: number) => `${(0xa3f9c1e + n * 0x2f3a1).toString(16).padStart(7, "0")}${n.toString(16).padStart(33, "0")}`;

interface Device {
  hostname: string;
  tags: string[];
  ssh_mode: string;
  accept_dns: boolean;
  shields_up: boolean;
  warn: number;
  crit: number;
  fp: string;
  keyDays: number | null;
}

interface Proposal {
  id: string;
  sha: string;
  branch: string;
  edit: Record<string, unknown>;
  merged: boolean;
  applied: boolean;
}

export function syntheticProjection(rev: string): Projection {
  const hosts = hostsSchema.parse(Bun.YAML.parse(readFileSync(join(REPO, "infra/tailnet/hosts.yml"), "utf8")));
  const access = accessSchema.parse(Bun.YAML.parse(readFileSync(join(REPO, "infra/tailnet/access.yml"), "utf8")));
  hosts.hosts.jenkins = {
    kind: "managed",
    role: "ci",
    name: "jenkins",
    tags: ["tag:ci"],
    apply: "adopt",
    prefs: { ssh: { mode: "openssh" }, accept_dns: true, accept_routes: false, advertise_routes: [], advertise_exit_node: false, exit_node: "", shields_up: false },
    key: { expiry: "enabled", warn_days: 30, critical_days: 7 },
  };
  hosts.checks = [
    { id: "jenkins-sees-s1", type: "identity", source: "jenkins", target: "s1", schedule: "timer", max_age: 900 },
    { id: "s1-sees-w1", type: "reachability", source: "s1", target: "w1", schedule: "timer", max_age: 900 },
    { id: "operator-ssh-w1", type: "ssh", source: "operator", target: "w1", user: "ubuntu", schedule: "manual", max_age: 86400 },
  ];
  const p = projectionSchema.parse({ schema_version: 1, source_revision: rev, hosts, access });
  return p;
}

const accessHash = (p: Projection) => createHash("sha256").update(JSON.stringify(p.access)).digest("hex");

export class FakeTailnet {
  scenario: Scenario = "mixed";
  projection: Projection;
  readonly path: string;
  readonly proposals: Proposal[] = [];
  applied: { revision: string; at: number; sha: string };
  operatorCheckAt: number | null = null;
  private counter = 1;
  private jenkins: FakeJenkins | null = null;
  private mergedAtCounter: number | null = null;
  private device: Record<string, Device> = {};
  private github: ReturnType<typeof Bun.serve>;
  private control: ReturnType<typeof Bun.serve>;
  readonly githubUrl: string;
  readonly controlUrl: string;
  readonly log: string[] = [];

  constructor(dir: string, private now: () => number = () => Date.now()) {
    this.path = join(dir, "tailnet.json");
    this.projection = syntheticProjection(sha(this.counter));
    this.applied = { revision: this.projection.source_revision, at: Math.floor(now() / 1000) - 7200, sha: accessHash(this.projection) };
    for (const [id, h] of Object.entries(this.projection.hosts.hosts)) {
      this.device[id] = { hostname: h.name, tags: [...h.tags], ssh_mode: h.prefs.ssh.mode, accept_dns: h.prefs.accept_dns ?? false, shields_up: h.prefs.shields_up ?? false, warn: h.key.warn_days, crit: h.key.critical_days, fp: { s1: "11aa22bb", w1: "33cc44dd", jenkins: "55ee66ff" }[id] ?? "9a9a9a9a", keyDays: id === "jenkins" ? 150 : 120 };
    }
    this.render();
    this.github = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.githubFetch(req) });
    this.githubUrl = `http://127.0.0.1:${this.github.port}`;
    this.control = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.controlFetch(req) });
    this.controlUrl = `http://127.0.0.1:${this.control.port}`;
  }

  bindJenkins(j: FakeJenkins): void {
    this.jenkins = j;
  }

  setScenario(s: Scenario): void {
    this.scenario = s;
    this.operatorCheckAt = null;
  }

  render(): void {
    this.projection.source_revision = sha(++this.counter);
    writeFileSync(this.path, JSON.stringify({ ...this.projection, access_sha256: accessHash(this.projection) }));
  }

  private guard(edit: Record<string, unknown>): { ok: true } | { ok: false; message: string } {
    if (edit.base !== this.projection.source_revision) return { ok: false, message: "stale: infra/tailnet files changed on main since the review; review the change again" };
    if ((edit.kind === "hosts" || edit.kind === "hosts_proposal") && !Object.hasOwn(this.projection.hosts.hosts, String(edit.host))) return { ok: false, message: "refused: not a managed host" };
    const routed = ["name", "tags", "prefs.ssh.mode", "prefs.shields_up"].some((k) => k in ((edit.set as Record<string, unknown> | undefined) ?? {}));
    if (edit.kind === "hosts" && routed) return { ok: false, message: "refused: a routed key needs a proposal (kind hosts_proposal)" };
    const text = JSON.stringify(edit);
    if (text.includes("FAILGATE")) return { ok: false, message: "gate failed: stage 2: a policy test would fail" };
    return { ok: true };
  }

  hooks() {
    return {
      onEdit: (edit: Record<string, unknown>) => this.guard(edit),
      onDeploy: (edit: Record<string, unknown>) => this.deploy(edit),
      onProposal: (edit: Record<string, unknown>, shaValue: string, branch: string) => {
        this.proposals.push({ id: String(edit.id), sha: shaValue, branch, edit, merged: false, applied: false });
        this.log.push(`proposal ${branch}`);
      },
    };
  }

  private deploy(edit: Record<string, unknown>): void {
    if (this.proposals.some((p) => p.edit === edit)) return this.converge(edit);
    const parsed = parseEdit({ kind: "hosts", host: edit.host, set: edit.set, lockout_ack: edit.lockout_ack });
    if (!parsed.ok || parsed.value.kind !== "hosts") return;
    this.projection = applyHostEdit(this.projection, parsed.value);
    this.render();
    this.converge(edit);
    this.log.push(`deploy ${String(edit.host)}`);
  }

  private converge(edit: Record<string, unknown>): void {
    const host = String(edit.host);
    const h = this.projection.hosts.hosts[host];
    if (!h || h.apply !== "adopt") return;
    const d = this.device[host]!;
    Object.assign(d, { hostname: h.name, tags: [...h.tags], ssh_mode: h.prefs.ssh.mode, accept_dns: h.prefs.accept_dns ?? false, shields_up: h.prefs.shields_up ?? false, warn: h.key.warn_days, crit: h.key.critical_days });
  }

  merge(): boolean {
    const p = this.proposals.find((x) => !x.merged);
    if (!p) return false;
    if (p.edit.kind === "hosts_proposal") {
      const parsed = parseEdit({ kind: "hosts", host: p.edit.host, set: p.edit.set, lockout_ack: p.edit.lockout_ack });
      if (!parsed.ok || parsed.value.kind !== "hosts") return false;
      this.projection = applyHostEdit(this.projection, parsed.value);
    } else {
      const parsed = parseEdit({ kind: "access", reason: p.edit.reason, ops: p.edit.ops });
      if (!parsed.ok || parsed.value.kind !== "access") return false;
      this.projection = applyAccessEdit(this.projection, parsed.value);
    }
    p.merged = true;
    this.render();
    this.mergedAtCounter = this.counter;
    if (p.edit.kind === "hosts_proposal") this.jenkins?.runApply(this.projection.source_revision, p.edit);
    this.log.push(`merge ${p.branch}`);
    return true;
  }

  apply(): void {
    this.applied = { revision: this.projection.source_revision, at: Math.floor(this.now() / 1000), sha: accessHash(this.projection) };
    for (const p of this.proposals) if (p.merged && p.edit.kind === "access") p.applied = true;
    this.log.push("apply");
  }

  verify(): void {
    this.operatorCheckAt = Math.floor(this.now() / 1000) + 5;
    this.log.push("verify");
  }

  vector(): { status: "success"; data: { resultType: "vector"; result: { metric: Record<string, string>; value: [number, string] }[] } } | null {
    if (this.scenario === "outage") return null;
    const nowSec = Math.floor(this.now() / 1000);
    const out: PromSample[] = [];
    const mixed = this.scenario === "mixed";
    for (const [id, h] of Object.entries(this.projection.hosts.hosts)) {
      const d = { ...this.device[id]! };
      let state = "healthy";
      let action = "none";
      const settings: Record<string, { ok: boolean; desired: string; observed: string }> = {};
      if (mixed && id === "s1") {
        d.hostname = "s1-1";
        d.fp = "77aa88bb";
        state = "name_conflict";
        action = "resolve_name_conflict";
      }
      if (mixed && id === "w1") d.ssh_mode = "tailscale";
      if (mixed && id === "jenkins") d.keyDays = 9;
      const put = (k: string, desired: string, observed: string) => (settings[k] = { ok: desired === observed, desired, observed });
      put("hostname", h.name, d.hostname);
      put("tags", [...h.tags].sort().join(","), [...d.tags].sort().join(","));
      put("ssh_mode", h.prefs.ssh.mode, d.ssh_mode);
      put("accept_dns", String(h.prefs.accept_dns ?? false), String(d.accept_dns));
      put("shields_up", String(h.prefs.shields_up ?? false), String(d.shields_up));
      put("key_expiry", h.key.expiry, "enabled");
      const drift = Object.entries(settings).some(([k, s]) => !s.ok && k !== "hostname");
      if (state === "healthy" && (drift || !settings.hostname!.ok)) {
        state = "drift";
        action = "fix_drift";
      }
      const keyOk = d.warn === h.key.warn_days && d.crit === h.key.critical_days;
      if (!keyOk && state === "healthy") {
        state = "drift";
        action = "fix_drift";
      }
      out.push(...hostSamples(id, { state, action, fp: d.fp, keyDays: d.keyDays, warnDays: d.warn, critDays: d.crit, sshMode: d.ssh_mode, at: nowSec - 1, settings }));
      for (const k of ["accept_routes", "advertise_routes", "advertise_exit_node", "exit_node"]) out.push(sample("tailnet_setting_info", { host: id, setting: k, desired: "unowned", observed: "false" }, 1));
      out.push(sample("tailnet_setting_info", { host: id, setting: "key_expiry", desired: "enabled", observed: "enabled" }, 1));
    }
    out.push(...checkSamples("jenkins", "jenkins-sees-s1", "s1", "identity", mixed ? { ok: false, reason: "identity_mismatch", run: nowSec - 1 } : { ok: true, run: nowSec - 1 }));
    out.push(...checkSamples("s1", "s1-sees-w1", "w1", "reachability", mixed ? { ok: true, run: nowSec - 4000, maxAge: 900 } : { ok: true, run: nowSec - 1 }));
    const opAt = this.operatorCheckAt ?? nowSec - 3 * 3600;
    out.push(...checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: true, run: opAt, source: "operator", maxAge: 86400 }));
    out.push(sample("tailnet_policy_applied_info", { host: "s1", revision: this.applied.revision.slice(0, 7), access_sha256: this.applied.sha }, 1));
    out.push(sample("tailnet_policy_applied_timestamp_seconds", { host: "s1" }, this.applied.at));
    return { status: "success", data: { resultType: "vector", result: out.map((s) => ({ metric: s.labels, value: [nowSec, String(s.value)] as [number, string] })) } };
  }

  private githubFetch(req: Request): Response {
    const m = /^\/repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.([0-9a-f]+)$/.exec(new URL(req.url).pathname);
    if (!m) return new Response("nf", { status: 404 });
    const [, base, head] = m;
    const p = this.proposals.find((x) => x.sha === head);
    if (!p) return new Response("nf", { status: 404 });
    const rev = parseInt(base!.slice(-8), 16);
    const contains = base === "main" ? p.merged : p.merged && this.mergedAtCounter !== null && rev >= this.mergedAtCounter;
    return Response.json({ status: contains ? "behind" : "ahead" });
  }

  private async controlFetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (req.method !== "POST") return Response.json({ scenario: this.scenario, applied: this.applied, proposals: this.proposals.map((p) => ({ id: p.id, merged: p.merged, applied: p.applied })), log: this.log });
    if (u.pathname.startsWith("/scenario/")) this.setScenario(u.pathname.slice(10) as Scenario);
    else if (u.pathname === "/merge") this.merge();
    else if (u.pathname === "/apply") this.apply();
    else if (u.pathname === "/verify") this.verify();
    else if (u.pathname === "/stale") this.projection.source_revision = sha(++this.counter);
    else if (u.pathname === "/rerender") this.render();
    else if (u.pathname === "/approve") {
      this.merge();
      this.apply();
      this.verify();
    } else return new Response("nf", { status: 404 });
    return Response.json({ ok: true });
  }

  async stop(): Promise<void> {
    await this.github.stop(true);
    await this.control.stop(true);
  }
}
