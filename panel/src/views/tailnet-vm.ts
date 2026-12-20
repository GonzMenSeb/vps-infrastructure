import type { DiffLine, Effect, Warning } from "../tailnet/review";

export type Tone = "ok" | "warn" | "bad" | "info" | "unknown" | "untested" | "stale" | "off" | "lock";

export interface Badge {
  tone: Tone;
  label: string;
  title?: string;
}

export interface Crumb {
  label: string;
  href?: string;
}

export interface Chrome {
  login: string;
  csrf: string;
}

export type Tab = "devices" | "access" | "changes";

export interface FrameVM {
  tab: Tab;
  crumbs: Crumb[];
  env: Badge | null;
  activeChanges: number;
  banner: { tone: "info" | "warn" | "bad"; title: string; text: string } | null;
  csrf: string;
}

export interface AttentionItem {
  id: string;
  severity: "bad" | "warn" | "info";
  title: string;
  why: string;
  detail: string;
  evidence: string | null;
  action: { label: string; href: string } | null;
  alt: { label: string; href: string } | null;
}

export interface SourceNote {
  label: string;
  value: string;
  badges: Badge[];
}

export interface SettingRow {
  label: string;
  desired: string;
  observed: string;
  state: "match" | "drift" | "unowned" | "unknown";
}

export interface FactRow {
  k: string;
  v: string;
  badge?: Badge;
  mono?: boolean;
}

export interface HostLineVM {
  id: string;
  name: string;
  roleLabel: string;
  blurb: string;
  status: Badge;
  open: boolean;
  facts: FactRow[];
  mismatches: string[];
  settings: SettingRow[];
  nextStep: { title: string; text: string } | null;
  applyNote: string | null;
  settingsHref: string;
  explainHref: string;
  replaceHref: string | null;
}

export interface DevicesVM {
  frame: FrameVM;
  summary: { badge: Badge; text: string; note: string };
  detailsOpen: boolean;
  detailsHref: string;
  sources: SourceNote[];
  legend: Badge[];
  attention: AttentionItem[];
  attentionMore: number;
  attentionMoreHref: string;
  hosts: HostLineVM[];
  outsideNote: string;
  workflowHref: string;
}

export interface Option {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface RuleRowVM {
  id: string;
  title: string;
  flow: string;
  kind: Badge;
  protected: boolean;
  meta: string | null;
  locked: string | null;
  revokeReview: { action: string; fields: Record<string, string> } | null;
  explainHref: string | null;
  pending: string | null;
}

export interface AccessQuery {
  src: string;
  dst: string;
  service: string;
  port: string;
  user: string;
}

export interface VerdictVM {
  tone: "ok" | "warn" | "bad" | "unknown";
  glyph: string;
  title: string;
  reason: string;
  rules: RuleRowVM[];
  evidence: { k: string; v: string }[];
  uncertain: string[];
  noRuleNote: string | null;
}

export interface ReachRow {
  destination: string;
  service: string;
  allowedBy: string[];
  evidence: Badge;
  href: string;
}

export interface AddRuleForm {
  action: string;
  sources: Option[];
  destinations: Option[];
  users: Option[];
  note: string;
}

export interface AccessVM {
  frame: FrameVM;
  query: AccessQuery;
  sources: Option[];
  destinations: Option[];
  services: Option[];
  users: Option[];
  showUser: boolean;
  showPort: boolean;
  verdict: VerdictVM;
  whyOpen: boolean;
  whyHref: string;
  panel: "none" | "reach" | "rules" | "add";
  panelHrefs: { reach: string; rules: string; add: string };
  reachFrom: string;
  reachSources: Option[];
  reach: { rows: ReachRow[]; blocked: string[] };
  rules: { rows: RuleRowVM[]; note: string };
  add: AddRuleForm;
  pendingNote: string | null;
}

export interface SettingsFieldVM {
  hostOptions: Option[];
  host: string;
  name: string;
  roleBadge: Badge;
  blurb: string;
  drift: string | null;
  values: { sshMode: string; acceptDns: boolean; shieldsUp: boolean; warnDays: number; criticalDays: number; name: string; tags: string[] };
  tagOptions: { tag: string; checked: boolean; legacy: boolean }[];
  locked: { label: string; text: string }[];
  underTheHood: { key: string; value: string }[];
  applyNote: string;
  fileNote: string;
}

export interface SettingsVM {
  frame: FrameVM;
  form: SettingsFieldVM;
  action: string;
  error: string | null;
}

export interface ReviewVM {
  frame: FrameVM;
  title: string;
  headline: string;
  route: "main" | "proposal";
  routeNote: string;
  summary: string[];
  effects: Effect[];
  warnings: Warning[];
  blocked: string[];
  diff: DiffLine[];
  tests: { before: number; after: number; findings: string[]; text: string };
  pinned: { revision: string; hosts: { host: string; fp: string | null }[]; expiresMinutes: number };
  approval: { text: string; signedIn: string; fresh: boolean; reauthHref: string };
  canSubmit: boolean;
  submitLabel: string;
  disabledReason: string | null;
  needsAck: boolean;
  ackText: string | null;
  backHref: string;
  form: { action: string; edit: string; token: string; revertOf: number | null };
  revertNote: string | null;
}

export interface ChangeVM {
  id: number;
  title: string;
  actor: string;
  when: string;
  pills: { queued: Badge; applied: Badge; verified: Badge; failed: Badge };
  state: Badge;
  waiting: { title: string; text: string } | null;
  banners: { tone: "info" | "warn" | "bad"; title: string; text: string }[];
  facts: FactRow[];
  diff: DiffLine[];
  canRevert: boolean;
  revertAction: string;
  steps: { label: string; badge: Badge }[];
}

export interface ChangesVM {
  frame: FrameVM;
  latest: ChangeVM | null;
  idle: boolean;
  history: ChangeVM[];
  knownGood: string | null;
  mergedNotApplied: string | null;
  recovery: string[];
}

export interface WorkflowStep {
  label: string;
  state: "done" | "current" | "todo" | "blocked";
  text: string;
}

export interface IdentityCard {
  title: string;
  badge: Badge;
  rows: FactRow[];
  empty: string | null;
}

export interface WorkflowVM {
  frame: FrameVM;
  hosts: Option[];
  host: string;
  mode: { id: "enroll" | "replace" | "renew" | "none"; title: string; text: string };
  steps: WorkflowStep[];
  current: IdentityCard;
  candidate: IdentityCard;
  preflight: { tone: "ok" | "warn" | "bad"; label: string; text: string }[];
  next: { title: string; text: string; runbook: string };
  neverAuto: string;
  recovery: string[];
}
