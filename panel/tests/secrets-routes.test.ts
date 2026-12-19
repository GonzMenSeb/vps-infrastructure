import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretActions } from "../src/actions/secrets";
import { githubClient } from "../src/auth/github";
import { JenkinsClient } from "../src/collectors/jenkins";
import { DOCKER_SOURCES } from "../src/collectors/docker";
import { PROM_SOURCES } from "../src/collectors/prometheus";
import { loadConfig } from "../src/config";
import { CLEAR_SENTINEL } from "../src/secrets/values";
import { openDb } from "../src/db";
import { loadManifest, type Manifest } from "../src/manifest";
import { Poller } from "../src/poller";
import { createApp } from "../src/server";
import { Store } from "../src/store";
import { containers, df, docker, hosts, series } from "./views-fixtures";

const ORIGIN = "https://panel.example.test";
const ENV_VALUE = "env-file-gate-password";
const NEW_VALUE = "Brand-New-Gate-Pass-1";

const env = {
  PUBLIC_URL: ORIGIN,
  SERVICES_MANIFEST_PATH: "/opt/panel/services.json",
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "secret",
  GITHUB_ALLOWED_LOGIN: "owner",
  SESSION_SECRET: "x".repeat(40),
  DEV_AUTH_BYPASS: "1",
  NODE_ENV: "test",
};

let jenkins: ReturnType<typeof Bun.serve>;
let manifest: Manifest;
let root: string;
let posts: { path: string; body: string }[];
let batchDeclared = true;
let db: Database;

beforeAll(async () => {
  manifest = await loadManifest("tests/fixtures/dev-services.json");
  jenkins = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === "POST") {
        posts.push({ path: u.pathname, body: await req.text() });
        return new Response(null, { status: 201, headers: { location: "http://j.example.test/queue/item/9/" } });
      }
      if (u.pathname === "/job/panel-secrets/api/json") return Response.json({ buildable: true, property: [{ parameterDefinitions: [{ name: "VAR_NAME" }, { name: "VAR_VALUE" }, ...(batchDeclared ? [{ name: "VAR_BATCH" }] : [])] }] });
      return new Response("nf", { status: 404 });
    },
  });
  root = mkdtempSync(join(tmpdir(), "secret-routes-"));
  mkdirSync(join(root, "opt/judicabot"), { recursive: true });
  mkdirSync(join(root, "opt/decabot"), { recursive: true });
  writeFileSync(
    join(root, "opt/judicabot/.env"),
    `JUDICABOT_PASSWORD=${ENV_VALUE}\nOTHER=hidden-other\nTUTELA2_PROVEEDOR_LLM=gemini\nGEMINI_API_KEY_FILE=/run/secrets/gemini_api_key\nANTHROPIC_API_KEY=decoy-never-rendered-key\n`,
  );
  writeFileSync(join(root, "opt/decabot/.env"), "DECABOT_PASSWORD=decabot-env-pass\nGEMINI_API_KEY=gemini-env-key\n");
});
afterAll(() => {
  void jenkins.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function rig(extra: Record<string, string> = {}, withJenkins = true) {
  posts = [];
  batchDeclared = true;
  const cfg = loadConfig({ ...env, ENV_FILES_ROOT: root, ...extra });
  db = openDb(":memory:");
  const store = new Store();
  const opts = { ttlMs: 15_000, timeoutMs: 100, failureThreshold: 3, cooldownMs: 15_000 };
  const data: Record<string, unknown> = {
    [PROM_SOURCES.hosts]: hosts,
    [PROM_SOURCES.containers]: containers,
    [PROM_SOURCES.series]: series,
    [DOCKER_SOURCES.containers]: docker,
    [DOCKER_SOURCES.df]: df,
  };
  for (const name of Object.keys(data)) {
    store.register(name, async () => data[name], opts);
    await store.refresh(name);
  }
  const secrets = new SecretActions({
    client: withJenkins ? new JenkinsClient(`http://127.0.0.1:${jenkins.port}`, "admin", "tok") : null,
    db,
    manifest,
    job: cfg.SECRETS_JOB,
    applyJob: cfg.SECRETS_APPLY_JOB,
    trackTimeoutMs: 60_000,
    envRoot: cfg.ENV_FILES_ROOT,
    hashCost: 4,
  });
  const app = createApp({
    cfg,
    db,
    store,
    gh: githubClient(cfg),
    lagMs: () => 0,
    manifest,
    poller: new Poller(store, { demandWindowMs: 60_000, idleIntervalMs: 60_000, tickMs: 1000 }),
    secrets,
  });
  const res = await app.request("/auth/dev?next=/services");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const page = await (await app.request("/services/judicabot?tab=auth", { headers: { cookie } })).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)![1]!;
  const post = (path: string, o: { body?: Record<string, string>; origin?: string | null; token?: string | "none"; json?: boolean } = {}) =>
    app.request(path, {
      method: "POST",
      headers: {
        cookie,
        ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }),
        ...(o.json ? { "x-csrf-token": o.token ?? csrf } : { "content-type": "application/x-www-form-urlencoded" }),
      },
      ...(o.json ? {} : { body: new URLSearchParams({ ...(o.token === "none" ? {} : { _csrf: o.token ?? csrf }), ...(o.body ?? {}) }).toString() }),
    });
  const frame = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers: { cookie, "turbo-frame": "live", ...headers } });
  const age = (ms: number) => db.query("UPDATE sessions SET reauth_at = ?").run(Date.now() - ms);
  return { app, cookie, csrf, post, frame, age, secrets };
}

