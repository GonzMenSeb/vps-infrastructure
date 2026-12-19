import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "../../src/secrets/envfile";
import { CLEAR_SENTINEL } from "../../src/secrets/values";
import type { Manifest } from "../../src/manifest";

const KEY_FILE_DIR = "/run/secrets";
const DEMO_SETTINGS: Record<string, string> = { TUTELA2_PROVEEDOR_LLM: "gemini", TUTELA2_GEMINI_MODELO: "gemini-4-carbon", TUTELA2_JEV_MODO: "sombra" };
const DEMO_KEYS = new Set(["vault_judicabot_gemini_api_key", "vault_judicabot_jev_api_key"]);

export const fakeSecret = (service: string, key: string) => `fake-${service}-${key.toLowerCase().replace(/_/g, "-")}-example`;

export interface FakeOpt {
  root: string;
  path: (service: string) => string;
  read: (service: string, key: string) => string | undefined;
  set: (service: string, key: string, value: string) => void;
  applyVar: (variable: string, value: string) => void;
  stop: () => void;
}

export function makeFakeOpt(manifest: Manifest): FakeOpt {
  const root = mkdtempSync(join(tmpdir(), "vesp-opt-"));
  const dirOf = (id: string) => manifest.services.find((s) => s.id === id)!.dir;
  const path = (id: string) => join(root, dirOf(id), ".env");
  for (const s of manifest.services) {
    if (s.host !== "vps" || s.auth.kind !== "env") continue;
    mkdirSync(join(root, s.dir), { recursive: true });
    const lines = [
      "# Rendered by Ansible (fixture)",
      `DOMAIN=https://${s.id}.example.test`,
      "PORT=3000",
      ...s.auth.env_keys.flatMap((k, i) => {
        if (s.auth.fields.some((f) => f.id === k && (f.type === "choice" || f.type === "text"))) return DEMO_SETTINGS[k] ? [`${k}=${DEMO_SETTINGS[k]}`] : [];
        return [i === 1 ? `${k}="${fakeSecret(s.id, k)}"` : i === 2 ? `${k}=${fakeSecret(s.id, k)} # inline comment` : `${k}=${fakeSecret(s.id, k)}`];
      }),
      ...s.auth.fields.filter((f) => f.type === "secret" && f.state_env && DEMO_KEYS.has(f.id)).map((f) => `${f.state_env}=${KEY_FILE_DIR}/${f.state_env!.replace(/_FILE$/, "").toLowerCase()}`),
      "",
    ];
    writeFileSync(path(s.id), lines.join("\n"));
    chmodSync(path(s.id), 0o640);
  }
  const read = (id: string, key: string) => parseEnv(readFileSync(path(id), "utf8")).get(key);
  const set = (id: string, key: string, value: string) => {
    const text = readFileSync(path(id), "utf8");
    const next = text.split("\n").map((l) => (l.replace(/^export\s+/, "").startsWith(`${key}=`) ? `${key}=${value}` : l));
    writeFileSync(path(id), next.join("\n"));
  };
  const drop = (id: string, key: string) => {
    const text = readFileSync(path(id), "utf8");
    writeFileSync(path(id), text.split("\n").filter((l) => !l.replace(/^export\s+/, "").startsWith(`${key}=`)).join("\n"));
  };
  const add = (id: string, line: string) => {
    const text = readFileSync(path(id), "utf8");
    writeFileSync(path(id), `${text.replace(/\n+$/, "")}\n${line}\n`);
  };
  return {
    root,
    path,
    read,
    set,
    applyVar(variable, value) {
      const clearing = value === CLEAR_SENTINEL;
      for (const s of manifest.services) {
        if (s.host !== "vps") continue;
        for (const [key, v] of Object.entries(s.auth.env_vars)) {
          if (v !== variable) continue;
          if (clearing) drop(s.id, key);
          else if (read(s.id, key) === undefined) add(s.id, `${key}=${value}`);
          else set(s.id, key, value);
        }
        const field = s.auth.fields.find((f) => f.type === "secret" && f.id === variable && f.state_env);
        if (field) {
          if (clearing) drop(s.id, field.state_env!);
          else if (read(s.id, field.state_env!) === undefined) add(s.id, `${field.state_env}=${KEY_FILE_DIR}/${field.state_env!.replace(/_FILE$/, "").toLowerCase()}`);
        }
      }
    },
    stop: () => rmSync(root, { recursive: true, force: true }),
  };
}
