import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadManifest, parseManifest, type Manifest } from "../src/manifest";
import { credentialsFor } from "../src/secrets/credentials";
import { deployedState } from "../src/secrets/deployed";
import { CLEAR_SENTINEL, describeCharset, validateValue } from "../src/secrets/values";

const ROOT = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const group = Bun.YAML.parse(read("group_vars/all.yml")) as Record<string, any>;

let manifest: Manifest;
const raw = () => JSON.parse(readFileSync("tests/fixtures/dev-services.json", "utf8"));
const judicabot = () => manifest.services.find((s) => s.id === "judicabot")!;
const cred = (id: string) => credentialsFor(manifest, judicabot()).find((c) => c.id === id)!;

beforeAll(async () => {
  manifest = await loadManifest("tests/fixtures/dev-services.json");
});

const withJudicabot = (edit: (auth: any, secrets: any) => void) => {
  const m = raw();
  edit(m.services.find((s: any) => s.id === "judicabot").auth, m.secrets);
  return m;
};

describe("the manifest rules for auth fields", () => {
  test("the dev manifest parses and the judicabot fields come through", () => {
    expect(judicabot().auth.fields.map((f) => f.id)).toEqual(group.panel_service_auth.judicabot.fields.map((f: { id: string }) => f.id));
    expect(judicabot().auth.sections.map((g) => g.title)).toEqual(["AI provider", "Second reading"]);
    expect(judicabot().auth.strip).toBe("JUDICABOT_PASSWORD");
  });

  test("a plain string choice is accepted and becomes an option labelled with its value", () => {
    const m = parseManifest(withJudicabot((a) => (a.fields[1].choices = ["anthropic", "gemini"])));
    const f = m.services.find((s) => s.id === "judicabot")!.auth.fields[1]!;
    expect(f.choices).toEqual([
      { value: "anthropic", label: "anthropic", description: undefined },
      { value: "gemini", label: "gemini", description: undefined },
    ]);
  });

  const refusals: [string, (a: any) => void, RegExp][] = [
    ["a card listing an unknown field", (a) => a.sections[0].cards[0].fields.push("NOPE"), /lists an unknown field/],
    ["a field placed in two cards", (a) => a.sections[1].cards[0].fields.push("TUTELA2_MODELO"), /placed twice/],
    ["a field in no card", (a) => (a.sections[0].cards[0].fields = ["vault_judicabot_anthropic_api_key"]), /is in no card/],
    ["the default field also placed in a card", (a) => a.sections[0].cards[0].fields.push("TUTELA2_PROVEEDOR_LLM"), /placed twice/],
    ["a field listed twice", (a) => a.fields.push({ ...a.fields[1] }), /duplicate field/],
    ["a field that is not a credential of the service", (a) => (a.fields[1].id = "NOT_A_CREDENTIAL"), /not a credential/],
    ["a secret field that is also an env key, which would offer to reveal it", (a) => { a.env_keys.push("vault_judicabot_jev_api_key"); a.env_vars.vault_judicabot_jev_api_key = "vault_judicabot_jev_api_key"; }, /must not be an env key/],
    ["a secret field without the env line that shows its state", (a) => delete a.fields.find((f: any) => f.type === "secret").state_env, /needs state_env/],
    ["state_env on a field that is not a secret", (a) => (a.fields[1].state_env = "X_FILE"), /takes no state_env/],
    ["a choice with a character set", (a) => (a.fields[1].charset = "a-z"), /takes no charset/],
    ["a choice that is not an env key, so no deployed value could be shown", (a) => (a.fields[1].id = "vault_judicabot_llm_provider"), /must be an env key/],
    ["a default that is not one of the choices", (a) => (a.fields[1].default = "openai"), /default that is not one of its choices/],
    ["a repeated choice", (a) => (a.fields[1].choices = ["gemini", "gemini"]), /lists a choice twice/],
    ["a text field without max", (a) => delete a.fields.find((f: any) => f.type === "text").max, /needs max/],
    ["a text field with a charset that is not a character class", (a) => (a.fields.find((f: any) => f.type === "text").charset = "z-a"), /not a valid character class/],
    ["a toggle with three choices", (a) => (a.fields.find((f: any) => f.id === "TUTELA2_JEV_MODO").display = "toggle"), /exactly two choices/],
    ["a restart rule that only a secret has", (a) => (a.fields[1].restart = "onAddRemove"), /only a secret field restarts on add and remove/],
    ["a strip that is not a password field", (a) => (a.strip = "TUTELA2_MODELO"), /strip must be a password field/],
    ["a password field that is not the strip", (a) => delete a.strip, /must be the strip/],
    ["a section default that is not a choice field", (a) => (a.sections[0].default_field = "vault_judicabot_anthropic_api_key"), /must be a choice field/],
    ["a card of an option group without its option", (a) => delete a.sections[0].cards[0].option, /needs an option/],
    ["two cards standing for one option", (a) => (a.sections[0].cards[1].option = "anthropic"), /two cards stand for the option/],
    ["a card option that is not a choice of the default field", (a) => (a.sections[0].cards[1].option = "openai"), /not a choice of/],
    ["a missing-key warning without its text", (a) => delete a.sections[0].cards[0].warning, /needs a warning/],
    ["a missing-key check on a field outside the card", (a) => (a.sections[0].cards[0].needs = "vault_judicabot_jev_api_key"), /needs a secret field of its own/],
    ["an option on a card whose section picks no default", (a) => (a.sections[1].cards[0].option = "x"), /picks no default/],
  ];
  for (const [label, edit, msg] of refusals) {
    test(`refuses ${label}`, () => {
      expect(() => parseManifest(withJudicabot(edit))).toThrow(msg);
    });
  }

  test("a service without fields keeps the old layout", () => {
    const decabot = manifest.services.find((s) => s.id === "decabot")!;
    expect(decabot.auth.fields).toEqual([]);
    expect(decabot.auth.sections).toEqual([]);
  });

  test("a revealable value follows the field type: only a password can be shown, a setting or a key never", () => {
    expect(cred("JUDICABOT_PASSWORD").revealable).toBe(true);
    for (const id of ["TUTELA2_PROVEEDOR_LLM", "TUTELA2_MODELO", "TUTELA2_JEV_MODO", "TUTELA2_JEV_MODELO", "vault_judicabot_gemini_api_key"]) {
      expect({ id, revealable: cred(id).revealable }).toEqual({ id, revealable: false });
    }
    expect(credentialsFor(manifest, manifest.services.find((s) => s.id === "decabot")!).every((c) => c.revealable)).toBe(true);
  });
});

