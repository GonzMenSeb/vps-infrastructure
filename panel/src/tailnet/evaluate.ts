import type { Access, Finding, Hosts, NetTest, Port, Proto, Rule, SshRule, SshTest, Stage } from "./types";
import { STAGES, TEST_KINDS } from "./types";

export const ROLES = ["production", "agent", "ci", "candidate", "integration", "external", "capability", "retired"] as const;
const OWNER_BUILTINS = ["autogroup:admin", "autogroup:owner"];
const NONROOT = "autogroup:nonroot";
const USER_RE = /^[a-z_][a-z0-9_-]*$/;
const BUILTIN_SELECTORS = ["*", "autogroup:member", "autogroup:tagged"];

const FORBIDDEN_FLOWS: [string, string, string][] = [
  ["agent", "production", "agent-path"],
  ["agent", "personal", "agent-path"],
  ["candidate", "*", "candidate-source"],
  ["ci", "agent", "ci-path"],
  ["ci", "personal", "ci-path"],
  ["retired", "*", "retired-source"],
  ["*", "retired", "retired-target"],
  ["external", "ci", "external-path"],
  ["external", "candidate", "external-path"],
  ["external", "integration", "external-path"],
  ["external", "external", "external-path"],
  ["external", "personal", "external-path"],
  ["agent", "external", "external-target"],
  ["production", "external", "external-target"],
  ["ci", "external", "external-target"],
  ["integration", "external", "external-target"],
];

export interface NetRule {
  id: string;
  src: string[];
  dst: string[];
  proto: Proto;
  ports: Port[];
  legacy: boolean;
}

export interface SshRuleN {
  id: string;
  src: string[];
  dst: string[];
  users: string[];
  action: "accept" | "check";
  check_period: string | null;
}

export type SelectorKind = "all" | "group" | "tag" | "autogroup:member" | "autogroup:tagged" | "user" | "unknown";

export function kind(selector: string): SelectorKind {
  if (selector === "*") return "all";
  if (selector.startsWith("group:")) return "group";
  if (selector.startsWith("tag:")) return "tag";
  if (selector === "autogroup:member" || selector === "autogroup:tagged") return selector;
  if (selector.includes("@")) return "user";
  return "unknown";
}

export function covers(ruleSelector: string, querySelector: string): boolean {
  if (ruleSelector === "*" || ruleSelector === querySelector) return true;
  if (ruleSelector === "autogroup:member") return ["group", "user"].includes(kind(querySelector));
  if (ruleSelector === "autogroup:tagged") return kind(querySelector) === "tag";
  return false;
}

export const overlaps = (a: string, b: string) => (kind(a) === "group" && kind(b) === "group") || covers(a, b) || covers(b, a);
const anyPair = (rs: string[], qs: string[], rel: (r: string, q: string) => boolean) => rs.some((r) => qs.some((q) => rel(r, q)));

export function portMatches(spec: Port, port: number): boolean {
  if (spec === "*") return true;
  const text = String(spec);
  if (text.includes("-")) {
    const [low, high] = text.split("-", 2);
    return Number(low) <= port && port <= Number(high);
  }
  return Number(text) === port;
}

const protoCovers = (ruleProto: Proto, proto: string) => ruleProto === "any" || ruleProto === proto;

const mkRule = (g: Rule, legacy: boolean): NetRule => ({ id: g.id, src: [...g.src], dst: [...g.dst], proto: g.proto ?? "tcp", ports: [...g.ports], legacy });

export function networkRules(access: Access, stage: Stage): NetRule[] {
  const rules = (access.grants ?? []).map((g) => mkRule(g, false));
  if (stage === 1) rules.push(...(access.legacy_rules ?? []).map((g) => mkRule(g, true)));
  return rules;
}

export const sshRules = (access: Access): SshRuleN[] =>
  (access.ssh_rules ?? []).map((r: SshRule) => ({ id: r.id, src: [...r.src], dst: [...r.dst], users: [...r.users], action: r.action, check_period: r.check_period ?? null }));

