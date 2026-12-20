import type {
  AccessVM,
  AttentionItem,
  Badge,
  ChangeVM,
  ChangesVM,
  DevicesVM,
  FrameVM,
  HostLineVM,
  IdentityCard,
  Option,
  ReviewVM,
  RuleRowVM,
  SettingsVM,
  Tab,
  WorkflowVM,
} from "../src/views/tailnet-vm";

export const CSRF = "csrf-token";

const b = (tone: Badge["tone"], label: string, title?: string): Badge => ({ tone, label, title });

export function frame(tab: Tab = "devices", over: Partial<FrameVM> = {}): FrameVM {
  return {
    up: { running: 7, total: 16 },
    tab,
    crumbs: [{ label: "Tailnet", href: "/tailnet" }, { label: tab === "devices" ? "Devices" : tab === "access" ? "Access" : "Changes" }],
    env: b("info", "Rehearsal tailnet", "Disposable infrastructure. Nothing here touches production."),
    activeChanges: 0,
    banner: null,
    csrf: CSRF,
    ...over,
  };
}

const sources = [
  { label: "Desired", value: "Repository main @ a3f9c1e", badges: [b("ok", "Read 05:30")] },
  { label: "Observed", value: "Tailnet observer · 05:31", badges: [b("ok", "Fresh · 2 min ago")] },
  { label: "Peer checks", value: "Check runner · last run 05:17", badges: [b("bad", "1 failed"), b("stale", "2 stale")] },
];

const legend: Badge[] = [
  b("ok", "Online", "Reported connected at observation time."),
  b("off", "Offline", "Reported disconnected. Never replaced automatically."),
  b("unknown", "Unknown", "No fresh observation; not guessed."),
  b("untested", "Allowed, not tested", "Policy permits it; nobody has tried it."),
  b("stale", "Stale", "Last check over 24 h ago; not a pass, not a failure."),
  b("lock", "Not testable here", "Personal and employer devices are outside host administration."),
];

const attention: AttentionItem[] = [
  {
    id: "name-conflict",
    severity: "bad",
    title: "s1 can't be reached by name",
    why: "The name points at an offline device; the new host is s1-1.",
    detail: "The name s1 belongs to device n-1b09d8, offline for 3 days. The production host that is online is s1-1 (n-7f3a05). Anything that connects to s1 by name reaches nothing.",
    evidence: "desired s1 → n-1b09d8 · holder offline since Dec 17 · n-7f3a05 online with tag:production",
    action: { label: "Start replacement", href: "/tailnet/workflow?host=s1&mode=replace" },
    alt: { label: "Open the observer log", href: "/tailnet/changes" },
  },
  {
    id: "drift-w1",
    severity: "warn",
    title: "w1: Tailscale SSH differs from the repository",
    why: "It was turned on outside the panel.",
    detail: "While Tailscale SSH is on, tailnet SSH rules decide who gets a shell on w1 instead of the host's own sshd.",
    evidence: "prefs.ssh.mode: openssh at a3f9c1e · observed tailscale at 05:31",
    action: { label: "Match the repository", href: "/tailnet/hosts/w1/settings" },
    alt: null,
  },
  {
    id: "stale-checks",
    severity: "info",
    title: "2 stale checks",
    why: "Last run over 24 h ago; not counted as passing.",
    detail: "A stale result is not a failure, and the panel does not count it as a pass either.",
    evidence: null,
    action: null,
    alt: null,
  },
];

const hostBase = (over: Partial<HostLineVM> & Pick<HostLineVM, "id" | "name" | "status">): HostLineVM => ({
  roleLabel: "Production",
  blurb: "Public web host",
  open: false,
  facts: [
    { k: "MagicDNS", v: `${over.name}.tail-example.ts.net`, mono: true },
    { k: "Addresses", v: "100.64.0.21", mono: true },
    { k: "Presence", v: "Reported connected at 05:31", badge: b("ok", "Online") },
    { k: "Key expiry", v: "No expiry (tagged)" },
    { k: "Last verified", v: "3 of 3 peer checks · 05:17", badge: b("ok", "Verified") },
    { k: "Identity", v: "n-7f3a05", mono: true },
  ],
  mismatches: [],
  settings: [
    { label: "Name", desired: over.name, observed: over.name, state: "match" },
    { label: "Tailscale SSH", desired: "Off", observed: "Off", state: "match" },
    { label: "Tailnet DNS", desired: "On", observed: "On", state: "match" },
  ],
  nextStep: null,
  applyNote: null,
  settingsHref: `/tailnet/hosts/${over.id}/settings`,
  explainHref: `/tailnet/access?src=personal&dst=${over.id}&service=ssh&user=ubuntu`,
  replaceHref: null,
  ...over,
});