const rows = () => db.query<{ action: string; target: string; outcome: string; detail: string | null }, []>("SELECT action, target, outcome, detail FROM audit WHERE action LIKE 'secret.%' ORDER BY id").all();

describe("reveal", () => {
  test("needs a session, an origin, a csrf header and a fresh sign-in", async () => {
    const r = await rig();
    const url = "/services/judicabot/auth/JUDICABOT_PASSWORD/reveal";
    expect((await r.app.request(url, { method: "POST", headers: { origin: ORIGIN } })).status).toBe(401);
    expect((await r.post(url, { json: true, origin: null })).status).toBe(403);
    expect((await r.post(url, { json: true, token: "wrong" })).status).toBe(403);
    expect((await r.post(url, { token: "none" })).status).toBe(403);
    expect(rows()).toEqual([]);
  });

  test("returns the env file value only for a manifest key, with no-store, and audits without the value", async () => {
    const r = await rig();
    const ok = await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toEqual({ value: ENV_VALUE });
    expect(rows()).toEqual([{ action: "secret.reveal", target: "judicabot/JUDICABOT_PASSWORD", outcome: "ok", detail: null }]);
    expect(JSON.stringify(db.query("SELECT * FROM audit").all())).not.toContain(ENV_VALUE);
    for (const key of ["OTHER", "vault_judicabot_password", "nope"]) {
      const denied = await r.post(`/services/judicabot/auth/${key}/reveal`, { json: true });
      expect(denied.status).toBe(404);
      expect(JSON.stringify(await denied.json())).not.toContain("hidden-other");
    }
    expect((await r.post("/services/nope/auth/X/reveal", { json: true })).status).toBe(404);
  });

  test("a sign-in older than the limit is answered with the way back through the login, and nothing is read", async () => {
    const r = await rig();
    r.age(16 * 60_000);
    const res = await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "reauth-required", reauth: "/auth/dev?next=%2Fservices%2Fjudicabot%3Ftab%3Dauth" });
    expect(rows()).toEqual([]);
    r.age(14 * 60_000);
    expect((await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true })).status).toBe(200);
  });
});

describe("the Auth tab", () => {
  test("shows masked placeholders only, with no secret value and no csrf token in the live frame", async () => {
    const r = await rig();
    await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true });
    const frame = await (await r.frame("/services/judicabot?tab=auth")).text();
    expect(frame).toContain("••••••••••");
    expect(frame).toContain('data-secret-url-value="/services/judicabot/auth/JUDICABOT_PASSWORD/reveal"');
    expect(frame).not.toContain(ENV_VALUE);
    expect(frame).not.toContain("hidden-other");
    expect(frame).not.toContain(r.csrf);
    const full = await (await r.app.request("/services/judicabot?tab=auth", { headers: { cookie: r.cookie } })).text();
    expect(full).not.toContain(ENV_VALUE);
  });

  test("a stale sign-in disables the controls and offers the sign-in link, and the ETag follows", async () => {
    const r = await rig();
    const first = await r.frame("/services/judicabot?tab=auth");
    const etag = first.headers.get("etag")!;
    expect((await r.frame("/services/judicabot?tab=auth", { "if-none-match": etag })).status).toBe(304);
    r.age(16 * 60_000);
    const stale = await r.frame("/services/judicabot?tab=auth", { "if-none-match": etag });
    expect(stale.status).toBe(200);
    expect(stale.headers.get("etag")).not.toBe(etag);
    const body = await stale.text();
    expect(body).toContain("older than 15 minutes");
    expect(body).toContain('href="/auth/dev?next=%2Fservices%2Fjudicabot%3Ftab%3Dauth"');
    expect(body).toMatch(/data-action="secret#show" disabled=""/);
  });

  test("the edit form says which characters are allowed, and the dashboard password form does not", async () => {
    const r = await rig();
    const decabot = await (await r.frame("/services/decabot?tab=auth")).text();
    expect(decabot).toContain("12-512 characters");
    expect(decabot).toContain("Only letters, digits and . _ ~ + = : @ % ^ * ! ? , / - are allowed");
    expect(decabot).not.toContain("printable ASCII");
    const traefik = await (await r.frame("/services/traefik?tab=auth")).text();
    expect(traefik).toContain("12-72 characters, printable ASCII");
    expect(traefik).not.toContain("Only letters, digits and");
  });

  test("read-only credentials state why, and the Jenkins host service is read-only", async () => {
    const r = await rig();
    const miplata = await (await r.frame("/services/miplata?tab=auth")).text();
    expect(miplata).toContain("Postgres reads it only when it first creates its database");
    const jenkinsSvc = await (await r.frame("/services/jenkins?tab=auth")).text();
    expect(jenkinsSvc).toContain("runs on the Jenkins host");
    expect(jenkinsSvc).not.toContain('class="acct-edit"');
  });

  test("without a Jenkins connection reveal still works and editing says why it is off", async () => {
    const r = await rig({}, false);
    const body = await (await r.frame("/services/judicabot?tab=auth")).text();
    expect(body).toContain("Editing needs the Jenkins connection");
    expect((await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true })).status).toBe(200);
    const edit = await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD", { body: { value: NEW_VALUE } });
    expect(edit.status).toBe(503);
  });
});