export function activeTests(access: Access, stage: Stage) {
  const tests = access.tests ?? {};
  const out = {} as { accept: NetTest[]; deny: NetTest[]; ssh_accept: SshTest[]; ssh_deny: SshTest[] };
  for (const k of TEST_KINDS) (out as Record<string, unknown[]>)[k] = ((tests[k] as { from_stage?: number }[] | undefined) ?? []).filter((t) => (t.from_stage ?? 1) <= stage).map((t) => ({ ...t }));
  return out;
}

const asList = (v: string | string[]) => (Array.isArray(v) ? v : [v]);

export function matchNetwork(rules: NetRule[], src: string | string[], dst: string | string[], proto: string, port: number, overlap = false): NetRule[] {
  const rel = overlap ? overlaps : covers;
  const s = asList(src);
  const d = asList(dst);
  return rules.filter((r) => anyPair(r.src, s, rel) && anyPair(r.dst, d, rel) && protoCovers(r.proto, proto) && r.ports.some((p) => portMatches(p, port)));
}

export const userMatches = (users: string[], user: string) => users.includes(user) || (users.includes(NONROOT) && user !== "root");

export function matchSsh(rules: SshRuleN[], src: string | string[], dst: string | string[], user: string, overlap = false): SshRuleN[] {
  const rel = overlap ? overlaps : covers;
  const s = asList(src);
  const d = asList(dst);
  return rules.filter((r) => anyPair(r.src, s, rel) && anyPair(r.dst, d, rel) && userMatches(r.users, user));
}

export function sshPermits(net: NetRule[], ssh: SshRuleN[], src: string | string[], dst: string | string[], user: string): { rules: SshRuleN[]; network: NetRule[] } {
  const network = matchNetwork(net, src, dst, "tcp", 22);
  const rules = matchSsh(ssh, src, dst, user);
  return { rules: network.length ? rules : [], network };
}

const declaredSelectors = (a: Access) => new Set([...BUILTIN_SELECTORS, ...Object.keys(a.groups), ...Object.keys(a.tags)]);

function allRules(a: Access): [string, { id: string; src: string[]; dst: string[] }][] {
  return [
    ...(a.grants ?? []).map((r) => ["grants", r] as [string, Rule]),
    ...(a.legacy_rules ?? []).map((r) => ["legacy_rules", r] as [string, Rule]),
    ...(a.ssh_rules ?? []).map((r) => ["ssh_rules", r] as [string, SshRule]),
  ];
}

export function selectorClasses(a: Access, selector: string): Set<string> {
  const k = kind(selector);
  if (k === "all") return new Set([...ROLES, "personal"]);
  if (k === "autogroup:tagged") return new Set(ROLES);
  if (k === "autogroup:member" || k === "group" || k === "user") return new Set(["personal"]);
  if (k === "tag" && a.tags[selector]) return new Set([a.tags[selector]!.role]);
  return new Set();
}

export function exceptionIndex(a: Access, today: string): { findings: Finding[]; active: Map<string, string[]> } {
  const findings: Finding[] = [];
  const active = new Map<string, string[]>();
  const ruleIds = new Set(allRules(a).map(([, r]) => r.id));
  const seen = new Set<string>();
  for (const e of a.exceptions ?? []) {
    if (seen.has(e.id)) findings.push({ code: "schema", message: `exceptions: duplicate id ${e.id}` });
    seen.add(e.id);
    if (!ruleIds.has(e.rule)) {
      findings.push({ code: "exception-missing-rule", message: `exception ${e.id} points at ${e.rule}, which does not exist` });
      continue;
    }
    if (e.expires < today) {
      findings.push({ code: "exception-expired", message: `exception ${e.id} for ${e.rule} expired on ${e.expires}` });
      continue;
    }
    active.set(e.rule, [...(active.get(e.rule) ?? []), e.id]);
  }
  return { findings, active };
}

