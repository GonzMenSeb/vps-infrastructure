import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const ROOT = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const group = Bun.YAML.parse(read("group_vars/all.yml")) as Record<string, any>;

const referenced = [...new Set(Object.values<any>(group.panel_service_auth).flatMap((a) => a.vault_vars as string[]))].sort();
const editable: string[] = group.panel_secret_editable ?? [];
const locked = Object.keys(group.panel_secret_locked);
const minLength: Record<string, number> = group.panel_secret_min_length;

describe("the secret edit allowlist fails closed", () => {
  test("panel_secret_editable is an explicit list without duplicates", () => {
    expect(Array.isArray(group.panel_secret_editable)).toBe(true);
    expect(new Set(editable).size).toBe(editable.length);
  });

  test("every vault variable of panel_service_auth is editable or locked, exactly once", () => {
    const unclassified = referenced.filter((v) => !editable.includes(v) && !locked.includes(v));
    const both = referenced.filter((v) => editable.includes(v) && locked.includes(v));
    expect({ unclassified, both }).toEqual({ unclassified: [], both: [] });
  });

  test("neither list names a variable that no service uses", () => {
    expect([...editable, ...locked].filter((v) => !referenced.includes(v))).toEqual([]);
  });

  test("every locked variable carries a reason", () => {
    for (const reason of Object.values<unknown>(group.panel_secret_locked)) expect(String(reason).trim().length).toBeGreaterThan(20);
  });
});

describe("minimum lengths", () => {
  const SELF_CHOSEN = [
    "vault_vaultwarden_admin_token",
    "vault_decabot_password",
    "vault_brujula_password",
    "vault_huella_password",
    "vault_judicabot_password",
    "vault_miplata_admin_password",
    "vault_miplata_jwt_secret",
  ];

  test("every gate password, token and self-chosen key has a floor of 12", () => {
    expect(SELF_CHOSEN.filter((v) => (minLength[v] ?? 0) < 12)).toEqual([]);
  });

  test("only editable variables have a minimum", () => {
    expect(Object.keys(minLength).filter((v) => !editable.includes(v))).toEqual([]);
  });

  test("rotation always produces at least the floor", () => {
    for (const v of group.panel_secret_rotatable as string[]) expect(minLength[v] ?? 0).toBeGreaterThanOrEqual(12);
  });
});

const have = (bin: string) => Bun.which(bin) !== null;
const ansible = have("ansible-playbook") ? describe : describe.skip;

