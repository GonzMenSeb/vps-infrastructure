import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TailnetActions, WRITES_OFF, type GithubReader } from "../src/actions/tailnet";
import { JenkinsClient } from "../src/collectors/jenkins";
import { openDb } from "../src/db";
import { DesiredSource } from "../src/tailnet/desired";
import type { TailnetObserved } from "../src/tailnet/observed";
import { REVISION, TODAY, checkSamples, hostSamples, observed, realProjection } from "./tailnet-helpers";

const COMMIT = "1111111111111111111111111111111111111111";
const HEAD = "2222222222222222222222222222222222222222";
const APPLIED = "3333333333333333333333333333333333333333";
const SECRET = "0123456789abcdef0123456789abcdef";
const NOW_MS = Date.parse("2026-12-20T12:00:00Z");

interface Fake {
  job: Record<string, unknown> | null;
  queue: Record<string, unknown> | "gone";
  build: Record<string, unknown>;
  apply: Record<string, unknown>;
  log: string;
  posts: { path: string; body: string }[];
  unreachable: boolean;
}

let server: ReturnType<typeof Bun.serve>;
let client: JenkinsClient;
let fake: Fake;
let db: Database;
let dir: string;
let obs: TailnetObserved | null;
let clock: number;
let merged: boolean | null;
let coversApplied: boolean | null;
const asked: string[] = [];

const github: GithubReader = {
  async contains(ancestor, descendant) {
    asked.push(`${ancestor.slice(0, 4)}..${descendant.slice(0, 4)}`);
    return descendant === "main" ? merged : coversApplied;
  },
};

const jobOk = { buildable: true, property: [{ parameterDefinitions: [{ name: "EDIT" }] }] };
const fresh = (): Fake => ({ job: jobOk, queue: { executable: null }, build: { building: true }, apply: { builds: [] }, log: "", posts: [], unreachable: false });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tailnet-actions-"));
  writeFileSync(join(dir, "tailnet.json"), JSON.stringify({ ...realProjection(), access_sha256: "ab".repeat(32) }));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (fake.unreachable) return new Response("down", { status: 503 });
      if (req.method === "POST") {
        fake.posts.push({ path: u.pathname, body: await req.text() });
        return new Response(null, { status: 201, headers: { location: "http://jenkins.example.test/queue/item/88/" } });
      }
      if (u.pathname === "/job/panel-tailnet/api/json") return fake.job ? Response.json(fake.job) : new Response("nf", { status: 404 });
      if (u.pathname === "/queue/item/88/api/json") return fake.queue === "gone" ? new Response("nf", { status: 404 }) : Response.json(fake.queue);
      if (u.pathname === "/job/panel-tailnet/6/api/json") return Response.json(fake.build);
      if (u.pathname === "/job/panel-tailnet/6/logText/progressiveText") return new Response(fake.log, { headers: { "x-text-size": String(fake.log.length) } });
      if (u.pathname === "/job/vps-deploy/api/json") return Response.json(fake.apply);
      return new Response("nf", { status: 404 });
    },
  });
  client = new JenkinsClient(`http://127.0.0.1:${server.port}`, "admin", "tok");
});
afterAll(() => {
  void server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  fake = fresh();
  db = openDb(":memory:");
  clock = NOW_MS;
  merged = null;
  coversApplied = null;
  asked.length = 0;
  obs = observed(hostSamples("s1", { fp: "11aa22bb" }), hostSamples("w1", { fp: "33cc44dd", sshMode: "openssh" }));
});

const make = (o: Partial<ConstructorParameters<typeof TailnetActions>[0]> = {}) =>
  new TailnetActions({
    client,
    writes: true,
    db,
    desired: new DesiredSource(join(dir, "tailnet.json")),
    observed: () => obs,
    secret: SECRET,
    job: "panel-tailnet",
    applyJob: "vps-deploy",
    github,
    reviewTtlMs: 15 * 60_000,
    trackTimeoutMs: 40 * 60_000,
    proposalTimeoutMs: 14 * 86_400_000,
    githubPollMs: 0,
    now: () => clock,
    today: () => TODAY,
    ...o,
  });

const audits = () => db.query<{ actor: string; action: string; target: string; outcome: string; detail: string | null }, []>("SELECT actor, action, target, outcome, detail FROM audit ORDER BY id").all();

