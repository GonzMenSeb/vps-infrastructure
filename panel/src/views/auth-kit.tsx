import { Chip } from "./components";
import { EditForm, PendingBlock, RotateForm, Value } from "./auth-tab";
import type { AuthTabVM } from "./auth-model";
import type { KitCard, KitDialog, KitItem, KitKey, KitSection, KitSetting, KitStatus, KitVM } from "./auth-kit-model";
import { consequenceText, type Change, type Consequence } from "../secrets/settings";

function fieldAttrs(s: KitSetting) {
  return {
    "data-vp-field": s.id,
    "data-label": s.fullLabel,
    "data-mode": s.mode,
    "data-initial": s.initial,
    "data-restart": s.restart,
    "data-also": s.alsoUsedBy.join(", "),
    "data-on": s.on ?? undefined,
    "data-off": s.off ?? undefined,
  };
}

function Select({ s }: { s: KitSetting }) {
  const id = `vp-${s.id}`;
  const known = s.options.some((o) => o.value === s.initial);
  return (
    <div class="vp-field" {...fieldAttrs(s)}>
      <label for={id} title={s.help ?? undefined}>
        {s.label}
      </label>
      <select id={id} class="vp-sel" name={s.name} disabled={s.disabled}>
        <option value="" selected={s.initial === ""}>
          {s.appDefaultText}
        </option>
        {s.initial !== "" && !known ? (
          <option value={s.initial} selected>
            {s.initial} (current)
          </option>
        ) : null}
        {s.options.map((o) => (
          <option value={o.value} selected={o.value === s.initial}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function Text({ s }: { s: KitSetting }) {
  const id = `vp-${s.id}`;
  return (
    <div class="vp-field stack" {...fieldAttrs(s)}>
      <label for={id} title={s.help ?? undefined}>
        {s.label}
      </label>
      <input
        id={id}
        class="vp-in mono"
        type="text"
        name={s.name}
        value={s.initial}
        placeholder={s.appDefaultText}
        maxlength={s.maxLength ?? undefined}
        pattern={s.pattern ?? undefined}
        disabled={s.disabled}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
      />
      {s.rule ? <div class="vp-help">{s.rule}</div> : null}
    </div>
  );
}

function Segmented({ s }: { s: KitSetting }) {
  return (
    <div class="vp-field stack" {...fieldAttrs(s)}>
      <span class="vp-lab" id={`vp-${s.id}-l`} title={s.help ?? undefined}>
        {s.label}
      </span>
      <div class="vp-segwrap">
        <div class="vp-seg" role="radiogroup" aria-labelledby={`vp-${s.id}-l`}>
          {s.options.map((o) => (
            <label class="vp-segopt">
              <input type="radio" name={s.name} value={o.value} checked={o.value === s.initial} disabled={s.disabled} />
              <span class="vp-segbtn">{o.label}</span>
              {o.description ? <span class="vp-segdesc vp-help">{o.description}</span> : null}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

function Toggle({ s }: { s: KitSetting }) {
  return (
    <div class="vp-field" {...fieldAttrs(s)}>
      <span class="vp-lab" id={`vp-${s.id}-l`}>
        {s.label}
      </span>
      <label class="vp-toggle">
        <input type="checkbox" role="switch" name={s.name} value={s.on ?? ""} checked={s.initial === s.on} disabled={s.disabled} aria-labelledby={`vp-${s.id}-l`} />
        <span class="vp-knob"></span>
      </label>
      {s.help ? <span class="vp-help">{s.help}</span> : null}
    </div>
  );
}

function SettingControl({ s }: { s: KitSetting }) {
  if (s.display === "segmented") return <Segmented s={s} />;
  if (s.display === "toggle") return <Toggle s={s} />;
  if (s.display === "text") return <Text s={s} />;
  return <Select s={s} />;
}

function KeyRow({ k, lock }: { k: KitKey; lock: boolean }) {
  const off = lock || !k.editable;
  return (
    <>
      <div class="vp-field">
        <span class="vp-lab">{k.label}</span>
        <Chip tone={k.tone}>{k.chip}</Chip>
        <span class="sp"></span>
        {k.editable ? (
          <>
            <button type="button" class={`vp-btn ${k.state === "configured" ? "" : "p"}`.trim()} data-action="settings#open" data-settings-id-param={k.set.id} disabled={off}>
              {k.state === "configured" ? "Replace" : "Set key"}
            </button>
            {k.remove ? (
              <button type="button" class="vp-btn d" data-action="settings#open" data-settings-id-param={k.remove.id} disabled={off}>
                Remove
              </button>
            ) : null}
          </>
        ) : (
          <span class="small muted">Read-only</span>
        )}
      </div>
      {k.state !== "configured" && k.help ? <div class="vp-help vp-keyhelp">{k.help}</div> : null}
      {!k.editable && k.readOnlyReason ? <div class="vp-help">{k.readOnlyReason}</div> : null}
    </>
  );
}

function Item({ item, lock }: { item: KitItem; lock: boolean }) {
  return item.kind === "key" ? <KeyRow k={item.key} lock={lock} /> : <SettingControl s={item.setting} />;
}

function Card({ card, lock }: { card: KitCard; lock: boolean }) {
  return (
    <div class={`vp-card ${card.wide ? "wide" : ""} ${card.isDefault ? "is-default" : ""}`.trim()} id={`vp-card-${card.id}`}>
      <div class="vp-ch">
        <div class="vp-logo" aria-hidden="true">
          {card.icon}
        </div>
        <div>
          <div class="nm">{card.title}</div>
          {card.sub || card.defaultSub ? (
            <div class="sub">
              {card.option && card.defaultSub ? <span class="when-default">{card.defaultSub}</span> : null}
              {card.sub ? <span class={card.option && card.defaultSub ? "when-not-default" : ""}>{card.sub}</span> : null}
            </div>
          ) : null}
        </div>
        <span class="sp"></span>
        {card.option ? (
          <label class="vp-defbtn">
            <input type="radio" name={card.option.name} value={card.option.value} checked={card.option.checked} disabled={card.option.disabled} />
            <span class="when-off">Make default</span>
            <span class="when-on">✓ Default</span>
          </label>
        ) : null}
      </div>
      <div class={card.cols ? "vp-cols" : "vp-stackf"}>
        {card.items.map((item) => (
          <div>
            <Item item={item} lock={lock} />
          </div>
        ))}
      </div>
      {card.warning ? (
        <div class="vp-warn" role="status">
          <span aria-hidden="true">⚠</span>
          <span>{card.warning}</span>
        </div>
      ) : null}
      {card.advanced.length ? (
        <details class="vp-adv" data-k={`adv:${card.id}`}>
          <summary>Advanced</summary>
          {card.advanced.map((item) => (
            <Item item={item} lock={lock} />
          ))}
        </details>
      ) : null}
    </div>
  );
}

function Section({ sec, lock }: { sec: KitSection; lock: boolean }) {
  const d = sec.defaultSetting;
  const attrs = d ? fieldAttrs(d) : {};
  return (
    <section class="vp-section" aria-label={sec.title} {...attrs}>
      <div class="vp-sec-h">
        <h3>{sec.title}</h3>
        {sec.help ? <p>{sec.help}</p> : null}
      </div>
      <div class="vp-grid">
        {sec.cards.map((card) => (
          <Card card={card} lock={lock} />
        ))}
      </div>
    </section>
  );
}

function Strip({ kit, vm }: { kit: NonNullable<KitVM["strip"]>; vm: AuthTabVM }) {
  const row = kit.row;
  const busy = row.pending?.state === "pending";
  const seconds = vm.secrets?.revealSeconds ?? 20;
  return (
    <div class="vp-strip">
      <b class="k">{kit.label}</b>
      <Value row={row} vm={vm} />
      <span class="vp-info" tabindex={0} role="note" title={`Show reads the value from the service's .env and hides it again after ${seconds} seconds. Every show, change and removal is recorded without the value.`} aria-label="About showing the password">
        ⓘ
      </span>
      <span class="vp-gate muted small">{vm.gateText}</span>
      <span class="sp"></span>
      {row.editable ? (
        busy ? (
          <span class="muted small">Locked while pending</span>
        ) : (
          <>
            <EditForm row={row} vm={vm} />
            {row.rotatable ? <RotateForm row={row} vm={vm} /> : null}
          </>
        )
      ) : (
        <span class="small muted">Read-only</span>
      )}
      {!row.editable && row.readOnlyReason ? <p class="hint acct-why">{row.readOnlyReason}</p> : null}
      {row.pending ? <PendingBlock p={row.pending} /> : null}
    </div>
  );
}

function KeyDialog({ d, minLength, danger, set, rule }: { d: KitDialog; minLength: number; danger: boolean; set: boolean; rule: string }) {
  return (
    <dialog class="vp-dialog" id={d.id} data-action="close->settings#reset">
      <form method="post" action={d.url} data-turbo="false" data-controller="csrf-field" data-action="submit->csrf-field#fill">
        <input type="hidden" name="_csrf" value="" />
        <h3>{d.title}</h3>
        {d.body.map((line) => (
          <p class="vp-help">{line}</p>
        ))}
        {set ? (
          <>
            <input
              class="vp-in mono"
              type="password"
              name="value"
              required
              minlength={minLength}
              maxlength={512}
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              aria-label="New key"
              placeholder="Paste key"
            />
            <p class="vp-help">{rule}</p>
          </>
        ) : null}
        <p class="vp-warn" hidden data-settings-target="note">
          <span aria-hidden="true">⚠</span>
          <span>
            You also have <b data-settings-target="noteCount"></b> unapplied change(s). They are not part of this save, which deploys on its own; they stay in the bar for a second deploy once this one finishes.
          </span>
        </p>
        <div class="acts">
          <button type="button" class="vp-btn" data-action="settings#close">
            Cancel
          </button>
          <button type="submit" class={`vp-btn ${danger ? "d" : "p"}`}>
            {d.ok}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function Status({ st }: { st: KitStatus }) {
  const tone = st.state === "applied" ? "ok" : st.state === "pending" ? "info" : st.state === "unchanged" ? "" : "bad";
  return (
    <div class="vp-status" role="status">
      <Chip tone={tone} pulse={st.state === "pending"}>
        {st.state === "pending" ? "Pending" : st.text}
      </Chip>
      <span>{st.title}</span>
      {st.state === "pending" ? <span class="sec">{st.text}</span> : null}
      {st.message ? <span class="sec">{st.message}</span> : null}
      {st.editHref ? <a href={st.editHref}>Edit build</a> : null}
      {st.deployHref ? <a href={st.deployHref}>Deploy build</a> : null}
      <span class="muted">{st.ageText}</span>
    </div>
  );
}

export function Kit({ vm, kit }: { vm: AuthTabVM; kit: KitVM }) {
  const s = vm.secrets;
  const lock = !kit.canApply;
  const keys = kit.sections.flatMap((sec) => sec.cards.flatMap((c) => [...c.items, ...c.advanced])).flatMap((i) => (i.kind === "key" ? [i.key] : []));
  const pendingNote = kit.busy ? "A deploy is already in progress for this service. Apply when it finishes." : null;
  return (
    <div class="vp" data-controller="settings" data-settings-service-value={kit.serviceId} data-settings-name-value={kit.serviceName} data-settings-review-url-value={kit.reviewUrl}>
      <div class="vp-body">
        {kit.strip ? <Strip kit={kit.strip} vm={vm} /> : null}
        <form class="vp-form" data-settings-target="form" data-action="submit->settings#noSubmit change->settings#changed input->settings#changed">
          {kit.sections.map((sec) => (
            <Section sec={sec} lock={lock} />
          ))}
        </form>
        <details class="vp-hood" data-k="hood">
          <summary>Under the hood: how this maps to the deployment</summary>
          <table class="mono">
            <tbody>
              {kit.hood.map((r) => (
                <tr>
                  <td>{r.what}</td>
                  <td>{r.tech}</td>
                  <td>{r.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        {kit.statuses.length ? <div class="vp-statuses">{kit.statuses.map((st) => <Status st={st} />)}</div> : null}
        <p class="vp-foot">{kit.note}</p>
      </div>
      <div class="vp-pending" hidden data-settings-target="bar" role="region" aria-label="Pending changes">
        <div class="in">
          <span class="t" data-settings-target="count"></span>
          <span class="m" data-settings-target="consequence"></span>
          {pendingNote ? <span class="m warn-text">{pendingNote}</span> : null}
          <span class="sp"></span>
          <button type="button" class="vp-btn lnk" data-action="settings#discard">
            Discard
          </button>
          <button type="button" class="vp-btn p" data-action="settings#review" disabled={kit.busy || !(s?.enabled ?? false)}>
            Review &amp; apply
          </button>
        </div>
      </div>
      <dialog class="vp-dialog" data-settings-target="review"></dialog>
      {keys.map((k) => (
        <>
          <KeyDialog d={k.set} minLength={1} danger={false} set={true} rule={k.rule} />
          {k.remove ? <KeyDialog d={k.remove} minLength={1} danger={true} set={false} rule={k.rule} /> : null}
        </>
      ))}
    </div>
  );
}

export function ReviewFragment({
  serviceName,
  url,
  changes,
  consequence,
  canApply,
  blocked,
  signedIn,
  reauthHref,
  error,
}: {
  serviceName: string;
  url: string;
  changes: Change[];
  consequence: Consequence;
  canApply: boolean;
  blocked: string | null;
  signedIn: number | null;
  reauthHref: string;
  error: string | null;
}) {
  const payload = JSON.stringify(changes.map((c) => ({ id: c.id, value: c.to })));
  return (
    <form method="post" action={url} data-turbo="false" data-controller="csrf-field" data-action="submit->csrf-field#fill submit->settings#applied" class="vp-review">
      <input type="hidden" name="_csrf" value="" />
      <input type="hidden" name="changes" value={payload} />
      {error ? (
        <>
          <h3>These changes cannot be applied</h3>
          <p class="vp-warn" role="alert">
            <span aria-hidden="true">⚠</span>
            <span>{error}</span>
          </p>
        </>
      ) : changes.length === 0 ? (
        <>
          <h3>Nothing to apply</h3>
          <p class="vp-help">The page already matches what {serviceName} was last deployed with.</p>
        </>
      ) : (
        <>
          <h3>
            Review {changes.length} change{changes.length === 1 ? "" : "s"}
          </h3>
          <ul class="vp-chg">
            {changes.map((c) => (
              <li>
                <b>{c.label}</b>: <s>{c.fromText}</s> → {c.toText}
              </li>
            ))}
          </ul>
          <p class="vp-help">
            <b>{consequenceText(consequence)}.</b> One vault commit and one deploy, a few minutes. Nothing is live until the deploy finishes.
            {signedIn !== null ? ` Signed in ${signedIn} min ago (a sign-in within 15 minutes is required).` : ""}
          </p>
          {blocked ? <p class="vp-warn">{blocked}</p> : null}
          {!blocked && !canApply ? (
            <p class="vp-warn">
              Your sign-in is older than 15 minutes. <a href={reauthHref} data-turbo="false">Sign in again</a> to apply; your changes are kept.
            </p>
          ) : null}
        </>
      )}
      <div class="acts">
        <button type="button" class="vp-btn" data-action="settings#close">
          Back
        </button>
        {!error && changes.length ? (
          <button type="submit" class="vp-btn p" disabled={!canApply || blocked !== null}>
            Apply
          </button>
        ) : null}
      </div>
    </form>
  );
}