describe("what can be removed", () => {
  test("the eight AI variables can, the gate password and other services' credentials cannot", () => {
    for (const id of ["TUTELA2_PROVEEDOR_LLM", "TUTELA2_MODELO", "TUTELA2_GEMINI_MODELO", "TUTELA2_JEV_MODO", "TUTELA2_JEV_MODELO", "vault_judicabot_anthropic_api_key", "vault_judicabot_gemini_api_key", "vault_judicabot_jev_api_key"]) {
      expect({ id, clearable: cred(id).clearable }).toEqual({ id, clearable: true });
    }
    expect(cred("JUDICABOT_PASSWORD").clearable).toBe(false);
    expect(credentialsFor(manifest, manifest.services.find((s) => s.id === "decabot")!).some((c) => c.clearable)).toBe(false);
  });

  test("being on the clearable list is not enough without being editable", () => {
    const m = structuredClone(manifest);
    m.secrets.locked["vault_judicabot_jev_mode"] = "locked on purpose";
    expect(credentialsFor(m, m.services.find((s) => s.id === "judicabot")!).find((c) => c.id === "TUTELA2_JEV_MODO")).toMatchObject({ editable: false, clearable: false });
    m.secrets.editable = m.secrets.editable.filter((v) => v !== "vault_judicabot_jev_api_key");
    expect(credentialsFor(m, m.services.find((s) => s.id === "judicabot")!).find((c) => c.id === "vault_judicabot_jev_api_key")!.clearable).toBe(false);
  });

  test("the clearable list never includes a gate password or an unclassified variable", () => {
    const editable: string[] = group.panel_secret_editable;
    const locked = Object.keys(group.panel_secret_locked);
    for (const v of group.panel_secret_clearable as string[]) {
      expect(editable).toContain(v);
      expect(locked).not.toContain(v);
      expect(v).not.toMatch(/password|token|secret_key/);
    }
  });
});

