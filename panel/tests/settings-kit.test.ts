import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadManifest, parseManifest, type Manifest } from "../src/manifest";
import { credentialsFor } from "../src/secrets/credentials";
import type { Deployed } from "../src/secrets/deployed";
import {
  consequenceText,
  diffSettings,
  draftFrom,
  keyConsequence,
  listNames,
  settingsConsequence,
  settingsOf,
  type Setting,
} from "../src/secrets/settings";
import { buildAuthTab, type SecretsView } from "../src/views/auth-model";
import { fullSources } from "./views-fixtures";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const VPDiff = require("../public/controllers/settings-diff.js") as {
  changed: (fields: { id: string; initial: string }[], values: Record<string, string | null>) => { id: string }[];
  summary: (name: string, list: unknown[]) => { count: number; restart: boolean; services: string[]; text: string };
  listNames: (names: string[]) => string;
};

let manifest: Manifest;
const raw = () => JSON.parse(readFileSync("tests/fixtures/dev-services.json", "utf8"));
const judicabot = (m: Manifest = manifest) => m.services.find((s) => s.id === "judicabot")!;
const settingsFor = (m: Manifest = manifest) => settingsOf(judicabot(m), credentialsFor(m, judicabot(m)));
const setting = (v: string | null): Deployed => ({ kind: "setting", value: v });

beforeAll(async () => {
  manifest = await loadManifest("tests/fixtures/dev-services.json");
});

const DEPLOYED: Record<string, Deployed> = {
  TUTELA2_PROVEEDOR_LLM: setting("gemini"),
  TUTELA2_MODELO: setting(null),
  TUTELA2_GEMINI_MODELO: setting("gemini-4-carbon"),
  TUTELA2_JEV_MODO: setting("sombra"),
  TUTELA2_JEV_MODELO: setting(null),
};

const ids = (d: ReturnType<typeof diffSettings>) => (d.ok ? d.changes.map((c) => c.id) : d.error);

describe("which settings the page covers", () => {
  test("the five choice and text fields, with labels qualified by their card and the right display", () => {
    expect(settingsFor().map((s) => [s.id, s.label, s.display])).toEqual([
      ["TUTELA2_PROVEEDOR_LLM", "Default provider", "option"],
      ["TUTELA2_MODELO", "Anthropic model", "select"],
      ["TUTELA2_GEMINI_MODELO", "Gemini model", "select"],
      ["TUTELA2_JEV_MODO", "Jev mode", "segmented"],
      ["TUTELA2_JEV_MODELO", "Jev model id", "text"],
    ]);
  });
});

