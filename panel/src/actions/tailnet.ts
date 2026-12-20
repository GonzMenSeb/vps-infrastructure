import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../db";
import { JenkinsError, fetchConsole, type JenkinsClient } from "../collectors/jenkins";
import type { DesiredSource } from "../tailnet/desired";
import { affectedHosts, type Edit } from "../tailnet/edit";
import { checkState, freshness, type TailnetObserved } from "../tailnet/observed";
import { checkBinding, reviewEdit, tokenFor, type DiffLine, type Review } from "../tailnet/review";
import type { Projection } from "../tailnet/types";

export type ChangeStage = "starting" | "queued" | "editing" | "proposed" | "merged" | "deploying" | "applied" | "verified" | "unchanged" | "failed" | "unverified";
export type UiState = "queued" | "applied" | "verified" | "failed";

const ACTIVE: readonly ChangeStage[] = ["starting", "queued", "editing", "proposed", "merged", "deploying"];
const WAITING_HUMAN: readonly ChangeStage[] = ["proposed", "merged"];
const STARTING_GRACE_MS = 60_000;
export const RECENT_CHANGE_MS = 14 * 86_400_000;
export const NOT_CONFIGURED = "Changes need the Jenkins connection (JENKINS_URL, JENKINS_USER and JENKINS_TOKEN).";
export const WRITES_OFF = "Production writes are off. The panel reviews changes and shows their effect, but sends nothing until TAILNET_WRITES=1 is set after the rehearsal.";

export interface ChangeRow {
  id: number;
  created_at: number;
  updated_at: number;
  actor: string;
  kind: "hosts" | "access";
  route: "main" | "proposal";
  token: string;
  headline: string;
  revision: string;
  hosts: string;
  edit: string;
  diff: string;
  revert: string | null;
  reverts: number | null;
  observe: number;
  stage: ChangeStage;
  queue_id: number | null;
  build: number | null;
  ref: string | null;
  branch: string | null;
  deploy_build: number | null;
  done_at: number | null;
  merged_at: number | null;
  applied_at: number | null;
  applied_revision: string | null;
  verified_at: number | null;
  verification: string | null;
  message: string | null;
}

export const isActive = (r: Pick<ChangeRow, "stage">) => ACTIVE.includes(r.stage);

export function uiState(r: Pick<ChangeRow, "stage">): UiState {
  if (r.stage === "verified") return "verified";
  if (r.stage === "applied" || r.stage === "unchanged") return "applied";
  if (r.stage === "failed" || r.stage === "unverified") return "failed";
  return "queued";
}

export class ChangeStore {
  constructor(private db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tailnet_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        route TEXT NOT NULL DEFAULT 'main',
        token TEXT NOT NULL,
        headline TEXT NOT NULL,
        revision TEXT NOT NULL,
        hosts TEXT NOT NULL,
        edit TEXT NOT NULL,
        diff TEXT NOT NULL,
        revert TEXT,
        reverts INTEGER,
        observe INTEGER NOT NULL DEFAULT 0,
        stage TEXT NOT NULL,
        queue_id INTEGER,
        build INTEGER,
        ref TEXT,
        branch TEXT,
        deploy_build INTEGER,
        done_at INTEGER,
        merged_at INTEGER,
        applied_at INTEGER,
        applied_revision TEXT,
        verified_at INTEGER,
        verification TEXT,
        message TEXT
      );
      CREATE INDEX IF NOT EXISTS tailnet_changes_stage ON tailnet_changes (stage, id);
    `);
  }

  insert(r: Pick<ChangeRow, "actor" | "kind" | "route" | "token" | "headline" | "revision" | "hosts" | "edit" | "diff" | "revert" | "reverts" | "observe">, now: number): number {
    return Number(
      this.db
        .query("INSERT INTO tailnet_changes (created_at, updated_at, actor, kind, route, token, headline, revision, hosts, edit, diff, revert, reverts, observe, stage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting')")
        .run(now, now, r.actor, r.kind, r.route, r.token, r.headline, r.revision, r.hosts, r.edit, r.diff, r.revert, r.reverts, r.observe).lastInsertRowid,
    );
  }

  update(id: number, patch: Partial<Omit<ChangeRow, "id" | "created_at">>, now: number): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    const sets = [...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ");
    this.db.query(`UPDATE tailnet_changes SET ${sets} WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as string | number | null), now, id);
  }

  get(id: number): ChangeRow | null {
    return this.db.query<ChangeRow, [number]>("SELECT * FROM tailnet_changes WHERE id = ?").get(id) ?? null;
  }

  active(): ChangeRow[] {
    return this.db.query<ChangeRow, []>(`SELECT * FROM tailnet_changes WHERE stage IN (${ACTIVE.map((s) => `'${s}'`).join(",")}) ORDER BY id`).all();
  }

  recent(since: number, limit = 30): ChangeRow[] {
    return this.db.query<ChangeRow, [number, number]>("SELECT * FROM tailnet_changes WHERE updated_at >= ? OR stage IN ('starting','queued','editing','proposed','merged','deploying','applied') ORDER BY id DESC LIMIT ?").all(since, limit);
  }

  unfinished(): ChangeRow[] {
    return this.db.query<ChangeRow, []>("SELECT * FROM tailnet_changes WHERE stage = 'applied' ORDER BY id").all();
  }
}