function flowFindings(a: Access, section: string, r: { id: string; src: string[]; dst: string[] }): Finding[] {
  const findings: Finding[] = [];
  const where = `${section}.${r.id}`;
  const union = (list: string[]) => new Set(list.flatMap((s) => [...selectorClasses(a, s)]));
  const srcC = union(r.src);
  const dstC = union(r.dst);
  for (const [s, d, code] of FORBIDDEN_FLOWS) {
    if ((srcC.has(s) || (s === "*" && srcC.size > 0)) && (dstC.has(d) || (d === "*" && dstC.size > 0))) {
      const who = s !== "*" ? `a source with role ${s}` : "any source";
      const what = d === "*" ? "any destination" : d === "retired" ? `a ${d} destination` : d;
      findings.push({ code, message: `${where}: gives ${who} a path to ${what}` });
    }
  }
  for (const side of ["src", "dst"] as const) {
    for (const s of r[side]) {
      const t = a.tags[s];
      if (t?.legacy) findings.push({ code: "legacy-tag-in-use", message: `${where}: ${side} uses legacy tag ${s} without an unexpired exception` });
      if (t?.role === "integration") findings.push({ code: "integration-without-exception", message: `${where}: ${side} uses integration tag ${s} without an unexpired exception` });
    }
  }
  return findings;
}

export function checkStatic(a: Access, today: string): { findings: Finding[]; active: Map<string, string[]> } {
  const findings: Finding[] = [];
  const declared = declaredSelectors(a);
  for (const [name, t] of Object.entries(a.tags)) {
    for (const owner of t.owners) {
      if (!(owner in a.groups) && !OWNER_BUILTINS.includes(owner)) findings.push({ code: "undeclared-selector", message: `tags.${name}: owner ${owner} is not a declared group` });
    }
  }
  for (const [section, r] of allRules(a)) {
    for (const side of ["src", "dst"] as const) {
      for (const s of r[side]) if (!declared.has(s)) findings.push({ code: "undeclared-selector", message: `${section}.${r.id}: ${side} ${s} is not declared` });
    }
  }
  const tests = a.tests ?? {};
  for (const k of TEST_KINDS) {
    for (const t of (tests[k] as { src: string; dst: string }[] | undefined) ?? []) {
      for (const side of ["src", "dst"] as const) if (!declared.has(t[side])) findings.push({ code: "undeclared-selector", message: `tests.${k}: ${side} ${t[side]} is not declared` });
    }
  }
  const exc = exceptionIndex(a, today);
  findings.push(...exc.findings);
  for (const r of a.ssh_rules ?? []) {
    for (const u of r.users) {
      if (u === "root" || u === "*") findings.push({ code: "ssh-root", message: `ssh_rules.${r.id}: users must not contain ${u}` });
      else if (u !== NONROOT && !USER_RE.test(u)) findings.push({ code: "ssh-user", message: `ssh_rules.${r.id}: ${u} is not a plain user name or ${NONROOT}` });
    }
  }
  for (const [section, r] of allRules(a)) {
    if (section === "legacy_rules") continue;
    for (const side of ["src", "dst"] as const) {
      for (const s of r[side]) {
        if (a.tags[s]?.role === "capability") findings.push({ code: "capability-in-rule", message: `${section}.${r.id}: ${side} uses capability tag ${s}, which is a marker and grants nothing` });
      }
      if (r[side].includes("*")) findings.push({ code: "wildcard", message: `${section}.${r.id}: ${side} must not contain * outside legacy_rules` });
    }
    if (!exc.active.has(r.id)) findings.push(...flowFindings(a, section, r));
  }
  return { findings, active: exc.active };
}

function contradictions(tests: ReturnType<typeof activeTests>, stage: Stage): Finding[] {
  const out: Finding[] = [];
  for (const a of tests.accept) {
    for (const d of tests.deny) {
      if (overlaps(a.src, d.src) && overlaps(a.dst, d.dst) && (a.proto ?? "tcp") === (d.proto ?? "tcp") && a.port === d.port) {
        out.push({ code: "test-contradiction", message: `stage ${stage}: accept and deny both cover ${a.src} -> ${a.dst} ${a.port}` });
      }
    }
  }
  for (const a of tests.ssh_accept) {
    for (const d of tests.ssh_deny) {
      if (overlaps(a.src, d.src) && overlaps(a.dst, d.dst) && a.user === d.user) {
        out.push({ code: "test-contradiction", message: `stage ${stage}: ssh_accept and ssh_deny both cover ${a.src} -> ${a.dst} as ${a.user}` });
      }
    }
  }
  return out;
}