export const frameMixed = (): FrameVM => frame("devices", { activeChanges: 1 });

export function devicesMixed(): DevicesVM {
  return {
    frame: frameMixed(),
    summary: { badge: b("bad", "Attention"), text: "3 things need attention", note: "Observed 2 min ago · repository a3f9c1e" },
    detailsOpen: false,
    detailsHref: "/tailnet?details=1",
    sources,
    legend,
    attention: attention.slice(0, 2),
    attentionMore: 1,
    attentionMoreHref: "/tailnet?all=1",
    hosts: [
      hostBase({
        id: "s1",
        name: "s1",
        status: b("bad", "Name conflict"),
        open: true,
        mismatches: ["Name: repository s1, observed s1-1"],
        replaceHref: "/tailnet/workflow?host=s1&mode=replace",
        nextStep: { title: "Replace the host", text: "Confirm the old device is lost and verify the new one from a peer before the name moves." },
        applyNote: "Changes to this host reach it on the next deploy.",
        settings: [
          { label: "Name", desired: "s1", observed: "s1-1", state: "drift" },
          { label: "Tailscale SSH", desired: "Off", observed: "Off", state: "match" },
          { label: "Shields up", desired: "Off", observed: "unknown", state: "unknown" },
          { label: "Subnet routes", desired: "none", observed: "none", state: "unowned" },
        ],
      }),
      hostBase({ id: "w1", name: "w1", roleLabel: "Agent host", blurb: "Runs coding sessions", status: b("warn", "Drift") }),
      hostBase({ id: "jenkins", name: "jenkins", roleLabel: "CI", blurb: "Builds and deploys", status: b("warn", "Key expires in 9 d") }),
    ],
    outsideNote: "Personal devices and an employer-managed host are never listed here. They only appear as the source or destination of an access rule.",
    workflowHref: "/tailnet/workflow",
  };
}

export function devicesAllClear(): DevicesVM {
  const hosts = ["s1", "w1", "jenkins"].map((id) => hostBase({ id, name: id, status: b("ok", "Healthy") }));
  return {
    ...devicesMixed(),
    frame: frame("devices"),
    summary: { badge: b("ok", "OK"), text: "Everything is in order", note: "Observed 2 min ago · repository a3f9c1e" },
    sources: sources.map((s) => ({ ...s, badges: [b("ok", "Fresh")] })),
    attention: [],
    attentionMore: 0,
    hosts,
  };
}

export function devicesOutage(): DevicesVM {
  const hosts = ["s1", "w1", "jenkins"].map((id) =>
    hostBase({
      id,
      name: id,
      status: b("unknown", "Unknown", "Observer stale since 05:02"),
      facts: [
        { k: "MagicDNS", v: `${id}.tail-example.ts.net`, mono: true },
        { k: "Presence", v: "Unknown (stale snapshot)", badge: b("unknown", "Unknown") },
        { k: "Key expiry", v: "As of 05:02: no expiry (tagged)" },
        { k: "Last verified", v: "3 of 3 peer checks · 05:17", badge: b("stale", "Stale") },
      ],
      settings: [{ label: "Name", desired: id, observed: "unknown", state: "unknown" }],
    }),
  );
  return {
    ...devicesMixed(),
    frame: frame("devices", { env: b("info", "Rehearsal tailnet"), banner: { tone: "warn", title: "Tailnet data is 31 minutes old.", text: "The observer has not reported since 05:02, so nothing is shown as current." } }),
    summary: { badge: b("stale", "Stale"), text: "Showing a stale snapshot", note: "Observed 05:02 · repository a3f9c1e" },
    sources: [sources[0]!, { label: "Observed", value: "Tailnet observer · 05:02", badges: [b("bad", "Stale · 31 min old")] }, { label: "Peer checks", value: "Check runner", badges: [b("stale", "Stale")] }],
    attention: [{ ...attention[0]!, id: "observer", severity: "bad", title: "Tailnet data is 31 minutes old", why: "The observer has not reported since 05:02.", action: { label: "Retry observer", href: "/tailnet" }, alt: null }],
    attentionMore: 0,
    hosts,
  };
}

