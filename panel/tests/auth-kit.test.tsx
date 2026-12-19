import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, type Manifest } from "../src/manifest";
import type { Deployed } from "../src/secrets/deployed";
import { AuthTab } from "../src/views/auth-tab";
import { buildAuthTab, type SecretsView } from "../src/views/auth-model";
import { fullSources, render } from "./views-fixtures";

// A service that is not Judicabot, described only by a manifest entry: the page needs no view code.
const DEMO = {
  id: "demo",
  name: "Demo App",
  role: "demo",
  tags: ["demo"],
  playbook: "playbook.yml",
  host: "vps",
  dir: "/opt/demo",
  containers: ["demo"],
  images: [],
  hostname: "demo.web.example.test",
  jenkins_job: "vps-deploy",
  db: [],
  core: false,
  auth: {
    kind: "env",
    vault_vars: ["vault_demo_flag", "vault_demo_note", "vault_decabot_gemini_api_key", "vault_demo_key"],
    env_keys: ["DEMO_FLAG", "DEMO_NOTE", "GEMINI_API_KEY"],
    env_vars: { DEMO_FLAG: "vault_demo_flag", DEMO_NOTE: "vault_demo_note", GEMINI_API_KEY: "vault_decabot_gemini_api_key" },
    sections: [
      {
        id: "main",
        title: "Behaviour",
        help: "How the demo behaves.",
        cards: [
          { id: "core", title: "Core", fields: ["DEMO_FLAG", "GEMINI_API_KEY", "vault_demo_key"] },
          { id: "extra", title: "Extra", wide: true, fields: ["DEMO_NOTE"] },
        ],
      },
    ],
    fields: [
      { id: "DEMO_FLAG", type: "choice", display: "toggle", label: "Enabled", help: "Turns the feature on.", choices: [{ value: "off", label: "Off" }, { value: "on", label: "On" }], default: "off" },
      { id: "GEMINI_API_KEY", type: "choice", label: "Model", choices: ["flash", "pro"], default: "flash" },
      { id: "vault_demo_key", type: "secret", label: "Key", state_env: "DEMO_KEY_FILE", restart: "always" },
      { id: "DEMO_NOTE", type: "text", label: "Note", charset: "A-Za-z0-9 ", max: 20, advanced: true, restart: "never" },
    ],
  },
};

let manifest: Manifest;
beforeAll(() => {
  const raw = JSON.parse(readFileSync("tests/fixtures/dev-services.json", "utf8"));
  raw.services.push(DEMO);
  raw.secrets.editable.push("vault_demo_flag", "vault_demo_note", "vault_demo_key");
  raw.secrets.clearable.push("vault_demo_flag", "vault_demo_note", "vault_demo_key", "vault_decabot_gemini_api_key");
  manifest = parseManifest(raw);
});

const secrets = (deployed: Record<string, Deployed>, over: Partial<SecretsView> = {}): SecretsView => ({
  enabled: true, disabledReason: null, fresh: true, reauthHref: "/x", revealSeconds: 20, reauthMinutes: 15, signedInMinutes: 2, job: "panel-secrets", applyJob: "vps-deploy", edits: [], deployed, now: 1, ...over,
});

const page = async (deployed: Record<string, Deployed>, over: Partial<SecretsView> = {}) => {
  const svc = manifest.services.find((s) => s.id === "demo")!;
  const vm = buildAuthTab({ manifest, sources: fullSources(), secrets: secrets(deployed, over) }, svc, "No Traefik gate");
  return { vm, html: await render(<AuthTab vm={vm} />) };
};