describe("edit", () => {
  const url = "/services/decabot/auth/DECABOT_PASSWORD";

  test("needs origin, csrf and a fresh sign-in", async () => {
    const r = await rig();
    expect((await r.post(url, { body: { value: NEW_VALUE }, origin: null })).status).toBe(403);
    expect((await r.post(url, { body: { value: NEW_VALUE }, token: "wrong" })).status).toBe(403);
    expect((await r.post(url, { body: { value: NEW_VALUE }, token: "none" })).status).toBe(403);
    r.age(16 * 60_000);
    const stale = await r.post(url, { body: { value: NEW_VALUE } });
    expect(stale.status).toBe(303);
    expect(stale.headers.get("location")).toBe("/auth/dev?next=%2Fservices%2Fdecabot%3Ftab%3Dauth");
    expect(posts).toEqual([]);
  });

  test("starts the job, redirects to the tab, and shows the change as pending without the value anywhere", async () => {
    const r = await rig();
    const res = await r.post(url, { body: { value: NEW_VALUE } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/services/decabot?tab=auth");
    expect(posts).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(posts[0]!.body))).toEqual({ VAR_NAME: "vault_decabot_password", VAR_VALUE: NEW_VALUE });
    const frame = await (await r.frame("/services/decabot?tab=auth")).text();
    expect(frame).toContain("Pending");
    expect(frame).toContain("Waiting for a Jenkins executor");
    expect(frame).toContain("Locked while pending");
    expect(frame).not.toContain(NEW_VALUE);
    expect(JSON.stringify([rows(), db.query("SELECT * FROM secret_edits").all(), db.query("SELECT * FROM sessions").all()])).not.toContain(NEW_VALUE);
  });

  test("a pending change changes the ETag so a 304 cannot hide it", async () => {
    const r = await rig();
    const before = (await r.frame("/services/decabot?tab=auth")).headers.get("etag")!;
    await r.post(url, { body: { value: NEW_VALUE } });
    const after = await r.frame("/services/decabot?tab=auth", { "if-none-match": before });
    expect(after.status).toBe(200);
    r.secrets.store.update(1, { stage: "editing", edit_build: 3 }, Date.now());
    expect((await r.frame("/services/decabot?tab=auth", { "if-none-match": after.headers.get("etag")! })).status).toBe(200);
  });

  test("a value with characters the service would misread is refused with the exact reason before Jenkins is contacted", async () => {
    const r = await rig();
    const bad = await r.post(url, { body: { value: "ab$cd-1234567890" } });
    expect(bad.status).toBe(400);
    const html = await bad.text();
    expect(html).toContain("&quot;$&quot; is not allowed.");
    expect(html).toContain("may only contain letters, digits and . _ ~ + = : @ % ^ * ! ? , / -");
    expect(html).not.toContain("ab$cd");
    expect(posts).toEqual([]);
    expect(JSON.stringify(rows())).not.toContain("ab$cd");
  });

  test("rejections and conflicts render a page with the reason and change nothing", async () => {
    const r = await rig();
    const bad = await r.post(url, { body: { value: "{{ nope }}-value" } });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("template");
    const locked = await r.post("/services/miplata/auth/POSTGRES_PASSWORD", { body: { value: NEW_VALUE } });
    expect(locked.status).toBe(400);
    expect(await locked.text()).toContain("Postgres reads it only");
    const missing = await r.post("/services/decabot/auth/NOPE", { body: { value: NEW_VALUE } });
    expect(missing.status).toBe(404);
    expect(posts).toEqual([]);
    expect((await r.post(url, { body: { value: NEW_VALUE } })).status).toBe(303);
    const busy = await r.post("/services/decabot/auth/GEMINI_API_KEY", { body: { value: "gemini-key-9999" } });
    expect(busy.status).toBe(409);
    expect(await busy.text()).toContain("still pending");
  });

  test("a hash credential sends the bcrypt line and nothing else", async () => {
    const r = await rig();
    const res = await r.post("/services/traefik/auth/traefik_dashboard_auth", { body: { value: "dashboard-password-1" } });
    expect(res.status).toBe(303);
    const sent = new URLSearchParams(posts[0]!.body);
    expect(sent.get("VAR_NAME")).toBe("traefik_dashboard_auth");
    expect(sent.get("VAR_VALUE")).toMatch(/^admin:\$2y\$04\$/);
    expect(posts[0]!.body).not.toContain("dashboard-password-1");
  });
});

describe("rotate", () => {
  test("only the result pages opt out of the Turbo cache, not the ordinary pages", async () => {
    const r = await rig();
    const meta = /name="turbo-cache-control"/;
    expect(await (await r.post("/services/decabot/auth/GEMINI_API_KEY/rotate")).text()).toMatch(meta);
    expect(await (await r.app.request("/services/decabot?tab=auth", { headers: { cookie: r.cookie } })).text()).not.toMatch(meta);
  });

  test("refuses credentials that are not on the rotation list", async () => {
    const r = await rig();
    const res = await r.post("/services/decabot/auth/GEMINI_API_KEY/rotate");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("not on the rotation list");
    expect(posts).toEqual([]);
  });

  test("generates a long random value server-side, sends it, and shows it once on a no-store page", async () => {
    const r = await rig();
    const res = await r.post("/services/decabot/auth/DECABOT_PASSWORD/rotate");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    const sent = new URLSearchParams(posts[0]!.body).get("VAR_VALUE")!;
    expect(sent).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(html).toContain(`>${sent}</code>`);
    expect(html).toContain("only time the panel shows");
    expect(html).toMatch(/<meta\s+name="turbo-cache-control"\s+content="no-cache"\s*\/?>/);
    const frame = await (await r.frame("/services/decabot?tab=auth")).text();
    expect(frame).not.toContain(sent);
    expect(JSON.stringify([rows(), db.query("SELECT * FROM secret_edits").all()])).not.toContain(sent);
    const again = await r.post("/services/decabot/auth/DECABOT_PASSWORD/rotate");
    expect(again.status).toBe(409);
    expect(await again.text()).not.toContain(sent);
  });

  test("the dashboard login rotates to a random password whose hash is what Jenkins gets", async () => {
    const r = await rig();
    const html = await (await r.post("/services/traefik/auth/traefik_dashboard_auth/rotate")).text();
    const line = new URLSearchParams(posts[0]!.body).get("VAR_VALUE")!;
    const shown = /<code[^>]*data-once-target="value">([A-Za-z0-9]{24})<\/code>/.exec(html)![1]!;
    expect(line).toMatch(/^admin:\$2y\$04\$/);
    expect(await Bun.password.verify(shown, line.slice("admin:".length).replace("$2y$", "$2b$"))).toBe(true);
    expect(html).not.toContain(line);
  });
});

