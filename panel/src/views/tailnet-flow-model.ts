import { changeView, type ChangeRow, type ChangeView } from "../actions/tailnet";
import { applyHostEdit } from "../tailnet/edit";
import { evaluate, explain, hostTags } from "../tailnet/evaluate";
import { checkState, type HostState } from "../tailnet/observed";
import { NEXT_ACTIONS, SETTING_LABEL, assessHost, checkLabel, policyBehind } from "../tailnet/status";
import type { Review } from "../tailnet/review";
import type { Host, Projection } from "../tailnet/types";
import { fmtAge } from "./model";
import { badge, frameOf, TAILNET_PATH, type TailnetCtx } from "./tailnet-model";
import type * as VM from "./tailnet-vm";

const ROLE_LABEL: Record<string, string> = { production: "Production host", agent: "Agent host", ci: "CI host" };
const ROLE_BLURB: Record<string, string> = { production: "Public web host", agent: "Personal agent host", ci: "CI/CD host" };
const nowSec = (c: TailnetCtx) => Math.floor(c.now / 1000);

export interface SettingsQ {
  host?: string;
}

export function buildSettings(c: TailnetCtx, host: string, error: string | null): VM.SettingsVM | null {
  if (!c.desired.ok) return null;
  const p = c.desired.projection;
  if (!Object.hasOwn(p.hosts.hosts, host)) return null;
  const h = p.hosts.hosts[host]!;
  const a = assessHost(host, h, c.observed, c.observed?.checks ?? [], nowSec(c));
  const drift = a.mismatches.find((m) => m.setting === "ssh_mode" || m.setting === "accept_dns" || m.setting === "shields_up");
  const tagOptions = Object.entries(p.access.tags)
    .filter(([k, t]) => h.tags.includes(k) || ((t.role === h.role || t.role === "capability") && !t.legacy))
    .map(([k, t]) => ({ tag: k, checked: h.tags.includes(k), legacy: t.legacy }));
  const frame = frameOf(c, "devices", [{ label: "Devices", href: TAILNET_PATH }, { label: `${host} settings` }]);
  return {
    frame,
    action: "/tailnet/review",
    error,
    form: {
      hostOptions: Object.keys(p.hosts.hosts).map((id) => ({ value: id, label: id })),
      host,
      name: h.name,
      roleBadge: badge("info", ROLE_LABEL[h.role] ?? h.role, h.tags.join(", ")),
      blurb: ROLE_BLURB[h.role] ?? h.role,
      drift: drift ? `Observed ${SETTING_LABEL[drift.setting]} is ${drift.observed}; the repository says ${drift.desired}.` : null,
      values: { sshMode: h.prefs.ssh.mode, acceptDns: h.prefs.accept_dns ?? false, shieldsUp: h.prefs.shields_up ?? false, warnDays: h.key.warn_days, criticalDays: h.key.critical_days, name: h.name, tags: [...h.tags] },
      tagOptions,
      locked: [
        { label: "Role", text: "A host's role is fixed in the repository and cannot be changed here." },
        { label: "Apply mode", text: `${h.apply}: protected, only changed by hand in the repository.` },
        { label: "Routes and exit node", text: "Routing and exit-node duties are never editable from the panel." },
      ],
      underTheHood: [
        { key: "hosts.yml", value: `hosts.${host}` },
        { key: "name", value: h.name },
        { key: "tags", value: h.tags.join(", ") },
        { key: "prefs.ssh.mode", value: h.prefs.ssh.mode },
        { key: "prefs.accept_dns", value: String(h.prefs.accept_dns ?? "unowned") },
        { key: "prefs.shields_up", value: String(h.prefs.shields_up ?? "unowned") },
        { key: "key.warn_days / critical_days", value: `${h.key.warn_days} / ${h.key.critical_days}` },
      ],
      applyNote: h.apply === "observe" ? `${host} is in observe mode: a change updates what the panel shows as desired and nothing changes on the host until it is adopted.` : `${host} is adopted: the next deploy converges the settings above.`,
      fileNote: `infra/tailnet/hosts.yml at ${p.source_revision.slice(0, 7)}. Name, tags, Tailscale SSH and shields up can change who reaches the host, so a change to them is sent as a proposal that you approve on GitHub; tailnet DNS and the key-expiry thresholds are committed straight to main. Name, Tailscale SSH, tailnet DNS and shields up can also cut the route an operator uses, so they need an acknowledgement.`,
    },
  };
}