const hostEdit = { kind: "hosts", host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false };
const grant = { kind: "access", reason: "admins reach the agent web UI", ops: [{ op: "add_grant", id: "admins-https-agent", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [8443] }] };

async function submit(a: TailnetActions, raw: unknown, actor = "operator-a") {
  const r = await a.review(actor, raw);
  if (!r.ok) throw new Error(r.errors.join(" "));
  return a.submit(actor, raw, r.token);
}

describe("production writes switch", () => {
  test("a change is reviewed but nothing is sent while writes are off", async () => {
    const a = make({ writes: false });
    expect(a.canSubmit).toBe(false);
    expect(a.blockedReason).toBe(WRITES_OFF);
    const r = await a.review("operator-a", hostEdit);
    expect(r.ok).toBe(true);
    const res = await a.submit("operator-a", hostEdit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "off" });
    expect(fake.posts).toEqual([]);
    expect(a.store.active()).toEqual([]);
    expect(audits().at(-1)).toMatchObject({ action: "tailnet.change", outcome: "denied" });
  });

  test("the configuration default is off", async () => {
    const { loadConfig } = await import("../src/config");
    const env = { PUBLIC_URL: "https://p.example.test", SERVICES_MANIFEST_PATH: "/x", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b", GITHUB_ALLOWED_LOGIN: "operator-a", SESSION_SECRET: "x".repeat(32) };
    expect(loadConfig(env).tailnetWrites).toBe(false);
    expect(loadConfig({ ...env, TAILNET_WRITES: "" }).tailnetWrites).toBe(false);
    expect(loadConfig({ ...env, TAILNET_WRITES: "0" }).tailnetWrites).toBe(false);
    expect(loadConfig({ ...env, TAILNET_WRITES: "1" }).tailnetWrites).toBe(true);
  });

  test("without the Jenkins connection a change is refused, not queued", async () => {
    const a = make({ client: null });
    expect(a.canSubmit).toBe(false);
    const r = await a.review("operator-a", hostEdit);
    expect(await a.submit("operator-a", hostEdit, r.ok ? r.token : "")).toMatchObject({ ok: false, outcome: "rejected" });
  });
});

describe("what the panel sends", () => {
  test("a host change goes to the job as one EDIT parameter bound to the reviewed revision", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    expect(res).toMatchObject({ ok: true, outcome: "queued" });
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0]!.path).toBe("/job/panel-tailnet/buildWithParameters");
    const form = new URLSearchParams(fake.posts[0]!.body);
    expect([...form.keys()]).toEqual(["EDIT"]);
    const edit = JSON.parse(form.get("EDIT")!);
    expect(edit).toMatchObject({ schema: 1, kind: "hosts", actor: "operator-a", base: REVISION, host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false });
    expect(edit.id).toMatch(/^[a-z0-9]{8,40}$/);
    expect(Object.keys(edit).sort()).toEqual(["actor", "base", "host", "id", "kind", "lockout_ack", "schema", "set"]);
  });

  test("an access change is sent as ops only; the panel adds no member, tag, key or apply setting", async () => {
    const a = make();
    await submit(a, grant);
    const edit = JSON.parse(new URLSearchParams(fake.posts[0]!.body).get("EDIT")!);
    expect(edit.kind).toBe("access");
    expect(edit.ops).toHaveLength(1);
    expect(Object.keys(edit).sort()).toEqual(["actor", "base", "id", "kind", "ops", "reason", "schema"]);
    expect(JSON.stringify(edit)).not.toMatch(/oauth|secret|token|key/i);
  });

  test("the audit trail records actor, headline, revision and job without the diff values or the request body", async () => {
    const a = make();
    await submit(a, hostEdit);
    const rows = audits();
    expect(rows.map((r) => r.outcome)).toEqual(["requested", "queued"]);
    expect(rows[0]).toMatchObject({ actor: "operator-a", action: "tailnet.change", target: "w1" });
    expect(rows[0]!.detail).toContain(REVISION.slice(0, 7));
    expect(JSON.stringify(rows)).not.toContain("EDIT");
  });
});