export interface GithubReader {
  contains(ancestor: string, descendant: string): Promise<boolean | null>;
}

export interface TailnetDeps {
  client: JenkinsClient | null;
  writes: boolean;
  blocked?: string | null;
  db: Database;
  desired: DesiredSource;
  observed: () => TailnetObserved | null;
  secret: string;
  job: string;
  applyJob: string;
  github: GithubReader | null;
  reviewTtlMs: number;
  trackTimeoutMs: number;
  proposalTimeoutMs: number;
  githubPollMs: number;
  now?: () => number;
  today?: () => string;
}

export type SubmitOutcome = "queued" | "rejected" | "stale" | "busy" | "failed" | "off";

export interface SubmitResult {
  ok: boolean;
  outcome: SubmitOutcome;
  message: string;
  id?: number;
}

export type ReviewResult = { ok: true; review: Review; token: string } | { ok: false; errors: string[] };

const jobSchema = z.object({
  buildable: z.boolean().optional(),
  property: z.array(z.object({ parameterDefinitions: z.array(z.object({ name: z.string() })).optional() })).optional(),
});
const queueSchema = z.object({ cancelled: z.boolean().optional(), executable: z.object({ number: z.number() }).nullish() });
const buildSchema = z.object({ building: z.boolean().optional(), result: z.string().nullish(), description: z.string().nullish(), timestamp: z.number().optional(), duration: z.number().optional() });
const applySchema = z.object({
  builds: z.array(z.object({ number: z.number(), timestamp: z.number().optional(), duration: z.number().optional(), building: z.boolean().optional(), result: z.string().nullish(), actions: z.array(z.object({ lastBuiltRevision: z.object({ SHA1: z.string().optional() }).nullish() })).optional() })),
});

const PREFLIGHT_TREE = encodeURIComponent("buildable,property[parameterDefinitions[name]]");
const APPLY_TREE = encodeURIComponent("builds[number,timestamp,duration,building,result,actions[lastBuiltRevision[SHA1]]]{0,25}");
const COMMIT_DESCRIPTION = /^commit ([0-9a-f]{40})$/;
const BRANCH_DESCRIPTION = /^branch (panel\/tailnet-[a-z0-9]{8,40}) ([0-9a-f]{40})$/;
const REASON_LINE = /^(stale|gate failed|refused|invalid request|validation failed|push failed|not a managed host)\b[^\n]{0,180}/im;

class PreflightError extends Error {}
const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const SETTING_OF: Record<string, string> = { name: "hostname", tags: "tags", "prefs.ssh.mode": "ssh_mode", "prefs.accept_dns": "accept_dns", "prefs.shields_up": "shields_up" };

export class TailnetActions {
  readonly store: ChangeStore;
  readonly canSubmit: boolean;
  readonly blockedReason: string | null;
  private now: () => number;
  private polled = new Map<number, number>();