const src: Option[] = [
  { value: "personal", label: "Personal devices" },
  { value: "w1", label: "w1" },
  { value: "s1", label: "s1" },
  { value: "jenkins", label: "jenkins" },
];
const dst: Option[] = [
  { value: "w1", label: "w1" },
  { value: "s1", label: "s1" },
  { value: "jenkins", label: "jenkins" },
  { value: "employer", label: "Employer-managed host" },
];
const services: Option[] = [
  { value: "ssh", label: "SSH (tcp:22)" },
  { value: "https", label: "HTTPS (tcp:443)" },
  { value: "http", label: "HTTP (tcp:80)" },
  { value: "port", label: "Other port" },
];
const users: Option[] = [
  { value: "ubuntu", label: "ubuntu" },
  { value: "deploy", label: "deploy" },
  { value: "root", label: "root: never from the panel", disabled: true },
];

const rule = (over: Partial<RuleRowVM> & Pick<RuleRowVM, "id" | "title" | "flow">): RuleRowVM => ({
  kind: b("info", "Core rule"),
  protected: false,
  meta: null,
  locked: null,
  revokeReview: null,
  explainHref: "/tailnet/access?src=personal&dst=w1&service=ssh&user=ubuntu",
  pending: null,
  ...over,
});

const rules: RuleRowVM[] = [
  rule({ id: "G1", title: "Operator access to the agent host", flow: "Personal devices → Agent hosts · SSH as ubuntu", protected: true }),
  rule({ id: "G3", title: "Deployments to production", flow: "CI hosts → Production hosts · SSH as deploy" }),
  rule({
    id: "X1",
    title: "Copy a session archive during the s1 move",
    flow: "w1 → s1 · SSH as ubuntu",
    kind: b("warn", "Exception"),
    meta: "Expires in 2 d 15 h · One-off copy of a session archive while production moves to the new machine.",
    revokeReview: { action: "/tailnet/review", fields: { kind: "access", op: "revoke", rule: "x1", reason: "Revoke X1" } },
  }),
  rule({ id: "L1", title: "Legacy broad grant (superseded)", flow: "Agent hosts → Production hosts · every port", kind: b("stale", "Legacy"), locked: "Owned by the policy maintainers. Removed in a separate, reviewed cleanup change.", explainHref: null }),
  rule({ id: "E1", title: "Employer-approved access", flow: "Personal devices → Employer-managed host · SSH", kind: b("lock", "Outside host administration"), locked: "Managed outside this repository. Only the fact that access exists is shown.", explainHref: null }),
];

export const accessBase = (): AccessVM => ({
  frame: frame("access"),
  query: { src: "personal", dst: "w1", service: "ssh", port: "", user: "ubuntu" },
  sources: src,
  destinations: dst,
  services,
  users,
  showUser: true,
  showPort: false,
  verdict: {
    tone: "warn",
    glyph: "◇",
    title: "Allowed, not live-tested",
    reason: "Allowed by G1. Personal devices can't be tested from here.",
    rules: [rules[0]!],
    evidence: [
      { k: "Policy test", v: "PT-01 passed. Operators can SSH to agent hosts as ubuntu." },
      { k: "Live check", v: "None: personal devices cannot be tested from the panel." },
    ],
    uncertain: ["w1 uses its own sshd for logins when Tailscale SSH is off. Whether the account ubuntu is accepted depends on sshd settings the panel cannot read."],
    noRuleNote: null,
  },
  whyOpen: false,
  whyHref: "/tailnet/access?src=personal&dst=w1&service=ssh&user=ubuntu&why=1",
  panel: "none",
  panelHrefs: {
    reach: "/tailnet/access?src=personal&dst=w1&service=ssh&user=ubuntu&panel=reach",
    rules: "/tailnet/access?src=personal&dst=w1&service=ssh&user=ubuntu&panel=rules",
    add: "/tailnet/access?src=personal&dst=w1&service=ssh&user=ubuntu&panel=add",
  },
  reachFrom: "w1",
  reachSources: src.filter((o) => o.value !== "employer"),
  reach: {
    rows: [
      { destination: "s1", service: "SSH as ubuntu", allowedBy: ["X1"], evidence: b("stale", "Stale · 26 h ago"), href: "/tailnet/access?src=w1&dst=s1&service=ssh&user=ubuntu" },
      { destination: "jenkins", service: "HTTPS (tcp:443)", allowedBy: ["G4"], evidence: b("untested", "Not tested"), href: "/tailnet/access?src=w1&dst=jenkins&service=https" },
      { destination: "Employer-managed host", service: "SSH", allowedBy: ["E1"], evidence: b("lock", "Not testable here"), href: "/tailnet/access?src=w1&dst=employer&service=ssh" },
    ],
    blocked: ["Personal devices"],
  },
  rules: { rows: rules, note: `${rules.length} rules · exceptions expire on their own` },
  add: { action: "/tailnet/review", sources: src, destinations: dst.filter((o) => o.value !== "employer"), users: users, note: "Wildcard destinations and root are not available from the panel. Exceptions expire on their own." },
  pendingNote: null,
});