export interface ReviewCtx {
  token: string;
  revertOf: number | null;
}

export function buildReview(c: TailnetCtx, r: Review, x: ReviewCtx): VM.ReviewVM {
  const edit = r.edit;
  const obsFresh = c.observedStatus.state === "fresh" && c.observed !== null;
  const mins = c.signedInMinutes;
  let disabledReason: string | null = null;
  if (!c.canSubmit) disabledReason = c.blockedReason;
  else if (r.blocked.length) disabledReason = `Blocked: ${r.blocked[0]}`;
  else if (!obsFresh) disabledReason = "Submitting is paused: there are no fresh tailnet observations to pin the change to.";
  else if (!c.fresh) disabledReason = "Sign in again to submit. A sign-in from the last few minutes is required.";
  const back = edit.kind === "hosts" ? `/tailnet/hosts/${edit.host}/settings` : "/tailnet/access?panel=rules";
  const failing = r.tests.findings.map((f) => f.message);
  return {
    frame: frameOf(c, edit.kind === "hosts" ? "devices" : "access", [{ label: edit.kind === "hosts" ? "Devices" : "Access", href: edit.kind === "hosts" ? TAILNET_PATH : "/tailnet/access" }, { label: "Review" }]),
    title: x.revertOf ? `Revert change #${x.revertOf}` : "Review change",
    headline: r.headline,
    route: r.route,
    routeNote: r.route === "main" ? "Sent to the panel-tailnet job, which commits it to main. The next deploy applies it; a host in observe mode only changes what is shown as desired." : edit.kind === "hosts" ? "Sent as a proposal branch that the offline policy checks ran on. You approve and merge it on GitHub, outside the panel, and the deploy applies it after the merge. A panel session alone can never apply it." : "Sent as a proposal branch that the offline policy checks ran on. You approve and merge it on GitHub, outside the panel, and the controller applies it after its own terraform test, plan and preflight. A panel session alone can never apply an access change.",
    summary: r.summary,
    effects: r.effects,
    warnings: r.warnings,
    blocked: r.blocked,
    diff: r.diff,
    tests: { before: r.tests.before, after: r.tests.after, findings: failing, text: failing.length ? `${failing.length} would fail` : `${r.tests.after} policy tests pass (${r.tests.before} before)` },
    pinned: { revision: r.revision.slice(0, 7), hosts: Object.entries(r.bind).map(([host, fp]) => ({ host, fp })), expiresMinutes: c.reviewMinutes },
    approval: {
      text: r.route === "main" ? "Host preference that cannot change who reaches the host: it applies on the next deploy, with no GitHub approval." : edit.kind === "hosts" ? "This can change who reaches the host (its name, tags, SSH mode or shields), so it needs your approval on GitHub after it is submitted." : "This changes access, so it needs your approval on GitHub after it is submitted.",
      signedIn: mins === null ? "Signed in a while ago" : `Signed in ${mins} min ago`,
      fresh: c.fresh,
      reauthHref: c.reauthHref,
    },
    canSubmit: disabledReason === null,
    submitLabel: r.route === "proposal" ? "Submit proposal" : "Submit change",
    disabledReason,
    needsAck: r.needsAck,
    ackText: r.needsAck ? "I understand this can cut the route an operator uses to the host, and I have a second way in." : null,
    backHref: back,
    form: { action: "/tailnet/submit", edit: JSON.stringify(edit), token: x.token, revertOf: x.revertOf },
    revertNote: x.revertOf ? `It restores the values from before change #${x.revertOf}. It is reviewed and submitted like any other change.` : null,
  };
}