export function checkStage(a: Access, stage: Stage, active: Map<string, string[]>): { findings: Finding[]; notes: string[]; counts: Record<string, number> } {
  const findings: Finding[] = [];
  const notes: string[] = [];
  const net = networkRules(a, stage);
  const ssh = sshRules(a);
  const tests = activeTests(a, stage);
  const counts = Object.fromEntries(TEST_KINDS.map((k) => [k, tests[k].length]));

  for (const t of tests.accept) {
    const label = `accept ${t.src} -> ${t.dst} ${t.proto ?? "tcp"}/${t.port}`;
    if (!matchNetwork(net, t.src, t.dst, t.proto ?? "tcp", t.port).length) findings.push({ code: "accept-test-failed", message: `stage ${stage}: ${label} is not allowed by any rule` });
  }
  for (const t of tests.deny) {
    const label = `deny ${t.src} -> ${t.dst} ${t.proto ?? "tcp"}/${t.port}`;
    const hits = matchNetwork(net, t.src, t.dst, t.proto ?? "tcp", t.port, true);
    if (hits.length) {
      const hint = hits.some((r) => r.legacy) && (t.from_stage ?? 1) === 1 ? "; a legacy rule allows it, so the test belongs to from_stage 2" : "";
      findings.push({ code: "deny-test-failed", message: `stage ${stage}: ${label} is allowed by ${hits.map((r) => r.id).join(", ")}${hint}` });
    }
  }
  for (const t of tests.ssh_accept) {
    const label = `ssh_accept ${t.src} -> ${t.dst} as ${t.user}`;
    const { rules, network } = sshPermits(net, ssh, t.src, t.dst, t.user);
    const want = t.action ?? "accept";
    if (!rules.length) findings.push({ code: "ssh-accept-test-failed", message: `stage ${stage}: ${label} is not allowed: ${network.length ? "no ssh rule lists that user" : "the network policy does not allow tcp/22"}` });
    else if (!rules.some((r) => r.action === want)) findings.push({ code: "ssh-accept-test-failed", message: `stage ${stage}: ${label} needs action ${rules[0]!.action}, not ${want}` });
  }
  for (const t of tests.ssh_deny) {
    const label = `ssh_deny ${t.src} -> ${t.dst} as ${t.user}`;
    const hits = matchSsh(ssh, t.src, t.dst, t.user, true);
    if (hits.length) findings.push({ code: "ssh-deny-test-failed", message: `stage ${stage}: ${label} is allowed by ${hits.map((r) => r.id).join(", ")}` });
  }
  findings.push(...contradictions(tests, stage));

  for (const r of a.grants ?? []) {
    if (!tests.accept.some((t) => matchNetwork(net, t.src, t.dst, t.proto ?? "tcp", t.port).some((m) => m.id === r.id))) {
      findings.push({ code: "untested-rule", message: `stage ${stage}: grant ${r.id} has no accept test that uses it` });
    }
  }
  for (const r of ssh) {
    if (!tests.ssh_accept.some((t) => matchSsh(ssh, t.src, t.dst, t.user).some((m) => m.id === r.id))) {
      findings.push({ code: "untested-rule", message: `stage ${stage}: ssh rule ${r.id} has no ssh_accept test that uses it` });
    }
    for (const s of r.src) {
      for (const d of r.dst) {
        if (!tests.ssh_deny.some((t) => t.src === s && t.dst === d && t.user === "root")) {
          findings.push({ code: "missing-root-test", message: `stage ${stage}: ssh rule ${r.id} needs an ssh_deny root test for ${s} -> ${d}` });
        }
      }
    }
  }
  if (stage === 2) {
    if (net.some((r) => r.legacy)) findings.push({ code: "stage2-legacy-rendered", message: "stage 2 still renders a legacy rule" });
    const retired = (a.legacy_rules ?? []).map((r) => r.id);
    if (retired.length) notes.push(`stage 2 retires legacy rules: ${retired.join(", ")}`);
  }
  return { findings, notes, counts };
}