export const accessAllowed = (panel: AccessVM["panel"] = "none"): AccessVM => ({
  ...accessBase(),
  panel,
  verdict: {
    ...accessBase().verdict,
    tone: "ok",
    glyph: "✓",
    title: "Allowed and confirmed",
    reason: "Allowed by G3. A live check passed 2 h ago.",
    rules: [rules[1]!],
  },
  query: { src: "jenkins", dst: "s1", service: "ssh", port: "", user: "deploy" },
  whyOpen: true,
});

export const accessBlocked = (): AccessVM => ({
  ...accessBase(),
  query: { src: "personal", dst: "s1", service: "https", port: "", user: "" },
  showUser: false,
  verdict: { tone: "bad", glyph: "⊘", title: "Blocked", reason: "No rule permits it.", rules: [], evidence: [{ k: "Policy test", v: "PT-05 passed. Personal devices cannot reach the web services." }], uncertain: [], noRuleNote: "No rule connects Personal devices to s1 for HTTPS. Grants are additive, so no match means not allowed." },
  whyOpen: true,
});

export const accessUncertain = (): AccessVM => ({
  ...accessBase(),
  query: { src: "personal", dst: "employer", service: "ssh", port: "", user: "" },
  showUser: false,
  verdict: {
    tone: "unknown",
    glyph: "?",
    title: "Allowed by an employer rule",
    reason: "Details aren't visible here and it can't be tested from the panel.",
    rules: [rules[4]!],
    evidence: [],
    uncertain: ["The employer's policy is managed outside this repository; only the existence of the rule is known."],
    noRuleNote: null,
  },
});

export const accessPort = (): AccessVM => ({ ...accessBase(), showPort: true, showUser: false, query: { src: "w1", dst: "s1", service: "port", port: "8443", user: "" } });

export function settingsVm(over: Partial<SettingsVM["form"]> = {}, error: string | null = null): SettingsVM {
  return {
    frame: frame("devices", { crumbs: [{ label: "Tailnet", href: "/tailnet" }, { label: "Devices", href: "/tailnet" }, { label: "w1 settings" }] }),
    action: "/tailnet/review",
    error,
    form: {
      hostOptions: [
        { value: "s1", label: "s1" },
        { value: "w1", label: "w1" },
        { value: "jenkins", label: "jenkins" },
      ],
      host: "w1",
      name: "w1",
      roleBadge: b("info", "Agent host", "tag:agent"),
      blurb: "Runs coding sessions",
      drift: "Observed Tailscale SSH is on; the repository says off.",
      values: { sshMode: "openssh", acceptDns: true, shieldsUp: false, warnDays: 14, criticalDays: 7, name: "w1", tags: ["tag:agent"] },
      tagOptions: [
        { tag: "tag:agent", checked: true, legacy: false },
        { tag: "tag:ci", checked: false, legacy: false },
        { tag: "tag:old-agent", checked: false, legacy: true },
      ],
      locked: [{ label: "Routes", text: "Routing and exit-node duties are never editable here." }],
      underTheHood: [
        { key: "tailscale_hostname", value: "w1" },
        { key: "tailscale_tags", value: '["tag:agent"]' },
        { key: "tailscale_ssh", value: "false" },
      ],
      applyNote: "Adopted host: the next deploy converges the setting on the host.",
      fileNote: "File host_vars/w1.yml at a3f9c1e.",
      ...over,
    },
  };
}

