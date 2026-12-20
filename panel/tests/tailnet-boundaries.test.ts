import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";

const PANEL = join(import.meta.dir, "..");
const REPO = join(PANEL, "..");

function files(dir: string, keep: (p: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "vendor") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}

const text = (p: string) => readFileSync(p, "utf8");
const rel = (p: string) => p.slice(REPO.length + 1);
const source = files(join(PANEL, "src"), (p) => /\.(ts|tsx)$/.test(p));
const roleFiles = files(join(REPO, "roles/panel"), () => true);
const fixtureDir = join(PANEL, "tests/fixtures/tailnet");
const fixtures = [...files(join(PANEL, "tests"), (p) => /tailnet/.test(p) || p.includes("/dev/")), ...(existsSync(fixtureDir) ? files(fixtureDir, () => true) : [])];

describe("what the panel runtime never holds", () => {
  test("its configuration has no Tailscale, OAuth-client or key variable", () => {
    const keys = Object.keys(
      loadConfig({ PUBLIC_URL: "https://p.example.test", SERVICES_MANIFEST_PATH: "/x", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b", GITHUB_ALLOWED_LOGIN: "o", SESSION_SECRET: "x".repeat(32) }),
    );
    expect(keys.filter((k) => /TAILSCALE|^TS_|AUTH_?KEY|OAUTH_CLIENT|API_KEY.*TAIL|POLICY/i.test(k))).toEqual([]);
    expect(keys.filter((k) => k.startsWith("TAILNET_")).sort()).toEqual(["TAILNET_GITHUB_API", "TAILNET_GITHUB_POLL_SECONDS", "TAILNET_JOB", "TAILNET_LABEL", "TAILNET_OBSERVE_TTL_MS", "TAILNET_PROJECTION_PATH", "TAILNET_PROPOSAL_DAYS", "TAILNET_REPO", "TAILNET_REVIEW_SECONDS", "TAILNET_TICK_MS", "TAILNET_TRACK_TIMEOUT_SECONDS", "TAILNET_WRITES"].filter((k) => keys.includes(k)));
  });

  test("the panel's environment template passes no credential for the tailnet", () => {
    const env = roleFiles.filter((p) => p.endsWith("env.j2")).map(text).join("\n");
    const tailnet = env.split("\n").filter((l) => l.includes("TAILNET_"));
    expect(tailnet.length).toBeGreaterThan(5);
    expect(tailnet.join("\n")).not.toMatch(/vault_|SECRET|TOKEN|KEY|PASSWORD|OAUTH/i);
    expect(tailnet.find((l) => l.startsWith("TAILNET_WRITES"))).toBe("TAILNET_WRITES={{ panel_tailnet_writes }}");
    expect(text(join(REPO, "roles/panel/defaults/main.yml"))).toMatch(/^panel_tailnet_writes: 0$/m);
  });

  test("no panel source reaches the policy root, the enrollment tooling or a credential", () => {
    const j = (...p: string[]) => p.join("");
    const banned = new RegExp(
      [j("infra/tailnet/", "(policy|enroll)"), j("tailscale", "_acl"), j("TAILSCALE_OAUTH", "_CLIENT"), j("TAILNET_RECORD", "_CMD"), j("TAILNET_POLICY", "_ENV"), j("TAILNET_STATE", "_DIR"), j("policy", "\\.env"), j("state/tailnet", "-policy"), j("APPROVE_PLAN", "_SHA256"), j("guard", "-apply"), j("mint", "_key"), j("replace", "\\.py"), j("tailnet", "_api"), j("promote", "-playbook"), j("tailscale-enroll", "-playbook")].join("|"),
    );
    const bad = [...source, ...fixtures.filter((p) => !p.endsWith("tailnet-boundaries.test.ts"))].filter((p) => banned.test(text(p))).map(rel);
    expect(bad).toEqual([]);
    const creds = source.filter((p) => /tskey-|api\.tailscale\.com|login\.tailscale\.com/.test(text(p))).map(rel);
    expect(creds).toEqual([]);
  });

  test("the panel makes no outbound call except Prometheus, Jenkins and the public GitHub compare endpoint", () => {
    const calls = source.filter((p) => /\bfetch\b|fetcher|Bun\.connect|XMLHttpRequest/.test(text(p)) && /src\/(tailnet|actions\/tailnet|routes\/tailnet|views\/tailnet)/.test(p)).map(rel);
    expect(calls).toEqual(["panel/src/tailnet/github.ts"]);
  });

  test("the browser never receives the review secret or the raw observations", () => {
    const views = source.filter((p) => /views\/tailnet/.test(p));
    expect(views.length).toBeGreaterThan(2);
    for (const p of views) expect(text(p)).not.toMatch(/SESSION_SECRET|process\.env|JENKINS_TOKEN/);
  });
});

describe("fixtures and screenshots are synthetic", () => {
  test("no real tailnet name, address, account or key appears in the tailnet fixtures or tests", () => {
    expect(fixtures.length).toBeGreaterThan(5);
    const own = ["tailnet-boundaries.test.ts"];
    for (const p of fixtures.filter((f) => !own.some((o) => f.endsWith(o)) && /\.(ts|tsx|json)$/.test(f))) {
      const t = text(p);
      expect(t.match(/[A-Za-z0-9-]+\.ts\.net/g)?.filter((n) => !/^(tail-example|example)\.ts\.net$/.test(n)) ?? [], rel(p)).toEqual([]);
      expect(t.match(/\b100\.(?!64\.0\.)\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? [], rel(p)).toEqual([]);
      expect(t, rel(p)).not.toMatch(/tskey-|@gmail\.|@(?!example\.)[a-z0-9-]+\.(com|org|net|io)\b/i);
    }
  });
});
