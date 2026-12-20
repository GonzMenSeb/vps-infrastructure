import { LiveFrame } from "./components";
import type { Chrome } from "./overview";
import {
  Banner,
  Chev,
  Csrf,
  Facts,
  Hidden,
  Options,
  State,
  TAILNET_PATH,
  TailnetLayout,
  TailnetShell,
  settingsPath,
} from "./tailnet-kit";
import type {
  AccessVM,
  AttentionItem,
  DevicesVM,
  HostLineVM,
  ReachRow,
  RuleRowVM,
  SettingRow,
  SettingsVM,
  SourceNote,
  VerdictVM,
} from "./tailnet-vm";

export { ChangesFrame, ChangesPage, WorkflowFrame, WorkflowPage } from "./tailnet-flow";
export { ReviewPage } from "./tailnet-review";
export { TAILNET_PATH, TailnetShell, settingsPath } from "./tailnet-kit";

function AttentionLine({ a, first }: { a: AttentionItem; first: boolean }) {
  return (
    <li class="vp-li">
      <details class="vp-d" data-k={`tn:a:${a.id}`}>
        <summary class="vp-ln">
          <span class={`sev ${a.severity}`}>
            <span aria-hidden="true">{a.severity === "info" ? "i" : "!"}</span>
            <span class="tn-vh">{a.severity === "bad" ? "Problem: " : a.severity === "warn" ? "Warning: " : "Note: "}</span>
          </span>
          <span class="vp-tx">
            <b>{a.title}</b>
            <span class="why">{a.why}</span>
          </span>
          <span class="vp-end">
            {a.action ? (
              <a class={first ? "vp-btn p" : "vp-btn"} href={a.action.href}>
                {a.action.label}
              </a>
            ) : null}
            <Chev />
          </span>
        </summary>
        <div class="vp-ld">
          <p>{a.detail}</p>
          {a.evidence ? <div class="ev mono">{a.evidence}</div> : null}
          {a.alt ? (
            <div class="gap8">
              <a class="vp-btn" href={a.alt.href}>
                {a.alt.label}
              </a>
            </div>
          ) : null}
        </div>
      </details>
    </li>
  );
}

const SETTING_STATE: Record<SettingRow["state"], { tone: string; label: string }> = {
  match: { tone: "ok", label: "In sync" },
  drift: { tone: "warn", label: "Differs" },
  unowned: { tone: "lock", label: "Not managed" },
  unknown: { tone: "unknown", label: "Unknown" },
};