describe("server-side rejection of crafted, stale and unauthorized requests", () => {
  const cases: [string, unknown][] = [
    ["a personal client", { kind: "hosts", host: "phone", set: { "key.warn_days": 21 }, lockout_ack: false }],
    ["an externally managed host", { kind: "hosts", host: "employer-laptop", set: { name: "x" }, lockout_ack: true }],
    ["a prototype key as the host", { kind: "hosts", host: "__proto__", set: { "key.warn_days": 21 }, lockout_ack: false }],
    ["the apply mode", { kind: "hosts", host: "s1", set: { apply: "adopt" }, lockout_ack: false }],
    ["the role", { kind: "hosts", host: "s1", set: { role: "agent" }, lockout_ack: false }],
    ["a tag outside the catalog", { kind: "hosts", host: "w1", set: { tags: ["tag:admin-everything"] }, lockout_ack: false }],
    ["a group member", { kind: "access", reason: "x", ops: [{ op: "add_member", group: "group:admins", member: "intruder" }] }],
    ["a wildcard source", { kind: "access", reason: "x", ops: [{ op: "add_grant", id: "wild", src: ["*"], dst: ["tag:agent"], proto: "tcp", ports: [22] }] }],
    ["root as an SSH user", { kind: "access", reason: "x", ops: [{ op: "add_ssh_rule", id: "rooty", src: ["group:admins"], dst: ["tag:agent"], users: ["root"], action: "accept" }] }],
    ["an arbitrary command field", { kind: "hosts", host: "w1", set: { "key.warn_days": 21 }, lockout_ack: false, command: "tailscale up" }],
  ];
  for (const [label, raw] of cases) {
    test(`rejects ${label}`, async () => {
      const a = make();
      const r = await a.review("operator-a", raw);
      expect(r.ok).toBe(false);
      const res = await a.submit("operator-a", raw, "forged");
      expect(res.ok).toBe(false);
      expect(["rejected"]).toContain(res.outcome);
      expect(fake.posts).toEqual([]);
      expect(a.store.active()).toEqual([]);
    });
  }

  test("an unauthorized session cannot reuse another session's review", async () => {
    const a = make();
    const r = await a.review("operator-a", hostEdit);
    const res = await a.submit("operator-b", hostEdit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "stale" });
    expect(fake.posts).toEqual([]);
  });

  test("a forged token, a token for another change, and an expired token are all stale", async () => {
    const a = make();
    const r = await a.review("operator-a", hostEdit);
    const token = r.ok ? r.token : "";
    expect((await a.submit("operator-a", hostEdit, `${token}x`)).outcome).toBe("stale");
    expect((await a.submit("operator-a", { ...hostEdit, set: { "key.warn_days": 22 } }, token)).outcome).toBe("stale");
    clock += 16 * 60_000;
    expect((await a.submit("operator-a", hostEdit, token)).outcome).toBe("stale");
    expect(fake.posts).toEqual([]);
  });

  test("a revision change after the review makes the approval stale and requires a new review", async () => {
    const a = make();
    const r = await a.review("operator-a", hostEdit);
    writeFileSync(join(dir, "tailnet.json"), JSON.stringify({ ...realProjection("b".repeat(40)), access_sha256: "ab".repeat(32) }));
    await Bun.sleep(5);
    const res = await a.submit("operator-a", hostEdit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "stale" });
    expect(res.message).toContain("changed since you reviewed it");
    writeFileSync(join(dir, "tailnet.json"), JSON.stringify({ ...realProjection(), access_sha256: "ab".repeat(32) }));
    await Bun.sleep(5);
    expect(fake.posts).toEqual([]);
  });

  test("a device that re-enrolled between review and submit is stale", async () => {
    const a = make();
    const r = await a.review("operator-a", hostEdit);
    obs = observed(hostSamples("s1", { fp: "11aa22bb" }), hostSamples("w1", { fp: "deadbeef", sshMode: "openssh" }));
    const res = await a.submit("operator-a", hostEdit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "stale" });
    expect(res.message).toContain("w1");
  });

  test("concurrent edits to the same host or a second open access proposal are refused", async () => {
    const a = make();
    expect((await submit(a, hostEdit)).ok).toBe(true);
    expect((await submit(a, { ...hostEdit, set: { "key.warn_days": 22 } })).outcome).toBe("busy");
    expect((await submit(a, { ...hostEdit, host: "s1" })).ok).toBe(true);
    expect((await submit(a, grant)).ok).toBe(true);
    expect((await submit(a, { ...grant, ops: [{ ...grant.ops[0], id: "second-grant", ports: [9443] }] })).outcome).toBe("busy");
  });

  test("a protected-access lockout is blocked even with a valid review", async () => {
    const a = make();
    const edit = { kind: "access", reason: "tidy", ops: [{ op: "revoke", rule: "operators-ssh-agent" }] };
    const r = await a.review("operator-a", edit);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.review.blocked.length).toBeGreaterThan(0);
    const res = await a.submit("operator-a", edit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "rejected" });
    expect(res.message).toContain("Blocked");
    expect(fake.posts).toEqual([]);
  });

  test("a lockout-prone host setting needs the acknowledgement on the request itself", async () => {
    const a = make();
    const bare = { kind: "hosts", host: "w1", set: { "prefs.ssh.mode": "tailscale" }, lockout_ack: false };
    expect((await a.review("operator-a", bare)).ok).toBe(false);
    const res = await submit(a, { ...bare, lockout_ack: true });
    expect(res.ok).toBe(true);
    expect(JSON.parse(new URLSearchParams(fake.posts[0]!.body).get("EDIT")!).lockout_ack).toBe(true);
  });

  test("with no observations the change cannot be pinned to device identities and is refused", async () => {
    const a = make();
    const r = await a.review("operator-a", hostEdit);
    obs = null;
    const res = await a.submit("operator-a", hostEdit, r.ok ? r.token : "");
    expect(res).toMatchObject({ ok: false, outcome: "rejected" });
    expect(res.message).toContain("observations");
    expect(fake.posts).toEqual([]);
  });
});

