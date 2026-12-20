import { hostTags, stage2Readiness } from "./evaluate";
import { checkState, freshness, type PolicyApplied, type CheckObs, type CheckState, type Freshness, type HostObs, type HostState, type SettingId, type TailnetObserved } from "./observed";
import type { Host, Projection } from "./types";

export type Tone = "ok" | "warn" | "bad" | "info" | "unknown" | "untested" | "stale" | "off" | "lock";

export const NEXT_ACTIONS: Record<string, { title: string; text: string }> = {
  none: { title: "Nothing to do", text: "The host matches the repository." },
  fix_drift: { title: "Fix the drift", text: "Match the repository from the host's settings page, or change the repository to match the host. Both go through a review." },
  install_package: { title: "Install Tailscale", text: "The package is not installed. Installing is a deliberate step on the controller (tailscale_install)." },
  restore_daemon: { title: "Restore the daemon", text: "tailscaled is not answering. Start it on the host; a deploy never restarts it." },
  enroll_new_host: { title: "Enroll the host", text: "The host has never joined the tailnet. Enrollment is an explicit workflow run from the controller." },
  reauthenticate_expired_key: { title: "Renew the key", text: "The node key expired. Re-authenticate it from the controller; nothing re-enrolls silently." },
  approve_device: { title: "Approve the device", text: "The device is waiting for administrator approval in the tailnet admin console." },
  start_tailscale: { title: "Start Tailscale", text: "Tailscale is switched off on the host. Start it on the host." },
  wait_retry: { title: "Wait and retry", text: "The control plane was not reachable after the bounded retry. The page shows the host as offline until the next observation." },
  resolve_name_conflict: { title: "Resolve the name conflict", text: "The device holds a suffixed name because another device owns the canonical one. Decide which device is the real host; the panel never renames or replaces automatically." },
  investigate_identity: { title: "Investigate the identity", text: "The device identity differs from the pinned one. Nothing else on the host is touched. Check the host before anything else." },
  check_host_reporting: { title: "Check the host's reporting", text: "The host's observation is old or missing. Check that its reporting timer and metrics pipeline still run." },
};

export interface HostAssessment {
  host: string;
  fresh: Freshness;
  ageSec: number | null;
  state: HostState | null;
  presence: "online" | "offline" | "unknown";
  status: { tone: Tone; label: string };
  keyDays: number | null;
  key: { tone: Tone; text: string };
  mismatches: { setting: SettingId; desired: string; observed: string }[];
  nextAction: string;
  failedChecks: CheckObs[];
  staleChecks: CheckObs[];
}

const STATE_LABEL: Partial<Record<HostState, { tone: Tone; label: string }>> = {
  identity_mismatch: { tone: "bad", label: "Identity mismatch" },
  not_installed: { tone: "bad", label: "Not installed" },
  daemon_down: { tone: "bad", label: "Daemon down" },
  new_host: { tone: "warn", label: "Not enrolled" },
  key_expired: { tone: "bad", label: "Key expired" },
  pending_approval: { tone: "warn", label: "Pending approval" },
  stopped: { tone: "warn", label: "Stopped" },
  transient_outage: { tone: "off", label: "Offline" },
  name_conflict: { tone: "bad", label: "Name conflict" },
};

export const SETTING_LABEL: Record<SettingId, string> = {
  hostname: "Name",
  tags: "Role tags",
  ssh_mode: "Tailscale SSH",
  accept_dns: "Tailnet DNS",
  accept_routes: "Accept routes",
  advertise_routes: "Advertised routes",
  advertise_exit_node: "Exit node duty",
  exit_node: "Uses exit node",
  shields_up: "Shields up",
  key_expiry: "Key expiry",
};

export const days = (sec: number) => Math.floor(sec / 86400);