describe("a kit page for a service that is not Judicabot", () => {
  test("renders every control type from the manifest alone, with no strip when the manifest has none", async () => {
    const { vm, html } = await page({ DEMO_FLAG: { kind: "setting", value: "on" }, DEMO_NOTE: { kind: "setting", value: null }, GEMINI_API_KEY: { kind: "setting", value: null }, vault_demo_key: { kind: "key", configured: false } });
    expect(vm.kit!.strip).toBeNull();
    expect(html).not.toContain('class="vp-strip"');
    expect(html).toMatch(/<input type="checkbox" role="switch" name="v\.DEMO_FLAG" value="on" checked/);
    expect(html).toContain('<select id="vp-GEMINI_API_KEY"');
    expect(html).toMatch(/<option value="" selected(="")?>App default \(flash\)<\/option>/);
    expect(html).toContain('id="vp-DEMO_NOTE"');
    expect(html).toContain('placeholder="App default"');
    expect(html).toMatch(/<details class="vp-adv" data-k="adv:extra"><summary>Advanced<\/summary>/);
    expect(html).toContain("Set Core key");
    expect(html.match(/data-vp-field="/g)).toHaveLength(3);
  });

  test("the toggle starts from the effective value, so an unset flag reads as its default", async () => {
    const { html } = await page({ DEMO_FLAG: { kind: "setting", value: null }, DEMO_NOTE: { kind: "setting", value: "hello" }, GEMINI_API_KEY: { kind: "setting", value: "pro" } });
    expect(html).toContain('name="v.DEMO_FLAG" value="on"');
    expect(html).not.toMatch(/name="v\.DEMO_FLAG" value="on" checked/);
    expect(html).toMatch(/data-vp-field="DEMO_FLAG"[^>]*data-initial="off"[^>]*data-on="on" data-off="off"/);
    expect(html).toContain('value="hello"');
  });

  test("a variable shared with other services names them for the browser, and the rule per field comes along", async () => {
    const { html } = await page({ DEMO_FLAG: { kind: "setting", value: null }, DEMO_NOTE: { kind: "setting", value: null }, GEMINI_API_KEY: { kind: "setting", value: null } });
    expect(html).toMatch(/data-vp-field="GEMINI_API_KEY"[^>]*data-restart="always" data-also="DecaBot, Brujula, Huella"/);
    expect(html).toMatch(/data-vp-field="DEMO_NOTE"[^>]*data-restart="never" data-also=""/);
  });

  test("a key whose rule is always says the service restarts, whether or not a key is set", async () => {
    const set = await page({ vault_demo_key: { kind: "key", configured: true } });
    expect(set.html).toContain("Replace Core key");
    expect(set.html).toContain("Demo App restarts once.");
    expect(set.html).not.toContain("needs no restart");
    const none = await page({ vault_demo_key: { kind: "key", configured: false } });
    expect(none.html).toContain("Demo App restarts once.");
  });

  test("the names the manifest gives stay out of the main view and appear under the hood", async () => {
    const { html } = await page({ DEMO_FLAG: { kind: "setting", value: "on" } });
    const hood = /<details class="vp-hood"[\s\S]*?<\/details>/.exec(html)![0];
    for (const t of ["DEMO_FLAG / vault_demo_flag", "vault_demo_key / DEMO_KEY_FILE"]) expect(hood).toContain(t);
    expect(hood).toContain("on");
  });

  test("a credential the manifest lists but no card places is still shown, in the old layout, below", async () => {
    const raw = JSON.parse(readFileSync("tests/fixtures/dev-services.json", "utf8"));
    raw.services.find((s: any) => s.id === "judicabot").auth.vault_vars.push("vault_judicabot_extra");
    const m = parseManifest(raw);
    m.secrets.locked["vault_judicabot_extra"] = "kept out on purpose";
    const svc = m.services.find((s) => s.id === "judicabot")!;
    const vm = buildAuthTab({ manifest: m, sources: fullSources(), secrets: secrets({}) }, svc, "x");
    const html = await render(<AuthTab vm={vm} />);
    expect(html).toContain('aria-label="Other credentials"');
    expect(html).toContain("judicabot extra");
    expect(html).toContain("kept out on purpose");
  });

  test("a service without a fields block still renders the old panel, whatever else is in the manifest", async () => {
    const svc = manifest.services.find((s) => s.id === "decabot")!;
    const vm = buildAuthTab({ manifest, sources: fullSources(), secrets: secrets({}) }, svc, "x");
    expect(vm.kit).toBeNull();
    const html = await render(<AuthTab vm={vm} />);
    expect(html).toContain('<section class="panel" aria-label="Auth">');
    expect(html).not.toContain("vp-");
  });
});
