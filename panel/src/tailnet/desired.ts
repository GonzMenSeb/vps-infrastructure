import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { projectionSchema, type Projection } from "./types";

export type DesiredRead = { ok: true; projection: Projection; readAt: number } | { ok: false; reason: string };

export class DesiredSource {
  private cache: { mtimeMs: number; size: number; projection: Projection } | null = null;

  constructor(private path: string | undefined, private now: () => number = Date.now) {}

  peek(): Projection | null {
    return this.cache?.projection ?? null;
  }

  get configured(): boolean {
    return this.path !== undefined;
  }

  async read(): Promise<DesiredRead> {
    if (!this.path) return { ok: false, reason: "TAILNET_PROJECTION_PATH is not set, so the panel has no desired state to compare with." };
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(this.path);
    } catch {
      return { ok: false, reason: "The desired-state projection is not on this host yet. Apply the panel role (it renders tailnet.json from infra/tailnet/)." };
    }
    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) return { ok: true, projection: this.cache.projection, readAt: this.now() };
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.path, "utf8"));
    } catch {
      return { ok: false, reason: "The desired-state projection is not valid JSON. Re-run the panel role to render it again." };
    }
    const parsed = projectionSchema.safeParse(raw);
    if (!parsed.success) {
      const at = parsed.error.issues[0]?.path.join(".") ?? "";
      return { ok: false, reason: `The desired-state projection does not match the schema (${at || "root"}). Re-run the panel role to render it again.` };
    }
    this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, projection: parsed.data };
    return { ok: true, projection: parsed.data, readAt: this.now() };
  }
}

export const shortRev = (rev: string) => rev.slice(0, 7);

export function hostTagMap(p: Projection): Record<string, string[]> {
  return Object.fromEntries(Object.entries(p.hosts.hosts).map(([k, h]) => [k, [...h.tags]]));
}