describe("failure is reported, never claimed as success", () => {
  test("Jenkins unreachable at submit shows an actionable failure and queues nothing", async () => {
    fake.unreachable = true;
    const a = make();
    const res = await submit(a, hostEdit);
    expect(res).toMatchObject({ ok: false, outcome: "failed" });
    expect(res.message).toContain("Jenkins did not accept");
    expect(a.store.get(res.id!)!.stage).toBe("failed");
    expect(audits().at(-1)!.outcome).toBe("failed");
  });

  test("a missing or disabled job is named", async () => {
    fake.job = null;
    expect((await submit(make(), hostEdit)).message).toContain("no job called panel-tailnet");
    fake.job = { buildable: false, property: [] };
    expect((await submit(make(), { ...hostEdit, host: "s1" })).message).toContain("disabled");
    fake.job = { buildable: true, property: [{ parameterDefinitions: [{ name: "OTHER" }] }] };
    expect((await submit(make(), { ...hostEdit, host: "s1", set: { "key.warn_days": 20 } })).message).toContain("does not declare EDIT");
  });

  test("a job that fails (stale base) ends as failed with the job's reason and nothing applied", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "FAILURE" };
    fake.log = "cloning\nstale: infra/tailnet/hosts.yml changed on main since the review\n";
    await a.tick();
    const row = a.store.get(res.id!)!;
    expect(row.stage).toBe("failed");
    expect(row.message).toContain("stale");
    expect(row.message).toContain("nothing was changed");
    expect(row.applied_at).toBeNull();
  });

  test("losing Jenkins while tracking keeps the stage instead of guessing", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    fake.unreachable = true;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("queued");
    clock += 41 * 60_000;
    fake.unreachable = false;
    fake.queue = "gone";
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("unverified");
  });
});