  constructor(private deps: TailnetDeps) {
    this.store = new ChangeStore(deps.db);
    this.now = deps.now ?? (() => Date.now());
    this.blockedReason = !deps.writes ? WRITES_OFF : !deps.client ? NOT_CONFIGURED : (deps.blocked ?? null);
    this.canSubmit = this.blockedReason === null;
    for (const row of this.store.active()) {
      if (row.stage === "starting") this.fail(row, "unverified", "The panel restarted before the request reached Jenkins, so it is not known whether it ran.");
    }
  }

  get writes(): boolean {
    return this.deps.writes;
  }

  today(): string {
    return this.deps.today?.() ?? new Date(this.now()).toISOString().slice(0, 10);
  }

  async review(actor: string, raw: unknown): Promise<ReviewResult> {
    const read = await this.deps.desired.read();
    if (!read.ok) return { ok: false, errors: [read.reason] };
    const r = reviewEdit(read.projection, this.deps.observed(), raw, this.today());
    if (!r.ok) return r;
    return { ok: true, review: r.review, token: tokenFor(this.deps.secret, actor, r.review, this.now(), this.deps.reviewTtlMs) };
  }

  async submit(actor: string, raw: unknown, token: string, opts: { reverts?: number } = {}): Promise<SubmitResult> {
    const { db } = this.deps;
    const action = opts.reverts ? "tailnet.revert" : "tailnet.change";
    const kindOf = (): string => (raw && typeof raw === "object" && "kind" in raw && typeof (raw as { kind: unknown }).kind === "string" ? (raw as { kind: string }).kind : "unknown").slice(0, 16);
    const reject = (outcome: SubmitOutcome, message: string, target = kindOf()): SubmitResult => {
      audit(db, { actor, action, target, outcome: outcome === "stale" ? "stale" : outcome === "off" ? "denied" : outcome, detail: message });
      return { ok: false, outcome, message };
    };
    if (!this.deps.writes) return reject("off", WRITES_OFF);
    if (!this.deps.client) return reject("rejected", NOT_CONFIGURED);
    if (this.deps.blocked) return reject("rejected", this.deps.blocked);
    const read = await this.deps.desired.read();
    if (!read.ok) return reject("rejected", read.reason);
    const obs = this.deps.observed();
    const reviewed = reviewEdit(read.projection, obs, raw, this.today());
    if (!reviewed.ok) return reject("rejected", reviewed.errors.join(" "));
    const review = reviewed.review;
    const target = review.edit.kind === "hosts" ? review.edit.host : "access";
    if (obs === null) return reject("rejected", "The panel cannot read tailnet observations, so it cannot bind this change to the observed device identities. Try again when the observations are back.", target);
    const binding = checkBinding(this.deps.secret, token, actor, review, this.now());
    if (!binding.ok) return reject("stale", binding.message, target);
    if (review.blocked.length) return reject("rejected", `Blocked: ${review.blocked[0]}`, target);
    const hosts = affectedHosts(read.projection, review.edit);
    const busy = this.store.active().find((r) => r.kind === review.kind && (r.kind === "access" || r.hosts.split(",").some((h) => hosts.includes(h))));
    if (busy) return reject("busy", review.kind === "access" ? "Another access proposal is still open. Merge or close it first." : `Another change to ${hosts.join(", ")} is still pending.`, target);
    const observe = review.edit.kind === "hosts" && read.projection.hosts.hosts[review.edit.host]?.apply === "observe";
    const id = this.store.insert(
      { actor, kind: review.kind, route: review.route, token: randomBytes(10).toString("hex"), headline: review.headline, revision: review.revision, hosts: hosts.join(","), edit: JSON.stringify(review.edit), diff: JSON.stringify(review.diff), revert: review.revert ? JSON.stringify(review.revert) : null, reverts: opts.reverts ?? null, observe: observe ? 1 : 0 },
      this.now(),
    );
    const row = this.store.get(id)!;
    audit(db, { actor, action, target, outcome: "requested", detail: `${review.headline}; revision=${review.revision.slice(0, 7)}; change=${id}` });
    try {
      const queueId = await this.trigger(this.editParam(row, review.edit));
      this.store.update(id, { stage: "queued", queue_id: queueId, message: null }, this.now());
      audit(db, { actor, action, target, outcome: "queued", detail: `${this.deps.job}; queue=${queueId}; change=${id}` });
      return { ok: true, outcome: "queued", message: `Sent to ${this.deps.job}.`, id };
    } catch (err) {
      const message = err instanceof PreflightError ? err.message : `Jenkins did not accept the request: ${errMessage(err)}`;
      this.store.update(id, { stage: "failed", message }, this.now());
      audit(db, { actor, action, target, outcome: "failed", detail: `${message}; change=${id}` });
      return { ok: false, outcome: "failed", message, id };
    }
  }

