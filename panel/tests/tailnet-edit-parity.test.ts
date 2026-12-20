import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAccessEdit, applyHostEdit, parseEdit, routeOf, validateAccessEdit, validateHostEdit } from "../src/tailnet/edit";
import { accessSchema, hostsSchema } from "../src/tailnet/types";
import { TODAY, realProjection } from "./tailnet-helpers";

const REPO = join(import.meta.dir, "..", "..");
const JOB = join(REPO, "infra/jenkins/panel_tailnet_edit.py");

function interpreter(): string | null {
  const candidates: string[] = [];
  const which = Bun.spawnSync(["sh", "-c", "command -v ansible-playbook"]).stdout.toString().trim();
  if (which) {
    const first = readFileSync(which, "utf8").split("\n", 1)[0] ?? "";
    if (first.startsWith("#!")) candidates.push(first.slice(2).trim().split(" ")[0]!);
  }
  candidates.push("python3");
  for (const c of candidates) {
    try {
      if (Bun.spawnSync([c, "-c", "import yaml"]).exitCode === 0) return c;
    } catch {
      // not runnable here
    }
  }
  return null;
}

const py = interpreter();
const maybe = py && existsSync(JOB) ? describe : describe.skip;

interface JobResult {
  ok: boolean;
  message: string;
  hosts?: unknown;
  access?: unknown;
}

const jobKind = (edit: Record<string, unknown>): string => {
  const parsed = parseEdit(edit);
  if (edit.kind !== "hosts" || !parsed.ok) return String(edit.kind);
  return routeOf(parsed.value) === "proposal" ? "hosts_proposal" : "hosts";
};