const reviewBase = (): ReviewVM => ({
  frame: frame("access", { crumbs: [{ label: "Tailnet", href: "/tailnet" }, { label: "Access", href: "/tailnet/access" }, { label: "Review" }] }),
  title: "Review 1 change",
  headline: "Revoke X1",
  route: "proposal",
  routeNote: "This changes access, so it opens a proposal on GitHub. A panel session alone can never apply it.",
  summary: ["Revoke X1: w1 → s1, SSH as ubuntu."],
  effects: [{ status: "lost", text: "w1 loses SSH login to s1 as ubuntu." }],
  warnings: [{ code: "needs_approval", severity: "info", text: "Access changes are sent as a proposal. Nothing applies until it is approved and merged on GitHub." }],
  blocked: [],
  diff: [{ path: "ssh_rules.x1", before: "w1 → s1 as ubuntu", after: "" }],
  tests: { before: 12, after: 12, findings: [], text: "Run against the proposed policy before anything is applied." },
  pinned: { revision: "a3f9c1e", hosts: [{ host: "w1", fp: "9c2e41ab" }, { host: "s1", fp: null }], expiresMinutes: 15 },
  approval: { text: "Submitting opens a proposal. It is applied only after you approve it on GitHub, outside the panel.", signedIn: "Signed in 4 min ago. A sign-in from the last 15 minutes is required.", fresh: true, reauthHref: "/auth/reauth?next=%2Ftailnet%2Freview" },
  canSubmit: true,
  submitLabel: "Submit proposal",
  disabledReason: null,
  needsAck: false,
  ackText: null,
  backHref: "/tailnet/access?panel=rules",
  form: { action: "/tailnet/review/submit", edit: '{"kind":"access","reason":"Revoke X1","ops":[{"op":"revoke","rule":"x1"}]}', token: "tok.sig", revertOf: null },
  revertNote: null,
});

export const reviewDefault = reviewBase;

export const reviewLockout = (): ReviewVM => ({
  ...reviewBase(),
  headline: "Revoke G1",
  summary: ["Revoke G1: Personal devices → Agent hosts, SSH as ubuntu."],
  effects: [{ status: "lost", text: "Personal devices lose SSH login to w1 as ubuntu." }],
  blocked: ["Lockout blocked: group:operators would lose SSH (tcp/22) to w1.", "Policy tests fail: PT-01 Operators can SSH to agent hosts as ubuntu."],
  warnings: [
    { code: "lockout", severity: "block", text: "Lockout blocked: group:operators would lose SSH (tcp/22) to w1." },
    { code: "policy_PT01", severity: "block", text: "Policy tests fail: PT-01 Operators can SSH to agent hosts as ubuntu." },
  ],
  tests: { before: 12, after: 12, findings: ["PT-01 Operators can SSH to agent hosts as ubuntu"], text: "1 of them would fail." },
  canSubmit: false,
  submitLabel: "Blocked",
  disabledReason: "This change is blocked, so it cannot be submitted.",
});

export const reviewStale = (): ReviewVM => ({
  ...reviewBase(),
  approval: { ...reviewBase().approval, fresh: false, signedIn: "Signed in 38 min ago, which is too old. Sign in again to submit." },
  canSubmit: false,
  submitLabel: "Submit proposal",
  disabledReason: "Sign in again to submit: the last sign-in is older than 15 minutes.",
});

export const reviewWritesOff = (): ReviewVM => ({
  ...reviewBase(),
  canSubmit: false,
  submitLabel: "Submit disabled",
  disabledReason: "Production writes are off. You can review, but submitting is disabled until the switch is turned on in the deployment settings.",
});

export const reviewNeedsAck = (): ReviewVM => ({
  ...reviewBase(),
  route: "main",
  routeNote: "Host-scoped preference only. The policy tests still run, then it applies without a GitHub approval.",
  headline: "Turn shields up on w1",
  summary: ["Turn shields up on w1."],
  effects: [{ status: "changed", text: "w1 refuses every incoming tailnet connection." }],
  warnings: [{ code: "lockout_ack", severity: "ack", text: "Shields up also refuses SSH from an operator." }],
  needsAck: true,
  ackText: "I understand w1 stops accepting SSH from the tailnet.",
  submitLabel: "Apply",
});