describe("host changes that can change who reaches a host go through GitHub", () => {
  const routed = { kind: "hosts", host: "w1", set: { "prefs.ssh.mode": "tailscale" }, lockout_ack: true };
  const MERGED = "4444444444444444444444444444444444444444";
  const editParam = () => JSON.parse(new URLSearchParams(fake.posts.at(-1)!.body).get("EDIT")!);

  const toProposal = async (a: TailnetActions, id: number) => {
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "SUCCESS", description: `branch panel/tailnet-abcdef12 ${HEAD}`, timestamp: clock - 4000, duration: 2000 };
    await a.tick();
    expect(a.store.get(id)!.stage).toBe("proposed");
  };

  test("the job kind follows the key set: routed keys are sent as hosts_proposal, direct keys as hosts, and the panel never lets a request choose", async () => {
    const a = make();
    await submit(a, routed);
    expect(editParam()).toMatchObject({ kind: "hosts_proposal", host: "w1", set: { "prefs.ssh.mode": "tailscale" } });
    expect(a.store.active()[0]).toMatchObject({ kind: "hosts", route: "proposal" });
    await submit(a, { kind: "hosts", host: "s1", set: { "key.warn_days": 21 }, lockout_ack: false });
    expect(editParam()).toMatchObject({ kind: "hosts", host: "s1" });
    await submit(a, { kind: "hosts", host: "jenkins", set: { name: "ci" }, lockout_ack: true }).catch(() => null);
    const crafted = { ...routed, host: "s1", route: "main" };
    const r = await a.review("operator-a", crafted);
    expect(r.ok).toBe(false);
    const sent = fake.posts.length;
    expect((await a.submit("operator-a", crafted, "forged")).ok).toBe(false);
    expect(fake.posts.length).toBe(sent);
    for (const alt of [{ ...routed, kind: "hosts_proposal" }, { ...routed, kind: "access" }, { ...routed, direct: true }]) {
      expect((await a.submit("operator-a", alt, "forged")).ok).toBe(false);
    }
    expect(fake.posts.length).toBe(sent);
  });

  test("it waits for the human merge, then for a deploy that includes it, then ends applied in observe mode", async () => {
    const a = make();
    const res = await submit(a, routed);
    await toProposal(a, res.id!);
    expect(a.store.get(res.id!)).toMatchObject({ branch: "panel/tailnet-abcdef12", ref: HEAD, route: "proposal" });
    merged = false;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("proposed");
    merged = true;
    coversApplied = false;
    fake.apply = { builds: [{ number: 8, timestamp: clock - 1000, duration: 300, building: false, result: "SUCCESS", actions: [{ lastBuiltRevision: { SHA1: "5".repeat(40) } }] }] };
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");
    expect(a.store.get(res.id!)!.deploy_build).toBeNull();
    coversApplied = true;
    fake.apply = { builds: [{ number: 9, timestamp: clock - 500, duration: 0, building: true, result: null, actions: [{ lastBuiltRevision: { SHA1: MERGED } }] }] };
    await a.tick();
    expect(a.store.get(res.id!)).toMatchObject({ stage: "merged", deploy_build: 9 });
    fake.apply = { builds: [{ number: 9, timestamp: clock - 500, duration: 700, building: false, result: "SUCCESS", actions: [{ lastBuiltRevision: { SHA1: MERGED } }] }] };
    await a.tick();
    const row = a.store.get(res.id!)!;
    expect(row).toMatchObject({ stage: "applied", verification: "observe_only", deploy_build: 9 });
    expect(row.message).toContain("observe mode");
    expect(audits().map((r) => r.outcome)).toEqual(["requested", "queued", "merged", "applied"]);
  });

  test("a deploy that includes the merge and fails leaves the change failed, not applied", async () => {
    const a = make();
    const res = await submit(a, routed);
    await toProposal(a, res.id!);
    merged = true;
    coversApplied = true;
    fake.apply = { builds: [{ number: 9, timestamp: clock, duration: 100, building: false, result: "FAILURE", actions: [{ lastBuiltRevision: { SHA1: MERGED } }] }] };
    await a.tick();
    expect(a.store.get(res.id!)).toMatchObject({ stage: "failed" });
    expect(a.store.get(res.id!)!.message).toContain("not applied yet");
  });

  test("an adopted host is verified only by an observation after the deploy that followed the merge", async () => {
    const adopt = realProjection();
    adopt.hosts.hosts.w1!.apply = "adopt";
    writeFileSync(join(dir, "adopt2.json"), JSON.stringify(adopt));
    const a = make({ desired: new DesiredSource(join(dir, "adopt2.json")) });
    const res = await submit(a, { kind: "hosts", host: "w1", set: { "prefs.shields_up": true }, lockout_ack: true });
    await toProposal(a, res.id!);
    merged = true;
    coversApplied = true;
    const deployAt = clock - 1900;
    fake.apply = { builds: [{ number: 9, timestamp: deployAt, duration: 100, building: false, result: "SUCCESS", actions: [{ lastBuiltRevision: { SHA1: MERGED } }] }] };
    await a.tick();
    expect(a.store.get(res.id!)).toMatchObject({ stage: "applied", verification: "pending" });
    const nowSec = Math.floor(clock / 1000);
    obs = observed(hostSamples("s1"), hostSamples("w1", { at: nowSec - 1, settings: { shields_up: { ok: true, desired: "true", observed: "true" } } }));
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("verified");
  });

  test("a proposal that the job refuses (stale base) ends failed with the job's reason and nothing was pushed", async () => {
    const a = make();
    const res = await submit(a, routed);
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "FAILURE" };
    fake.log = "stale: infra/tailnet files changed on main since the review\n";
    await a.tick();
    expect(a.store.get(res.id!)).toMatchObject({ stage: "failed" });
    expect(a.store.get(res.id!)!.message).toContain("stale");
  });

  test("a job that reports a commit for a proposal, or a branch for a direct change, is not believed", async () => {
    const a = make();
    const res = await submit(a, routed);
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "SUCCESS", description: `commit ${COMMIT}`, timestamp: clock - 4000, duration: 2000 };
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("unverified");
  });
});