function SettingsTable({ rows }: { rows: SettingRow[] }) {
  return (
    <div class="tablewrap">
      <table class="vp-table mono tn-settings">
        <thead>
          <tr>
            <th>Setting</th>
            <th>Repository</th>
            <th>Observed</th>
            <th>State</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr class={r.state === "drift" ? "vp-mismatch" : undefined}>
              <td>{r.label}</td>
              <td data-l="Repository">{r.desired}</td>
              <td data-l="Observed">{r.observed}</td>
              <td data-l="State">
                <span class={`vp-state ${SETTING_STATE[r.state].tone}`}>
                  <i></i>
                  {SETTING_STATE[r.state].label}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function HostLine({ h }: { h: HostLineVM }) {
  return (
    <li class="vp-li">
      <details class="vp-d" data-k={`tn:h:${h.id}`} open={h.open}>
        <summary class="vp-ln">
          <span class="vp-logo sm" aria-hidden="true">
            {h.name.slice(0, 1).toUpperCase()}
          </span>
          <span class="vp-tx">
            <b>{h.name}</b>
            <span class="why">
              {h.roleLabel} · {h.blurb}
            </span>
          </span>
          <span class="vp-end">
            <State badge={h.status} />
            <Chev />
          </span>
        </summary>
        <div class="vp-ld wide">
          <Facts rows={h.facts} />
          {h.mismatches.length ? (
            <div class="tn-mism">
              {h.mismatches.map((m) => (
                <div class="warn-text">{m}</div>
              ))}
            </div>
          ) : null}
          {h.settings.length ? (
            <details class="tn-all" data-k={`tn:all:${h.id}`}>
              <summary class="vp-btn lnk">Show all settings</summary>
              <SettingsTable rows={h.settings} />
            </details>
          ) : null}
          {h.nextStep ? (
            <div class="tn-callout">
              <b>{h.nextStep.title}</b>
              <p>{h.nextStep.text}</p>
            </div>
          ) : null}
          {h.applyNote ? <p class="vp-help">{h.applyNote}</p> : null}
          <div class="gap8">
            <a class="vp-btn" href={h.settingsHref}>
              Edit settings
            </a>
            <a class="vp-btn" href={h.explainHref}>
              Who can reach it?
            </a>
            {h.replaceHref ? (
              <a class="vp-btn" href={h.replaceHref}>
                Replace this host
              </a>
            ) : null}
          </div>
        </div>
      </details>
    </li>
  );
}

function SourceStrip({ sources }: { sources: SourceNote[] }) {
  return (
    <div class="vp-src">
      <h3 class="tn-vh">Where this page gets its data</h3>
      {sources.map((s) => (
        <div>
          <span class="l">{s.label}</span>
          <span class="v">{s.value}</span>
          <span class="vp-states">
            {s.badges.map((b) => (
              <State badge={b} />
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}

export function DevicesFrame({ vm }: { vm: DevicesVM }) {
  return (
    <LiveFrame up={vm.frame.up}>
      <TailnetShell
        frame={vm.frame}
        actions={
          <a class="btn" href={vm.workflowHref}>
            Add or replace a host
          </a>
        }
      >
        <div class="stack">
          <details class="tn-sumd" data-k="tn:details" open={vm.detailsOpen}>
            <summary class="vp-sum">
              <State badge={vm.summary.badge} />
              <span class="t">{vm.summary.text}</span>
              <span class="sp"></span>
              <span class="m">{vm.summary.note}</span>
              <span class="vp-btn lnk">Details</span>
            </summary>
            <section class="panel tn-details" aria-label="Data sources and status words">
              <div class="body tn-grid">
                <SourceStrip sources={vm.sources} />
                <div class="legend2">
                  {vm.legend.map((b) => (
                    <div>
                      <State badge={{ tone: b.tone, label: b.label }} />
                      <span>{b.title ?? ""}</span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </details>
          {vm.attention.length ? (
            <section class="panel" aria-label="Needs attention">
              <ul class="vp-lines">
                {vm.attention.map((a, i) => (
                  <AttentionLine a={a} first={i === 0} />
                ))}
              </ul>
              {vm.attentionMore > 0 ? (
                <div class="body tn-more">
                  <a class="vp-btn lnk" href={vm.attentionMoreHref}>
                    Show {vm.attentionMore} more
                  </a>
                </div>
              ) : null}
            </section>
          ) : null}
          <section class="panel" aria-label="Hosts">
            <header>
              <h2>Hosts</h2>
            </header>
            <ul class="vp-lines">
              {vm.hosts.map((h) => (
                <HostLine h={h} />
              ))}
            </ul>
          </section>
          <p class="vp-help">{vm.outsideNote}</p>
        </div>
      </TailnetShell>
    </LiveFrame>
  );
}

export function DevicesPage({ chrome, vm }: { chrome: Chrome; vm: DevicesVM }) {
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title="Tailnet devices" refresh={true}>
      <DevicesFrame vm={vm} />
    </TailnetLayout>
  );
}

function RuleLine({ r, csrf, compact }: { r: RuleRowVM; csrf: string; compact: boolean }) {
  return (
    <li class="vp-rule">
      <div>
        <h4>
          <span class="id">{r.id}</span>
          {r.title} <State badge={r.kind} />
          {r.protected ? (
            <span class="vp-state lock" title="Removing or narrowing this rule would lock operators out">
              <i></i>Protected
            </span>
          ) : null}
          {r.pending ? (
            <span class="vp-state info">
              <i></i>
              {r.pending}
            </span>
          ) : null}
        </h4>
        <div class="sd">{r.flow}</div>
        {r.meta ? <div class="m">{r.meta}</div> : null}
        {r.locked && !compact ? (
          <div class="vp-lockrow">
            <span class="vp-state lock">
              <i></i>Locked
            </span>
            <span>{r.locked}</span>
          </div>
        ) : null}
      </div>
      {compact ? null : (
        <div class="a">
          {r.explainHref ? (
            <a class="vp-btn" href={r.explainHref}>
              Explain
            </a>
          ) : null}
          {r.revokeReview ? (
            <form method="post" action={r.revokeReview.action} class="inline" data-turbo="false">
              <Csrf value={csrf} />
              <Hidden fields={r.revokeReview.fields} />
              <button type="submit" class="vp-btn d" aria-label={`Revoke ${r.id}: ${r.title}`}>
                Revoke
              </button>
            </form>
          ) : null}
        </div>
      )}
    </li>
  );
}

function Why({ vm, v }: { vm: AccessVM; v: VerdictVM }) {
  return (
    <details class="tn-why" data-k="tn:why" open={vm.whyOpen}>
      <summary class="vp-btn">Why?</summary>
      <div class="tn-why-in">
        <section>
          <h3 class="k2">Rules that permit it</h3>
          {v.rules.length ? (
            <ul class="tn-rules">
              {v.rules.map((r) => (
                <RuleLine r={r} csrf={vm.frame.csrf} compact={true} />
              ))}
            </ul>
          ) : (
            <p class="vp-help">{v.noRuleNote ?? "No rule permits it."}</p>
          )}
        </section>
        {v.evidence.length ? (
          <section>
            <h3 class="k2">Evidence</h3>
            <div class="vp-ev">
              {v.evidence.map((e) => (
                <div>
                  <span class="k">{e.k}</span>
                  <span>{e.v}</span>
                </div>
              ))}
            </div>
          </section>
        ) : null}
        {v.uncertain.length ? (
          <section>
            <h3 class="k2">What the data can't establish</h3>
            <ul class="vp-unc">
              {v.uncertain.map((u) => (
                <li>{u}</li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </details>
  );
}

function Question({ vm }: { vm: AccessVM }) {
  const q = vm.query;
  const n = 3 + (vm.showPort ? 1 : 0) + (vm.showUser ? 1 : 0);
  return (
    <form class="tn-ask" method="get" action={TAILNET_PATH.access} data-controller="autosubmit" aria-label="Access question">
      {vm.panel !== "none" ? <input type="hidden" name="panel" value={vm.panel} /> : null}
      {vm.panel === "reach" ? <input type="hidden" name="from" value={vm.reachFrom} /> : null}
      <div class={`vp-ask n${n}`}>
        <label class="fld">
          From
          <select class="vp-sel" name="src" data-action="change->autosubmit#submit">
            <Options options={vm.sources} selected={q.src} />
          </select>
        </label>
        <label class="fld">
          To
          <select class="vp-sel" name="dst" data-action="change->autosubmit#submit">
            <Options options={vm.destinations} selected={q.dst} />
          </select>
        </label>
        <label class="fld">
          Service
          <select class="vp-sel" name="service" data-action="change->autosubmit#submit">
            <Options options={vm.services} selected={q.service} />
          </select>
        </label>
        {vm.showPort ? (
          <label class="fld">
            Port
            <input class="vp-in mono" name="port" value={q.port} inputmode="numeric" maxlength={5} placeholder="8443" autocomplete="off" />
          </label>
        ) : null}
        {vm.showUser ? (
          <label class="fld">
            As account
            <select class="vp-sel" name="user" data-action="change->autosubmit#submit">
              <Options options={vm.users} selected={q.user} />
            </select>
          </label>
        ) : null}
        <button type="submit" class="vp-btn p tn-ask-go">
          Ask
        </button>
      </div>
    </form>
  );
}

function Verdict({ v }: { v: VerdictVM }) {
  return (
    <div class="vp-verdict" role="status" aria-live="polite">
      <div class={`big ${v.tone === "unknown" ? "unk" : v.tone}`} aria-hidden="true">
        {v.glyph}
      </div>
      <div>
        <h2>{v.title}</h2>
        <p>{v.reason}</p>
      </div>
    </div>
  );
}

function ReachPanel({ vm }: { vm: AccessVM }) {
  const q = vm.query;
  const from = vm.reachSources.find((o) => o.value === vm.reachFrom)?.label ?? vm.reachFrom;
  const rows: ReachRow[] = vm.reach.rows;
  return (
    <section class="panel" aria-label="What a source can reach">
      <header>
        <h2>What can {from} reach?</h2>
        <form class="sub tn-reachpick" method="get" action={TAILNET_PATH.access} data-controller="autosubmit">
          <input type="hidden" name="panel" value="reach" />
          <input type="hidden" name="src" value={q.src} />
          <input type="hidden" name="dst" value={q.dst} />
          <input type="hidden" name="service" value={q.service} />
          {q.port ? <input type="hidden" name="port" value={q.port} /> : null}
          {q.user ? <input type="hidden" name="user" value={q.user} /> : null}
          <label>
            <span class="tn-vh">Source</span>
            <select class="vp-sel" name="from" data-action="change->autosubmit#submit">
              <Options options={vm.reachSources} selected={vm.reachFrom} />
            </select>
          </label>
          <button type="submit" class="vp-btn">
            Show
          </button>
        </form>
      </header>
      <div class="tablewrap">
        <table class="vp-table">
          <thead>
            <tr>
              <th>Destination</th>
              <th>Service</th>
              <th>Allowed by</th>
              <th>Evidence</th>
            </tr>
          </thead>
          <tbody>
            {rows.length ? (
              rows.map((r) => (
                <tr class="row">
                  <td>
                    <a class="rowlink" href={r.href}>
                      <b class="nm">{r.destination}</b>
                    </a>
                  </td>
                  <td data-l="Service">{r.service}</td>
                  <td data-l="Allowed by">
                    {r.allowedBy.map((id) => (
                      <span class="rid">{id}</span>
                    ))}
                  </td>
                  <td data-l="Evidence">
                    <State badge={r.evidence} />
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colspan={4} class="muted">
                  No rule lets {from} initiate any connection.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div class="body tn-foot">
        <span class="vp-help">Not allowed at all: {vm.reach.blocked.length ? vm.reach.blocked.join(", ") : "nothing"}. Select a row to ask about it.</span>
      </div>
    </section>
  );
}

function RulesPanel({ vm }: { vm: AccessVM }) {
  return (
    <section class="panel" aria-label="Access rules">
      <header>
        <h2>Rules</h2>
        <span class="sub">{vm.rules.note}</span>
      </header>
      <ul class="tn-rules">
        {vm.rules.rows.map((r) => (
          <RuleLine r={r} csrf={vm.frame.csrf} compact={false} />
        ))}
      </ul>
    </section>
  );
}

function AddRulePanel({ vm }: { vm: AccessVM }) {
  const a = vm.add;
  return (
    <section class="panel" aria-label="Add a rule">
      <header>
        <h2>Add a rule</h2>
      </header>
      <form class="body tn-add" method="post" action={a.action} data-refresh-hold data-turbo="false">
        <Csrf value={vm.frame.csrf} />
        <input type="hidden" name="kind" value="access" />
        <div class="vp-form4">
          <label class="fld">
            Kind
            <select class="vp-sel" name="op">
              <option value="add_grant">Network port</option>
              <option value="add_ssh_rule">SSH login</option>
            </select>
          </label>
          <label class="fld">
            From
            <select class="vp-sel" name="src">
              <Options options={a.sources} selected="" />
            </select>
          </label>
          <label class="fld">
            To
            <select class="vp-sel" name="dst">
              <Options options={a.destinations} selected="" />
            </select>
          </label>
          <label class="fld">
            Reason (kept in the audit trail)
            <input class="vp-in" name="reason" required maxlength={120} placeholder="Why does this connection need to exist?" autocomplete="off" />
          </label>
        </div>
        <fieldset class="tn-fs">
          <legend>Only for a network port</legend>
          <div class="vp-form4">
            <label class="fld">
              Protocol
              <select class="vp-sel" name="proto">
                <option value="tcp">tcp</option>
                <option value="udp">udp</option>
              </select>
            </label>
            <label class="fld">
              Ports (comma list)
              <input class="vp-in mono" name="ports" inputmode="numeric" placeholder="443, 8443" autocomplete="off" />
            </label>
          </div>
        </fieldset>
        <fieldset class="tn-fs">
          <legend>Only for an SSH login</legend>
          <div class="vp-form4">
            <label class="fld">
              Account
              <select class="vp-sel" name="users">
                <Options options={a.users} selected="" />
              </select>
            </label>
            <label class="fld">
              Sign-in
              <select class="vp-sel" name="action">
                <option value="accept">No re-check</option>
                <option value="check">Re-check periodically</option>
              </select>
            </label>
            <label class="fld">
              Re-check every
              <input class="vp-in mono" name="check_period" placeholder="12h" autocomplete="off" />
            </label>
          </div>
        </fieldset>
        <p class="vp-help">{a.note}</p>
        <div class="gap8">
          <button type="submit" class="btn primary">
            Review rule
          </button>
        </div>
      </form>
    </section>
  );
}

function Browse({ vm }: { vm: AccessVM }) {
  const from = vm.reachSources.find((o) => o.value === vm.reachFrom)?.label ?? vm.reachFrom;
  return (
    <div class="gap8" role="group" aria-label="More about access">
      <span class="k2">Browse</span>
      <div class="seg">
        <a href={vm.panelHrefs.reach} aria-current={vm.panel === "reach" ? "true" : undefined}>
          What can {from} reach
        </a>
        <a href={vm.panelHrefs.rules} aria-current={vm.panel === "rules" ? "true" : undefined}>
          Rules · {vm.rules.rows.length}
        </a>
        <a href={vm.panelHrefs.add} aria-current={vm.panel === "add" ? "true" : undefined}>
          Add a rule
        </a>
      </div>
    </div>
  );
}

export function AccessFrame({ vm }: { vm: AccessVM }) {
  return (
    <LiveFrame up={vm.frame.up}>
      <TailnetShell frame={vm.frame}>
        <div class="stack">
          {vm.pendingNote ? <Banner tone="info" title="A change is waiting." text={vm.pendingNote} /> : null}
          <section class="panel" aria-label="Access explainer">
            <div class="body tn-grid">
              <Question vm={vm} />
              <Verdict v={vm.verdict} />
              <Why vm={vm} v={vm.verdict} />
            </div>
          </section>
          <Browse vm={vm} />
          {vm.panel === "reach" ? <ReachPanel vm={vm} /> : vm.panel === "rules" ? <RulesPanel vm={vm} /> : vm.panel === "add" ? <AddRulePanel vm={vm} /> : null}
        </div>
      </TailnetShell>
    </LiveFrame>
  );
}

export function AccessPage({ chrome, vm }: { chrome: Chrome; vm: AccessVM }) {
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title="Tailnet access" refresh={true}>
      <AccessFrame vm={vm} />
    </TailnetLayout>
  );
}

export function SettingsPage({ chrome, vm }: { chrome: Chrome; vm: SettingsVM }) {
  const f = vm.form;
  const v = f.values;
  const sshKnown = v.sshMode === "tailscale" || v.sshMode === "openssh";
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title={`Settings for ${f.name}`} refresh={false}>
      <TailnetShell frame={vm.frame}>
        <form class="vp-body tn-settings-form" method="post" action={vm.action} data-turbo="false">
          <Csrf value={vm.frame.csrf} />
          <input type="hidden" name="kind" value="hosts" />
          <input type="hidden" name="host" value={f.host} />
          {f.hostOptions.length > 1 ? (
            <div class="seg vp-hostseg" role="group" aria-label="Host">
              {f.hostOptions.map((o) =>
                o.disabled ? (
                  <span aria-disabled="true" class="tn-seg-off">
                    {o.label}
                  </span>
                ) : (
                  <a href={settingsPath(o.value)} aria-current={o.value === f.host ? "true" : undefined}>
                    {o.label}
                  </a>
                ),
              )}
            </div>
          ) : null}
          {vm.error ? (
            <div class="alert bad" role="alert">
              <span>!</span>
              <span>{vm.error}</span>
            </div>
          ) : null}
          <div class="vp-card">
            <div class="vp-ch">
              <div class="vp-logo" aria-hidden="true">
                {f.name.slice(0, 1).toUpperCase()}
              </div>
              <div>
                <div class="nm">{f.name}</div>
                <div class="sub">{f.blurb}</div>
              </div>
              <span class="sp"></span>
              <State badge={f.roleBadge} />
            </div>
            {f.drift ? (
              <div class="vp-warn" role="status">
                <span aria-hidden="true">⚠</span>
                <span>{f.drift}</span>
              </div>
            ) : null}
            <div class="vp-field">
              <label for="tn-ssh">SSH</label>
              <select id="tn-ssh" class="vp-sel" name="ssh_mode">
                <option value="tailscale" selected={v.sshMode === "tailscale"}>
                  Tailscale SSH
                </option>
                <option value="openssh" selected={v.sshMode === "openssh"}>
                  OpenSSH
                </option>
                {sshKnown ? null : (
                  <option value={v.sshMode} selected>
                    {v.sshMode} (current)
                  </option>
                )}
              </select>
              <span class="vp-help">Tailscale SSH lets the tailnet decide who gets a shell; OpenSSH leaves that to the host's own sshd.</span>
            </div>
            <div class="vp-field">
              <span class="vp-lab" id="tn-dns-l">
                Tailnet DNS
              </span>
              <label class="vp-toggle">
                <input type="checkbox" role="switch" name="accept_dns" value="on" checked={v.acceptDns} aria-labelledby="tn-dns-l" />
                <span class="vp-knob"></span>
              </label>
              <span class="vp-help">Resolve other hosts by their MagicDNS names.</span>
            </div>
            <div class="vp-field">
              <span class="vp-lab" id="tn-shields-l">
                Shields up
              </span>
              <label class="vp-toggle">
                <input type="checkbox" role="switch" name="shields_up" value="on" checked={v.shieldsUp} aria-labelledby="tn-shields-l" />
                <span class="vp-knob"></span>
              </label>
              <span class="vp-help">Refuse every incoming tailnet connection, including SSH from an operator.</span>
            </div>
            <div class="vp-field">
              <label for="tn-warn">Key warning</label>
              <input id="tn-warn" class="vp-in mono tn-num" type="number" name="warn_days" min={1} max={3650} value={String(v.warnDays)} inputmode="numeric" />
              <span class="vp-help">days before the key expires</span>
            </div>
            <div class="vp-field">
              <label for="tn-crit">Key critical</label>
              <input id="tn-crit" class="vp-in mono tn-num" type="number" name="critical_days" min={1} max={3650} value={String(v.criticalDays)} inputmode="numeric" />
              <span class="vp-help">days before the key expires</span>
            </div>
            <details class="vp-adv" data-k="tn:adv">
              <summary>Advanced</summary>
              <div class="vp-field">
                <label for="tn-name">Name</label>
                <input id="tn-name" class="vp-in mono" name="name" value={v.name} maxlength={32} autocomplete="off" spellcheck={false} />
                <span class="vp-help">The MagicDNS name. Anything that reaches the host by its old name stops resolving.</span>
              </div>
              <fieldset class="tn-fs tn-tags">
                <legend>Tags</legend>
                {f.tagOptions.map((t) => (
                  <label class="check">
                    <input type="checkbox" name="tags" value={t.tag} checked={t.checked} />
                    <span>
                      <span class="mono">{t.tag}</span>
                      {t.legacy ? (
                        <>
                          {" "}
                          <span class="vp-state stale">
                            <i></i>Legacy
                          </span>
                        </>
                      ) : null}
                    </span>
                  </label>
                ))}
              </fieldset>
              {f.locked.map((l) => (
                <div class="vp-field">
                  <span class="vp-lab">{l.label}</span>
                  <span class="vp-state lock">
                    <i></i>Locked
                  </span>
                  <span class="vp-help">{l.text}</span>
                </div>
              ))}
            </details>
            <details class="vp-hood" data-k="tn:hood">
              <summary>Under the hood</summary>
              <table class="mono">
                <tbody>
                  {f.underTheHood.map((r) => (
                    <tr>
                      <td>{r.key}</td>
                      <td>{r.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p class="vp-help tn-fileNote">{f.fileNote}</p>
            </details>
          </div>
          <label class="check tn-ack">
            <input type="checkbox" name="lockout_ack" value="on" />
            <span>I understand that changing the SSH mode, tailnet DNS, shields or the name can cut off access to this host, including mine.</span>
          </label>
          <p class="vp-help">{f.applyNote}</p>
          <div class="gap8">
            <button type="submit" class="btn primary">
              Review change
            </button>
            <a class="btn" href={TAILNET_PATH.devices}>
              Cancel
            </a>
          </div>
          <p class="vp-help">Personal devices and employer-managed hosts have no settings here; the server rejects requests that name them. Tailnet-wide DNS is changed in the policy workflow.</p>
        </form>
      </TailnetShell>
    </TailnetLayout>
  );
}