describe("what changed between the deployed settings and the page", () => {
  const diff = (draft: Record<string, string>, deployed = DEPLOYED) => diffSettings(settingsFor(), deployed, draft);

  test("a draft equal to what is deployed changes nothing, for every control type", () => {
    expect(ids(diff({ TUTELA2_PROVEEDOR_LLM: "gemini", TUTELA2_MODELO: "", TUTELA2_GEMINI_MODELO: "gemini-4-carbon", TUTELA2_JEV_MODO: "sombra", TUTELA2_JEV_MODELO: "" }))).toEqual([]);
  });

  test("a select reports the stored value, and the first option (empty) resets to the app default", () => {
    const d = diff({ TUTELA2_GEMINI_MODELO: "", TUTELA2_MODELO: "claude-opus-5-5" });
    expect(d).toMatchObject({ ok: true });
    const changes = (d as { changes: { id: string; to: string | null; fromText: string; toText: string }[] }).changes;
    const anthropic = changes.find((c) => c.id === "TUTELA2_MODELO");
    const gemini = changes.find((c) => c.id === "TUTELA2_GEMINI_MODELO");
    expect(anthropic).toMatchObject({ id: "TUTELA2_MODELO", to: "claude-opus-5-5", fromText: "App default (Sonnet 5.5)", toText: "Opus 5.5" });
    expect(gemini).toMatchObject({ id: "TUTELA2_GEMINI_MODELO", to: null, fromText: "Gemini 4 Carbon", toText: "App default (Gemini 4 Argon)" });
  });

  test("choosing the app default's value explicitly on a select is a change, since it stores a value", () => {
    expect(ids(diff({ TUTELA2_MODELO: "claude-sonnet-5-5" }))).toEqual(["TUTELA2_MODELO"]);
  });

  test("the default marker and a segmented control compare with the effective value, so the app default is not a change", () => {
    const unset = { ...DEPLOYED, TUTELA2_PROVEEDOR_LLM: setting(null), TUTELA2_JEV_MODO: setting(null) };
    expect(ids(diff({ TUTELA2_PROVEEDOR_LLM: "anthropic", TUTELA2_JEV_MODO: "apagado" }, unset))).toEqual([]);
    expect(ids(diff({ TUTELA2_PROVEEDOR_LLM: "gemini", TUTELA2_JEV_MODO: "relleno" }, unset))).toEqual(["TUTELA2_PROVEEDOR_LLM", "TUTELA2_JEV_MODO"]);
  });

  test("moving the default to the other provider stores it, and back to what is deployed stores nothing", () => {
    expect(diff({ TUTELA2_PROVEEDOR_LLM: "anthropic" })).toMatchObject({ ok: true, changes: [{ id: "TUTELA2_PROVEEDOR_LLM", from: "gemini", to: "anthropic", fromText: "Gemini", toText: "Anthropic" }] });
    expect(ids(diff({ TUTELA2_PROVEEDOR_LLM: "gemini" }))).toEqual([]);
  });

  test("a text setting is set, or reset by sending it empty", () => {
    expect(diff({ TUTELA2_JEV_MODELO: "jev:2026.12" })).toMatchObject({ ok: true, changes: [{ id: "TUTELA2_JEV_MODELO", to: "jev:2026.12", toText: "jev:2026.12" }] });
    const set = { ...DEPLOYED, TUTELA2_JEV_MODELO: setting("old-id") };
    expect(diff({ TUTELA2_JEV_MODELO: "" }, set)).toMatchObject({ ok: true, changes: [{ id: "TUTELA2_JEV_MODELO", from: "old-id", to: null, toText: "App default (jev-latest)" }] });
  });

  test("an unreadable .env counts as nothing deployed, never as a value", () => {
    const unknown: Record<string, Deployed> = Object.fromEntries(Object.keys(DEPLOYED).map((k) => [k, { kind: "unknown", reason: "x" } as Deployed]));
    expect(ids(diff({ TUTELA2_MODELO: "" }, unknown))).toEqual([]);
  });

  test("an invalid value is refused with the field's name and never leaks into a change", () => {
    expect(diff({ TUTELA2_JEV_MODO: "encendido" })).toEqual({ ok: false, error: "Jev mode: Choose one of: apagado, sombra, relleno." });
    expect(diff({ TUTELA2_JEV_MODELO: "bad value;" })).toEqual({ ok: false, error: "Jev model id: Use only letters, digits and . _ : / -." });
    expect(diff({ TUTELA2_PROVEEDOR_LLM: "" })).toMatchObject({ ok: false });
  });

  test("a setting that is locked or not clearable is refused, not silently dropped", () => {
    const m = parseManifest(raw());
    m.secrets.locked["vault_judicabot_jev_mode"] = "locked on purpose";
    expect(diffSettings(settingsFor(m), DEPLOYED, { TUTELA2_JEV_MODO: "relleno" })).toEqual({ ok: false, error: "Jev mode cannot be changed from the panel." });
    const n = parseManifest(raw());
    n.secrets.clearable = n.secrets.clearable.filter((v) => v !== "vault_judicabot_gemini_model");
    expect(diffSettings(settingsFor(n), DEPLOYED, { TUTELA2_GEMINI_MODELO: "" })).toEqual({ ok: false, error: "Gemini model cannot be reset to its default from the panel." });
  });

  test("a field the draft does not mention is left alone", () => {
    expect(ids(diff({}))).toEqual([]);
  });
});