export const reviewRevert = (): ReviewVM => ({
  ...reviewBase(),
  title: "Revert C-0140",
  form: { ...reviewBase().form, revertOf: 140 },
  revertNote: "This undoes C-0140 by going back to its previous state, through the same review.",
  effects: [{ status: "new", text: "w1 gains tcp/22 to s1." }, { status: "still_allowed", text: "Personal devices can still reach w1 on tcp/22, through G1.", via: ["G1"] }, { status: "already_allowed", text: "jenkins can already reach s1 on tcp/22." }],
});

const pills = (queued: Badge, applied: Badge, verified: Badge, failed: Badge) => ({ queued, applied, verified, failed });
const ghost = b("off", "Failed");

const change = (over: Partial<ChangeVM> & Pick<ChangeVM, "id" | "title" | "pills" | "state">): ChangeVM => ({
  actor: "operator-a",
  when: "Dec 19 · 21:12",
  waiting: null,
  banners: [],
  facts: [
    { k: "Approval", v: "approved on GitHub 21:26" },
    { k: "Revision", v: "9be21d0 → a3f9c1e", mono: true },
    { k: "Job", v: "#8101", mono: true },
  ],
  diff: [{ path: "ssh_rules.x1", before: "", after: "w1 → s1 as ubuntu (accept)" }],
  canRevert: false,
  revertAction: `/tailnet/changes/${over.id}/revert`,
  steps: [
    { label: "Policy tests", badge: b("ok", "Passed") },
    { label: "Approval on GitHub", badge: b("ok", "Approved") },
    { label: "Applied", badge: b("ok", "Applied") },
    { label: "Peer checks", badge: b("untested", "Not run") },
  ],
  ...over,
});

export const changeQueued = (): ChangeVM =>
  change({
    id: 141,
    title: "Revoke exception X1",
    when: "Dec 20 · 05:40",
    pills: pills(b("info", "Queued"), b("untested", "Applied"), b("untested", "Verified"), ghost),
    state: b("info", "Queued"),
    waiting: { title: "Waiting for your approval on GitHub.", text: "Proposal #61 changes access, so a panel session alone can never apply it." },
    steps: [
      { label: "Policy tests", badge: b("ok", "Passed") },
      { label: "Approval on GitHub", badge: b("info", "Waiting") },
    ],
  });

export const changeApplied = (): ChangeVM =>
  change({
    id: 140,
    title: "Add exception: w1 → s1, SSH as ubuntu, expires in 3 days",
    pills: pills(b("ok", "Queued"), b("ok", "Applied"), b("warn", "Not verified"), ghost),
    state: b("warn", "Not verified"),
    banners: [{ tone: "warn", title: "Applied, but not verified.", text: "No live check covers this rule yet. Not counted as success." }],
    canRevert: true,
  });

export const changeVerified = (): ChangeVM =>
  change({ id: 139, title: "jenkins: accept tailnet DNS, off → on", when: "Dec 18 · 16:40", pills: pills(b("ok", "Queued"), b("ok", "Applied"), b("ok", "Verified"), ghost), state: b("ok", "Verified"), canRevert: true });

export const changeFailed = (): ChangeVM =>
  change({
    id: 138,
    title: "jenkins: role agent → ci",
    when: "Dec 17 · 11:02",
    pills: pills(b("ok", "Queued"), b("bad", "Applied?"), b("untested", "Verified"), b("bad", "Failed")),
    state: b("bad", "Failed"),
    banners: [{ tone: "bad", title: "Apply failed.", text: "The controller returned HTTP 503. Check the job before trying again." }],
  });

export const changesBase = (latest: ChangeVM | null, history: ChangeVM[], over: Partial<ChangesVM> = {}): ChangesVM => ({
  frame: frame("changes", { activeChanges: latest && latest.state.tone === "info" ? 1 : 0 }),
  latest,
  idle: latest === null,
  history,
  knownGood: "9be21d0",
  mergedNotApplied: null,
  recovery: [
    "Use the second login path to the host (provider console or the recovery SSH key). Neither depends on Tailscale or this panel.",
    "In the repository, revert the change commit. The audit trail gives the revision and job for every change.",
    "Run the protected tailnet workflow by hand from the controller.",
  ],
  ...over,
});

export const changesQueued = () => changesBase(changeQueued(), [changeQueued(), changeApplied(), changeVerified(), changeFailed()]);
export const changesApplied = () => changesBase(changeApplied(), [changeApplied(), changeVerified()]);
export const changesVerified = () => changesBase(changeVerified(), [changeVerified()]);
export const changesFailed = () => changesBase(changeFailed(), [changeFailed(), changeVerified()], { mergedNotApplied: "Proposal #58 was merged at 05:12 but the controller has not applied it yet." });
export const changesIdle = () => changesBase(null, [changeVerified(), changeFailed()]);