export interface EvaluateResult {
  findings: Finding[];
  notes: string[];
  counts: Record<number, Record<string, number>>;
}

export function evaluate(a: Access, stages: readonly Stage[] = STAGES, today = new Date().toISOString().slice(0, 10)): EvaluateResult {
  const st = checkStatic(a, today);
  const findings = [...st.findings];
  const notes: string[] = [];
  const counts: Record<number, Record<string, number>> = {};
  for (const stage of stages) {
    const r = checkStage(a, stage, st.active);
    findings.push(...r.findings);
    notes.push(...r.notes);
    counts[stage] = r.counts;
  }
  const seen = new Set<string>();
  const unique = findings.filter((f) => {
    const key = `${f.code}\u0000${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { findings: unique, notes, counts };
}

export interface Explanation {
  allowed: boolean;
  network: string[];
  ssh: string[];
  exceptions: string[];
  uncertain: string[];
}

export function hostTags(hosts: Hosts): Record<string, string[]> {
  return Object.fromEntries(Object.entries(hosts.hosts).map(([k, h]) => [k, [...h.tags]]));
}

export function explain(a: Access, stage: Stage, src: string, dst: string, proto: string, port: number, user: string | null, hosts: Record<string, string[]> = {}): Explanation {
  const uncertain: string[] = [];
  let groupFlag = false;
  const selectors: Record<"src" | "dst", string[]> = { src: [], dst: [] };
  for (const [side, value] of [["src", src], ["dst", dst]] as const) {
    if (value in hosts) {
      selectors[side] = [...hosts[value]!];
      if (!selectors[side].length) uncertain.push(`non_managed_destination: host ${value} carries no tags`);
    } else {
      selectors[side] = [value];
      const k = kind(value);
      if (k === "unknown" || ((k === "group" || k === "tag") && !declaredSelectors(a).has(value))) uncertain.push(`non_managed_destination: ${value} is not a declared tag, group or managed host`);
      groupFlag = groupFlag || k === "group" || k === "user";
    }
  }
  const net = networkRules(a, stage);
  const matches = matchNetwork(net, selectors.src, selectors.dst, proto, port);
  let sshMatches: SshRuleN[] = [];
  let allowed = matches.length > 0;
  if (user !== null) {
    sshMatches = sshPermits(net, sshRules(a), selectors.src, selectors.dst, user).rules;
    allowed = allowed && sshMatches.length > 0;
  }
  const sshIds = sshMatches.map((r) => r.id);
  const matchedIds = [...matches.map((r) => r.id), ...sshIds];
  for (const r of [...matches, ...sshMatches]) {
    if ("legacy" in r && r.legacy) uncertain.push(`legacy_rule: ${r.id} is a legacy rule scheduled for removal`);
    groupFlag = groupFlag || [...r.src, ...r.dst].some((s) => kind(s) === "group");
  }
  if (groupFlag) uncertain.unshift("group_membership: the answer depends on members of a group, which are private");
  return {
    allowed,
    network: matches.map((r) => r.id),
    ssh: sshIds,
    exceptions: (a.exceptions ?? []).filter((e) => matchedIds.includes(e.rule)).map((e) => e.id),
    uncertain: [...new Set(uncertain)],
  };
}

export function stage2Readiness(a: Access, hosts: Record<string, string[]>): [string, string[]][] {
  const out: [string, string[]][] = [];
  for (const name of Object.keys(hosts).sort()) {
    const bad = hosts[name]!.filter((t) => !a.tags[t] || a.tags[t]!.legacy);
    if (bad.length) out.push([name, bad]);
  }
  return out;
}
