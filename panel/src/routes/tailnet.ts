import type { Database } from "bun:sqlite";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { TailnetActions, type ChangeRow } from "../actions/tailnet";
import { csrfGuard, isFresh, reauthHref, requireFresh, type AppEnv } from "../auth/session";
import type { Config } from "../config";
import type { LiveSpec } from "../server";
import type { Snapshot, Store } from "../store";
import type { DesiredRead, DesiredSource } from "../tailnet/desired";
import type { TailnetObserved } from "../tailnet/observed";
import { TAILNET_SOURCES } from "../tailnet/observed";
import { AccessFrame, AccessPage, ChangesFrame, ChangesPage, DevicesFrame, DevicesPage, ReviewPage, SettingsPage, WorkflowFrame, WorkflowPage } from "../views/tailnet";
import { buildChanges, buildReview, buildSettings, buildWorkflow } from "../views/tailnet-flow-model";
import { TAILNET_TTL_MS, buildAccess, buildDevices, type TailnetCtx } from "../views/tailnet-model";
import { snapshotStatus, type Flash, type SourceKey, type ViewInput } from "../views/model";
import { upOf } from "../views/model";

export interface TailnetRoutes {
  cfg: Config;
  db: Database;
  store: Store;
  desired: DesiredSource;
  actions: TailnetActions | null;
  observeTtlMs?: number;
  now?: () => number;
}

export interface TailnetKit {
  session: MiddlewareHandler<AppEnv>;
  demand: MiddlewareHandler<AppEnv>;
  live: (c: Context<AppEnv>, spec: LiveSpec) => Promise<Response>;
  readFlash: (c: Context<AppEnv>) => Flash | null;
  setFlash: (c: Context<AppEnv>, r: { ok: boolean; message: string }) => void;
  baseSources: readonly SourceKey[];
  viewInput: (csrf: string) => ViewInput;
  html: (c: Context<AppEnv>, node: { toString(): string | Promise<string> }, status?: 200 | 400 | 404 | 409) => Promise<Response>;
  notFound: (c: Context<AppEnv>, what: string) => Promise<Response>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const all = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);
const bool = (v: unknown) => v === "on" || v === "1" || v === "true";