  editParam(row: ChangeRow, edit: Edit): string {
    const common = { schema: 1, id: row.token, actor: row.actor.slice(0, 64), base: row.revision };
    return JSON.stringify(edit.kind === "hosts" ? { ...common, kind: row.route === "proposal" ? "hosts_proposal" : "hosts", host: edit.host, set: edit.set, lockout_ack: edit.lockout_ack } : { ...common, kind: "access", reason: edit.reason, ops: edit.ops });
  }

  private async trigger(edit: string): Promise<number> {
    const { job } = this.deps;
    const client = this.deps.client!;
    const j = encodeURIComponent(job);
    let state: z.infer<typeof jobSchema>;
    try {
      state = jobSchema.parse(await client.getJson(`/job/${j}/api/json?tree=${PREFLIGHT_TREE}`));
    } catch (err) {
      if (err instanceof JenkinsError && err.status === 404) throw new PreflightError(`Jenkins has no job called ${job} yet. Apply the Jenkins playbook and reload its configuration.`);
      throw err;
    }
    if (state.buildable === false) throw new PreflightError(`${job} is disabled in Jenkins.`);
    if (!(state.property ?? []).some((p) => (p.parameterDefinitions ?? []).some((d) => d.name === "EDIT"))) throw new PreflightError(`${job} does not declare EDIT.`);
    const res = await client.request("POST", `/job/${j}/buildWithParameters`, undefined, new URLSearchParams({ EDIT: edit }));
    await res.body?.cancel();
    const queueId = Number(/\/queue\/item\/(\d+)\/?$/.exec(res.headers.get("location") ?? "")?.[1]);
    if (!Number.isInteger(queueId)) throw new PreflightError("Jenkins accepted the request but returned no queue item to follow.");
    return queueId;
  }

  private fail(row: ChangeRow, stage: ChangeStage, message: string | null, patch: Partial<ChangeRow> = {}): void {
    this.store.update(row.id, { ...patch, stage, message }, this.now());
    audit(this.deps.db, {
      actor: row.actor,
      action: row.reverts ? "tailnet.revert" : "tailnet.change",
      target: row.kind === "hosts" ? row.hosts : "access",
      outcome: stage,
      detail: [row.headline, `revision=${row.revision.slice(0, 7)}`, `change=${row.id}`, (patch.build ?? row.build) ? `${this.deps.job} #${patch.build ?? row.build}` : "", message ?? ""].filter(Boolean).join("; "),
    });
  }

  async tick(): Promise<void> {
    if (!this.deps.client) return;
    for (const row of [...this.store.active(), ...this.store.unfinished()]) {
      try {
        await this.advance(this.store.get(row.id)!);
      } catch {
        // Upstream unreachable: keep the stage and try again on the next tick until the timeout.
      }
    }
  }