describe("a toggle is a two-option choice read from a checkbox", () => {
  const toggled = () => {
    const m = parseManifest(
      (() => {
        const r = raw();
        const f = r.services.find((s: any) => s.id === "judicabot").auth.fields.find((x: any) => x.id === "TUTELA2_JEV_MODO");
        f.display = "toggle";
        f.choices = [{ value: "apagado", label: "Off" }, { value: "sombra", label: "On" }];
        return r;
      })(),
    );
    return settingsFor(m).find((s) => s.id === "TUTELA2_JEV_MODO")!;
  };

  test("an absent checkbox is the first option and a checked one the second", () => {
    const t = toggled();
    expect(t.display).toBe("toggle");
    expect(draftFrom({}, [t])).toEqual({ TUTELA2_JEV_MODO: "apagado" });
    expect(draftFrom({ "v.TUTELA2_JEV_MODO": "sombra" }, [t])).toEqual({ TUTELA2_JEV_MODO: "sombra" });
    expect(draftFrom({ "v.TUTELA2_JEV_MODO": "anything-else" }, [t])).toEqual({ TUTELA2_JEV_MODO: "apagado" });
  });

  test("it compares with the effective value, like a segmented control", () => {
    const t = toggled();
    expect(diffSettings([t], { TUTELA2_JEV_MODO: setting(null) }, { TUTELA2_JEV_MODO: "apagado" })).toEqual({ ok: true, changes: [] });
    expect(ids(diffSettings([t], { TUTELA2_JEV_MODO: setting(null) }, { TUTELA2_JEV_MODO: "sombra" }))).toEqual(["TUTELA2_JEV_MODO"]);
  });
});

describe("what applying restarts", () => {
  const change = (o: Partial<{ restart: boolean; alsoUsedBy: string[] }> = {}) => ({ restart: true, alsoUsedBy: [], ...o });

  test("settings restart the service once, however many changed", () => {
    const c = settingsConsequence("Judicabot", [change(), change(), change()]);
    expect(c).toEqual({ restart: true, services: ["Judicabot"] });
    expect(consequenceText(c)).toBe("Applying restarts Judicabot once");
  });

  test("a change whose rule is never restarts nothing, and says so", () => {
    const c = settingsConsequence("Judicabot", [change({ restart: false })]);
    expect(c).toEqual({ restart: false, services: [] });
    expect(consequenceText(c)).toBe("Applies without a restart");
  });

  test("a variable shared with other services names them, once each, and only when it restarts", () => {
    const c = settingsConsequence("DecaBot", [change({ alsoUsedBy: ["Brujula", "Huella"] }), change({ alsoUsedBy: ["Huella"] }), change({ restart: false, alsoUsedBy: ["Metabase"] })]);
    expect(c.services).toEqual(["DecaBot", "Brujula", "Huella"]);
    expect(consequenceText(c)).toBe("Applying restarts DecaBot, Brujula and Huella once");
  });

  test("names read naturally", () => {
    expect(listNames(["A"])).toBe("A");
    expect(listNames(["A", "B"])).toBe("A and B");
    expect(listNames(["A", "B", "C"])).toBe("A, B and C");
  });

  test("a key follows its rule: first key and removal restart, a replacement does not", () => {
    expect(keyConsequence("onAddRemove", "set", false)).toEqual({ restart: true, certain: true });
    expect(keyConsequence("onAddRemove", "set", true)).toEqual({ restart: false, certain: true });
    expect(keyConsequence("onAddRemove", "clear", true)).toEqual({ restart: true, certain: true });
    expect(keyConsequence("onAddRemove", "clear", false)).toEqual({ restart: false, certain: true });
    expect(keyConsequence("onAddRemove", "set", null)).toEqual({ restart: true, certain: false });
    expect(keyConsequence("always", "set", true)).toEqual({ restart: true, certain: true });
    expect(keyConsequence("never", "clear", true)).toEqual({ restart: false, certain: true });
  });

  test("the field rules come from the manifest: settings restart, keys restart on add and remove", () => {
    const creds = credentialsFor(manifest, judicabot());
    expect(Object.fromEntries(creds.filter((c) => c.field).map((c) => [c.id, c.field!.restart]))).toMatchObject({
      TUTELA2_MODELO: "always",
      TUTELA2_JEV_MODO: "always",
      vault_judicabot_gemini_api_key: "onAddRemove",
    });
  });
});