describe("validation of the fields", () => {
  test("a choice must be one of the listed values, and the error lists them", () => {
    const c = cred("TUTELA2_JEV_MODO");
    for (const ok of ["apagado", "sombra", "relleno"]) expect(validateValue(c, ok)).toEqual({ ok: true, value: ok });
    for (const bad of ["encendido", "Sombra", "sombra ", "", "apagado,sombra"]) {
      expect(validateValue(c, bad)).toEqual({ ok: false, error: "Choose one of: apagado, sombra, relleno." });
    }
    expect(validateValue(c, undefined).ok).toBe(false);
  });

  test("the Jev model id keeps to its character set and 80 characters", () => {
    const c = cred("TUTELA2_JEV_MODELO");
    for (const ok of ["jev-latest", "org/jev:2026.12_a", "m".repeat(80)]) expect(validateValue(c, ok).ok).toBe(true);
    expect(validateValue(c, "m".repeat(81))).toEqual({ ok: false, error: "Use at most 80 characters." });
    for (const bad of ["a b", "a;b", "a$b", "a=b", "a\nb", "é", ""]) expect(validateValue(c, bad).ok).toBe(false);
    expect((validateValue(c, "a b") as { error: string }).error).toBe("Use only letters, digits and . _ : / -.");
  });

  test("a key is one visible line within the panel's character set, and no error repeats any part of it", () => {
    const c = cred("vault_judicabot_anthropic_api_key");
    expect(c.field!.kind).toBe("secret");
    for (const ok of ["sk-ant-api03-AbCdEf_0123456789-xyz", "AIzaSyA-0123456789_abcdefghijklmnopqrs", "k".repeat(512)]) expect(validateValue(c, ok).ok).toBe(true);
    const bad = ["sk ant", "key$one", "key'one", 'key"one', "key\\one", "key;one", "key#one", "key{one}", "key\none", " lead", "trail ", "é-key", "x".repeat(513), "{{ lookup('env','HOME') }}", ""];
    for (const value of bad) {
      const r = validateValue(c, value);
      expect({ value, ok: r.ok }).toEqual({ value, ok: false });
      const error = (r as { error: string }).error;
      for (const ch of new Set([...value.replace(/[A-Za-z0-9 ]/g, "")])) {
        if (error.includes(ch) && !/^[.,{}%#]$/.test(ch)) expect({ value, error, leaked: ch }).toBeNull();
      }
      if (value.trim()) expect(error).not.toContain(value);
      expect(error).not.toMatch(/is not allowed/);
    }
  });

  test("describeCharset reads like the existing rule", () => {
    expect(describeCharset("A-Za-z0-9._:/-")).toBe("letters, digits and . _ : / -");
  });

  test("the gate password keeps its own rules, including naming the first bad character", () => {
    const r = validateValue(cred("JUDICABOT_PASSWORD"), "abcdefgh$ijklm");
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('"$" is not allowed.');
  });
});

describe("the removal marker", () => {
  test("is the same string in the panel and in panel-secrets.sh, and fits no real value", () => {
    const script = read("infra/jenkins/panel-secrets.sh");
    expect(/CLEAR_SENTINEL='([^']+)'/.exec(script)![1]).toBe(CLEAR_SENTINEL);
    expect(CLEAR_SENTINEL).toMatch(/^__[A-Z_]+__$/);
  });
});

describe("the deployed state of a field", () => {
  let dir: string;
  const write = (text: string) => {
    mkdirSync(join(dir, "opt/judicabot"), { recursive: true });
    writeFileSync(join(dir, "opt/judicabot/.env"), text);
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "deployed-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const state = () => deployedState(judicabot(), credentialsFor(manifest, judicabot()), dir);

  test("a key is configured when its _FILE line is present, and the answer carries no value", async () => {
    write("JUDICABOT_PASSWORD=gate-password-value\nGEMINI_API_KEY_FILE=/run/secrets/gemini_api_key\nANTHROPIC_API_KEY=decoy-in-the-env\nJEV_API_KEY_FILE=\n");
    const s = await state();
    expect(s["vault_judicabot_gemini_api_key"]).toEqual({ kind: "key", configured: true });
    expect(s["vault_judicabot_anthropic_api_key"]).toEqual({ kind: "key", configured: false });
    expect(s["vault_judicabot_jev_api_key"]).toEqual({ kind: "key", configured: false });
    expect(JSON.stringify(s)).not.toMatch(/run\/secrets|gate-password-value|decoy-in-the-env/);
  });

  test("a setting returns its deployed value, or null when the app default applies", async () => {
    write("TUTELA2_PROVEEDOR_LLM=gemini\nTUTELA2_JEV_MODO=\nTUTELA2_MODELO=claude-opus-5-5 # inline\n");
    const s = await state();
    expect(s["TUTELA2_PROVEEDOR_LLM"]).toEqual({ kind: "setting", value: "gemini" });
    expect(s["TUTELA2_MODELO"]).toEqual({ kind: "setting", value: "claude-opus-5-5" });
    expect(s["TUTELA2_JEV_MODO"]).toEqual({ kind: "setting", value: null });
    expect(s["TUTELA2_GEMINI_MODELO"]).toEqual({ kind: "setting", value: null });
  });

  test("the gate password is not a field with a deployed state, so its value is never read into the page model", async () => {
    write("JUDICABOT_PASSWORD=gate-password-value\n");
    expect(Object.keys(await state())).not.toContain("JUDICABOT_PASSWORD");
  });

  test("an unreadable or missing .env is unknown for every field, never configured and never empty", async () => {
    rmSync(join(dir, "opt/judicabot/.env"));
    const s = await state();
    expect(Object.values(s).length).toBe(8);
    expect(Object.values(s).every((v) => v.kind === "unknown")).toBe(true);
  });
});

describe("one place for the choices: group_vars, pinned to the JUDI-65 contract", () => {
  // Copied from drive://org-sebas-s-workspace/specs/contrato-llaves-admin.md, sections 2.1 and 2.2.
  // If the app's catalogue changes, change the contract first, then group_vars/all.yml and this table.
  const CONTRACT = {
    TUTELA2_PROVEEDOR_LLM: { choices: ["anthropic", "gemini"], default: "anthropic" },
    TUTELA2_MODELO: { choices: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"], default: "claude-sonnet-5-5" },
    TUTELA2_GEMINI_MODELO: { choices: ["gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen"], default: "gemini-4-argon" },
    TUTELA2_JEV_MODO: { choices: ["apagado", "sombra", "relleno"], default: "apagado" },
  } as const;
  const JEV_MODEL = { charset: "A-Za-z0-9._:/-", max: 80, default: "jev-latest" };
  const KEY_FILES = { vault_judicabot_anthropic_api_key: "ANTHROPIC_API_KEY_FILE", vault_judicabot_gemini_api_key: "GEMINI_API_KEY_FILE", vault_judicabot_jev_api_key: "JEV_API_KEY_FILE" };
  const fields = group.panel_service_auth.judicabot.fields as { id: string; type: string; choices?: { value: string }[]; default?: string; charset?: string; max?: number; state_env?: string }[];

  test("every choice and default in group_vars is the contract's", () => {
    for (const [id, want] of Object.entries(CONTRACT)) {
      const f = fields.find((x) => x.id === id)!;
      expect({ id, choices: f.choices!.map((c) => c.value), default: f.default }).toEqual({ id, choices: [...want.choices], default: want.default });
    }
    expect(fields.find((f) => f.id === "TUTELA2_JEV_MODELO")).toMatchObject(JEV_MODEL);
  });

  test("the keys point at the contract's *_FILE names and nothing else is a secret field", () => {
    const secrets = fields.filter((f) => f.type === "secret");
    expect(Object.fromEntries(secrets.map((f) => [f.id, f.state_env]))).toEqual(KEY_FILES);
  });

  test("the panel offers exactly the contract's settings, no more, and not the policy switch", () => {
    const ids = fields.filter((f) => f.type !== "secret").map((f) => f.id);
    expect(ids).toEqual(["JUDICABOT_PASSWORD", ...Object.keys(CONTRACT), "TUTELA2_JEV_MODELO"].sort((a, b) => ids.indexOf(a) - ids.indexOf(b)));
    expect(JSON.stringify(group.panel_service_auth.judicabot)).not.toContain("PROVEEDORES_PROPIOS");
  });

  test("the dev manifest used by the panel tests and screenshots is the real one, not a copy that drifted", () => {
    const fixture = raw();
    expect(fixture.services.find((s: any) => s.id === "judicabot").auth).toEqual(JSON.parse(JSON.stringify(group.panel_service_auth.judicabot)));
    expect([...fixture.secrets.clearable].sort()).toEqual([...group.panel_secret_clearable].sort());
  });

  test("the role refuses the same values the panel does: it reads its choices from this very list", () => {
    expect((Bun.YAML.parse(read("roles/judicabot/defaults/main.yml")) as Record<string, any>).judicabot_fields).toBe("{{ panel_service_auth.judicabot.fields }}");
    const tasks = read("roles/judicabot/tasks/secrets.yml");
    expect(tasks).toContain("selectattr('choices', 'defined')");
    expect(tasks).toContain("map(attribute='value')");
    expect(tasks).toContain("selectattr('charset', 'defined')");
  });

  test("the panel role and the Jenkins job both receive the clearable list", () => {
    expect(read("roles/panel/templates/services.json.j2")).toContain("'clearable': panel_secret_clearable");
    expect(read("roles/jenkins/templates/casc.yml.j2")).toContain("panel_secret_clearable | join(' ')");
  });
});
