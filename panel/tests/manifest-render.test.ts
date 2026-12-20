import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseManifest } from "../src/manifest";

setDefaultTimeout(60_000);

const ROOT = resolve(import.meta.dir, "../..");
const group = Bun.YAML.parse(readFileSync(join(ROOT, "group_vars/all.yml"), "utf8")) as Record<string, any>;
const AUTH_REF = /^\{\{ panel_service_auth\['([a-z_]+)'\] \}\}$/;

function roleDefaults(): string[] {
  const play = (Bun.YAML.parse(readFileSync(join(ROOT, "playbook.yml"), "utf8")) as { roles: (string | { role: string })[] }[])[0]!;
  return play.roles.flatMap((r) => {
    const dir = join(ROOT, "roles", typeof r === "string" ? r : r.role, "defaults");
    const files = [join(dir, "main.yml"), ...(existsSync(join(dir, "main")) ? readdirSync(join(dir, "main")).sort().map((f) => join(dir, "main", f)) : [])];
    return files.filter((f) => existsSync(f));
  });
}

const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function drift(rendered: unknown, literal: unknown, path: string): string[] {
  if (kind(rendered) !== kind(literal)) return [`${path}: Ansible rendered ${JSON.stringify(rendered)} (${kind(rendered)}), the file says ${JSON.stringify(literal)} (${kind(literal)})`];
  if (Array.isArray(rendered)) return rendered.flatMap((v, i) => drift(v, (literal as unknown[])[i], `${path}.${i}`));
  if (rendered && typeof rendered === "object") return Object.keys(rendered).flatMap((k) => drift((rendered as any)[k], (literal as any)[k], `${path}.${k}`));
  return [];
}

const ansible = Bun.which("ansible-playbook") !== null ? describe : describe.skip;

ansible("the services manifest the way Ansible renders it", () => {
  const scratch = mkdtempSync(join(tmpdir(), "panel-manifest-render-"));
  let raw: any;

  beforeAll(() => {
    const play = [
      {
        hosts: "localhost",
        connection: "local",
        gather_facts: false,
        vars_files: [...roleDefaults(), join(ROOT, "group_vars/all.yml"), join(ROOT, "app-switches.yml"), join(ROOT, "host_vars/s1.yml"), join(ROOT, "vault.yml.example")],
        tasks: [{ "ansible.builtin.template": { src: join(ROOT, "roles/panel/templates/services.json.j2"), dest: "services.json" } }],
      },
    ];
    writeFileSync(join(scratch, "play.json"), JSON.stringify(play));
    const r = Bun.spawnSync(["ansible-playbook", join(scratch, "play.json")], {
      cwd: scratch,
      env: { ...process.env, ANSIBLE_LOCALHOST_WARNING: "False", ANSIBLE_INVENTORY_UNPARSED_WARNING: "False", ANSIBLE_NOCOLOR: "True" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(`services.json.j2 did not render:\n${(r.stdout.toString() + r.stderr.toString()).slice(-1500)}`);
    raw = JSON.parse(readFileSync(join(scratch, "services.json"), "utf8"));
  });

  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("the panel accepts it: the file the panel role writes must never be one the panel refuses to start on", () => {
    const m = parseManifest(raw);
    expect(m.services.map((s) => s.id)).toEqual((group.panel_services as { id: string }[]).map((s) => s.id));
  });

  test("every service's enabled is a JSON boolean that follows its switch: the seven apps and services that are off read false, the others true", () => {
    const switches = Bun.YAML.parse(readFileSync(join(ROOT, "app-switches.yml"), "utf8")) as Record<string, boolean>;
    const flag = (id: string): boolean => (switches[`${id}_enabled`] ?? group[`${id}_enabled`]) ?? true;
    for (const s of raw.services) expect({ id: s.id, enabled: typeof s.enabled, value: s.enabled ?? true }).toEqual({ id: s.id, enabled: typeof s.enabled === "undefined" ? "undefined" : "boolean", value: flag(s.id) });
    const off = parseManifest(raw).services.filter((s) => !s.enabled).map((s) => s.id).sort();
    expect(off).toEqual(["brujula", "categorizer", "decabot", "huella", "llm_inference", "metabase", "miplata"]);
  });

  test("judicabot's Mode choices keep Off, Shadow and Fill as text (YAML 1.1 reads a bare Off as false)", () => {
    const mode = parseManifest(raw)
      .services.find((s) => s.id === "judicabot")!
      .auth.fields.find((f) => f.id === "TUTELA2_JEV_MODO")!;
    expect(mode.choices!.map((c) => c.label)).toEqual(["Off", "Shadow", "Fill"]);
    expect(mode.choices!.map((c) => c.value)).toEqual(["apagado", "sombra", "relleno"]);
  });

  test("no auth block or secret list changes type between Ansible's YAML 1.1 and the YAML 1.2 the other panel tests read", () => {
    const authOf = (id: string): unknown => {
      const ref = AUTH_REF.exec(group.panel_services.find((x: { id: string }) => x.id === id).auth)?.[1];
      return ref ? group.panel_service_auth[ref] : undefined;
    };
    const found = [
      ...(raw.services as { id: string; auth: unknown }[]).flatMap((s) => {
        const literal = authOf(s.id);
        return literal === undefined ? [] : drift(s.auth, literal, `services.${s.id}.auth`);
      }),
      ...drift(raw.secrets.locked, group.panel_secret_locked, "secrets.locked"),
      ...drift(raw.secrets.min_length, group.panel_secret_min_length, "secrets.min_length"),
    ];
    expect(found).toEqual([]);
  });
});
