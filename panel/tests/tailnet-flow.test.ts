import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { csrfFor } from "../src/auth/session";
import { loadConfig } from "../src/config";
import { start, type Running } from "../src/server";
import { startFixtureUpstreams, type FixtureUpstreams } from "./dev/fixture-upstreams";
import { REGISTRY_HOST, REGISTRY_PASSWORD, REGISTRY_USER } from "./dev/registry-fixture";

setDefaultTimeout(40_000);

let up: FixtureUpstreams;
let running: Running | null;
let dataDir: string;

beforeEach(async () => {
  up = await startFixtureUpstreams({ healthDelayMs: 0, tailnet: { runMs: 300, deployRunMs: 300 } });
  up.tailnet.setScenario("clear");
  dataDir = mkdtempSync(join(tmpdir(), "vesp-tailnet-"));
  running = null;
});
afterEach(async () => {
  await running?.stop();
  await up.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port!;
  await s.stop(true);
  return port;
}

const unescape = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
export const hidden = (html: string, name: string): string | null => {
  const tag = new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)?.[0];
  const v = tag ? /value="([^"]*)"/.exec(tag)?.[1] : undefined;
  return v === undefined ? null : unescape(v);
};

async function boot(extra: Record<string, string> = {}) {
  const port = await freePort();
  const env: Record<string, string> = {
    NODE_ENV: "test",
    DEV_AUTH_BYPASS: "1",
    PUBLIC_URL: `http://localhost:${port}`,
    PORT: String(port),
    DATA_DIR: dataDir,
    SERVICES_MANIFEST_PATH: "tests/fixtures/dev-services.json",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    GITHUB_ALLOWED_LOGIN: "owner",
    SESSION_SECRET: "x".repeat(40),
    PROMETHEUS_URL: up.promUrl,
    DOCKER_SOCKET: up.dockerSocket,
    JENKINS_URL: up.jenkins.url,
    JENKINS_USER: "admin",
    JENKINS_TOKEN: "tok",
    ZOT_URL: up.zot.url,
    ZOT_USER: REGISTRY_USER,
    ZOT_PASSWORD: REGISTRY_PASSWORD,
    TAILNET_PROJECTION_PATH: up.tailnet.path,
    TAILNET_REPO: "example-org/example-repo",
    TAILNET_GITHUB_API: up.tailnet.githubUrl,
    TAILNET_GITHUB_POLL_SECONDS: "1",
    TAILNET_TICK_MS: "150",
    TAILNET_OBSERVE_TTL_MS: "300",
    POLL_IDLE_INTERVAL_MS: "300",
    POLL_TICK_MS: "100",
    ...extra,
  };
  running = await start(env, { compose: up.compose });
  const origin = `http://localhost:${port}`;
  const cfg = loadConfig(env);
  const login = await fetch(`${running.url}/auth/dev?next=/`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const csrf = csrfFor(cfg, cookie.split("=")[1]!);
  const get = (path: string, headers: Record<string, string> = { cookie }) => fetch(`${running!.url}${path}`, { redirect: "manual", headers });
  const post = (path: string, fields: Record<string, string | string[]>, over: { csrf?: string | null; origin?: string | null } = {}) => {
    const body = new URLSearchParams();
    if (over.csrf !== null) body.set("_csrf", over.csrf ?? csrf);
    for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return fetch(`${running!.url}${path}`, { method: "POST", redirect: "manual", headers: { cookie, ...(over.origin === null ? {} : { origin: over.origin ?? origin }), "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
  };
  const flash = (res: Response) => {
    const raw = /vp_flash=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    return raw ? (JSON.parse(decodeURIComponent(raw)) as { ok: boolean; text: string }) : null;
  };
  const rows = () => {
    const db = new Database(join(dataDir, "panel.sqlite"), { readonly: true });
    try {
      return db.query<{ id: number; stage: string; kind: string; verification: string | null; message: string | null }, []>("SELECT id, stage, kind, verification, message FROM tailnet_changes ORDER BY id").all();
    } finally {
      db.close();
    }
  };
  const audit = () => {
    const db = new Database(join(dataDir, "panel.sqlite"), { readonly: true });
    try {
      return db.query<{ action: string; outcome: string; detail: string | null }, []>("SELECT action, outcome, detail FROM audit WHERE action LIKE 'tailnet.%' ORDER BY id").all();
    } finally {
      db.close();
    }
  };
  const until = async (fn: () => boolean, ms = 12_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await Bun.sleep(100);
    }
    return false;
  };
  return { origin, cookie, csrf, get, post, flash, rows, audit, until, cfg };
}

const jenkinsEdit = { kind: "hosts", host: "jenkins", warn_days: "25", critical_days: "7", ssh_mode: "openssh", accept_dns: "on", name: "jenkins", tags: ["tag:ci"] };

async function reviewAndSubmit(h: Awaited<ReturnType<typeof boot>>, fields: Record<string, string | string[]>) {
  const review = await h.post("/tailnet/review", fields);
  expect(review.status).toBe(200);
  const html = await review.text();
  const edit = hidden(html, "edit");
  const token = hidden(html, "token");
  expect(edit).not.toBeNull();
  expect(token).not.toBeNull();
  return { html, submit: () => h.post("/tailnet/submit", { edit: edit!, token: token! }) };
}

describe("the Tailnet pages are behind the session", () => {
  test("every Tailnet page redirects an anonymous visitor to the login", async () => {
    const h = await boot();
    for (const path of ["/tailnet", "/tailnet/access", "/tailnet/changes", "/tailnet/workflow", "/tailnet/hosts/jenkins/settings"]) {
      const res = await h.get(path, {});
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/login");
    }
    for (const path of ["/tailnet/review", "/tailnet/submit", "/tailnet/changes/1/revert"]) {
      const res = await fetch(`${running!.url}${path}`, { method: "POST", redirect: "manual", headers: { origin: h.origin, "content-type": "application/x-www-form-urlencoded" }, body: "" });
      expect([303, 403]).toContain(res.status);
      expect(res.headers.get("location") ?? "/login").toBe("/login");
    }
  });

  test("a POST without the CSRF token or from another origin is refused", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    expect((await h.post("/tailnet/review", jenkinsEdit, { csrf: null })).status).toBe(403);
    expect((await h.post("/tailnet/review", jenkinsEdit, { csrf: "forged" })).status).toBe(403);
    expect((await h.post("/tailnet/submit", { edit: "{}", token: "x" }, { origin: "https://evil.example.test" })).status).toBe(403);
    expect(up.jenkins.requests.filter((r) => r.method === "POST")).toEqual([]);
  });
});

describe("the host views link into the Tailnet page", () => {
  test("a managed host shows its tailnet state and a link; a panel without the projection shows nothing", async () => {
    const h = await boot();
    let html = "";
    for (let i = 0; i < 40; i++) {
      html = await (await h.get("/hosts/w1")).text();
      if (html.includes("Healthy")) break;
      await Bun.sleep(150);
    }
    expect(html).toContain('aria-label="Tailnet"');
    expect(html).toContain("Open in Tailnet");
    expect(html).toContain('href="/tailnet?open=w1"');
    expect(html).toContain("Healthy");
    await running!.stop();
    running = null;
    const bare = await boot({ TAILNET_PROJECTION_PATH: "" });
    expect(await (await bare.get("/hosts/w1")).text()).not.toContain("Open in Tailnet");
  });
});

describe("forms that answer with a page are plain browser posts", () => {
  test("every form that posts to a review route opts out of Turbo, which refuses a page in answer to a form", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    for (const path of ["/tailnet/hosts/w1/settings", "/tailnet/access?panel=add", "/tailnet/access?panel=rules"]) {
      const html = await (await h.get(path)).text();
      const forms = [...html.matchAll(/<form[^>]*method="post"[^>]*>/g)].map((m) => m[0]).filter((f) => /\/tailnet\/(review|changes)/.test(f));
      expect(forms.length, path).toBeGreaterThan(0);
      for (const f of forms) expect(f, path).toContain('data-turbo="false"');
    }
  });
});

describe("production writes ship off", () => {
  test("a reviewed change is not sent while TAILNET_WRITES is unset", async () => {
    const h = await boot();
    const r = await reviewAndSubmit(h, jenkinsEdit);
    const res = await r.submit();
    expect(res.status).toBe(303);
    expect(h.flash(res)).toMatchObject({ ok: false });
    expect(h.flash(res)!.text).toContain("Production writes are off");
    expect(up.jenkins.requests.filter((x) => x.method === "POST" && x.path.includes("panel-tailnet"))).toEqual([]);
    expect(h.rows()).toEqual([]);
    expect(h.audit().at(-1)).toMatchObject({ action: "tailnet.change", outcome: "denied" });
  });
});

describe("crafted requests never reach the job", () => {
  test("a personal client, an external host and protected keys are refused at review", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const crafted: Record<string, string | string[]>[] = [
      { ...jenkinsEdit, host: "phone" },
      { ...jenkinsEdit, host: "__proto__" },
      { kind: "access", op: "add_member", reason: "x" },
      { kind: "access", op: "add_grant", src: "*", dst: "tag:agent", proto: "tcp", ports: "22", reason: "x" },
      { kind: "access", op: "add_ssh_rule", src: "group:admins", dst: "tag:agent", users: "root", action: "accept", reason: "x" },
      { kind: "shell", cmd: "tailscale up" },
    ];
    for (const fields of crafted) {
      const res = await h.post("/tailnet/review", fields);
      expect(res.status).toBe(303);
      expect(h.flash(res)).toMatchObject({ ok: false });
    }
    const forged = await h.post("/tailnet/submit", { edit: JSON.stringify({ kind: "hosts", host: "phone", set: { name: "x" }, lockout_ack: true }), token: "forged" });
    expect(h.flash(forged)).toMatchObject({ ok: false });
    expect(h.rows()).toEqual([]);
    expect(up.jenkins.requests.filter((x) => x.method === "POST" && x.path.includes("panel-tailnet"))).toEqual([]);
  });

  test("a submit after the sign-in went stale is sent back to sign in again", async () => {
    const h = await boot({ TAILNET_WRITES: "1", SECRETS_REAUTH_SECONDS: "1" });
    const r = await reviewAndSubmit(h, jenkinsEdit);
    await Bun.sleep(1200);
    const res = await r.submit();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("/auth/dev?next=");
    expect(h.rows()).toEqual([]);
  });

  test("a revision change between review and submit makes the approval stale", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, jenkinsEdit);
    up.tailnet.render();
    const res = await r.submit();
    expect(h.flash(res)!.text).toContain("changed since you reviewed it");
    expect(h.rows()).toEqual([]);
  });

  test("revoking the Capy route takes its grant and its SSH login rule together and passes the policy tests", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const page = await (await h.get("/tailnet/access?panel=rules")).text();
    expect(page).toContain("capy-to-production-ssh,capy-ssh-production-user");
    const review = await h.post("/tailnet/review", { kind: "access", op: "revoke", rule: "capy-to-production-ssh,capy-ssh-production-user", reason: "retire the Capy route" });
    expect(review.status).toBe(200);
    const html = await review.text();
    expect(html).not.toContain("This change is blocked");
    expect(hidden(html, "edit")).toContain("capy-ssh-production-user");
  });

  test("a protected-access lockout is blocked and nothing is sent", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const review = await h.post("/tailnet/review", { kind: "access", op: "revoke", rule: "operators-ssh-agent", reason: "tidy" });
    expect(review.status).toBe(200);
    const html = await review.text();
    expect(html).toContain("Lockout blocked");
    const res = await h.post("/tailnet/submit", { edit: hidden(html, "edit")!, token: hidden(html, "token")! });
    expect(h.flash(res)!.text).toContain("Blocked");
    expect(h.rows()).toEqual([]);
  });
});