  private async advance(row: ChangeRow): Promise<void> {
    const client = this.deps.client!;
    const now = this.now();
    const j = encodeURIComponent(this.deps.job);
    if (row.stage === "applied") return this.verify(row, now);
    if (row.stage === "starting") {
      if (now - row.created_at > STARTING_GRACE_MS) this.fail(row, "unverified", "The request never reported back to the panel.");
      return;
    }
    const limit = WAITING_HUMAN.includes(row.stage) ? this.deps.proposalTimeoutMs : this.deps.trackTimeoutMs;
    if (now - row.created_at > limit) {
      this.fail(row, "unverified", `Stopped following after ${Math.round(limit / 3_600_000)} hours. Check ${row.stage === "deploying" ? this.deps.applyJob : this.deps.job} in Jenkins${row.branch ? ` and ${row.branch} on GitHub` : ""}.`);
      return;
    }
    if (row.stage === "queued") {
      let q: z.infer<typeof queueSchema>;
      try {
        q = queueSchema.parse(await client.getJson(`/queue/item/${row.queue_id}/api/json?tree=cancelled,executable[number]`));
      } catch (err) {
        if (err instanceof JenkinsError && err.status === 404) this.fail(row, "unverified", "The queue item disappeared before a build number was reported.");
        else throw err;
        return;
      }
      if (q.cancelled) this.fail(row, "failed", `The ${this.deps.job} run was cancelled while waiting in the queue.`);
      else if (q.executable) this.store.update(row.id, { stage: "editing", build: q.executable.number }, now);
      return;
    }
    if (row.stage === "editing") {
      const b = buildSchema.parse(await client.getJson(`/job/${j}/${row.build}/api/json?tree=building,result,description,timestamp,duration`));
      if (b.building) return;
      if (b.result !== "SUCCESS") {
        this.fail(row, "failed", await this.jobFailure(row), {});
        return;
      }
      const desc = (b.description ?? "").trim();
      const doneAt = (b.timestamp ?? now) + (b.duration ?? 0);
      const commit = COMMIT_DESCRIPTION.exec(desc)?.[1];
      const branch = BRANCH_DESCRIPTION.exec(desc);
      if (row.route === "main" && commit) this.store.update(row.id, { stage: "deploying", ref: commit, done_at: doneAt }, now);
      else if (row.route === "proposal" && branch) this.store.update(row.id, { stage: "proposed", branch: branch[1]!, ref: branch[2]!, done_at: doneAt, message: null }, now);
      else if (desc === "unchanged") this.fail(row, "unchanged", "The files already hold these values, so nothing was committed.");
      else this.fail(row, "unverified", `${this.deps.job} #${row.build} succeeded but did not report ${row.route === "main" ? "a commit" : "a proposal branch"}.`);
      return;
    }
    if (row.stage === "deploying") {
      const apply = applySchema.parse(await client.getJson(`/job/${encodeURIComponent(this.deps.applyJob)}/api/json?tree=${APPLY_TREE}`));
      const exact = apply.builds.find((b) => (b.actions ?? []).some((a) => a.lastBuiltRevision?.SHA1 === row.ref));
      const later = exact ? undefined : apply.builds.filter((b) => row.done_at !== null && b.timestamp !== undefined && b.timestamp >= row.done_at).sort((a, b) => a.number - b.number)[0];
      const build = exact ?? later;
      if (!build) return;
      if (build.building) {
        if (row.deploy_build !== build.number) this.store.update(row.id, { deploy_build: build.number }, now);
        return;
      }
      if (build.result === "SUCCESS") this.markApplied(row, build, now);
      else this.fail(row, "failed", `The change is committed (${row.ref?.slice(0, 7)}) but ${this.deps.applyJob} #${build.number} finished as ${build.result ?? "unknown"}, so it is not applied yet.`, { deploy_build: build.number });
      return;
    }
    if (row.stage === "proposed" || row.stage === "merged") await this.followProposal(row, now);
  }

  private markApplied(row: ChangeRow, build: { number: number; timestamp?: number; duration?: number }, now: number): void {
    const at = (build.timestamp ?? now) + (build.duration ?? 0);
    this.store.update(row.id, { stage: "applied", deploy_build: build.number, applied_at: at, applied_revision: row.ref, message: row.observe ? "Recorded as desired state. The host is in observe mode, so nothing changed on it." : null, verification: row.observe ? "observe_only" : "pending" }, now);
    audit(this.deps.db, { actor: row.actor, action: row.reverts ? "tailnet.revert" : "tailnet.change", target: row.hosts, outcome: "applied", detail: `${row.headline}; change=${row.id}; ${this.deps.applyJob} #${build.number}` });
  }