const scratch = mkdtempSync(join(tmpdir(), "panel-secrets-policy-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

function play(tasks: unknown[], extra: Record<string, unknown> = {}, files: string[] = [], varsFiles: string[] = []) {
  const dir = join(scratch, `run-${runs++}`);
  Bun.spawnSync(["mkdir", "-p", dir]);
  const names = new Set<string>();
  for (const f of ["group_vars/all.yml", "host_vars/jenkins.yml", "roles/jenkins/defaults/main.yml", "roles/jenkins/templates/casc.yml.j2", ...files]) {
    for (const m of read(f).matchAll(/\bvault_[a-z0-9_]+/g)) names.add(m[0]);
  }
  writeFileSync(join(dir, "stubs.json"), JSON.stringify(Object.fromEntries([...names].map((n) => [n, `stub-${n}`]))));
  writeFileSync(join(dir, "extra.json"), JSON.stringify(extra));
  const playbook = [
    {
      hosts: "localhost",
      connection: "local",
      gather_facts: false,
      vars_files: [join(ROOT, "group_vars/all.yml"), join(ROOT, "app-switches.yml"), join(ROOT, "host_vars/jenkins.yml"), join(ROOT, "roles/jenkins/defaults/main.yml"), ...varsFiles, join(dir, "stubs.json")],
      tasks,
    },
  ];
  writeFileSync(join(dir, "play.json"), JSON.stringify(playbook));
  const r = Bun.spawnSync(["ansible-playbook", "-e", `@${join(dir, "extra.json")}`, join(dir, "play.json")], {
    cwd: dir,
    env: { ...process.env, ANSIBLE_LOCALHOST_WARNING: "False", ANSIBLE_INVENTORY_UNPARSED_WARNING: "False", ANSIBLE_NOCOLOR: "True" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), dir };
}

function renderCasc(extra: Record<string, unknown> = {}) {
  const r = play([{ "ansible.builtin.template": { src: join(ROOT, "roles/jenkins/templates/casc.yml.j2"), dest: "out.yml" } }], extra);
  if (r.code !== 0) throw new Error(`casc render failed:\n${r.out.slice(-1500)}`);
  const casc = Bun.YAML.parse(readFileSync(join(r.dir, "out.yml"), "utf8")) as any;
  const env = new Map<string, string>(casc.jenkins.globalNodeProperties[0].envVars.env.map((e: { key: string; value: string }) => [e.key, e.value]));
  return { casc, env };
}

function derivePolicy(extra: Record<string, unknown> = {}) {
  const dir = join(scratch, `policy-${runs++}`);
  Bun.spawnSync(["mkdir", "-p", dir]);
  writeFileSync(join(dir, "extra.json"), JSON.stringify({ ...extra, policy_vars_file: join(ROOT, "group_vars/all.yml"), policy_out: join(dir, "policy.txt") }));
  const r = Bun.spawnSync(["ansible-playbook", "-i", "localhost,", "-c", "local", "-e", `@${join(dir, "extra.json")}`, join(ROOT, "infra/jenkins/panel-allowlists.yml")], {
    cwd: dir,
    env: { ...process.env, LC_ALL: "C.UTF-8", ANSIBLE_LOCALHOST_WARNING: "False", ANSIBLE_INVENTORY_UNPARSED_WARNING: "False", ANSIBLE_NOCOLOR: "True" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`policy derivation failed:\n${(r.stdout.toString() + r.stderr.toString()).slice(-1500)}`);
  const out = new Map<string, string[]>();
  for (const line of readFileSync(join(dir, "policy.txt"), "utf8").trimEnd().split("\n")) {
    const eq = line.indexOf("=");
    out.set(line.slice(0, eq), line.slice(eq + 1).split(" ").filter(Boolean));
  }
  return out;
}

ansible("what panel-secrets derives from main", () => {
  test("the secret list is exactly the editable list minus the locked variables", () => {
    expect(derivePolicy().get("secret")).toEqual([...editable].filter((v) => !locked.includes(v)).sort());
  });

  test("a vault variable nobody classified is not editable", () => {
    const auth = structuredClone(group.panel_service_auth);
    auth.decabot.vault_vars.push("vault_brand_new_thing");
    const secret = derivePolicy({ panel_service_auth: auth }).get("secret")!;
    expect(secret).not.toContain("vault_brand_new_thing");
    expect(secret).toContain("vault_decabot_password");
  });

  test("a variable that is both editable and locked is not editable", () => {
    const secret = derivePolicy({ panel_secret_locked: { ...group.panel_secret_locked, vault_decabot_password: "both lists on purpose for this test" } }).get("secret")!;
    expect(secret).not.toContain("vault_decabot_password");
  });

  test("the minimum list carries name:length pairs for the same numbers the panel manifest gets", () => {
    const pairs = Object.entries(minLength)
      .map(([k, v]) => `${k}:${v}`)
      .sort();
    expect([...derivePolicy().get("min")!].sort()).toEqual(pairs);
    expect(pairs.length).toBeGreaterThanOrEqual(7);
    const manifest = read("roles/panel/templates/services.json.j2");
    expect(manifest).toContain("panel_secret_min_length");
    expect(manifest).toContain("panel_secret_vars");
  });

  test("the hash list is the variables the panel services declare as hashed", () => {
    expect(derivePolicy().get("hash")).toEqual(["traefik_dashboard_auth"]);
  });

  test("every derived name is a plain identifier, so panel-secrets.sh can read the lists word by word", () => {
    const policy = derivePolicy();
    for (const key of ["secret", "hash", "clearable"]) for (const name of policy.get(key)!) expect({ key, name, ok: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) }).toEqual({ key, name, ok: true });
    for (const entry of policy.get("min")!) expect({ entry, ok: /^[A-Za-z_][A-Za-z0-9_]{0,127}:[1-9][0-9]{0,3}$/.test(entry) }).toEqual({ entry, ok: true });
  });
});

ansible("what Ansible hands to the Jenkins job", () => {
  test("the casc no longer carries the panel policy: the job reads it from main, so Jenkins cannot hold a stale copy", () => {
    const { env } = renderCasc();
    expect([...env.keys()].filter((k) => /^PANEL_(SECRET_VARS|HASH_VARS|CLEARABLE_VARS|SECRET_MIN)$/.test(k))).toEqual([]);
    expect([...env.keys()].sort()).toEqual(["PANEL_SECRETS_REPO", "PANEL_TAILNET_REPO", "PANEL_URL", "REGISTRY", "VPS_HOST"]);
    expect(read("roles/jenkins/templates/casc.yml.j2")).not.toMatch(/\{\{[^}]*panel_(secret|hash)/);
  });

  test("the write credential is described as global, not as restricted to panel-secrets", () => {
    const { casc } = renderCasc();
    const cred = casc.credentials.system.domainCredentials[0].credentials.map((c: any) => c.basicSSHUserPrivateKey).find((c: any) => c?.id === "github-write-ssh-key");
    expect(cred.scope).toBe("GLOBAL");
    expect(cred.description).not.toMatch(/panel-secrets only/i);
    expect(read("roles/jenkins/templates/casc.yml.j2")).not.toMatch(/Only panel-secrets uses it/);
  });
});

ansible("the roles/panel guard", () => {
  const tasks = Bun.YAML.parse(read("roles/panel/tasks/main.yml")) as Record<string, any>[];
  const guard = tasks.find((t) => t.assert && /secret variable/i.test(String(t.name)));
  const runGuard = (extra: Record<string, unknown> = {}) => (guard ? play([guard], extra) : { code: 99, out: "no guard task found in roles/panel/tasks/main.yml", dir: "" });

  test("passes for the real group_vars", () => {
    const r = runGuard();
    expect({ code: r.code, out: r.code === 0 ? "" : r.out.slice(-800) }).toEqual({ code: 0, out: "" });
  });

  test("fails and names a vault variable that is neither editable nor locked", () => {
    const auth = structuredClone(group.panel_service_auth);
    auth.decabot.vault_vars.push("vault_brand_new_thing");
    const r = runGuard({ panel_service_auth: auth });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("vault_brand_new_thing");
  });

  test("fails and names a variable that is both editable and locked", () => {
    const r = runGuard({ panel_secret_locked: { ...group.panel_secret_locked, vault_decabot_password: "both lists on purpose for this test" } });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("vault_decabot_password");
  });
});

describe("judicabot provider keys and settings", () => {
  const defaults = Bun.YAML.parse(read("roles/judicabot/defaults/main.yml")) as Record<string, any>;
  const auth = group.panel_service_auth.judicabot as { vault_vars: string[]; env_keys: string[]; env_vars: Record<string, string> };
  const keyVars = auth.vault_vars.filter((v) => /_api_key$/.test(v));
  const roleVars = [...new Set([...read("roles/judicabot/defaults/main.yml").matchAll(/\bvault_judicabot_[a-z0-9_]+/g)].map((m) => m[0]))].sort();

  test("the role reads exactly the vault variables the panel manifest lists, plus the gate password", () => {
    expect([...roleVars, "vault_judicabot_password"].sort()).toEqual([...auth.vault_vars].sort());
  });

  test("every new variable is editable, none is locked, rotatable or given a floor", () => {
    for (const v of roleVars) {
      expect(editable).toContain(v);
      expect(locked).not.toContain(v);
      expect(group.panel_secret_rotatable).not.toContain(v);
      expect(minLength[v]).toBeUndefined();
    }
  });

  test("the API keys are not env keys, so the panel never reveals them and the role renders them as files", () => {
    expect(keyVars.sort()).toEqual(["vault_judicabot_anthropic_api_key", "vault_judicabot_gemini_api_key", "vault_judicabot_jev_api_key"]);
    expect(Object.values(auth.env_vars)).not.toEqual(expect.arrayContaining(keyVars));
    expect(auth.env_keys.filter((k) => /API_KEY/.test(k))).toEqual([]);
    expect(defaults.judicabot_secret_files.map((f: { env: string }) => f.env).sort()).toEqual(["ANTHROPIC_API_KEY_FILE", "GEMINI_API_KEY_FILE", "JEV_API_KEY_FILE"]);
  });

  test("every setting the panel offers is rendered by the role, and the policy switch is a role default only", () => {
    const rendered = Object.keys(defaults.judicabot_settings);
    for (const k of auth.env_keys.filter((k) => k !== "JUDICABOT_PASSWORD")) expect(rendered).toContain(k);
    expect(rendered).toContain("TUTELA2_PROVEEDORES_PROPIOS");
    expect(auth.env_keys).not.toContain("TUTELA2_PROVEEDORES_PROPIOS");
    expect(defaults.judicabot_own_providers).toBe("permitidos");
  });

  test("the app reads the key files from the directory the compose file mounts read-only", () => {
    expect(defaults.judicabot_secrets_mount).toBe("/run/secrets");
    expect(read("roles/judicabot/templates/docker-compose.yml.j2")).toContain("{{ judicabot_secrets_dir }}:{{ judicabot_secrets_mount }}:ro");
    expect(read("roles/judicabot/templates/env.j2")).toContain("{{ key.env }}={{ judicabot_secrets_mount }}/{{ key.name }}");
  });
});

ansible("the roles/judicabot value guard", () => {
  const tasks = Bun.YAML.parse(read("roles/judicabot/tasks/secrets.yml")) as Record<string, any>[];
  const guards = tasks.filter((t) => t.assert);
  const defaultsFile = join(ROOT, "roles/judicabot/defaults/main.yml");
  const VALID = {
    vault_judicabot_llm_provider: "anthropic",
    vault_judicabot_llm_model: "claude-sonnet-5-5",
    vault_judicabot_gemini_model: "gemini-4-argon",
    vault_judicabot_jev_mode: "sombra",
    vault_judicabot_jev_model: "jev-latest",
  };
  const run = (extra: Record<string, unknown> = {}) =>
    guards.length ? play(guards, { ...VALID, ...extra }, ["roles/judicabot/defaults/main.yml"], [defaultsFile]) : { code: 99, out: "no assert task found in roles/judicabot/tasks/secrets.yml", dir: "" };

  test("accepts provisioned keys and settings, and an empty vault renders nothing to check", () => {
    const filled = run();
    expect({ code: filled.code, out: filled.code === 0 ? "" : filled.out.slice(-800) }).toEqual({ code: 0, out: "" });
    const empty = run({
      vault_judicabot_anthropic_api_key: "",
      vault_judicabot_gemini_api_key: "",
      vault_judicabot_jev_api_key: "",
      vault_judicabot_llm_provider: "",
      vault_judicabot_llm_model: "",
      vault_judicabot_gemini_model: "",
      vault_judicabot_jev_mode: "",
      vault_judicabot_jev_model: "",
    });
    expect({ code: empty.code, out: empty.code === 0 ? "" : empty.out.slice(-800) }).toEqual({ code: 0, out: "" });
  });

  test("refuses a key with a space or a newline and names the file variable, never the value", () => {
    for (const bad of ["has a space", "two\nlines", "x".repeat(1025)]) {
      const r = run({ vault_judicabot_gemini_api_key: bad });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("GEMINI_API_KEY_FILE");
      expect(r.out).not.toContain("has a space");
    }
  });

  test("refuses a setting that would break the unquoted .env, and an unknown own-provider policy", () => {
    for (const bad of ["a b", "x;y", 'q"q', "$HOME", "a#b"]) {
      const r = run({ vault_judicabot_jev_mode: bad });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("TUTELA2_JEV_MODO");
    }
    const policy = run({ judicabot_own_providers: "maybe" });
    expect(policy.code).not.toBe(0);
    expect(policy.out).toContain("judicabot_own_providers");
  });

  test("refuses a setting outside its allowed choices, naming it and the choices, and accepts every listed one", () => {
    const fields = group.panel_service_auth.judicabot.fields as { id: string; choices?: { value: string }[] }[];
    const vars: Record<string, string> = { TUTELA2_PROVEEDOR_LLM: "vault_judicabot_llm_provider", TUTELA2_MODELO: "vault_judicabot_llm_model", TUTELA2_GEMINI_MODELO: "vault_judicabot_gemini_model", TUTELA2_JEV_MODO: "vault_judicabot_jev_mode" };
    for (const f of fields.filter((x) => x.choices)) {
      const bad = run({ [vars[f.id]!]: "not-a-listed-value" });
      expect(bad.code).not.toBe(0);
      expect(bad.out).toContain(f.id);
      const values = f.choices!.map((c) => c.value);
      expect(bad.out).toContain(values.join(", "));
      for (const ok of values) {
        const r = run({ [vars[f.id]!]: ok });
        expect({ f: f.id, ok, code: r.code, out: r.code === 0 ? "" : r.out.slice(-500) }).toEqual({ f: f.id, ok, code: 0, out: "" });
      }
    }
  });

  test("refuses a Jev model id outside its character set or over 80 characters", () => {
    for (const bad of ["a b", "x=y", "m".repeat(81)]) {
      const r = run({ vault_judicabot_jev_model: bad });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("TUTELA2_JEV_MODELO");
    }
    expect(run({ vault_judicabot_jev_model: "org/jev:2026.12_a" }).code).toBe(0);
  });
});

ansible("the clearable list in what Ansible hands out", () => {
  test("the Jenkins job derives exactly panel_secret_clearable", () => {
    expect(derivePolicy().get("clearable")).toEqual(group.panel_secret_clearable);
  });

  test("the roles/panel guard fails and names a clearable variable that is not editable", () => {
    const tasks = Bun.YAML.parse(read("roles/panel/tasks/main.yml")) as Record<string, any>[];
    const guard = tasks.find((t) => t.assert && /secret variable/i.test(String(t.name)))!;
    const r = play([guard], { panel_secret_clearable: [...group.panel_secret_clearable, "vault_miplata_db_password"] });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("vault_miplata_db_password");
    const ok = play([guard]);
    expect(ok.code).toBe(0);
  });
});