describe("the jobs page", () => {
  beforeEach(() => undefined);
  test("panel-secrets cannot be started by hand from the jobs page", async () => {
    const { buildJobs } = await import("../src/views/model");
    const { input } = await import("./views-fixtures");
    const base = input();
    const view = {
      baseUrl: "https://j.example.test",
      actions: true,
      ttlMs: 5000,
      noRun: ["panel-secrets"],
      snapshot: {
        data: { jobs: ["panel-secrets", "vps-deploy"], builds: [], queue: [], executors: null, parameterized: ["panel-secrets"] },
        fetchedAt: Date.now(),
        hash: "h",
        breaker: "closed",
        error: null,
      },
    } as never;
    const vm = buildJobs({ ...base, csrf: "tok", jenkins: view });
    expect(vm.jobs.find((j) => j.name === "panel-secrets")!.run).toBeNull();
    expect(vm.jobs.find((j) => j.name === "vps-deploy")!.run).not.toBeNull();
  });
});

const visibleText = (html: string) =>
  html
    .replace(/<details class="vp-hood"[\s\S]*?<\/details>/, "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("the Judicabot admin page", () => {
  const frameOf = async (r: Awaited<ReturnType<typeof rig>>) => (await r.frame("/services/judicabot?tab=auth")).text();
  const card = (html: string, id: string) => new RegExp(`<div class="vp-card[^"]*" id="vp-card-${id}">[\\s\\S]*?(?=<div class="vp-card|</section>)`).exec(html)![0];

  test("is drawn from the manifest: strip, two provider cards, the Jev card, plain labels and one footer line", async () => {
    const html = await frameOf(await rig());
    const text = visibleText(html);
    for (const t of ["Gate password", "AI provider", "Second reading", "Anthropic", "Gemini", "Jev", "Make default", "Mode", "Off", "Shadow", "Fill", "Advanced"]) expect(text).toContain(t);
    expect(html).toContain("Under the hood: how this maps to the deployment");
    expect(html).not.toContain('aria-label="Auth"><header');
    expect(html).not.toContain("Secrets rendered into the service");
    expect(html.match(/class="vp-foot"/g)).toHaveLength(1);
    expect(text).toContain("applied by a deploy: a few minutes, never live");
    expect(text).not.toContain("Showing a value reads it from the service");
    expect(html.indexOf("AI provider")).toBeLessThan(html.indexOf("Second reading"));
  });

  test("no environment variable or vault name is in the main view, only under the hood", async () => {
    const html = await frameOf(await rig());
    expect(visibleText(html)).not.toMatch(/TUTELA2_|vault_judicabot|_API_KEY_FILE|JEV_API_KEY|JUDICABOT_PASSWORD/);
    const hood = /<details class="vp-hood"[\s\S]*?<\/details>/.exec(html)![0];
    for (const t of ["TUTELA2_PROVEEDOR_LLM", "vault_judicabot_llm_provider", "ANTHROPIC_API_KEY_FILE", "GEMINI_API_KEY_FILE", "JEV_API_KEY_FILE"]) expect(hood).toContain(t);
  });

  test("the gate traffic fact and the reveal note sit in the strip, not in paragraphs of their own", async () => {
    const html = await frameOf(await rig());
    const strip = /<div class="vp-strip">[\s\S]*?<\/div>\s*<form/.exec(html)![0];
    expect(strip).toContain("No Traefik gate");
    expect(strip).toContain("hides it again after 20 seconds");
    expect(strip).toContain('action="/services/judicabot/auth/JUDICABOT_PASSWORD/rotate"');
    expect(strip).toContain("secret#show");
  });

  test("a key is write-only: its state comes from the _FILE line, and no value, path or other .env line is shown", async () => {
    const html = await frameOf(await rig());
    expect(html.match(/>\s*Configured\s*</g) ?? []).toHaveLength(1);
    expect(html.match(/>\s*Not configured\s*</g) ?? []).toHaveLength(2);
    for (const leak of ["/run/secrets", "decoy-never-rendered-key", ENV_VALUE, "hidden-other"]) expect(html).not.toContain(leak);
    expect(html).not.toContain("/auth/vault_judicabot_gemini_api_key/reveal");
    const dialogs = [...html.matchAll(/<dialog class="vp-dialog" id="vp-(?:key|rm)-[^"]+"[\s\S]*?<\/dialog>/g)].map((m) => m[0]);
    expect(dialogs).toHaveLength(4);
    for (const d of dialogs.filter((x) => x.includes('type="password"'))) expect(d).not.toMatch(/<input[^>]*type="password"[^>]*\svalue=/);
  });

  test("a setting is never revealable, and the reveal route says so", async () => {
    const r = await rig();
    for (const key of ["TUTELA2_MODELO", "TUTELA2_JEV_MODO", "vault_judicabot_gemini_api_key"]) {
      expect((await r.post(`/services/judicabot/auth/${key}/reveal`, { json: true })).status).toBe(404);
    }
    expect((await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/reveal", { json: true })).status).toBe(200);
    expect(rows().filter((x) => x.outcome === "denied")).toHaveLength(3);
  });

  test("the deployed settings are what the controls start from, and every select starts with the app default", async () => {
    const html = await frameOf(await rig());
    expect(card(html, "gemini")).toContain('class="vp-card  is-default"');
    expect(html).toMatch(/<input type="radio" name="v\.TUTELA2_PROVEEDOR_LLM" value="gemini" checked/);
    expect(html).not.toMatch(/name="v\.TUTELA2_PROVEEDOR_LLM" value="anthropic" checked/);
    const select = (id: string) => new RegExp(`<select id="vp-${id}"[\\s\\S]*?</select>`).exec(html)![0];
    expect([...select("TUTELA2_MODELO").matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])).toEqual(["", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"]);
    expect(select("TUTELA2_MODELO")).toMatch(/<option value="" selected(="")?>App default \(Sonnet 5\.5\)<\/option>/);
    expect(html).toMatch(/name="v\.TUTELA2_JEV_MODO" value="apagado" checked/);
    expect([...html.matchAll(/name="v\.TUTELA2_JEV_MODO" value="([^"]+)"/g)].map((m) => m[1])).toEqual(["apagado", "sombra", "relleno"]);
    expect(html).toContain("Gives a second opinion and changes nothing.");
    expect(html).toMatch(/<input id="vp-TUTELA2_JEV_MODELO"[^>]*placeholder="App default \(jev-latest\)"/);
  });

  test("every setting carries what the browser needs to count a change and its restart", async () => {
    const html = await frameOf(await rig());
    const fields = [...html.matchAll(/data-vp-field="([^"]+)"[^>]*data-mode="([^"]+)" data-initial="([^"]*)" data-restart="([^"]+)"/g)].map((m) => [m[1], m[2], m[3], m[4]]);
    expect(fields).toEqual([
      ["TUTELA2_PROVEEDOR_LLM", "effective", "gemini", "always"],
      ["TUTELA2_MODELO", "raw", "", "always"],
      ["TUTELA2_GEMINI_MODELO", "raw", "", "always"],
      ["TUTELA2_JEV_MODO", "effective", "apagado", "always"],
      ["TUTELA2_JEV_MODELO", "raw", "", "always"],
    ]);
    expect(html).toContain('data-controller="settings"');
    expect(html).toContain('data-settings-review-url-value="/services/judicabot/auth/review"');
  });

  test("a default provider with no key gets the warning, and the provider that has a key does not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-routes-nokey-"));
    try {
      mkdirSync(join(dir, "opt/judicabot"), { recursive: true });
      writeFileSync(join(dir, "opt/judicabot/.env"), "JUDICABOT_PASSWORD=x\nGEMINI_API_KEY_FILE=/run/secrets/gemini_api_key\n");
      const html = await frameOf(await rig({ ENV_FILES_ROOT: dir }));
      expect(card(html, "anthropic")).toContain('class="vp-card  is-default"');
      expect(card(html, "anthropic")).toContain("The default provider has no key. People will see &quot;ask your administrator&quot; until you add one");
      expect(card(html, "gemini")).not.toContain("The default provider has no key");
      expect(card(html, "anthropic")).toContain("No key yet: users must bring their own provider.");
      writeFileSync(join(dir, "opt/judicabot/.env"), "JUDICABOT_PASSWORD=x\nANTHROPIC_API_KEY_FILE=/run/secrets/a\nGEMINI_API_KEY_FILE=/run/secrets/g\n");
      expect(await frameOf(await rig({ ENV_FILES_ROOT: dir }))).not.toContain("The default provider has no key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("when the .env cannot be read the page says Unknown, guesses nothing and warns about nothing", async () => {
    const empty = mkdtempSync(join(tmpdir(), "secret-routes-empty-"));
    try {
      const html = await frameOf(await rig({ ENV_FILES_ROOT: empty }));
      expect(html.match(/>\s*Unknown\s*</g)!.length).toBe(3);
      expect(html).not.toMatch(/>\s*Configured\s*</);
      expect(html).not.toContain("The default provider has no key");
      expect(html).toContain("Unknown");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("each key has its own dialog that says what saving restarts: first key and removal do, replacing does not", async () => {
    const html = await frameOf(await rig());
    const dialog = (id: string) => new RegExp(`<dialog class="vp-dialog" id="${id}"[\\s\\S]*?</dialog>`).exec(html)![0];
    const first = dialog("vp-key-vault_judicabot_anthropic_api_key");
    expect(first).toContain("Set Anthropic key");
    expect(first).toContain("This is the first key, so Judicabot restarts once.");
    expect(first).toContain('action="/services/judicabot/auth/vault_judicabot_anthropic_api_key"');
    expect(first).toContain("Save key &amp; deploy");
    const replace = dialog("vp-key-vault_judicabot_gemini_api_key");
    expect(replace).toContain("Replace Gemini key");
    expect(replace).toContain("A key is already set, so replacing it needs no restart.");
    const remove = dialog("vp-rm-vault_judicabot_gemini_api_key");
    expect(remove).toContain("Remove Gemini key?");
    expect(remove).toContain("Removing the key restarts Judicabot once.");
    expect(remove).toContain('action="/services/judicabot/auth/vault_judicabot_gemini_api_key/clear"');
    expect(html).not.toContain('id="vp-rm-vault_judicabot_anthropic_api_key"');
    expect(replace).toContain("unapplied change(s)");
    expect(replace).toContain("a second deploy");
  });

  test("a stale sign-in keeps the page, says so once, and leaves the keys and Apply to the sign-in", async () => {
    const r = await rig();
    r.age(16 * 60_000);
    const html = await frameOf(r);
    expect(html.match(/Your sign-in is older than 15 minutes/g)).toHaveLength(1);
    expect(html).toMatch(/<button type="button" class="vp-btn[^"]*" data-action="settings#open"[^>]*disabled/);
    expect(html).toContain('<select id="vp-TUTELA2_MODELO"');
    expect(html).not.toMatch(/<select id="vp-TUTELA2_MODELO"[^>]*disabled/);
  });

  test("without a Jenkins connection the controls are off and the reason is shown", async () => {
    const html = await frameOf(await rig({}, false));
    expect(html).toContain("Editing needs the Jenkins connection");
    expect(html).toMatch(/<select id="vp-TUTELA2_MODELO"[^>]*disabled/);
  });
});

describe("reviewing and applying settings together", () => {
  const REVIEW = "/services/judicabot/auth/review";
  const BATCH = "/services/judicabot/auth/batch";
  const form = (over: Record<string, string> = {}) => ({
    "v.TUTELA2_PROVEEDOR_LLM": "gemini",
    "v.TUTELA2_MODELO": "",
    "v.TUTELA2_GEMINI_MODELO": "",
    "v.TUTELA2_JEV_MODO": "apagado",
    "v.TUTELA2_JEV_MODELO": "",
    ...over,
  });
  const changesOf = (html: string) => JSON.parse(/name="changes" value="([^"]*)"/.exec(html)![1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&")) as { id: string; value: string | null }[];
  const CHANGES = JSON.stringify([
    { id: "TUTELA2_PROVEEDOR_LLM", value: "anthropic" },
    { id: "TUTELA2_GEMINI_MODELO", value: "gemini-4-hydrogen" },
    { id: "TUTELA2_JEV_MODO", value: null },
  ]);
  const sentBatch = () => Object.fromEntries(new URLSearchParams(posts[0]!.body));

  test("the review lists what changes from what is deployed and what it restarts, and carries only those changes", async () => {
    const r = await rig();
    const res = await r.post(REVIEW, { body: form({ "v.TUTELA2_PROVEEDOR_LLM": "anthropic", "v.TUTELA2_GEMINI_MODELO": "gemini-4-hydrogen", "v.TUTELA2_JEV_MODO": "relleno" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("Review 3 changes");
    expect(html).toContain("<b>Default provider</b>: <s>Gemini</s> → Anthropic");
    expect(html).toContain("<b>Gemini model</b>: <s>App default (Gemini 4 Argon)</s> → Gemini 4 Hydrogen");
    expect(html).toContain("<b>Jev mode</b>: <s>Off</s> → Fill");
    expect(html).toContain("Applying restarts Judicabot once.");
    expect(html).toContain("One vault commit and one deploy");
    expect(html).toMatch(/Signed in \d+ min ago/);
    expect(changesOf(html)).toEqual([
      { id: "TUTELA2_PROVEEDOR_LLM", value: "anthropic" },
      { id: "TUTELA2_GEMINI_MODELO", value: "gemini-4-hydrogen" },
      { id: "TUTELA2_JEV_MODO", value: "relleno" },
    ]);
    expect(html).toContain('action="/services/judicabot/auth/batch"');
    expect(html).not.toMatch(/<button type="submit" class="vp-btn p" disabled/);
    expect(posts).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("a reset to the app default is shown as one and sent as a removal", async () => {
    const r = await rig();
    const html = await (await r.post(REVIEW, { body: form({ "v.TUTELA2_GEMINI_MODELO": "" }) })).text();
    expect(html).toContain("Nothing to apply");
    const set = await rig();
    const html2 = await (await set.post(REVIEW, { body: form({ "v.TUTELA2_JEV_MODELO": "jev-9" }) })).text();
    expect(changesOf(html2)).toEqual([{ id: "TUTELA2_JEV_MODELO", value: "jev-9" }]);
  });

  test("nothing to apply, an invalid value and a locked field are each answered in words, with no Apply button", async () => {
    const r = await rig();
    const none = await (await r.post(REVIEW, { body: form() })).text();
    expect(none).toContain("Nothing to apply");
    expect(none).not.toContain(">Apply<");
    const bad = await (await r.post(REVIEW, { body: form({ "v.TUTELA2_JEV_MODO": "encendido" }) })).text();
    expect(bad).toContain("These changes cannot be applied");
    expect(bad).toContain("Jev mode: Choose one of: apagado, sombra, relleno.");
    expect(bad).not.toContain(">Apply<");
    const chars = await (await r.post(REVIEW, { body: form({ "v.TUTELA2_JEV_MODELO": "a b;c" }) })).text();
    expect(chars).toContain("Jev model id: Use only letters, digits and . _ : / -.");
  });

  test("the review needs a session, an origin and a csrf token, but not a fresh sign-in; a stale one only disables Apply", async () => {
    const r = await rig();
    expect((await r.app.request(REVIEW, { method: "POST", headers: { origin: ORIGIN } })).status).toBe(401);
    expect((await r.post(REVIEW, { origin: null, body: form() })).status).toBe(403);
    expect((await r.post(REVIEW, { token: "wrong", body: form() })).status).toBe(403);
    expect((await r.post("/services/decabot/auth/review", { body: form() })).status).toBe(404);
    r.age(16 * 60_000);
    const html = await (await r.post(REVIEW, { body: form({ "v.TUTELA2_JEV_MODO": "sombra" }) })).text();
    expect(html).toContain("Your sign-in is older than 15 minutes.");
    expect(html).toContain("Sign in again");
    expect(html).toMatch(/<button type="submit" class="vp-btn p" disabled/);
  });

  test("applying sends ONE VAR_BATCH request with every setting, audits each variable and the batch, and redirects", async () => {
    const r = await rig();
    const res = await r.post(BATCH, { body: { changes: CHANGES } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/services/judicabot?tab=auth");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe("/job/panel-secrets/buildWithParameters");
    expect(sentBatch()).toEqual({
      VAR_BATCH: `vault_judicabot_llm_provider=anthropic\nvault_judicabot_gemini_model=gemini-4-hydrogen\nvault_judicabot_jev_mode=${CLEAR_SENTINEL}`,
    });
    expect(rows().filter((x) => x.action === "secret.batch").map((x) => x.outcome)).toEqual(["requested", "queued"]);
    expect(rows().filter((x) => x.action !== "secret.batch").map((x) => `${x.action}:${x.target}:${x.outcome}`)).toEqual([
      "secret.edit:judicabot/TUTELA2_PROVEEDOR_LLM:requested",
      "secret.edit:judicabot/TUTELA2_GEMINI_MODELO:requested",
      "secret.clear:judicabot/TUTELA2_JEV_MODO:requested",
    ]);
    expect(db.query("SELECT COUNT(DISTINCT batch_id) AS n, COUNT(*) AS c FROM secret_edits").get()).toEqual({ n: 1, c: 3 });
  });

  test("while it is pending the page shows one status line for the batch and holds every control that applies", async () => {
    const r = await rig();
    await r.post(BATCH, { body: { changes: CHANGES } });
    const html = await (await r.frame("/services/judicabot?tab=auth")).text();
    expect(html).toContain("3 settings: Default provider, Gemini model, Jev mode");
    expect(html).toContain("Waiting for a Jenkins executor");
    expect(html).toContain("A deploy is already in progress for this service. Apply when it finishes.");
    expect(html).toMatch(/data-action="settings#review"[^>]*disabled/);
    expect(html).not.toMatch(/data-settings-id-param="vp-key-vault_judicabot_gemini_api_key"[^>]*>(?!\s*Replace)[^<]*<[^>]*disabled/);
    expect((await r.post(BATCH, { body: { changes: CHANGES } })).status).toBe(409);
    expect((await r.post(`${"/services/judicabot/auth/vault_judicabot_gemini_api_key"}`, { body: { value: "k".repeat(20) } })).status).toBe(409);
    expect(posts).toHaveLength(1);
  });

  test("a key is refused in a batch, as is anything that is not a list of changes", async () => {
    const r = await rig();
    const key = await r.post(BATCH, { body: { changes: JSON.stringify([{ id: "vault_judicabot_gemini_api_key", value: "k".repeat(20) }]) } });
    expect(key.status).toBe(400);
    const text = await key.text();
    expect(text).toContain("settings only");
    expect(text).not.toContain("kkkkkkkk");
    for (const changes of ["", "nope", "{}", "[]", JSON.stringify([{ id: "TUTELA2_MODELO" }]), JSON.stringify(Array.from({ length: 13 }, () => ({ id: "TUTELA2_MODELO", value: "claude-haiku-5-5" })))]) {
      expect({ changes, status: (await r.post(BATCH, { body: { changes } })).status }).toEqual({ changes, status: 400 });
    }
    const invalid = await r.post(BATCH, { body: { changes: JSON.stringify([{ id: "TUTELA2_JEV_MODO", value: "encendido" }]) } });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("Jev mode: Choose one of: apagado, sombra, relleno.");
    expect(posts).toEqual([]);
  });

  test("applying needs origin, csrf and a fresh sign-in, and says why when Jenkins is not connected", async () => {
    const r = await rig();
    expect((await r.post(BATCH, { origin: null, body: { changes: CHANGES } })).status).toBe(403);
    expect((await r.post(BATCH, { token: "wrong", body: { changes: CHANGES } })).status).toBe(403);
    expect((await r.post(BATCH, { token: "none", body: { changes: CHANGES } })).status).toBe(403);
    expect((await r.post("/services/decabot/auth/batch", { body: { changes: CHANGES } })).status).toBe(404);
    r.age(16 * 60_000);
    const stale = await r.post(BATCH, { body: { changes: CHANGES } });
    expect(stale.status).toBe(303);
    expect(stale.headers.get("location")).toBe("/auth/dev?next=%2Fservices%2Fjudicabot%3Ftab%3Dauth");
    expect(posts).toEqual([]);
    const off = await rig({}, false);
    const res = await off.post(BATCH, { body: { changes: CHANGES } });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Editing needs the Jenkins connection");
  });

  test("until jenkins-playbook.yml has declared VAR_BATCH, applying fails closed with the way out and changes nothing", async () => {
    const r = await rig();
    batchDeclared = false;
    const res = await r.post(BATCH, { body: { changes: CHANGES } });
    expect(res.status).toBe(502);
    const html = await res.text();
    expect(html).toContain("does not declare VAR_BATCH yet");
    expect(html).toContain("jenkins-playbook.yml");
    expect(posts).toEqual([]);
    expect(db.query("SELECT stage FROM secret_edits").all()).toEqual([{ stage: "failed" }, { stage: "failed" }, { stage: "failed" }]);
    const again = await r.post(BATCH, { body: { changes: CHANGES } });
    expect(again.status).toBe(502);
  });
});

describe("judicabot settings and keys: edit and clear", () => {
  const MODEL = "/services/judicabot/auth/TUTELA2_MODELO";
  const KEY = "/services/judicabot/auth/vault_judicabot_gemini_api_key";
  const sent = () => Object.fromEntries(new URLSearchParams(posts[0]!.body));

  test("a listed choice is sent as the value, an unlisted one is refused with the list before Jenkins", async () => {
    const r = await rig();
    expect((await r.post(MODEL, { body: { value: "claude-haiku-5-5" } })).status).toBe(303);
    expect(sent()).toEqual({ VAR_NAME: "vault_judicabot_llm_model", VAR_VALUE: "claude-haiku-5-5" });
    const r2 = await rig();
    const bad = await r2.post(MODEL, { body: { value: "claude-sonnet-4" } });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("Choose one of: claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5.");
    expect(posts).toEqual([]);
  });

  test("the Jev model id keeps to its character set and length", async () => {
    const r = await rig();
    const url = "/services/judicabot/auth/TUTELA2_JEV_MODELO";
    const chars = await r.post(url, { body: { value: "bad value;" } });
    expect(chars.status).toBe(400);
    expect(await chars.text()).toContain("Use only letters, digits and . _ : / -.");
    const long = await r.post(url, { body: { value: "m".repeat(81) } });
    expect(long.status).toBe(400);
    expect(await long.text()).toContain("Use at most 80 characters.");
    expect(posts).toEqual([]);
    expect((await r.post(url, { body: { value: "jev-latest" } })).status).toBe(303);
  });

  test("a key with characters the service would misread is refused without repeating any part of it", async () => {
    const r = await rig();
    const secret = "sk-test abc$def-secret-XYZ";
    const bad = await r.post(KEY, { body: { value: secret } });
    expect(bad.status).toBe(400);
    const html = await bad.text();
    expect(html).toContain("may only contain letters, digits and");
    for (const part of ["sk-test", "abc$def", "abc&#36;def", "secret-XYZ", "&quot;$&quot;", "&quot; &quot;"]) expect(html).not.toContain(part);
    expect(posts).toEqual([]);
    expect(JSON.stringify(rows())).not.toMatch(/sk-test|abc|XYZ/);
  });

  test("a good key is sent once and is never shown, stored or audited", async () => {
    const r = await rig();
    const key = "gk-Test_key-0123456789";
    expect((await r.post(KEY, { body: { value: key } })).status).toBe(303);
    expect(sent()).toEqual({ VAR_NAME: "vault_judicabot_gemini_api_key", VAR_VALUE: key });
    const frame = await frameOfPage(r);
    expect(frame).toContain("Gemini key: saved");
    expect(frame).toContain("A deploy is already in progress for this service. Apply when it finishes.");
    expect(frame).not.toContain(key);
    expect(JSON.stringify([rows(), db.query("SELECT * FROM secret_edits").all()])).not.toContain(key);
  });

  test("removing sends the removal marker, never a value, audits secret.clear and locks the row while pending", async () => {
    const r = await rig();
    const res = await r.post(`${KEY}/clear`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/services/judicabot?tab=auth");
    expect(sent()).toEqual({ VAR_NAME: "vault_judicabot_gemini_api_key", VAR_VALUE: CLEAR_SENTINEL });
    expect(rows()).toEqual([
      { action: "secret.clear", target: "judicabot/vault_judicabot_gemini_api_key", outcome: "requested", detail: "var=vault_judicabot_gemini_api_key" },
      { action: "secret.clear", target: "judicabot/vault_judicabot_gemini_api_key", outcome: "queued", detail: "var=vault_judicabot_gemini_api_key queue=9" },
    ]);
    expect(db.query("SELECT op FROM secret_edits").all()).toEqual([{ op: "clear" }]);
    const pendingPage = await frameOfPage(r);
    expect(pendingPage).toContain("Gemini key: removed");
    expect(pendingPage).toContain("A deploy is already in progress for this service. Apply when it finishes.");
    const again = await r.post(`${KEY}/clear`);
    expect(again.status).toBe(409);
  });

  test("a setting can be reset to the app default the same way", async () => {
    const r = await rig();
    expect((await r.post("/services/judicabot/auth/TUTELA2_PROVEEDOR_LLM/clear")).status).toBe(303);
    expect(sent()).toEqual({ VAR_NAME: "vault_judicabot_llm_provider", VAR_VALUE: CLEAR_SENTINEL });
  });

  test("the gate password, other services and unknown credentials cannot be removed", async () => {
    const r = await rig();
    const gate = await r.post("/services/judicabot/auth/JUDICABOT_PASSWORD/clear");
    expect(gate.status).toBe(403);
    expect(await gate.text()).toContain("not on the removal list");
    expect((await r.post("/services/decabot/auth/DECABOT_PASSWORD/clear")).status).toBe(403);
    expect((await r.post("/services/judicabot/auth/NOPE/clear")).status).toBe(404);
    expect(posts).toEqual([]);
  });

  test("removing needs origin, csrf and a fresh sign-in, and says why when Jenkins is not connected", async () => {
    const r = await rig();
    expect((await r.post(`${KEY}/clear`, { origin: null })).status).toBe(403);
    expect((await r.post(`${KEY}/clear`, { token: "wrong" })).status).toBe(403);
    expect((await r.post(`${KEY}/clear`, { token: "none" })).status).toBe(403);
    r.age(16 * 60_000);
    const stale = await r.post(`${KEY}/clear`);
    expect(stale.status).toBe(303);
    expect(stale.headers.get("location")).toBe("/auth/dev?next=%2Fservices%2Fjudicabot%3Ftab%3Dauth");
    expect(posts).toEqual([]);
    const off = await rig({}, false);
    const res = await off.post(`${KEY}/clear`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Editing needs the Jenkins connection");
  });
});

async function frameOfPage(r: Awaited<ReturnType<typeof rig>>) {
  return (await r.frame("/services/judicabot?tab=auth")).text();
}