  private async followDeploy(row: ChangeRow, now: number): Promise<void> {
    const gh = this.deps.github;
    const ref = row.ref;
    if (!gh || !ref) return;
    const apply = applySchema.parse(await this.deps.client!.getJson(`/job/${encodeURIComponent(this.deps.applyJob)}/api/json?tree=${APPLY_TREE}`));
    const since = row.done_at ?? 0;
    const candidates = apply.builds.filter((b) => b.timestamp !== undefined && b.timestamp >= since).sort((a, b) => a.number - b.number).slice(0, 10);
    for (const b of candidates) {
      const sha = (b.actions ?? []).map((a) => a.lastBuiltRevision?.SHA1).find((x): x is string => Boolean(x));
      if (!sha || (await gh.contains(ref, sha)) !== true) continue;
      if (b.building) {
        if (row.deploy_build !== b.number) this.store.update(row.id, { deploy_build: b.number }, now);
      } else if (b.result === "SUCCESS") this.markApplied(row, b, now);
      else this.fail(row, "failed", `The proposal is merged (${ref.slice(0, 7)}) but ${this.deps.applyJob} #${b.number} finished as ${b.result ?? "unknown"}, so it is not applied yet.`, { deploy_build: b.number });
      return;
    }
  }

  private async followProposal(row: ChangeRow, now: number): Promise<void> {
    const gh = this.deps.github;
    const ref = row.ref;
    if (!gh || !ref) return;
    const last = this.polled.get(row.id) ?? 0;
    if (now - last < this.deps.githubPollMs) return;
    this.polled.set(row.id, now);
    const obs = this.deps.observed();
    if (row.stage === "proposed") {
      const merged = await gh.contains(ref, "main");
      if (merged === true) {
        this.store.update(row.id, { stage: "merged", merged_at: now, message: null }, now);
        audit(this.deps.db, { actor: row.actor, action: "tailnet.change", target: row.kind === "hosts" ? row.hosts : "access", outcome: "merged", detail: `${row.headline}; change=${row.id}; ${row.branch ?? ""}` });
        row = this.store.get(row.id)!;
      } else return;
    }
    if (row.kind === "hosts") return this.followDeploy(row, now);
    const read = await this.deps.desired.read();
    const applied = obs?.applied;
    if (!read.ok || !applied || !read.projection.access_sha256) return;
    const included = await gh.contains(ref, read.projection.source_revision);
    if (included !== true) return;
    if (applied.accessSha !== read.projection.access_sha256) return;
    this.store.update(row.id, { stage: "applied", applied_at: (applied.appliedAt ?? now / 1000) * 1000, applied_revision: applied.revision, verification: "pending", message: null }, now);
    audit(this.deps.db, { actor: row.actor, action: "tailnet.change", target: "access", outcome: "applied", detail: `${row.headline}; change=${row.id}; applied revision ${applied.revision.slice(0, 7)}` });
  }

  private async verify(row: ChangeRow, now: number): Promise<void> {
    if (row.verification === "observe_only" || row.verification === "none") return;
    const read = await this.deps.desired.read();
    const obs = this.deps.observed();
    if (!read.ok || !obs || row.applied_at === null) return;
    const v = verification(read.projection, obs, row, now / 1000);
    if (v.state === "verified") {
      this.store.update(row.id, { stage: "verified", verified_at: now, verification: "ok", message: v.message }, now);
      audit(this.deps.db, { actor: row.actor, action: row.reverts ? "tailnet.revert" : "tailnet.change", target: row.kind === "hosts" ? row.hosts : "access", outcome: "verified", detail: `${row.headline}; change=${row.id}; ${v.message}` });
    } else if (v.state !== "pending" && (v.state !== row.verification || v.message !== row.message)) this.store.update(row.id, { verification: v.state, message: v.message }, now);
    else if (v.state === "pending" && row.message !== v.message) this.store.update(row.id, { message: v.message }, now);
  }

  private async jobFailure(row: ChangeRow): Promise<string> {
    const head = `${this.deps.job} #${row.build} did not finish successfully, so nothing was changed.`;
    try {
      const tail = await fetchConsole(this.deps.client!, this.deps.job, row.build!, -3000, { maxBytes: 3000 });
      const line = REASON_LINE.exec(tail.text)?.[0];
      return line ? `${head} ${line.trim().slice(0, 200)}` : `${head} Open its console for the reason.`;
    } catch {
      return `${head} Open its console for the reason.`;
    }
  }
}

