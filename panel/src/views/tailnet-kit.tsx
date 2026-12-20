import type { Child } from "hono/jsx";
import type { DiffLine } from "../tailnet/review";
import { Layout } from "./layout";
import type { Chrome } from "./overview";
import type { Badge, FactRow, FrameVM, Option, Tab } from "./tailnet-vm";

export const TAILNET_PATH = {
  devices: "/tailnet",
  access: "/tailnet/access",
  changes: "/tailnet/changes",
  workflow: "/tailnet/workflow",
} as const;

export const settingsPath = (host: string) => `/tailnet/hosts/${encodeURIComponent(host)}/settings`;

const TABS: { id: Tab; label: string }[] = [
  { id: "devices", label: "Devices" },
  { id: "access", label: "Access" },
  { id: "changes", label: "Changes" },
];

export const changeLabel = (id: number) => `C-${String(id).padStart(4, "0")}`;

export function State({ badge }: { badge: Badge }) {
  return (
    <span class={`vp-state ${badge.tone}`} title={badge.title}>
      <i></i>
      {badge.label}
    </span>
  );
}

export const Chev = () => (
  <span class="vp-chev" aria-hidden="true">
    ›
  </span>
);

export function Csrf({ value }: { value: string }) {
  return <input type="hidden" name="_csrf" value={value} />;
}

export function Hidden({ fields }: { fields: Record<string, string> }) {
  return (
    <>
      {Object.entries(fields).map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

export function Options({ options, selected }: { options: Option[]; selected: string }) {
  return (
    <>
      {options.map((o) => (
        <option value={o.value} selected={o.value === selected} disabled={o.disabled}>
          {o.label}
        </option>
      ))}
    </>
  );
}

export function Banner({ tone, title, text, children }: { tone: "info" | "warn" | "bad"; title: string; text?: Child; children?: Child }) {
  return (
    <div class={`vp-banner ${tone}`} role={tone === "bad" ? "alert" : "status"}>
      <span class="ic" aria-hidden="true">
        {tone === "info" ? "i" : "!"}
      </span>
      <div>
        <b>{title}</b> {text}
      </div>
      {children ? <div class="acts">{children}</div> : null}
    </div>
  );
}

export function Facts({ rows }: { rows: FactRow[] }) {
  return (
    <dl class="kv tn-kv">
      {rows.map((r) => (
        <>
          <dt>{r.k}</dt>
          <dd class={r.mono ? "mono" : undefined}>
            {r.v}
            {r.badge ? (
              <>
                {" "}
                <State badge={r.badge} />
              </>
            ) : null}
          </dd>
        </>
      ))}
    </dl>
  );
}

export function Diff({ lines, label }: { lines: DiffLine[]; label?: string }) {
  return (
    <div class="vp-diff" role="group" aria-label={label ?? "Exact change"}>
      {lines.map((l) => (
        <>
          <div class="f">{l.path}</div>
          {l.before ? (
            <div class="l del">
              <b aria-hidden="true">−</b>
              <span>
                <span class="tn-vh">Removed: </span>
                {l.before}
              </span>
            </div>
          ) : null}
          {l.after ? (
            <div class="l add">
              <b aria-hidden="true">+</b>
              <span>
                <span class="tn-vh">Added: </span>
                {l.after}
              </span>
            </div>
          ) : null}
        </>
      ))}
    </div>
  );
}

export function Disclosure({ k, label, meta, open, children }: { k: string; label: string; meta?: string; open?: boolean; children?: Child }) {
  return (
    <details class="vp-disc" data-k={k} open={open}>
      <summary>
        {label}
        {meta ? <span class="meta">{meta}</span> : null}
      </summary>
      <div class="in">{children}</div>
    </details>
  );
}

export function Crumbs({ crumbs }: { crumbs: FrameVM["crumbs"] }) {
  return (
    <nav class="crumb" aria-label="Breadcrumb">
      {crumbs.map((c, i) => (
        <>
          {i > 0 ? " / " : null}
          {c.href ? <a href={c.href}>{c.label}</a> : <span aria-current={i === crumbs.length - 1 ? "page" : undefined}>{c.label}</span>}
        </>
      ))}
    </nav>
  );
}

export function TailnetShell({ frame, actions, children }: { frame: FrameVM; actions?: Child; children?: Child }) {
  return (
    <div class="tn-page">
      <Crumbs crumbs={frame.crumbs} />
      <div class="svc-head">
        <h1>
          Tailnet{frame.env ? <State badge={frame.env} /> : null}
        </h1>
        {actions ? <div class="acts">{actions}</div> : null}
      </div>
      {frame.banner ? (
        <div class="tn-frame-banner">
          <Banner tone={frame.banner.tone} title={frame.banner.title} text={frame.banner.text} />
        </div>
      ) : null}
      <nav class="tabs tn-tabs" aria-label="Tailnet sections">
        {TABS.map((t) => (
          <a href={TAILNET_PATH[t.id]} aria-current={frame.tab === t.id ? "page" : undefined}>
            {t.label}
            {t.id === "changes" && frame.activeChanges > 0 ? (
              <span class="chip info tn-count" title={`${frame.activeChanges} in flight`}>
                {frame.activeChanges}
              </span>
            ) : null}
          </a>
        ))}
      </nav>
      <div class="tn">{children}</div>
    </div>
  );
}

export function TailnetLayout({ chrome, frame, title, refresh, children }: { chrome: Chrome; frame: FrameVM; title: string; refresh: boolean; children?: Child }) {
  return (
    <Layout title={title} login={chrome.login} csrf={chrome.csrf} current="tailnet" up={frame.up} refresh={refresh}>
      {children}
    </Layout>
  );
}