const PILL_OFF = badge("untested", "—");

function pillsOf(v: ChangeView): VM.ChangeVM["pills"] {
  const q = (tone: "ok" | "info") => badge(tone, "Queued");
  const failedOff = badge("off", "Failed");
  switch (v.state) {
    case "queued": return { queued: q("info"), applied: badge("untested", "Applied"), verified: badge("untested", "Verified"), failed: failedOff };
    case "failed": return { queued: q("ok"), applied: badge("untested", "Applied"), verified: badge("untested", "Verified"), failed: badge("bad", "Failed") };
    case "applied": {
      const ver = v.verification === "failed" ? badge("warn", "Not verified") : v.verification === "pending" ? badge("info", "Verifying") : badge("untested", "Not verified");
      return { queued: q("ok"), applied: badge("ok", "Applied"), verified: ver, failed: failedOff };
    }
    default: return { queued: q("ok"), applied: badge("ok", "Applied"), verified: badge("ok", "Verified"), failed: failedOff };
  }
}

function stepsOf(v: ChangeView): VM.ChangeVM["steps"] {
  const order = v.route === "main" ? ["Sent to the job", "Committed to main", "Deploy applied", "Verified"] : v.kind === "hosts" ? ["Sent to the job", "Proposal pushed", "Merged on GitHub", "Deploy applied", "Verified"] : ["Sent to the job", "Proposal pushed", "Merged on GitHub", "Applied by the controller", "Verified"];
  const applied = order.length - 2;
  const reached = (() => {
    switch (v.stage) {
      case "starting": case "queued": case "editing": return 0;
      case "proposed": case "deploying": return 1;
      case "merged": return 2;
      case "applied": return applied;
      case "verified": return order.length - 1;
      default: return -1;
    }
  })();
  return order.map((label, i) => {
    const done = i <= reached && v.stage !== "failed" && v.stage !== "unverified";
    const cur = i === reached + 1 && v.state === "queued";
    const isLastVerified = i === order.length - 1;
    return { label, badge: v.state === "failed" && i === Math.max(0, reached + 1) ? badge("bad", "Stopped") : done && !(isLastVerified && v.stage !== "verified") ? badge("ok", "Done") : cur ? badge("info", "Waiting") : badge("untested", "Not yet") };
  });
}