const idRows = (over: Record<string, string> = {}): IdentityCard["rows"] => [
  { k: "Name", v: over.name ?? "s1", mono: true },
  { k: "Device ID", v: over.id ?? "n-1b09d8", mono: true },
  { k: "Role tag", v: "tag:production", mono: true },
  { k: "Address", v: over.ip ?? "100.64.0.12", mono: true },
  { k: "Last seen", v: over.seen ?? "3 d ago (Dec 17, 04:11)" },
];

export const workflowReplace = (): WorkflowVM => ({
  frame: frame("devices", { crumbs: [{ label: "Tailnet", href: "/tailnet" }, { label: "Devices", href: "/tailnet" }, { label: "Replace s1" }] }),
  hosts: [
    { value: "s1", label: "s1" },
    { value: "w1", label: "w1" },
    { value: "jenkins", label: "jenkins" },
  ],
  host: "s1",
  mode: { id: "replace", title: "Replace s1", text: "s1 is offline and s1-1 is waiting to take over. Nothing here moves a name for you." },
  steps: [
    { label: "Confirm the source", state: "done", text: "The old machine is lost (confirmed by typing s1)" },
    { label: "Pick the candidate", state: "current", text: "Compare the two identities. Differences are highlighted." },
    { label: "Preflight", state: "todo", text: "Read-only checks that must pass before anything moves." },
    { label: "Verify the candidate", state: "todo", text: "Prove the candidate works under its temporary name." },
    { label: "Promote", state: "todo", text: "The old device loses production access and the name moves." },
    { label: "Verify the cutover", state: "todo", text: "The name should reach the new device." },
  ],
  current: { title: "Current identity", badge: b("off", "Offline"), rows: idRows(), empty: null },
  candidate: { title: "Candidate identity", badge: b("ok", "Online"), rows: idRows({ name: "s1-1", id: "n-7f3a05", ip: "100.64.0.21", seen: "now" }), empty: null },
  preflight: [
    { tone: "warn", label: "Old device is offline", text: "It is removed by device ID n-1b09d8, never by name." },
    { tone: "ok", label: "Candidate holds exactly the expected tag", text: "tag:production, as required." },
  ],
  next: { title: "Use s1-1 as the candidate", text: "Pin the replacement to the two device IDs above. If either changes you review again.", runbook: "Tailnet runbook, section Replace a host." },
  neverAuto: "The panel never replaces, deletes or promotes a device by itself. Every step that changes the tailnet is run from the controller.",
  recovery: ["Do not delete the old machine's disk.", "Revert to the last known-good revision (reviewed, same flow).", "The runbook lists the manual steps for when the panel is unreachable."],
});

export const workflowNone = (): WorkflowVM => ({
  ...workflowReplace(),
  mode: { id: "none", title: "Add or replace a host", text: "Pick a host and what you want to look at." },
  steps: [],
  current: { title: "Current identity", badge: b("unknown", "Unknown"), rows: [], empty: "No host selected." },
  candidate: { title: "Candidate identity", badge: b("unknown", "Unknown"), rows: [], empty: "No candidate yet." },
  preflight: [],
});

export const workflowEnroll = (): WorkflowVM => ({
  ...workflowReplace(),
  host: "w2",
  mode: { id: "enroll", title: "Enroll w2", text: "A new host joins under a temporary name with limited access." },
  steps: [
    { label: "Describe the host", state: "done", text: "w2 · Agent host" },
    { label: "Enrollment key", state: "done", text: "Key requested (id only)" },
    { label: "Candidate appears", state: "blocked", text: "The host has not joined the tailnet yet." },
    { label: "Verify the candidate", state: "todo", text: "Prove the candidate works." },
  ],
  current: { title: "Current identity", badge: b("unknown", "Unknown"), rows: [], empty: "No device holds the name w2." },
  candidate: { title: "Candidate identity", badge: b("unknown", "Not seen"), rows: [], empty: "No candidate has appeared." },
  preflight: [{ tone: "bad", label: "Candidate not seen", text: "The tailnet does not list a device named w2-candidate." }],
});