describe("queued, applied, verified and failed are separate states", () => {
  const driveToDeploying = async (a: TailnetActions, id: number) => {
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "SUCCESS", description: `commit ${COMMIT}`, timestamp: clock - 5000, duration: 3000 };
    await a.tick();
    expect(a.store.get(id)!.stage).toBe("deploying");
  };

  test("an observe-mode host change ends as applied, not verified, and says nothing changed on the host", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    await driveToDeploying(a, res.id!);
    fake.apply = { builds: [{ number: 9, timestamp: clock - 1000, duration: 500, building: false, result: "SUCCESS", actions: [{ lastBuiltRevision: { SHA1: COMMIT } }] }] };
    await a.tick();
    const row = a.store.get(res.id!)!;
    expect(row.stage).toBe("applied");
    expect(row.verification).toBe("observe_only");
    expect(row.message).toContain("observe mode");
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("applied");
  });

  test("a deploy that fails leaves the change failed: committed, not applied", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    await driveToDeploying(a, res.id!);
    fake.apply = { builds: [{ number: 9, timestamp: clock, duration: 500, building: false, result: "FAILURE", actions: [{ lastBuiltRevision: { SHA1: COMMIT } }] }] };
    await a.tick();
    const row = a.store.get(res.id!)!;
    expect(row.stage).toBe("failed");
    expect(row.message).toContain("not applied yet");
  });

  test("an adopted host is verified only by an observation made after the apply that shows the new value", async () => {
    const adopt = realProjection();
    adopt.hosts.hosts.w1!.apply = "adopt";
    writeFileSync(join(dir, "adopt.json"), JSON.stringify(adopt));
    const a = make({ desired: new DesiredSource(join(dir, "adopt.json")) });
    const edit = { kind: "hosts", host: "w1", set: { "prefs.accept_dns": false }, lockout_ack: true };
    const res = await submit(a, edit);
    await driveToDeploying(a, res.id!);
    const doneAt = clock - 2000;
    fake.apply = { builds: [{ number: 9, timestamp: doneAt - 500, duration: 500, building: false, result: "SUCCESS", actions: [{ lastBuiltRevision: { SHA1: COMMIT } }] }] };
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("applied");
    expect(a.store.get(res.id!)!.verification).toBe("pending");
    obs = observed(hostSamples("s1"), hostSamples("w1", { at: Math.floor(doneAt / 1000) - 120, settings: { accept_dns: { ok: true, desired: "false", observed: "false" } } }));
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("applied");
    const nowSec = Math.floor(clock / 1000);
    obs = observed(hostSamples("s1"), hostSamples("w1", { at: nowSec - 1, settings: { accept_dns: { ok: false, desired: "false", observed: "true" } } }));
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("applied");
    expect(a.store.get(res.id!)!.message).toContain("still reports accept dns as true");
    obs = observed(hostSamples("s1"), hostSamples("w1", { at: nowSec - 1, settings: { accept_dns: { ok: true, desired: "false", observed: "false" } } }));
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("verified");
    expect(audits().map((r) => r.outcome)).toContain("verified");
  });

  test("an access proposal waits for the human merge, then the controller's apply, then post-apply checks", async () => {
    const withChecks = realProjection();
    withChecks.hosts.checks = [{ id: "operator-ssh-w1", type: "ssh", source: "operator", target: "w1", user: "ubuntu", schedule: "manual", max_age: 86400 }];
    writeFileSync(join(dir, "checks.json"), JSON.stringify({ ...withChecks, access_sha256: "ab".repeat(32) }));
    const a = make({ desired: new DesiredSource(join(dir, "checks.json")) });
    const edit = { kind: "access", reason: "w1 admins", ops: [{ op: "add_grant", id: "admins-https-agent", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [8443] }] };
    const res = await submit(a, edit);
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "SUCCESS", description: `branch panel/tailnet-abcdef12 ${HEAD}`, timestamp: clock - 4000, duration: 2000 };
    await a.tick();
    let row = a.store.get(res.id!)!;
    expect(row).toMatchObject({ stage: "proposed", branch: "panel/tailnet-abcdef12", ref: HEAD });
    expect(row.deploy_build).toBeNull();
    expect(fake.posts).toHaveLength(1);

    merged = false;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("proposed");
    merged = true;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");

    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");
    const appliedAt = Math.floor(clock / 1000) + 10;
    clock += 60_000;
    obs = observed(hostSamples("s1"), hostSamples("w1"));
    obs.applied = { revision: APPLIED, appliedAt, accessSha: "cd".repeat(32) };
    coversApplied = true;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");
    obs.applied = { revision: APPLIED, appliedAt, accessSha: "ab".repeat(32) };
    coversApplied = false;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("merged");
    coversApplied = true;
    await a.tick();
    row = a.store.get(res.id!)!;
    expect(row.stage).toBe("applied");
    expect(row.applied_revision).toBe(APPLIED);

    obs.checks = observed(checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: true, run: appliedAt - 600, source: "operator", maxAge: 86400 })).checks;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("applied");
    obs.checks = observed(checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: false, reason: "ssh_refused", run: appliedAt + 120, source: "operator", maxAge: 86400 })).checks;
    await a.tick();
    expect(a.store.get(res.id!)!.message).toContain("Check operator-ssh-w1 failed");
    expect(a.store.get(res.id!)!.stage).toBe("applied");
    obs.checks = observed(checkSamples("s1", "operator-ssh-w1", "w1", "ssh", { ok: true, run: appliedAt + 240, source: "operator", maxAge: 86400 })).checks;
    await a.tick();
    expect(a.store.get(res.id!)!.stage).toBe("verified");
    expect(asked.length).toBeGreaterThan(0);
  });

  test("with no peer check covering the change, an applied change is never called verified", async () => {
    const a = make();
    const res = await submit(a, grant);
    fake.queue = { executable: { number: 6 } };
    await a.tick();
    fake.build = { building: false, result: "SUCCESS", description: `branch panel/tailnet-abcdef12 ${HEAD}`, timestamp: clock, duration: 1000 };
    await a.tick();
    merged = true;
    await a.tick();
    obs!.applied = { revision: APPLIED, appliedAt: Math.floor(clock / 1000) + 5, accessSha: "ab".repeat(32) };
    coversApplied = true;
    await a.tick();
    await a.tick();
    const row = a.store.get(res.id!)!;
    expect(row.stage).toBe("applied");
    expect(row.verification).toBe("none");
    expect(row.message).toContain("cannot be verified");
  });

  test("a reviewed revert is offered only for an applied change and is itself a reviewed change", async () => {
    const a = make();
    const res = await submit(a, hostEdit);
    expect(a.store.get(res.id!)!.revert).not.toBeNull();
    const inverse = JSON.parse(a.store.get(res.id!)!.revert!);
    expect(inverse).toMatchObject({ kind: "hosts", host: "w1", set: { "key.warn_days": 30 } });
    const changed = realProjection();
    changed.hosts.hosts.w1!.key.warn_days = 21;
    writeFileSync(join(dir, "after.json"), JSON.stringify(changed));
    const after = make({ desired: new DesiredSource(join(dir, "after.json")) });
    const r = await after.review("operator-a", inverse);
    expect(r.ok).toBe(true);
    expect((await a.review("operator-a", inverse)).ok).toBe(false);
  });
});