export function assessHost(id: string, desired: Host | undefined, obs: TailnetObserved | null, checks: CheckObs[], nowSec: number): HostAssessment {
  const o: HostObs | undefined = obs?.hosts[id];
  const fresh: Freshness = obs ? freshness(o, nowSec) : "not_reporting";
  const mismatches = Object.entries(o?.settings ?? {})
    .filter(([, s]) => s?.ok === false)
    .map(([k, s]) => ({ setting: k as SettingId, desired: s!.desired ?? "unknown", observed: s!.observed ?? "unknown" }));
  const failedChecks = checks.filter((c) => c.host === id && checkState(c, nowSec) === "failed");
  const staleChecks = checks.filter((c) => c.host === id && checkState(c, nowSec) === "stale");
  const base = { host: id, fresh, ageSec: o?.observedAt != null ? Math.max(0, nowSec - o.observedAt) : null, state: o?.state ?? null, mismatches, failedChecks, staleChecks };
  if (!obs) return { ...base, presence: "unknown", status: { tone: "unknown", label: "Unknown" }, keyDays: null, key: { tone: "unknown", text: "Unknown" }, nextAction: "check_host_reporting" };
  if (fresh === "not_reporting") return { ...base, presence: "unknown", status: { tone: "unknown", label: "Not reporting" }, keyDays: null, key: { tone: "unknown", text: "Unknown" }, nextAction: "check_host_reporting" };
  const keyDays = o!.keyExpirySeconds === null ? null : Math.floor(o!.keyExpirySeconds / 86400);
  const keyTone = (): { tone: Tone; text: string } => {
    if (o!.keyExpirySeconds === null) return { tone: "info", text: "No expiry" };
    if (o!.keyExpirySeconds < 0) return { tone: "bad", text: "Expired" };
    if (o!.criticalSeconds !== null && o!.keyExpirySeconds <= o!.criticalSeconds) return { tone: "bad", text: `Expires in ${keyDays} d` };
    if (o!.warnSeconds !== null && o!.keyExpirySeconds <= o!.warnSeconds) return { tone: "warn", text: `Expires in ${keyDays} d` };
    return { tone: "ok", text: `In ${keyDays} d` };
  };
  if (fresh === "stale") {
    return { ...base, presence: "unknown", status: { tone: "stale", label: "Stale" }, keyDays, key: { tone: "stale", text: keyTone().text }, nextAction: "check_host_reporting" };
  }
  const key = keyTone();
  const presence = o!.state === "transient_outage" || o!.state === "stopped" || o!.state === "daemon_down" ? "offline" : o!.state === null || o!.state === "unknown" ? "unknown" : o!.backend === "Running" ? "online" : "unknown";
  let status: { tone: Tone; label: string };
  const s = o!.state;
  if (s && STATE_LABEL[s]) status = STATE_LABEL[s]!;
  else if (s === null || s === "unknown") status = { tone: "unknown", label: "Unknown" };
  else if (s === "drift" || mismatches.length) status = { tone: "warn", label: `Drift · ${mismatches.length || 1} setting${mismatches.length > 1 ? "s" : ""}` };
  else if (failedChecks.length) status = { tone: "bad", label: "Check failed" };
  else if (key.tone === "bad" || key.tone === "warn") status = { tone: key.tone, label: key.text === "Expired" ? "Key expired" : `Key expires in ${keyDays} d` };
  else status = { tone: "ok", label: "Healthy" };
  const nextAction = o!.nextAction ?? (mismatches.length ? "fix_drift" : "none");
  return { ...base, presence, status, keyDays, key, nextAction };
}

export interface Attention {
  id: string;
  severity: "bad" | "warn" | "info";
  title: string;
  why: string;
  detail: string;
  evidence: string | null;
  action: { label: string; href: string } | null;
  alt: { label: string; href: string } | null;
}

const rank = { bad: 0, warn: 1, info: 2 } as const;