describe("the page's own diff in the browser reaches the same answer as the server's", () => {
  const view = (deployed: Record<string, Deployed>): SecretsView => ({
    enabled: true, disabledReason: null, fresh: true, reauthHref: "/x", revealSeconds: 20, reauthMinutes: 15, signedInMinutes: 1, job: "panel-secrets", applyJob: "vps-deploy", edits: [], deployed, now: 1,
  });

  test("for every combination of the five controls, over several deployed states", () => {
    const states: Record<string, Deployed>[] = [
      DEPLOYED,
      Object.fromEntries(Object.keys(DEPLOYED).map((k) => [k, setting(null)])),
      { ...DEPLOYED, TUTELA2_MODELO: setting("claude-haiku-5-5"), TUTELA2_JEV_MODELO: setting("jev-x") },
    ];
    let cases = 0;
    for (const deployed of states) {
      const kit = buildAuthTab({ manifest, sources: fullSources(), secrets: view(deployed) }, judicabot(), "-").kit!;
      const fields = kit.sections.flatMap((s) => [...(s.defaultSetting ? [s.defaultSetting] : []), ...s.cards.flatMap((c) => [...c.items, ...c.advanced].flatMap((i) => (i.kind === "setting" ? [i.setting] : [])))]);
      const clientFields = fields.map((f) => ({ id: f.id, initial: f.initial, restart: f.restart, also: f.alsoUsedBy.join(", ") }));
      const options = (id: string) => {
        const f = fields.find((x) => x.id === id)!;
        return f.mode === "raw" && f.display !== "text" ? ["", ...f.options.map((o) => o.value)] : f.display === "text" ? ["", "jev-x", "jev-y"] : f.options.map((o) => o.value);
      };
      for (const a of options("TUTELA2_PROVEEDOR_LLM"))
        for (const b of options("TUTELA2_MODELO"))
          for (const c of options("TUTELA2_GEMINI_MODELO"))
            for (const d of options("TUTELA2_JEV_MODO"))
              for (const e of options("TUTELA2_JEV_MODELO")) {
                const draft = { TUTELA2_PROVEEDOR_LLM: a, TUTELA2_MODELO: b, TUTELA2_GEMINI_MODELO: c, TUTELA2_JEV_MODO: d, TUTELA2_JEV_MODELO: e };
                const server = diffSettings(settingsFor(), deployed, draft);
                expect(server.ok).toBe(true);
                const client = VPDiff.changed(clientFields, draft).map((f) => f.id);
                expect(client).toEqual((server as { changes: { id: string }[] }).changes.map((x) => x.id));
                const sum = VPDiff.summary("Judicabot", VPDiff.changed(clientFields, draft));
                const serverSum = settingsConsequence("Judicabot", (server as { changes: { restart: boolean; alsoUsedBy: string[] }[] }).changes);
                expect(sum.count).toBe(client.length);
                if (client.length) expect(sum.text).toBe(consequenceText(serverSum));
                cases++;
              }
    }
    expect(cases).toBeGreaterThan(500);
  });

  test("the summary names the services a shared variable restarts, and nothing for a never rule", () => {
    const s = VPDiff.summary("DecaBot", [{ id: "a", restart: "always", also: "Brujula, Huella" }, { id: "b", restart: "never", also: "Metabase" }]);
    expect(s).toMatchObject({ count: 2, restart: true, services: ["DecaBot", "Brujula", "Huella"], text: "Applying restarts DecaBot, Brujula and Huella once" });
    expect(VPDiff.summary("DecaBot", [{ id: "b", restart: "never", also: "" }]).text).toBe("Applies without a restart");
    expect(VPDiff.summary("DecaBot", []).count).toBe(0);
  });
});
