import { LiveFrame } from "./components";
import type { Chrome } from "./overview";
import { Banner, Chev, Csrf, Diff, Disclosure, Facts, Options, State, TAILNET_PATH, TailnetLayout, TailnetShell, changeLabel } from "./tailnet-kit";
import type { ChangeVM, ChangesVM, IdentityCard, WorkflowStep, WorkflowVM } from "./tailnet-vm";

function Pills({ c }: { c: ChangeVM }) {
  const { queued, applied, verified, failed } = c.pills;
  return (
    <div class="vp-pills" role="status" aria-live="polite" aria-label="Change progress">
      <State badge={queued} />
      <s aria-hidden="true">›</s>
      <State badge={applied} />
      <s aria-hidden="true">›</s>
      <State badge={verified} />
      <s aria-hidden="true">·</s>
      {failed.tone === "bad" ? (
        <State badge={failed} />
      ) : (
        <span class="vp-state ghost" title={failed.title}>
          <i></i>
          <span class="tn-vh">Not </span>
          {failed.label}
        </span>
      )}
    </div>
  );
}

function ChangeBody({ c, csrf }: { c: ChangeVM; csrf: string }) {
  const rows = c.facts.some((f) => f.k.toLowerCase() === "actor") ? c.facts : [{ k: "Actor", v: c.actor }, ...c.facts];
  return (
    <>
      <Facts rows={rows} />
      {c.steps.length ? (
        <ul class="tn-steps" aria-label="Stages of this change">
          {c.steps.map((s) => (
            <li>
              <State badge={s.badge} />
              <span>{s.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {c.diff.length ? <Diff lines={c.diff} /> : null}
      {c.canRevert ? (
        <form method="post" action={c.revertAction} class="inline" data-turbo="false">
          <Csrf value={csrf} />
          <button type="submit" class="vp-btn">
            Revert…
          </button>
        </form>
      ) : null}
    </>
  );
}

function Latest({ c, csrf }: { c: ChangeVM; csrf: string }) {
  return (
    <section class="panel" aria-label="Latest change">
      <div class="body tn-grid">
        <div class="tn-lhead">
          <div>
            <span class="mono tn-id">{changeLabel(c.id)}</span> · <b>{c.title}</b> <span class="vp-help">{c.when}</span>
          </div>
          <Pills c={c} />
        </div>
        {c.waiting ? (
          <p class="tn-wait">
            <b>{c.waiting.title}</b> {c.waiting.text}
          </p>
        ) : null}
        {c.banners.map((b) => (
          <Banner tone={b.tone} title={b.title} text={b.text} />
        ))}
        <details class="tn-ldet" data-k="tn:latest">
          <summary class="vp-btn lnk">Details</summary>
          <div class="tn-ldet-in">
            <ChangeBody c={c} csrf={csrf} />
          </div>
        </details>
      </div>
    </section>
  );
}

function Row({ c, csrf }: { c: ChangeVM; csrf: string }) {
  return (
    <li class="vp-li">
      <details class="vp-d" data-k={`tn:c:${c.id}`}>
        <summary class="vp-ln">
          <span class="vp-id mono">{changeLabel(c.id)}</span>
          <span class="vp-tx">
            <b>{c.title}</b>
            <span class="why">{c.when}</span>
          </span>
          <span class="vp-end">
            <State badge={c.state} />
            <Chev />
          </span>
        </summary>
        <div class="vp-ld">
          {c.banners.map((b) => (
            <Banner tone={b.tone} title={b.title} text={b.text} />
          ))}
          <ChangeBody c={c} csrf={csrf} />
        </div>
      </details>
    </li>
  );
}

export function ChangesFrame({ vm }: { vm: ChangesVM }) {
  const csrf = vm.frame.csrf;
  return (
    <LiveFrame up={vm.frame.up}>
      <TailnetShell frame={vm.frame}>
        <div class="stack">
          {vm.mergedNotApplied ? <Banner tone="warn" title="Merged, not applied." text={vm.mergedNotApplied} /> : null}
          {vm.latest ? (
            <Latest c={vm.latest} csrf={csrf} />
          ) : (
            <div class="vp-sum" role="status">
              <span class={vm.idle ? "vp-state ok" : "vp-state off"}>
                <i></i>
                {vm.idle ? "Idle" : "Nothing recorded"}
              </span>
              <span class="t">{vm.idle ? "No change in flight" : "No change to show yet"}</span>
            </div>
          )}
          <section class="panel" aria-label="Audit trail">
            <header>
              <h2>Audit trail</h2>
              <span class="sub">every request, including refused ones</span>
            </header>
            {vm.history.length ? (
              <ul class="vp-lines">
                {vm.history.map((c) => (
                  <Row c={c} csrf={csrf} />
                ))}
              </ul>
            ) : (
              <div class="body muted">No change has been requested yet.</div>
            )}
            <div class="body tn-foot">
              <span class="vp-help">
                {vm.knownGood ? (
                  <>
                    Known-good revision <span class="mono">{vm.knownGood}</span>: a revert goes back to it, through the same review.
                  </>
                ) : (
                  "No known-good revision is recorded yet, so there is nothing to revert to."
                )}
              </span>
            </div>
            <div class="body tn-foot">
              <Disclosure k="tn:recovery" label="If the panel is unreachable">
                <ol class="tn-ol">
                  {vm.recovery.map((r) => (
                    <li>{r}</li>
                  ))}
                </ol>
              </Disclosure>
            </div>
          </section>
        </div>
      </TailnetShell>
    </LiveFrame>
  );
}

export function ChangesPage({ chrome, vm }: { chrome: Chrome; vm: ChangesVM }) {
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title="Tailnet changes" refresh={true}>
      <ChangesFrame vm={vm} />
    </TailnetLayout>
  );
}

function Ident({ c, other }: { c: IdentityCard; other: IdentityCard }) {
  const theirs = new Map(other.rows.map((r) => [r.k, r.v]));
  return (
    <section>
      <header>
        <h3>{c.title}</h3>
        <State badge={c.badge} />
      </header>
      {c.rows.length ? (
        <dl>
          {c.rows.map((r) => {
            const o = theirs.get(r.k);
            const differs = o !== undefined && o !== r.v;
            return (
              <>
                <dt>{r.k}</dt>
                <dd class={`${r.mono ? "mono" : ""}${differs ? " diff" : ""}`.trim() || undefined}>
                  {r.v}
                  {r.badge ? (
                    <>
                      {" "}
                      <State badge={r.badge} />
                    </>
                  ) : null}
                  {differs ? <span class="tn-vh"> (differs from the other identity)</span> : null}
                </dd>
              </>
            );
          })}
        </dl>
      ) : (
        <div class="empty">{c.empty ?? "None."}</div>
      )}
    </section>
  );
}

const PRE: Record<"ok" | "warn" | "bad", { ic: string; label: string; word: string }> = {
  ok: { ic: "✓", label: "Passed", word: "Passed" },
  warn: { ic: "!", label: "Warning", word: "Warning" },
  bad: { ic: "✕", label: "Failed", word: "Failed" },
};

function shownStep(steps: WorkflowStep[]): { step: WorkflowStep; n: number } | null {
  const at = steps.findIndex((s) => s.state === "current" || s.state === "blocked");
  const i = at >= 0 ? at : steps.findIndex((s) => s.state === "todo");
  return i >= 0 ? { step: steps[i]!, n: i + 1 } : null;
}

export function WorkflowFrame({ vm }: { vm: WorkflowVM }) {
  const shown = shownStep(vm.steps);
  const done = vm.steps.filter((s) => s.state === "done");
  const none = vm.mode.id === "none";
  return (
    <LiveFrame up={vm.frame.up}>
      <TailnetShell frame={vm.frame}>
        <div class="stack">
          <form class="bar tn-pick" method="get" action={TAILNET_PATH.workflow} data-controller="autosubmit" aria-label="Choose a host">
            <label class="field">
              Host
              <select class="vp-sel" name="host" data-action="change->autosubmit#submit">
                <Options options={vm.hosts} selected={vm.host} />
              </select>
            </label>
            {none ? (
              <label class="field">
                What to look at
                <select class="vp-sel" name="mode">
                  <option value="enroll">Enroll a new host</option>
                  <option value="replace">Replace a host</option>
                  <option value="renew">Renew a key</option>
                </select>
              </label>
            ) : (
              <input type="hidden" name="mode" value={vm.mode.id} />
            )}
            <button type="submit" class="vp-btn">
              Show status
            </button>
          </form>
          <div class="tn-mode">
            <h2>{vm.mode.title}</h2>
            <p class="vp-help">{vm.mode.text}</p>
          </div>
          {vm.steps.length ? (
            <div class="vp-prog" role="img" aria-label={shown ? `Step ${shown.n} of ${vm.steps.length}` : `${done.length} of ${vm.steps.length} steps finished`}>
              {vm.steps.map((s) => (
                <i class={s.state === "done" ? "done" : s.state === "current" ? "cur" : s.state === "blocked" ? "stuck" : undefined}></i>
              ))}
            </div>
          ) : null}
          {done.length ? (
            <div class="vp-donelist">
              {done.map((s) => (
                <div class="vp-done">
                  <span class="ck" aria-hidden="true">
                    ✓
                  </span>
                  <b>{s.label}</b>
                  <span class="mu">{s.text}</span>
                </div>
              ))}
            </div>
          ) : null}
          {shown ? (
            <section class={shown.step.state === "blocked" ? "panel vp-step bad" : "panel vp-step"} aria-label="Current step">
              <header>
                <h2>
                  Step {shown.n} of {vm.steps.length} · {shown.step.label}
                </h2>
                {shown.step.state === "blocked" ? <State badge={{ tone: "bad", label: "Blocked" }} /> : shown.step.state === "todo" ? <State badge={{ tone: "off", label: "Not started" }} /> : null}
                <span class="sub">{shown.step.text}</span>
              </header>
              <div class="body tn-grid">
                <div class="vp-ident">
                  <Ident c={vm.current} other={vm.candidate} />
                  <Ident c={vm.candidate} other={vm.current} />
                </div>
                {vm.preflight.length ? (
                  <ul class="vp-pre tn-pre" aria-label="Preflight">
                    {vm.preflight.map((p) => (
                      <li>
                        <span class={`ic ${p.tone}`} aria-hidden="true">
                          {PRE[p.tone].ic}
                        </span>
                        <span>
                          <b>{p.label}</b>
                        </span>
                        <span class={`vp-state ${p.tone}`}>
                          <i></i>
                          {PRE[p.tone].word}
                        </span>
                        <span class="why">{p.text}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div class="tn-callout">
                  <span class="k2">Next safe action</span>
                  <b>{vm.next.title}</b>
                  <p>{vm.next.text}</p>
                  <p class="vp-help">It runs from the controller; the steps are in the tailnet runbook.</p>
                  <p class="vp-help">Runbook: {vm.next.runbook}</p>
                </div>
              </div>
            </section>
          ) : null}
          <p class="tn-never">
            <span class="vp-state lock">
              <i></i>Never automatic
            </span>
            <span>{vm.neverAuto}</span>
          </p>
          {vm.recovery.length ? (
            <Disclosure k="tn:wf:recovery" label="Recovery">
              <ol class="tn-ol">
                {vm.recovery.map((r) => (
                  <li>{r}</li>
                ))}
              </ol>
            </Disclosure>
          ) : null}
          <div class="gap8">
            <a class="btn" href={TAILNET_PATH.devices}>
              Back to Devices
            </a>
          </div>
        </div>
      </TailnetShell>
    </LiveFrame>
  );
}

export function WorkflowPage({ chrome, vm }: { chrome: Chrome; vm: WorkflowVM }) {
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title="Tailnet workflow" refresh={true}>
      <WorkflowFrame vm={vm} />
    </TailnetLayout>
  );
}