export interface Verification {
  state: "verified" | "pending" | "failed" | "none";
  message: string;
}

export function verification(p: Projection, obs: TailnetObserved, row: ChangeRow, nowSec: number): Verification {
  const since = (row.applied_at ?? 0) / 1000;
  const hosts = row.hosts.split(",").filter(Boolean);
  const problems: string[] = [];
  let waiting = 0;
  let proved = 0;
  if (row.kind === "hosts") {
    const edit = JSON.parse(row.edit) as { set: Record<string, unknown> };
    const host = hosts[0]!;
    const o = obs.hosts[host];
    if (!o || freshness(o, nowSec) !== "fresh" || (o.observedAt ?? 0) < since) waiting++;
    else {
      for (const key of Object.keys(edit.set)) {
        const id = SETTING_OF[key];
        if (key === "key.warn_days") {
          if (o.warnSeconds === Number(edit.set[key]) * 86400) proved++;
          else problems.push(`${host} still reports a different key-expiry warning threshold`);
        } else if (key === "key.critical_days") {
          if (o.criticalSeconds === Number(edit.set[key]) * 86400) proved++;
          else problems.push(`${host} still reports a different key-expiry critical threshold`);
        } else if (id) {
          const s = o.settings[id as keyof typeof o.settings];
          if (s?.ok === true) proved++;
          else if (s?.ok === false) problems.push(`${host} still reports ${id.replace(/_/g, " ")} as ${s.observed ?? "different"}`);
          else problems.push(`${host} does not report ${id.replace(/_/g, " ")}`);
        }
      }
    }
  }
  const defined = (p.hosts.checks ?? []).filter((c) => (row.kind === "access" ? c.source === "operator" : hosts.includes(c.source) || (c.target !== undefined && hosts.includes(c.target))));
  for (const c of defined) {
    const seen = obs.checks.find((x) => x.id === c.id);
    const st = checkState(seen, nowSec);
    if (!seen || (seen.lastRun ?? 0) < since) waiting++;
    else if (st === "verified") proved++;
    else if (st === "failed") problems.push(`check ${c.id} failed: ${seen.reason ?? "unknown"}`);
    else waiting++;
  }
  if (problems.length) return { state: "failed", message: `${problems[0]!.charAt(0).toUpperCase()}${problems[0]!.slice(1)}.` };
  if (waiting) return { state: "pending", message: "Applied. Waiting for observations and peer checks that ran after the apply." };
  if (proved === 0) return { state: "none", message: "Applied. No setting or peer check covers this change, so it cannot be verified." };
  return { state: "verified", message: `${proved} observation${proved === 1 ? "" : "s"} confirm it after the apply.` };
}

export interface ChangeView {
  id: number;
  kind: ChangeRow["kind"];
  route: ChangeRow["route"];
  headline: string;
  actor: string;
  state: UiState;
  stage: ChangeStage;
  revision: string;
  hosts: string[];
  diff: DiffLine[];
  build: number | null;
  deployBuild: number | null;
  ref: string | null;
  branch: string | null;
  message: string | null;
  verification: string | null;
  observe: boolean;
  canRevert: boolean;
  reverts: number | null;
  createdAt: number;
  updatedAt: number;
  appliedAt: number | null;
  verifiedAt: number | null;
}

export function changeView(r: ChangeRow): ChangeView {
  return {
    id: r.id,
    kind: r.kind,
    route: r.route,
    headline: r.headline,
    actor: r.actor,
    state: uiState(r),
    stage: r.stage,
    revision: r.revision,
    hosts: r.hosts.split(",").filter(Boolean),
    diff: JSON.parse(r.diff) as DiffLine[],
    build: r.build,
    deployBuild: r.deploy_build,
    ref: r.ref,
    branch: r.branch,
    message: r.message,
    verification: r.verification,
    observe: r.observe === 1,
    canRevert: r.revert !== null && (r.stage === "applied" || r.stage === "verified"),
    reverts: r.reverts,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    appliedAt: r.applied_at,
    verifiedAt: r.verified_at,
  };
}