function runJob(edit: Record<string, unknown>, kind: string = jobKind(edit)): JobResult {
  const dir = mkdtempSync(join(tmpdir(), "parity-"));
  try {
    mkdirSync(join(dir, "infra/tailnet"), { recursive: true });
    for (const f of ["hosts.yml", "access.yml"]) cpSync(join(REPO, "infra/tailnet", f), join(dir, "infra/tailnet", f));
    const body = JSON.stringify({ schema: 1, id: "paritytest1", actor: "operator-a", base: "abcdef1", ...edit, kind });
    const done = Bun.spawnSync([py!, "-I", JOB, "apply", "--repo", dir, "--out", join(dir, "out")], { env: { EDIT: body, PATH: process.env.PATH ?? "" } });
    if (done.exitCode !== 0) return { ok: false, message: done.stderr.toString().trim() };
    return {
      ok: true,
      message: done.stdout.toString().trim(),
      hosts: hostsSchema.parse(Bun.YAML.parse(readFileSync(join(dir, "infra/tailnet/hosts.yml"), "utf8"))),
      access: accessSchema.parse(Bun.YAML.parse(readFileSync(join(dir, "infra/tailnet/access.yml"), "utf8"))),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plus = (days: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const realToday = new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.parse(`${realToday}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
void plus;

const grant = (over: Record<string, unknown> = {}) => ({ op: "add_grant", id: "admins-https-agent", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [443], ...over });
const sshRule = (over: Record<string, unknown> = {}) => ({ op: "add_ssh_rule", id: "ci-ssh-production", src: ["tag:ci"], dst: ["tag:production"], users: ["ubuntu"], action: "accept", ...over });
const access = (...ops: Record<string, unknown>[]) => ({ kind: "access", reason: "parity", ops });
const hosts = (host: string, set: Record<string, unknown>, ack = false) => ({ kind: "hosts", host, set, lockout_ack: ack });

const ACCESS_BATTERY: [string, Record<string, unknown>][] = [
  ["add a grant", access(grant())],
  ["add a grant with several ports and a description", access(grant({ ports: [443, 8443], description: "admins reach the web UI" }))],
  ["add an ssh rule", access(sshRule())],
  ["add a check ssh rule", access(sshRule({ id: "admins-check-agent", src: ["group:admins"], dst: ["tag:agent"], action: "check", check_period: "12h" }))],
  ["add a rule then an exception for it", access(grant(), { op: "add_exception", id: "admins-https-exc", rule: "admins-https-agent", reason: "trial", expires: inDays(30) })],
  ["revoke the ci grant", access({ op: "revoke", rule: "ci-deploy-production" })],
  ["revoke both capy halves", access({ op: "revoke", rule: "capy-to-production-ssh" }, { op: "revoke", rule: "capy-ssh-production-user" })],
  ["revoke the capy grant alone", access({ op: "revoke", rule: "capy-to-production-ssh" })],
  ["revoke the protected operator grant", access({ op: "revoke", rule: "operators-ssh-agent" })],
  ["revoke a legacy rule", access({ op: "revoke", rule: "legacy-allow-all" })],
  ["revoke an unknown rule", access({ op: "revoke", rule: "nothing" })],
  ["add a duplicate id", access(grant({ id: "operators-ssh-agent" }))],
  ["wildcard source", access(grant({ src: ["*"] }))],
  ["legacy tag destination", access(grant({ dst: ["tag:server"] }))],
  ["undeclared tag", access(grant({ dst: ["tag:nothing"] }))],
  ["root ssh user", access(sshRule({ users: ["root"] }))],
  ["new ssh user", access(sshRule({ users: ["brandnew"] }))],
  ["nonroot ssh user", access(sshRule({ users: ["autogroup:nonroot"] }))],
  ["check rule without a period", access(sshRule({ action: "check" }))],
  ["expired exception", access({ op: "add_exception", id: "e1", rule: "ci-deploy-production", reason: "x", expires: inDays(-1) })],
  ["exception too far out", access({ op: "add_exception", id: "e1", rule: "ci-deploy-production", reason: "x", expires: inDays(200) })],
  ["exception for a legacy rule", access({ op: "add_exception", id: "e1", rule: "legacy-allow-all", reason: "x", expires: inDays(10) })],
  ["agent to production grant (forbidden flow)", access(grant({ src: ["tag:agent"], dst: ["tag:production"] }))],
  ["repeated ports", access(grant({ ports: [443, 443] }))],
];

const HOST_BATTERY: [string, Record<string, unknown>][] = [
  ["warn days", hosts("w1", { "key.warn_days": 21 })],
  ["both thresholds", hosts("w1", { "key.warn_days": 40, "key.critical_days": 10 })],
  ["warn below critical", hosts("w1", { "key.warn_days": 5 })],
  ["ssh mode needs the acknowledgement", hosts("w1", { "prefs.ssh.mode": "tailscale" })],
  ["ssh mode acknowledged", hosts("w1", { "prefs.ssh.mode": "tailscale" }, true)],
  ["accept dns off acknowledged", hosts("s1", { "prefs.accept_dns": false }, true)],
  ["shields up acknowledged", hosts("s1", { "prefs.shields_up": true }, true)],
  ["rename acknowledged", hosts("w1", { name: "w1-agent" }, true)],
  ["bad name", hosts("w1", { name: "Bad Name" }, true)],
  ["tags from the catalog", hosts("s1", { tags: ["tag:production"] })],
  ["tag outside the catalog", hosts("s1", { tags: ["tag:made-up"] })],
  ["candidate tag", hosts("s1", { tags: ["tag:candidate"] })],
  ["tags without the role", hosts("w1", { tags: ["tag:ci"] })],
  ["unchanged value", hosts("w1", { "key.warn_days": 30 })],
  ["empty set", hosts("w1", {})],
  ["unknown host", hosts("phone", { "key.warn_days": 21 })],
];

maybe("the panel's preview equals what the job writes", () => {
  const base = realProjection();
  for (const [label, raw] of ACCESS_BATTERY) {
    test(`access: ${label}`, () => {
      const job = runJob(raw);
      const parsed = parseEdit(raw);
      const panel = parsed.ok && parsed.value.kind === "access" ? validateAccessEdit(base, parsed.value, { today: realToday }) : { ok: false as const };
      if (!job.ok) {
        expect(panel.ok, `the panel accepted what the job refused: ${job.message}`).toBe(false);
        return;
      }
      expect(panel.ok, `the job accepted it but the panel refused: ${JSON.stringify(panel)}`).toBe(true);
      const after = applyAccessEdit(base, (parsed as unknown as { value: never }).value).access;
      const theirs = job.access as typeof after;
      expect(after.grants).toEqual(theirs.grants ?? []);
      expect(after.ssh_rules).toEqual(theirs.ssh_rules ?? []);
      expect(after.exceptions).toEqual(theirs.exceptions ?? []);
      for (const k of ["accept", "deny", "ssh_accept", "ssh_deny"] as const) expect(after.tests?.[k] ?? [], `tests.${k}`).toEqual(theirs.tests?.[k] ?? []);
    });
  }

  test("the job's gate result matches the panel's findings for every access request the job accepts", async () => {
    const { evaluate } = await import("../src/tailnet/evaluate");
    for (const [label, raw] of ACCESS_BATTERY) {
      const job = runJob(raw);
      if (!job.ok) continue;
      const parsed = parseEdit(raw);
      if (!parsed.ok || parsed.value.kind !== "access") continue;
      const mine = evaluate(applyAccessEdit(base, parsed.value).access, [1, 2], realToday).findings;
      const theirs = evaluate(job.access as never, [1, 2], realToday).findings;
      expect(mine.map((f) => f.code), label).toEqual(theirs.map((f) => f.code));
    }
  });

  test("the job and the panel route every host key the same way, and the job refuses the other path", () => {
    for (const [label, raw] of HOST_BATTERY) {
      const parsed = parseEdit(raw);
      if (!parsed.ok || parsed.value.kind !== "hosts" || Object.keys(parsed.value.set).length === 0) continue;
      const mine = routeOf(parsed.value) === "proposal" ? "hosts_proposal" : "hosts";
      const other = mine === "hosts" ? "hosts_proposal" : "hosts";
      const wrong = runJob(raw, other);
      expect(wrong.ok, `${label}: the job accepted the ${other} path`).toBe(false);
      expect(wrong.message, label).toMatch(/refused: .*(hosts_proposal|kind hosts)/);
    }
  });

  for (const [label, raw] of HOST_BATTERY) {
    test(`hosts: ${label}`, () => {
      const job = runJob(raw);
      const parsed = parseEdit(raw);
      const v = parsed.ok && parsed.value.kind === "hosts" ? validateHostEdit(base, parsed.value) : { ok: false as const };
      if (!job.ok) {
        expect(v.ok, `the panel accepted what the job refused: ${job.message}`).toBe(false);
        return;
      }
      const changed = JSON.stringify(job.hosts) !== JSON.stringify(base.hosts);
      expect(v.ok, `${label}: the job ${changed ? "changed the file" : "changed nothing"}`).toBe(changed);
      if (v.ok) expect(applyHostEdit(base, (parsed as unknown as { value: never }).value).hosts.hosts).toEqual((job.hosts as typeof base.hosts).hosts);
    });
  }
});