describe("the full flow against disposable infrastructure", () => {
  test("a host preference goes review, queued, applied and verified, and shows up converged", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, jenkinsEdit);
    expect(r.html).toContain("25");
    const res = await r.submit();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/tailnet/changes");
    expect(h.flash(res)).toMatchObject({ ok: true });
    expect(await h.until(() => h.rows().at(-1)?.stage === "verified")).toBe(true);
    expect(up.tailnet.projection.hosts.hosts.jenkins!.key.warn_days).toBe(25);
    expect(h.audit().map((a) => a.outcome)).toEqual(["requested", "queued", "applied", "verified"]);
    const changes = await (await h.get("/tailnet/changes")).text();
    expect(changes).toContain("jenkins");
  });

  test("a shields-up change on an adopted host is a proposal: nothing changes until the merge, then the deploy applies it and it is verified", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const fields = { ...jenkinsEdit, warn_days: "30", shields_up: "on", lockout_ack: "on", route: "main", kind: "hosts" };
    const r = await reviewAndSubmit(h, fields);
    expect(r.html).toContain("Proposal on GitHub");
    expect(r.html).toContain("needs your approval on GitHub");
    expect((await r.submit()).status).toBe(303);
    expect(await h.until(() => h.rows().at(-1)?.stage === "proposed")).toBe(true);
    expect(h.rows().at(-1)).toMatchObject({ kind: "hosts" });
    expect(up.tailnet.proposals).toHaveLength(1);
    expect(up.tailnet.proposals[0]!.edit.kind).toBe("hosts_proposal");
    expect(up.tailnet.projection.hosts.hosts.jenkins!.prefs.shields_up).toBe(false);
    await Bun.sleep(1500);
    expect(h.rows().at(-1)!.stage).toBe("proposed");
    const waiting = await (await h.get("/tailnet/changes")).text();
    expect(waiting).toContain("Waiting for your approval on GitHub");
    up.tailnet.merge();
    expect(await h.until(() => ["merged", "applied", "verified"].includes(h.rows().at(-1)?.stage ?? ""))).toBe(true);
    expect(await h.until(() => h.rows().at(-1)?.stage === "verified", 20_000)).toBe(true);
    expect(up.tailnet.projection.hosts.hosts.jenkins!.prefs.shields_up).toBe(true);
    expect(h.audit().map((a) => a.outcome)).toEqual(["requested", "queued", "merged", "applied", "verified"]);
    expect(up.tailnet.log.filter((l) => l.startsWith("deploy"))).toEqual([]);
  });

  test("a name change is a proposal too: main keeps the old name until the merge, and no direct deploy happens", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, { ...jenkinsEdit, warn_days: "30", name: "jenkins-ci", lockout_ack: "on" });
    await r.submit();
    expect(await h.until(() => h.rows().at(-1)?.stage === "proposed")).toBe(true);
    expect(up.tailnet.projection.hosts.hosts.jenkins!.name).toBe("jenkins");
    expect(up.tailnet.log.some((l) => l.startsWith("deploy"))).toBe(false);
  });

  test("a host in observe mode ends as applied with an observe-mode note, never verified", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, { kind: "hosts", host: "w1", warn_days: "21", critical_days: "7", ssh_mode: "openssh", accept_dns: "on", name: "w1", tags: ["tag:agent", "tag:agent-capable"] });
    await r.submit();
    expect(await h.until(() => h.rows().at(-1)?.stage === "applied")).toBe(true);
    await Bun.sleep(600);
    const row = h.rows().at(-1)!;
    expect(row.stage).toBe("applied");
    expect(row.verification).toBe("observe_only");
  });

  test("an access change becomes a proposal, waits for the human merge, is applied by the controller and then verified", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, { kind: "access", op: "add_grant", src: "group:admins", dst: "tag:agent", proto: "tcp", ports: "8443", reason: "admins reach the agent web UI" });
    expect((await r.submit()).status).toBe(303);
    expect(await h.until(() => h.rows().at(-1)?.stage === "proposed")).toBe(true);
    expect(up.tailnet.proposals).toHaveLength(1);
    expect(up.tailnet.projection.access.grants!.some((g) => g.id.includes("443"))).toBe(false);
    await Bun.sleep(1500);
    expect(h.rows().at(-1)!.stage).toBe("proposed");
    up.tailnet.merge();
    expect(await h.until(() => h.rows().at(-1)?.stage === "merged")).toBe(true);
    up.tailnet.apply();
    expect(await h.until(() => h.rows().at(-1)?.stage === "applied")).toBe(true);
    up.tailnet.verify();
    expect(await h.until(() => h.rows().at(-1)?.stage === "verified")).toBe(true);
    expect(h.audit().map((a) => a.outcome)).toEqual(["requested", "queued", "merged", "applied", "verified"]);
    expect(up.jenkins.requests.filter((x) => x.method === "POST" && x.path.includes("panel-tailnet"))).toHaveLength(1);
  });

  test("a stale base is refused by the job and reported as failed with its reason", async () => {
    const h = await boot({ TAILNET_WRITES: "1" });
    const r = await reviewAndSubmit(h, jenkinsEdit);
    up.tailnet.projection.source_revision = "f".repeat(40);
    const res = await r.submit();
    expect(res.status).toBe(303);
    expect(await h.until(() => ["failed", "unverified"].includes(h.rows().at(-1)?.stage ?? ""), 8000)).toBe(true);
    const row = h.rows().at(-1)!;
    expect(row.stage).toBe("failed");
    expect(row.message).toContain("nothing was changed");
  });

  test("a simulated observer outage pauses submission and says why", async () => {
    up.tailnet.setScenario("outage");
    const h = await boot({ TAILNET_WRITES: "1" });
    const page = await (await h.get("/tailnet")).text();
    expect(page.toLowerCase()).toContain("unavailable");
    const r = await reviewAndSubmit(h, jenkinsEdit);
    const res = await r.submit();
    expect(h.flash(res)).toMatchObject({ ok: false });
    expect(h.flash(res)!.text).toContain("observations");
    expect(h.rows()).toEqual([]);
  });
});
