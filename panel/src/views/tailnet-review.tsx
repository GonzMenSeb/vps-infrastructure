import type { Effect, Warning } from "../tailnet/review";
import type { Chrome } from "./overview";
import { Banner, Csrf, Diff, Disclosure, State, TailnetLayout, TailnetShell } from "./tailnet-kit";
import type { Badge, ReviewVM } from "./tailnet-vm";

const EFFECT: Record<Effect["status"], Badge> = {
  new: { tone: "warn", label: "New access" },
  lost: { tone: "info", label: "Lost access" },
  still_allowed: { tone: "warn", label: "Still allowed" },
  already_allowed: { tone: "off", label: "Already allowed" },
  changed: { tone: "info", label: "Changed" },
};

function Effects({ effects }: { effects: Effect[] }) {
  if (!effects.length) return <p class="vp-help">The review lists no change in who can reach what.</p>;
  return (
    <ul class="vp-efl">
      {effects.map((e) => (
        <li>
          <State badge={EFFECT[e.status]} />
          <span>
            {e.text}
            {e.via && e.via.length ? <span class="vp-help"> Through {e.via.join(", ")}.</span> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Notes({ warnings, blocked, effects }: { warnings: Warning[]; blocked: string[]; effects: Effect[] }) {
  const shown = new Set(effects.map((e) => e.text));
  const rest = warnings.filter((w) => (w.severity === "block" ? !blocked.includes(w.text) : !shown.has(w.text)));
  const gate = rest.filter((w) => w.severity !== "info");
  const info = rest.filter((w) => w.severity === "info");
  if (!gate.length && !info.length) return null;
  return (
    <div class="tn-notes">
      {gate.map((w) => (
        <div class={w.severity === "block" ? "vp-still tn-block" : "vp-still"} role={w.severity === "block" ? "alert" : undefined}>
          <b>{w.severity === "block" ? "Blocked. " : "Needs your acknowledgement. "}</b>
          {w.text}
        </div>
      ))}
      {info.map((w) => (
        <div class="tn-note">
          <span class="vp-state info">
            <i></i>Note
          </span>
          <span>{w.text}</span>
        </div>
      ))}
    </div>
  );
}

export function ReviewPage({ chrome, vm }: { chrome: Chrome; vm: ReviewVM }) {
  const note = vm.canSubmit ? null : (vm.disabledReason ?? "Submitting is not available for this review.");
  const stale = !vm.approval.fresh;
  return (
    <TailnetLayout chrome={chrome} frame={vm.frame} title={vm.title} refresh={false}>
      <TailnetShell frame={vm.frame}>
        <section class="panel tn-sheet" aria-label="Review the change">
          <form method="post" action={vm.form.action}>
            <Csrf value={vm.frame.csrf} />
            <input type="hidden" name="edit" value={vm.form.edit} />
            <input type="hidden" name="token" value={vm.form.token} />
            {vm.form.revertOf !== null ? <input type="hidden" name="revert_of" value={String(vm.form.revertOf)} /> : null}
            <div class="tn-sheet-in">
              <div class="head">
                <h2>{vm.title}</h2>
                <span class="vp-state info">
                  <i></i>
                  {vm.route === "proposal" ? "Proposal on GitHub" : "Applied from the panel"}
                </span>
              </div>
              <p class="vp-help tn-route">{vm.routeNote}</p>
              {vm.blocked.length ? (
                <Banner
                  tone="bad"
                  title="This change is blocked."
                  text={
                    <>
                      {vm.blocked.map((b) => (
                        <span class="tn-line">{b}</span>
                      ))}{" "}
                      The panel cannot override this; change the draft and review again.
                    </>
                  }
                />
              ) : null}
              {vm.revertNote ? <Banner tone="info" title="This is a revert." text={vm.revertNote} /> : null}
              <section aria-label="What changes">
                <p class="tn-headline">{vm.headline}</p>
                <ul class="vp-plain">
                  {vm.summary.map((s) => (
                    <li>
                      <span>{s}</span>
                    </li>
                  ))}
                </ul>
              </section>
              <section aria-label="Effect on access">
                <h3 class="k2">Effect on access</h3>
                <Effects effects={vm.effects} />
                <Notes warnings={vm.warnings} blocked={vm.blocked} effects={vm.effects} />
              </section>
              <section class="vp-discs" aria-label="Details">
                <Disclosure k="tn:rv:diff" label="Exact change" meta={`${vm.diff.length} ${vm.diff.length === 1 ? "line" : "lines"}`}>
                  {vm.diff.length ? <Diff lines={vm.diff} /> : <p class="vp-help">There is no repository change to show.</p>}
                  <p class="vp-help tn-gap">The audit trail stores this diff as shown, with secrets and account identifiers redacted.</p>
                </Disclosure>
                <Disclosure k="tn:rv:tests" label="Policy tests" meta={vm.tests.findings.length ? `${vm.tests.findings.length} would fail` : `${vm.tests.after} run, none fail`} open={vm.tests.findings.length > 0}>
                  <div class="tn-tests">
                    {vm.tests.findings.map((f) => (
                      <div class="gap8">
                        <span class="vp-state bad">
                          <i></i>Fails
                        </span>
                        <span>{f}</span>
                      </div>
                    ))}
                    <span class="vp-help">
                      Policy tests run: {vm.tests.before} before this change, {vm.tests.after} after. {vm.tests.text}
                    </span>
                  </div>
                </Disclosure>
                <Disclosure k="tn:rv:pins" label="Pinned to" meta={`revision ${vm.pinned.revision}`}>
                  <div class="pin">
                    <span>
                      Revision <b>{vm.pinned.revision}</b>
                    </span>
                    {vm.pinned.hosts.map((h) => (
                      <span>
                        {h.host} <b>{h.fp ?? "not observed"}</b>
                      </span>
                    ))}
                    <span>
                      Expires in <b>{vm.pinned.expiresMinutes} min</b>
                    </span>
                  </div>
                  <p class="vp-help tn-gap">If the revision or any observed device identity changes before this is submitted, it is rejected and you review again.</p>
                </Disclosure>
                <Disclosure k="tn:rv:approval" label="Approval and sign-in" meta={vm.approval.fresh ? "signed in" : "sign in again"}>
                  <p class="tn-p">{vm.approval.text}</p>
                  <p class="vp-help tn-gap">{vm.approval.signedIn}</p>
                </Disclosure>
              </section>
              {vm.needsAck ? (
                <label class="check tn-ack">
                  <input type="checkbox" name="ack" value="on" required />
                  <span>{vm.ackText ?? "I have read the warnings above and still want to submit this change."}</span>
                </label>
              ) : null}
            </div>
            <div class="tn-sheet-foot">
              {note ? (
                <span class="vp-help" id="tn-submit-note" role="status">
                  {note}
                </span>
              ) : (
                <span class="vp-help">{vm.approval.signedIn}</span>
              )}
              <span class="sp"></span>
              <a class="btn" href={vm.backHref}>
                Back
              </a>
              {stale ? (
                <a class="btn primary" href={vm.approval.reauthHref}>
                  Sign in again
                </a>
              ) : null}
              <button type="submit" class={stale ? "btn" : "btn primary"} disabled={!vm.canSubmit} aria-describedby={note ? "tn-submit-note" : undefined}>
                {vm.submitLabel}
              </button>
            </div>
          </form>
        </section>
      </TailnetShell>
    </TailnetLayout>
  );
}
