import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const group = Bun.YAML.parse(readFileSync(join(ROOT, "group_vars/all.yml"), "utf8")) as Record<string, any>;
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/dev-services.json"), "utf8")) as { services: any[]; secrets: Record<string, any> };

const flags = { ...group, ...(Bun.YAML.parse(readFileSync(join(ROOT, "app-switches.yml"), "utf8")) as Record<string, any>) } as Record<string, boolean>;

const AUTH_REF = /^\{\{ panel_service_auth\['([a-z_]+)'\] \}\}$/;

function realAuth(s: { id: string; auth: unknown }): unknown {
  if (typeof s.auth !== "string") return s.auth;
  const id = AUTH_REF.exec(s.auth)?.[1];
  if (!id) throw new Error(`${s.id}: auth is neither inline nor a panel_service_auth reference`);
  return group.panel_service_auth[id];
}

describe("the dev manifest is the real manifest, for every service", () => {
  const real = group.panel_services as { id: string }[];

  test("the same services in the same order, so none can be missing from the screenshots and tests", () => {
    expect(fixture.services.map((s) => s.id)).toEqual(real.map((s) => s.id));
  });

  for (const s of real as any[]) {
    test(`${s.id}: identity, containers and auth block match group_vars`, () => {
      const f = fixture.services.find((x) => x.id === s.id)!;
      for (const key of ["name", "role", "tags", "playbook", "host", "dir", "containers", "jenkins_job", "db", "core"]) {
        expect({ key, value: f[key] }).toEqual({ key, value: s[key] });
      }
      expect({ id: s.id, enabled: f.enabled ?? true }).toEqual({ id: s.id, enabled: s.enabled === undefined ? true : flags[s.enabled.replace(/^\{\{ (\w+) \}\}$/, "$1")] });
      expect(f.auth).toEqual(JSON.parse(JSON.stringify(realAuth(s))));
    });
  }

  test("the secret allow-lists match what the panel role renders", () => {
    const locked = group.panel_secret_locked as Record<string, string>;
    expect([...fixture.secrets.editable].sort()).toEqual((group.panel_secret_editable as string[]).filter((v) => !(v in locked)).sort());
    expect(fixture.secrets.locked).toEqual(locked);
    expect([...fixture.secrets.rotatable].sort()).toEqual([...group.panel_secret_rotatable].sort());
    expect([...fixture.secrets.clearable].sort()).toEqual([...group.panel_secret_clearable].sort());
    expect(fixture.secrets.min_length).toEqual(group.panel_secret_min_length);
  });
});
