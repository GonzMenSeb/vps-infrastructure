import type { Service } from "../manifest";
import type { Credential } from "./credentials";
import { envPath, readEnvKeys } from "./envfile";

export type Deployed =
  | { kind: "key"; configured: boolean }
  | { kind: "setting"; value: string | null }
  | { kind: "unknown"; reason: string };

const UNREADABLE: Record<string, string> = {
  unreadable: "The panel could not read the service's .env.",
  "too-large": "The service's .env is larger than the panel reads.",
  "bad-path": "The panel could not work out where the service's .env is.",
};

// What the last deploy rendered, never what the vault holds. A write-only key is reported only as
// present or absent, from the *_FILE line that roles/judicabot renders into .env when (and only
// when) a key exists; the secret file itself is root-owned and unreadable by the panel, and no
// value of a secret field is ever read, kept or returned. A setting is not a secret, so its
// deployed value is returned.
export async function deployedState(svc: Service, creds: Credential[], root?: string): Promise<Record<string, Deployed>> {
  const wanted = new Map<string, string>();
  for (const c of creds) {
    const f = c.field;
    if (!f) continue;
    if (f.kind === "secret" && f.stateEnv) wanted.set(c.id, f.stateEnv);
    else if ((f.kind === "choice" || f.kind === "text") && c.envKey) wanted.set(c.id, c.envKey);
  }
  const out: Record<string, Deployed> = {};
  if (wanted.size === 0) return out;
  const read = await readEnvKeys(envPath(svc, root), [...new Set(wanted.values())]);
  for (const [id, key] of wanted) {
    if (!read.ok) {
      out[id] = { kind: "unknown", reason: UNREADABLE[read.reason] ?? UNREADABLE.unreadable! };
      continue;
    }
    const value = read.values.get(key) ?? null;
    const f = creds.find((c) => c.id === id)!.field!;
    out[id] = f.kind === "secret" ? { kind: "key", configured: value !== null && value !== "" } : { kind: "setting", value: value === "" ? null : value };
  }
  return out;
}
