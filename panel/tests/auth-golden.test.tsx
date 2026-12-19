import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadManifest, type Manifest } from "../src/manifest";
import { credentialsFor } from "../src/secrets/credentials";
import { AuthTab } from "../src/views/auth-tab";
import { buildAuthTab, type SecretsView } from "../src/views/auth-model";
import { fullSources, render } from "./views-fixtures";

// Every service's Auth tab is rendered from the real (dev) manifest and compared with the markup
// committed under tests/golden/auth, so a change to the shared renderer or styles that alters a
// service that has not opted in to the settings kit fails here. Regenerate on purpose with
// UPDATE_GOLDEN=1 bun test tests/auth-golden.test.tsx, and review the diff.
const DIR = join(import.meta.dir, "golden/auth");
const NOW = 1_800_000_000_000;
let manifest: Manifest;

beforeAll(async () => {
  manifest = await loadManifest(join(import.meta.dir, "fixtures/dev-services.json"));
});

const secrets = (over: Partial<SecretsView> = {}): SecretsView => ({
  enabled: true,
  disabledReason: null,
  fresh: true,
  reauthHref: "/auth/reauth?next=%2Fservices",
  revealSeconds: 20,
  reauthMinutes: 15,
  signedInMinutes: 3,
  job: "panel-secrets",
  applyJob: "vps-deploy",
  edits: [],
  deployed: {},
  now: NOW,
  ...over,
});

const pretty = (html: string) => html.replace(/></g, ">\n<") + "\n";

async function tab(id: string, variant: "plain" | "editable" | "pending"): Promise<string> {
  const svc = manifest.services.find((s) => s.id === id)!;
  let view: SecretsView | undefined;
  if (variant === "editable") view = secrets();
  if (variant === "pending") {
    const first = credentialsFor(manifest, svc).find((c) => c.editable);
    view = secrets({
      edits: first
        ? [{ service: id, cred: first.id, varName: first.var, op: "set", stage: "deploying", message: null, editBuild: 7, deployBuild: null, commit: "a".repeat(40), batchId: null, createdAt: NOW - 120_000, updatedAt: NOW - 60_000 }]
        : [],
    });
  }
  const vm = buildAuthTab({ manifest, sources: fullSources(), nowMs: NOW, secrets: view }, svc, "Traefik basic-auth");
  return pretty(await render(<AuthTab vm={vm} />));
}

function check(name: string, actual: string) {
  const file = join(DIR, `${name}.html`);
  if (process.env.UPDATE_GOLDEN === "1" || !existsSync(file)) {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, actual);
  }
  expect(actual).toBe(readFileSync(file, "utf8"));
}

const IDS = [
  "traefik", "dns", "vaultwarden", "monitoring", "zot", "miplata", "metabase", "llm_inference",
  "categorizer", "decabot", "brujula", "huella", "judicabot", "forgejo", "panel", "jenkins",
];

describe("the Auth tab markup of every service", () => {
  test("the golden list is every service in the manifest", () => {
    expect(manifest.services.map((s) => s.id)).toEqual(IDS);
  });

  for (const id of IDS) {
    for (const variant of ["plain", "editable", "pending"] as const) {
      test(`${id} (${variant})`, async () => {
        check(`${id}.${variant}`, await tab(id, variant));
      });
    }
  }
});