export function attentionList(p: Projection, obs: TailnetObserved | null, nowSec: number, extra: { observedError: string | null }): Attention[] {
  const out: Attention[] = [];
  if (!obs) {
    out.push({
      id: "observer",
      severity: "bad",
      title: "Tailnet observations are unavailable",
      why: extra.observedError ? "The panel cannot read them right now, so nothing is shown as current." : "The panel has not read them yet.",
      detail: "Presence, key expiry, drift and device identities come from Prometheus. The page shows them as unknown instead of guessing. Rules and desired settings come from the repository and are current. Submitting changes is paused because a review needs observed device identities to pin.",
      evidence: extra.observedError,
      action: null,
      alt: null,
    });
    return out;
  }
  const checks = obs.checks;
  for (const [id, h] of Object.entries(p.hosts.hosts)) {
    const a = assessHost(id, h, obs, checks, nowSec);
    const o = obs.hosts[id];
    const next = NEXT_ACTIONS[a.nextAction] ?? NEXT_ACTIONS.check_host_reporting!;
    const link = a.state === "new_host" || a.state === "name_conflict" || a.state === "key_expired" ? { label: a.state === "key_expired" ? "Renew key" : a.state === "new_host" ? "Open enrollment" : "Open replacement", href: `/tailnet/workflow?host=${id}` } : null;
    if (a.fresh === "not_reporting") {
      out.push({ id: `${id}:reporting`, severity: "warn", title: `${id} is not reporting`, why: "No tailnet series from this host.", detail: `${next.text} A host with no tailnet series was never installed or has its monitoring off.`, evidence: null, action: null, alt: null });
      continue;
    }
    if (a.fresh === "stale") {
      out.push({ id: `${id}:stale`, severity: "warn", title: `${id}: observation is ${Math.round((a.ageSec ?? 0) / 60)} minutes old`, why: "Shown greyed; not counted as healthy.", detail: next.text, evidence: `last observation ${Math.round((a.ageSec ?? 0) / 60)} min ago, limit 15 min`, action: { label: "Open logs", href: `/logs?host=${id}` }, alt: null });
      continue;
    }
    if (a.state && a.state !== "healthy" && a.state !== "drift" && a.state !== "unknown") {
      out.push({ id: `${id}:${a.state}`, severity: a.status.tone === "bad" ? "bad" : "warn", title: `${id}: ${a.status.label.toLowerCase()}`, why: next.title, detail: next.text, evidence: `state=${a.state} next=${a.nextAction}`, action: link, alt: { label: "Host settings", href: `/tailnet/hosts/${id}/settings` } });
    }
    if (a.mismatches.length) {
      const m = a.mismatches[0]!;
      out.push({
        id: `${id}:drift`,
        severity: "warn",
        title: `${id}: ${SETTING_LABEL[m.setting].toLowerCase()} differs from the repository`,
        why: `Repository says ${m.desired}, the host reports ${m.observed}.`,
        detail: `${a.mismatches.map((x) => `${SETTING_LABEL[x.setting]}: repository ${x.desired}, observed ${x.observed}`).join("; ")}. ${h.apply === "observe" ? "This host is in observe mode, so a deploy never changes it; adopt it or change the host by hand." : "A deploy converges owned settings when the host is adopted."} Both fixes go through a review.`,
        evidence: a.mismatches.map((x) => `${x.setting}: desired=${x.desired} observed=${x.observed}`).join(" · "),
        action: { label: "Edit settings", href: `/tailnet/hosts/${id}/settings` },
        alt: null,
      });
    }
    if (o && o.keyExpirySeconds !== null && a.key.tone !== "ok" && a.key.tone !== "info" && a.state !== "key_expired") {
      out.push({ id: `${id}:key`, severity: a.key.tone === "bad" ? "bad" : "warn", title: `${id}: key expires in ${a.keyDays} days`, why: "The device drops off the tailnet when it expires.", detail: `After the key expires ${id} leaves the tailnet and anything that reaches it stops. Renewing keeps the same device identity; the controller mints a single-use key that is never shown here.`, evidence: `warn at ${Math.round((o.warnSeconds ?? 0) / 86400)} d, critical at ${Math.round((o.criticalSeconds ?? 0) / 86400)} d`, action: { label: "Renew key", href: `/tailnet/workflow?host=${id}&mode=renew` }, alt: null });
    }
    if (o?.pinned === false) out.push({ id: `${id}:unpinned`, severity: "info", title: `${id}: identity is not pinned`, why: "Allowed in observe mode, but a swapped device would not be caught.", detail: "The enrollment step prints the hash to pin in the vault. Until it is pinned the panel cannot tell a replaced device from the right one.", evidence: o.fp ? `observed fingerprint ${o.fp}` : null, action: null, alt: null });
  }
  for (const c of checks.filter((x) => checkState(x, nowSec) === "failed")) {
    out.push({ id: `check:${c.id}`, severity: "bad", title: `Check failed: ${c.id}`, why: `Reason: ${(c.reason ?? "unknown").replace(/_/g, " ")}.`, detail: `The latest run of ${c.type} from ${c.source ?? c.host} to ${c.target || "itself"} did not pass. A failed check is confirmed only while it is within its own max age.`, evidence: `reason=${c.reason ?? "unknown"}`, action: { label: "Explain it", href: `/tailnet/access?src=${encodeURIComponent(c.source ?? c.host)}&dst=${encodeURIComponent(c.target || c.host)}` }, alt: null });
  }
  const stale = checks.filter((x) => checkState(x, nowSec) === "stale");
  if (stale.length) out.push({ id: "checks:stale", severity: "info", title: `${stale.length} stale check${stale.length > 1 ? "s" : ""}`, why: "Older than their max age; not counted as passing.", detail: `${stale.map((c) => c.id).join(", ")}. A stale result is neither a pass nor a failure.`, evidence: null, action: null, alt: null });
  const unexpected = Object.keys(obs.hosts).filter((h) => !p.hosts.hosts[h]);
  if (unexpected.length) out.push({ id: "unexpected", severity: "warn", title: `${unexpected.length} unexpected host${unexpected.length > 1 ? "s" : ""} reporting`, why: "Not in hosts.yml, so the panel cannot administer it.", detail: `${unexpected.join(", ")} send tailnet series but are not managed hosts. Add them to the repository or stop their reporting.`, evidence: null, action: null, alt: null });
  const ready = stage2Readiness(p.access, hostTags(p.hosts));
  if (ready.length) out.push({ id: "stage2", severity: "info", title: "Legacy access removal is blocked", why: `${ready.map(([h]) => h).join(", ")} still carries a legacy tag.`, detail: "The broad legacy allow-all can only be retired once every managed host carries only non-legacy tags and the peer checks passed.", evidence: ready.map(([h, t]) => `${h}: ${t.join(", ")}`).join(" · "), action: null, alt: null });
  if (!obs.applied) out.push({ id: "applied:none", severity: "info", title: "No policy apply recorded", why: "The panel cannot tell which revision of the access rules is live.", detail: "The controller records every normal apply with make record-applied. Until the first record arrives the panel shows no verdict about the live policy, and never calls it not applied.", evidence: null, action: null, alt: null });
  else if (policyBehind(p, obs.applied)) out.push({ id: "applied:behind", severity: "info", title: "Merged, not applied", why: `The access rules at main differ from the last recorded apply (${obs.applied.revision.slice(0, 7)}).`, detail: "A merged change to the access rules is only a request. Run a normal apply on the controller and record it. A rollback apply is not recorded, so after one the panel keeps showing the last recorded apply.", evidence: null, action: { label: "Open Changes", href: "/tailnet/changes" }, alt: null });
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export type PolicyState = "applied" | "merged_not_applied" | "no_record" | "unknown";

export function policyState(p: Projection, applied: PolicyApplied | null): PolicyState {
  if (!applied) return "no_record";
  if (!p.access_sha256) return "unknown";
  return p.access_sha256 === applied.accessSha ? "applied" : "merged_not_applied";
}

export const policyBehind = (p: Projection, applied: PolicyApplied) => policyState(p, applied) === "merged_not_applied";

export const checkLabel: Record<CheckState, { tone: Tone; label: string }> = {
  verified: { tone: "ok", label: "Verified" },
  failed: { tone: "bad", label: "Failed" },
  stale: { tone: "stale", label: "Stale" },
  not_run: { tone: "unknown", label: "Not run" },
  untested: { tone: "untested", label: "Allowed, not tested" },
};