export function registerTailnetRoutes(app: Hono<AppEnv>, t: TailnetRoutes, kit: TailnetKit): void {
  const { session, demand, live, readFlash, setFlash } = kit;
  const nowMs = () => t.now?.() ?? Date.now();
  const registered = () => t.store.names().includes(TAILNET_SOURCES.observed);
  const snapshot = (): Snapshot<TailnetObserved> | null => (registered() ? t.store.peek<TailnetObserved>(TAILNET_SOURCES.observed) : null);

  const ctxOf = (c: Context<AppEnv>, desired: DesiredRead, input: ViewInput, notice: Flash | null): TailnetCtx => {
    const s = c.get("session");
    const now = nowMs();
    const snap = snapshot();
    const status = snapshotStatus("tailnet", "Tailnet observations", t.observeTtlMs ?? TAILNET_TTL_MS, snap);
    return {
      now,
      csrf: s.csrf,
      up: upOf(input),
      desired,
      observed: snap?.data ?? null,
      observedStatus: status,
      changes: t.actions ? t.actions.store.recent(now - 14 * 86_400_000) : [],
      writes: t.cfg.tailnetWrites,
      canSubmit: t.actions?.canSubmit ?? false,
      blockedReason: t.actions?.blockedReason ?? "Changes need the Jenkins connection (JENKINS_URL, JENKINS_USER and JENKINS_TOKEN).",
      label: t.cfg.TAILNET_LABEL ?? null,
      fresh: isFresh(s.reauthAt, t.cfg, now),
      signedInMinutes: s.reauthAt > 0 ? Math.max(0, Math.floor((now - s.reauthAt) / 60_000)) : null,
      reauthHref: reauthHref(t.cfg, "/tailnet/changes"),
      reviewMinutes: Math.round(t.cfg.TAILNET_REVIEW_SECONDS / 60),
      proposals: Boolean(t.cfg.TAILNET_REPO),
      notice: notice ? { ok: notice.ok, text: notice.text } : null,
    };
  };

  const sig = (desired: DesiredRead, flash: Flash | null, c: Context<AppEnv>): string[] => {
    const snap = snapshot();
    const st = snapshotStatus("tailnet", "Tailnet observations", t.observeTtlMs ?? TAILNET_TTL_MS, snap);
    const rows = t.actions ? t.actions.store.recent(nowMs() - 14 * 86_400_000) : [];
    return [
      desired.ok ? `rev:${desired.projection.source_revision}` : `err:${desired.reason}`,
      `obs:${snap?.hash ?? ""}:${st.state}:${Math.floor((st.ageMs ?? 0) / 60_000)}`,
      `fresh:${isFresh(c.get("session").reauthAt, t.cfg, nowMs())}`,
      `writes:${t.cfg.tailnetWrites}:${t.actions?.canSubmit ?? false}`,
      ...rows.map((r: ChangeRow) => `${r.id}:${r.stage}:${r.verification ?? ""}:${r.updated_at}`),
      flash ? `flash:${flash.ok}:${flash.text}` : "",
    ];
  };

  const page = async (c: Context<AppEnv>, spec: { key: string; frame: (x: TailnetCtx) => import("hono/jsx").Child; page: (x: TailnetCtx, chrome: { login: string; csrf: string }) => import("hono/jsx").Child }) => {
    const desired = await t.desired.read();
    const flash = readFlash(c);
    return live(c, {
      key: spec.key,
      clock: true,
      clockMs: 15_000,
      extra: sig(desired, flash, c),
      sources: kit.baseSources,
      page: (input, chrome) => spec.page(ctxOf(c, desired, input, flash), chrome) as never,
      frame: (input) => spec.frame(ctxOf(c, desired, input, flash)) as never,
    });
  };

  const query = (c: Context<AppEnv>) => c.req.query();

  app.get("/tailnet", session, demand, (c) => {
    const q = query(c);
    const dq = { open: q.open, details: q.details === "1", all: q.all === "1" };
    return page(c, {
      key: `tailnet:${JSON.stringify(dq)}`,
      frame: (x) => DevicesFrame({ vm: buildDevices(x, dq) }),
      page: (x, chrome) => DevicesPage({ chrome, vm: buildDevices(x, dq) }),
    });
  });

  app.get("/tailnet/hosts/:host", session, (c) => c.redirect(`/tailnet?open=${encodeURIComponent(c.req.param("host"))}`, 302));

  app.get("/tailnet/access", session, demand, (c) => {
    const q = query(c);
    const aq = { src: q.src, dst: q.dst, service: q.service, port: q.port, user: q.user, panel: q.panel, why: q.why === "1", from: q.from };
    return page(c, {
      key: `tailnet-access:${JSON.stringify(aq)}`,
      frame: (x) => AccessFrame({ vm: buildAccess(x, aq) }),
      page: (x, chrome) => AccessPage({ chrome, vm: buildAccess(x, aq) }),
    });
  });

  app.get("/tailnet/changes", session, demand, (c) =>
    page(c, {
      key: "tailnet-changes",
      frame: (x) => ChangesFrame({ vm: buildChanges(x) }),
      page: (x, chrome) => ChangesPage({ chrome, vm: buildChanges(x) }),
    }),
  );

  app.get("/tailnet/workflow", session, demand, (c) => {
    const q = query(c);
    const wq = { host: q.host, mode: q.mode };
    return page(c, {
      key: `tailnet-workflow:${JSON.stringify(wq)}`,
      frame: (x) => {
        const vm = buildWorkflow(x, wq);
        return vm ? WorkflowFrame({ vm }) : "";
      },
      page: (x, chrome) => {
        const vm = buildWorkflow(x, wq);
        return vm ? WorkflowPage({ chrome, vm }) : "";
      },
    });
  });

  app.get("/tailnet/hosts/:host/settings", session, demand, async (c) => {
    const desired = await t.desired.read();
    const flash = readFlash(c);
    const host = c.req.param("host") ?? "";
    const input = kit.viewInput(c.get("session").csrf);
    const vm = buildSettings(ctxOf(c, desired, input, flash), host, null);
    c.header("cache-control", "private, no-store");
    if (!vm) return kit.notFound(c, `There is no managed host called ${host}.`);
    return kit.html(c, SettingsPage({ chrome: { login: c.get("session").login, csrf: c.get("session").csrf }, vm }));
  });

  const slugOf = (s: string) => s.replace(/^(tag|group):/, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();

  const editFromForm = (body: Record<string, unknown>, desired: DesiredRead): { edit: unknown; back: string } | { error: string; back: string } => {
    const kind = str(body.kind);
    if (kind === "hosts") {
      const host = str(body.host) ?? "";
      const back = `/tailnet/hosts/${encodeURIComponent(host)}/settings`;
      if (!desired.ok) return { error: desired.reason, back };
      const h = Object.hasOwn(desired.projection.hosts.hosts, host) ? desired.projection.hosts.hosts[host] : undefined;
      if (!h) return { error: `${host || "That host"} is not a managed host, so it cannot be changed here.`, back: "/tailnet" };
      const set: Record<string, unknown> = {};
      const name = str(body.name);
      if (name !== undefined && name !== h.name) set.name = name;
      const tags = all(body.tags);
      if (tags.length && JSON.stringify([...tags].sort()) !== JSON.stringify([...h.tags].sort())) set.tags = tags;
      const ssh = str(body.ssh_mode);
      if (ssh !== undefined && ssh !== h.prefs.ssh.mode) set["prefs.ssh.mode"] = ssh;
      const dns = bool(body.accept_dns);
      if (dns !== (h.prefs.accept_dns ?? false)) set["prefs.accept_dns"] = dns;
      const sh = bool(body.shields_up);
      if (sh !== (h.prefs.shields_up ?? false)) set["prefs.shields_up"] = sh;
      for (const [field, key, cur] of [["warn_days", "key.warn_days", h.key.warn_days], ["critical_days", "key.critical_days", h.key.critical_days]] as const) {
        const raw = str(body[field]);
        if (raw !== undefined && raw !== "") {
          const n = Number(raw);
          if (!Number.isInteger(n)) return { error: "Key expiry days must be whole numbers.", back };
          if (n !== cur) set[key] = n;
        }
      }
      return { edit: { kind: "hosts", host, set, lockout_ack: bool(body.lockout_ack) }, back };
    }
    if (kind === "access") {
      const back = "/tailnet/access?panel=rules";
      const op = str(body.op);
      const reason = (str(body.reason) ?? "").trim();
      if (op === "revoke") return { edit: { kind: "access", reason: reason || "Revoke a rule", ops: all(body.rule).flatMap((r) => r.split(",")).map((rule) => ({ op: "revoke", rule })) }, back };
      const src = all(body.src);
      const dst = all(body.dst);
      if (!desired.ok) return { error: desired.reason, back: "/tailnet/access?panel=add" };
      const taken = new Set([...(desired.projection.access.grants ?? []), ...(desired.projection.access.ssh_rules ?? []), ...(desired.projection.access.legacy_rules ?? []), ...(desired.projection.access.exceptions ?? [])].map((r) => r.id));
      const unique = (base: string) => {
        let id = base.slice(0, 48).replace(/-+$/, "") || "rule";
        for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 44)}-${n}`;
        return id;
      };
      if (op === "add_grant") {
        const ports = (str(body.ports) ?? "").split(",").map((x) => x.trim()).filter(Boolean).map(Number);
        const id = unique(`${slugOf(src[0] ?? "")}-to-${slugOf(dst[0] ?? "")}-${ports[0] ?? "x"}`);
        return { edit: { kind: "access", reason, ops: [{ op: "add_grant", id, src, dst, proto: str(body.proto) ?? "tcp", ports, description: reason }] }, back: "/tailnet/access?panel=add" };
      }
      if (op === "add_ssh_rule") {
        const action = str(body.action) ?? "accept";
        const id = unique(`${slugOf(src[0] ?? "")}-ssh-${slugOf(dst[0] ?? "")}-${slugOf(str(body.users) ?? "")}`);
        return { edit: { kind: "access", reason, ops: [{ op: "add_ssh_rule", id, src, dst, users: all(body.users), action, ...(action === "check" ? { check_period: str(body.check_period) ?? "" } : {}), description: reason }] }, back: "/tailnet/access?panel=add" };
      }
    }
    return { error: "The request is not a change the panel can review.", back: "/tailnet" };
  };

  app.post("/tailnet/review", session, csrfGuard(), async (c) => {
    c.header("cache-control", "private, no-store");
    const body = (await c.req.parseBody({ all: true })) as Record<string, unknown>;
    const desired = await t.desired.read();
    const built = editFromForm(body, desired);
    const actor = c.get("session").login;
    if ("error" in built) {
      setFlash(c, { ok: false, message: built.error });
      return c.redirect(built.back, 303);
    }
    const reviewed = t.actions ? await t.actions.review(actor, built.edit) : null;
    if (!reviewed) {
      setFlash(c, { ok: false, message: "Reviewing needs the Jenkins connection to be configured." });
      return c.redirect(built.back, 303);
    }
    if (!reviewed.ok) {
      setFlash(c, { ok: false, message: reviewed.errors.join(" ") });
      return c.redirect(built.back, 303);
    }
    const input = kit.viewInput(c.get("session").csrf);
    const ctx = ctxOf(c, desired, input, null);
    return kit.html(c, ReviewPage({ chrome: { login: actor, csrf: c.get("session").csrf }, vm: buildReview(ctx, reviewed.review, { token: reviewed.token, revertOf: null }) }));
  });

  app.post("/tailnet/changes/:id/revert", session, csrfGuard(), async (c) => {
    c.header("cache-control", "private, no-store");
    const actor = c.get("session").login;
    const row = t.actions?.store.get(Number(c.req.param("id")));
    if (!t.actions || !row || !row.revert) {
      setFlash(c, { ok: false, message: "That change cannot be reverted from the panel." });
      return c.redirect("/tailnet/changes", 303);
    }
    if (row.stage !== "applied" && row.stage !== "verified") {
      setFlash(c, { ok: false, message: "A change can be reverted once it is applied." });
      return c.redirect("/tailnet/changes", 303);
    }
    const reviewed = await t.actions.review(actor, JSON.parse(row.revert));
    if (!reviewed.ok) {
      setFlash(c, { ok: false, message: `The revert is not possible any more: ${reviewed.errors.join(" ")}` });
      return c.redirect("/tailnet/changes", 303);
    }
    const desired = await t.desired.read();
    const ctx = ctxOf(c, desired, kit.viewInput(c.get("session").csrf), null);
    return kit.html(c, ReviewPage({ chrome: { login: actor, csrf: c.get("session").csrf }, vm: buildReview(ctx, reviewed.review, { token: reviewed.token, revertOf: row.id }) }));
  });

  const fresh = requireFresh(t.cfg, { api: false, next: () => "/tailnet/changes" }, t.now);

  app.post("/tailnet/submit", session, csrfGuard(), fresh, async (c) => {
    const body = await c.req.parseBody();
    const actor = c.get("session").login;
    let edit: unknown;
    try {
      edit = JSON.parse(str(body.edit) ?? "");
    } catch {
      setFlash(c, { ok: false, message: "The request did not carry a change." });
      return c.redirect("/tailnet/changes", 303);
    }
    if (!t.actions) {
      setFlash(c, { ok: false, message: "Changes need the Jenkins connection to be configured." });
      return c.redirect("/tailnet/changes", 303);
    }
    const revertOf = Number(str(body.revert_of));
    const r = await t.actions.submit(actor, edit, str(body.token) ?? "", Number.isInteger(revertOf) && revertOf > 0 ? { reverts: revertOf } : {});
    setFlash(c, { ok: r.ok, message: r.ok ? `${r.message} Follow it here.` : r.message });
    return c.redirect("/tailnet/changes", 303);
  });
}