export function changeVM(r: ChangeRow, c: TailnetCtx): VM.ChangeVM {
  const v = changeView(r);
  const banners: VM.ChangeVM["banners"] = [];
  let waiting: VM.ChangeVM["waiting"] = null;
  const hostProposal = v.kind === "hosts";
  if (v.stage === "proposed") waiting = { title: "Waiting for your approval on GitHub", text: hostProposal ? `${v.branch ?? "The proposal branch"} holds the change and the offline policy checks passed on it. It can change who reaches ${v.hosts.join(", ") || "the host"}, so it waits for your approval: open a pull request and merge it. The panel never merges it, and the deploy applies it after the merge.` : `${v.branch ?? "The proposal branch"} holds the change and the offline policy checks passed on it. Review it, open a pull request and merge it. An access change is never applied by the panel; the controller runs the terraform test, the plan and the preflight before it applies.` };
  else if (v.stage === "merged") waiting = hostProposal ? { title: "Merged, waiting for the deploy", text: "The merge is on main. The panel is waiting for a vps-deploy run that includes it." } : { title: "Merged, waiting for the controller to apply", text: "A merged access change is only a request until the controller applies it and records the revision." };
  else if (v.stage === "deploying") waiting = { title: "Waiting for the deploy", text: `The change is committed${v.ref ? ` (${v.ref.slice(0, 7)})` : ""}. The deploy applies it to the hosts.` };
  else if (v.stage === "queued" || v.stage === "editing" || v.stage === "starting") waiting = { title: "Running the checks", text: "The job checks the change against the repository before it commits or pushes anything." };
  if (v.stage === "applied" && v.verification === "failed") banners.push({ tone: "warn", title: "Applied, but not verified.", text: `${v.message ?? ""} The change is not counted as a success until a check after the apply passes.` });
  else if (v.stage === "applied" && v.message) banners.push({ tone: "info", title: v.verification === "observe_only" ? "Observe mode." : "Applied.", text: v.message });
  if (v.stage === "failed" || v.stage === "unverified") banners.push({ tone: "bad", title: v.stage === "failed" ? "The change did not go through." : "The outcome is not known.", text: v.message ?? "Open the job in Jenkins." });
  if (v.stage === "unchanged") banners.push({ tone: "info", title: "Nothing to change.", text: v.message ?? "" });
  const state = v.state === "verified" ? badge("ok", "Verified") : v.state === "applied" ? badge(v.verification === "failed" ? "warn" : "ok", v.verification === "failed" ? "Not verified" : "Applied") : v.state === "failed" ? badge("bad", "Failed") : badge("info", "Queued");
  return {
    id: v.id,
    title: v.headline,
    actor: v.actor,
    when: `${fmtAge(c.now - v.createdAt)}${v.reverts ? ` · reverts #${v.reverts}` : ""}`,
    pills: pillsOf(v),
    state,
    waiting,
    banners,
    facts: [
      { k: "Actor", v: v.actor },
      { k: "Revision", v: v.revision.slice(0, 7), mono: true },
      { k: "Hosts", v: v.hosts.join(", ") || "access rules" },
      { k: "Job", v: v.build ? `#${v.build}` : "queued", mono: true },
      ...(v.deployBuild ? [{ k: "Deploy", v: `#${v.deployBuild}`, mono: true }] : []),
      ...(v.branch ? [{ k: "Proposal", v: v.branch, mono: true }] : []),
      ...(v.ref && !v.branch ? [{ k: "Commit", v: v.ref.slice(0, 7), mono: true }] : []),
      ...(v.ref && v.branch ? [{ k: "Head", v: v.ref.slice(0, 7), mono: true }] : []),
    ],
    diff: v.diff,
    canRevert: v.canRevert,
    revertAction: `/tailnet/changes/${v.id}/revert`,
    steps: stepsOf(v),
  };
}

export const RECOVERY = [
  "Use the second login path to the hosts (provider console or the recovery SSH key). Neither depends on Tailscale or this panel.",
  "In the repository, revert the change commit. The audit trail gives the revision and job of every change.",
  "Apply the access policy from the controller by hand, as the runbook describes. It runs the same policy tests first.",
  "Check Devices again once the panel is back. The page holds no state of its own: it is rebuilt from the repository and the observations.",
];

export function buildChanges(c: TailnetCtx): VM.ChangesVM {
  const frame = frameOf(c, "changes", [{ label: "Changes" }]);
  const active = c.changes.find((r) => ["starting", "queued", "editing", "proposed", "merged", "deploying"].includes(r.stage));
  const latestRow = active ?? c.changes[0] ?? null;
  const known = c.changes.find((r) => r.stage === "verified");
  const behind = c.desired.ok && c.observed?.applied && policyBehind(c.desired.projection, c.observed.applied) ? `The access rules at main differ from the last recorded apply (revision ${c.observed.applied.revision.slice(0, 7)}). Merged access changes are waiting for the controller to apply them.` : null;
  return {
    frame,
    latest: latestRow ? changeVM(latestRow, c) : null,
    idle: !active,
    history: c.changes.filter((r) => r.id !== latestRow?.id).map((r) => changeVM(r, c)),
    knownGood: known ? known.revision.slice(0, 7) : null,
    mergedNotApplied: behind,
    recovery: RECOVERY,
  };
}

export interface WorkflowQ {
  host?: string;
  mode?: string;
}

const needsEnroll: HostState[] = ["new_host", "pending_approval", "not_installed"];
const needsReplace: HostState[] = ["name_conflict", "identity_mismatch"];

export function buildWorkflow(c: TailnetCtx, q: WorkflowQ): VM.WorkflowVM | null {
  if (!c.desired.ok) return null;
  const p: Projection = c.desired.projection;
  const hostIds = Object.keys(p.hosts.hosts);
  const sec = nowSec(c);
  const rank = (id: string) => {
    const s = c.observed?.hosts[id]?.state;
    return s && (needsEnroll.includes(s) || needsReplace.includes(s) || s === "key_expired") ? 0 : 1;
  };
  const host = q.host && hostIds.includes(q.host) ? q.host : ([...hostIds].sort((a, b) => rank(a) - rank(b))[0] ?? "");
  const h: Host = p.hosts.hosts[host]!;
  const o = c.observed?.hosts[host];
  const a = assessHost(host, h, c.observed, c.observed?.checks ?? [], sec);
  const state = o?.state ?? null;
  const mode: VM.WorkflowVM["mode"]["id"] = q.mode === "enroll" || q.mode === "replace" || q.mode === "renew" ? q.mode : state && needsReplace.includes(state) ? "replace" : state && needsEnroll.includes(state) ? "enroll" : state === "key_expired" || a.key.tone === "bad" || a.key.tone === "warn" ? "renew" : "none";
  const defs: Record<"enroll" | "replace" | "renew", { title: string; text: string; steps: [string, string][] }> = {
    enroll: { title: "Enroll the host", text: `${host} joins the tailnet under its role tag. The controller mints a single-use key that is never shown here.`, steps: [["Describe the host", "Name, role and tags are in the repository."], ["Mint a key and enroll", "Run from the controller, with a typed confirmation."], ["Candidate appears", "The host reports itself as enrolled."], ["Verify from a peer", "Peer checks pass before the host gets its real access."], ["Promote", "The host receives its role tag from the controller."], ["Verify", "The name reaches the new device."]] },
    replace: { title: "Replace the host", text: `The device behind ${host} is lost or being retired. An offline device is never replaced automatically.`, steps: [["Confirm the source", "Reachable or lost: you decide, the panel never does."], ["Pick the candidate", "Compare the two identities."], ["Preflight", "Read-only checks before anything moves."], ["Verify the candidate", "A peer proves it works under its temporary name."], ["Cutover", "Retire the old device, promote the candidate."], ["Verify the cutover", "The name reaches the new device."]] },
    renew: { title: "Renew the key", text: `${host}'s node key is expiring or expired. Renewing keeps the same device identity.`, steps: [["Check the expiry", "Compare the key's remaining time with the policy."], ["Re-authenticate", "Run from the controller; no key is shown here."], ["Verify", "A fresh observation shows the new expiry."]] },
  };
  const def = mode === "none" ? { title: "Nothing to enroll or replace", text: `${host} is healthy and enrolled. Choose a workflow only when a host is new, lost or has an expiring key.`, steps: [] as [string, string][] } : defs[mode];
  const stepIndex = (): number => {
    if (mode === "enroll") return state === "new_host" || state === "not_installed" ? 1 : state === "pending_approval" ? 2 : state === "healthy" || state === "drift" ? 5 : 3;
    if (mode === "replace") return state === "identity_mismatch" ? 0 : state === "name_conflict" ? 1 : state === "healthy" || state === "drift" ? 5 : 2;
    return state === "key_expired" ? 1 : a.key.tone === "ok" || a.key.tone === "info" ? 2 : 1;
  };
  const cur = stepIndex();
  const steps: VM.WorkflowStep[] = def.steps.map(([label, text], i) => ({ label, text, state: i < cur ? "done" : i === cur ? "current" : "todo" }));
  const diffRow = (k: string, d: string, ob: string): [VM.FactRow, VM.FactRow] => [{ k, v: d, mono: true }, { k, v: ob, mono: true }];
  const set = (id: keyof typeof SETTING_LABEL) => o?.settings[id]?.observed ?? "unknown";
  const rows = [
    diffRow("Name", h.name, set("hostname")),
    diffRow("Role tags", [...h.tags].sort().join(", "), set("tags")),
    diffRow("Fingerprint", o?.pinned ? "pinned in the vault" : "not pinned", o?.fp ?? "unknown"),
    diffRow("State", "healthy", state ?? "unknown"),
    diffRow("Key expiry", `warn ${h.key.warn_days} d, critical ${h.key.critical_days} d`, a.key.text),
  ];
  const ev = evaluate(p.access, [1, 2], new Date(c.now).toISOString().slice(0, 10));
  const reaches = explain(p.access, 2, "group:operators", host, "tcp", 22, null, hostTags(p.hosts)).allowed || explain(p.access, 1, "group:operators", host, "tcp", 22, null, hostTags(p.hosts)).allowed;
  const checks = (c.observed?.checks ?? []).filter((k) => k.host === host || k.target === host);
  const verified = checks.filter((k) => checkState(k, sec) === "verified").length;
  const nextCode = a.nextAction;
  const nx = NEXT_ACTIONS[nextCode] ?? NEXT_ACTIONS.none!;
  return {
    frame: frameOf(c, "devices", [{ label: "Devices", href: TAILNET_PATH }, { label: mode === "none" ? "Add or replace a host" : def.title }]),
    hosts: hostIds.map((id) => ({ value: id, label: id })),
    host,
    mode: { id: mode, title: def.title, text: def.text },
    steps,
    current: { title: "Desired identity", badge: badge("info", "Repository"), rows: rows.map((r) => r[0]), empty: null },
    candidate: o && a.fresh !== "not_reporting" ? { title: "Observed identity", badge: a.presence === "online" ? badge("ok", "Online") : a.presence === "offline" ? badge("off", "Offline") : badge("unknown", a.fresh === "stale" ? "Stale" : "Unknown"), rows: rows.map((r) => r[1]), empty: null } : { title: "Observed identity", badge: badge("unknown", "Not reporting"), rows: [], empty: `${host} sends no tailnet series, so there is nothing to compare.` },
    preflight: [
      { tone: a.fresh === "fresh" ? "ok" : "bad", label: "Observation is fresh", text: a.fresh === "fresh" ? "The host reported within the last 15 minutes." : "The host's observation is old or missing." },
      { tone: o?.pinned ? "ok" : "warn", label: "Identity is pinned", text: o?.pinned ? (o.identityOk === false ? "The pin does not match the observed device." : "The pin matches the observed device.") : "Not pinned: a swapped device would not be caught." },
      { tone: state === "name_conflict" ? "bad" : "ok", label: "The name is free", text: state === "name_conflict" ? "Another device owns the canonical name." : "No device holds a suffixed copy of the name." },
      { tone: ev.findings.length ? "bad" : "ok", label: "Policy tests pass", text: ev.findings.length ? `${ev.findings.length} test failures.` : "The access rules pass their own tests at both stages." },
      { tone: reaches ? "ok" : "warn", label: "Operator access reaches the host", text: reaches ? "Operators can reach it over SSH under the current rules." : "No rule gives operators SSH to it." },
      { tone: verified ? "ok" : "warn", label: "Peer checks", text: verified ? `${verified} verified.` : "No check has verified it yet." },
    ],
    next: { title: nx.title, text: nx.text, runbook: "Run the step from the controller. The exact commands are in tailnet-runbook.md (enrolling a host, replacing a host, key expiry)." },
    neverAuto: "An offline device never triggers a replacement. This page only shows state; every step that changes a device is typed on the controller with a confirmation.",
    recovery: ["Abort before the retire step and nothing about the old device has changed.", "After retire, recovery restores the old device's name and tags from the snapshot, if the source was reachable.", "A lost source can only go forward: keep the provider console open as the second way in.", "The runbook lists the manual steps for when the panel is unreachable."],
  };
}

export { applyHostEdit, PILL_OFF, ROLE_BLURB };
