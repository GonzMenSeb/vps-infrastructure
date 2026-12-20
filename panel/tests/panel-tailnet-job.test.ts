import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(ROOT, "infra/jenkins/panel-tailnet.sh");
const HELPER = join(ROOT, "infra/jenkins/panel_tailnet_edit.py");
const JENKINSFILE = readFileSync(join(ROOT, "infra/jenkins/panel-tailnet.Jenkinsfile"), "utf8");
const REAL_HOSTS = readFileSync(join(ROOT, "infra/tailnet/hosts.yml"), "utf8");
const REAL_ACCESS = readFileSync(join(ROOT, "infra/tailnet/access.yml"), "utf8");
const have = (bin: string) => Bun.which(bin) !== null;

// The job picks the interpreter of ansible-playbook, then python3, and needs PyYAML in it.
function interpreterReady(): boolean {
  const candidates: string[][] = [];
  const ansible = Bun.which("ansible-playbook");
  if (ansible) {
    try {
      const first = readFileSync(ansible, "utf8").split("\n")[0] ?? "";
      if (first.startsWith("#!")) candidates.push(first.slice(2).trim().split(/\s+/));
    } catch {}
  }
  candidates.push(["python3"]);
  return candidates.some((c) => c[0] !== "" && Bun.spawnSync([...c, "-c", "import yaml"]).exitCode === 0);
}
const ready = existsSync(SCRIPT) && existsSync(HELPER) && have("git") && have("bash") && interpreterReady();

setDefaultTimeout(60_000);

interface Rig {
  dir: string;
  origin: string;
  work: string;
  base: string;
  out: string;
  tmp: string;
}

let root: string;
let counter = 0;

function sh(cwd: string, cmd: string[], env: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  if (!("EDIT" in env)) delete merged.EDIT;
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const r = Bun.spawnSync(cmd, { cwd, env: merged as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const git = (cwd: string, ...args: string[]) => {
  const r = sh(cwd, ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
};

const STUB_GATE = "#!/usr/bin/env bash\necho 'stub gate: ok'\n";

function rig(): Rig {
  const dir = join(root, `case-${counter++}`);
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  for (const d of ["infra/tailnet", "infra/jenkins", "tests"]) mkdirSync(join(seed, d), { recursive: true });
  writeFileSync(join(seed, "infra/tailnet/hosts.yml"), REAL_HOSTS);
  writeFileSync(join(seed, "infra/tailnet/access.yml"), REAL_ACCESS);
  copyFileSync(join(ROOT, "inventory.yml"), join(seed, "inventory.yml"));
  copyFileSync(join(ROOT, "tests/tailnet-desired-check.py"), join(seed, "tests/tailnet-desired-check.py"));
  copyFileSync(SCRIPT, join(seed, "infra/jenkins/panel-tailnet.sh"));
  copyFileSync(HELPER, join(seed, "infra/jenkins/panel_tailnet_edit.py"));
  writeFileSync(join(seed, "tests/tailnet-policy-offline.sh"), STUB_GATE);
  git(dir, "init", "--quiet", "--initial-branch=main", seed);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "seed");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "--quiet", "origin", "main");
  git(dir, "clone", "--quiet", origin, work);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  return { dir, origin, work, base: git(work, "rev-parse", "HEAD"), out: join(dir, "result.txt"), tmp };
}

function run(r: Rig, payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}) {
  const edit = JSON.stringify({ base: r.base, ...payload });
  return sh(r.dir, ["bash", SCRIPT], { EDIT: edit, WORK_DIR: r.work, OUTPUT_FILE: r.out, GATE_CMD: "true", TMPDIR: r.tmp, PUSH_RETRY_SLEEP: "0", ...extra });
}

const ROUTED = ["name", "tags", "prefs.ssh.mode", "prefs.shields_up"];
const hostsReq = (host: string, set: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ schema: 1, id: "a1b2c3d4e5", kind: ROUTED.some((k) => k in set) ? "hosts_proposal" : "hosts", actor: "operator-a", host, set, lockout_ack: false, ...over });
const accessReq = (ops: unknown[], over: Record<string, unknown> = {}) => ({ schema: 1, id: "b1b2c3d4e5", kind: "access", actor: "operator-a", reason: "agents need the new route", ops, ...over });
const GRANT = { op: "add_grant", id: "admins-ssh-agent", description: "administrators reach the agent host", src: ["group:admins"], dst: ["tag:agent"], proto: "tcp", ports: [22] };

const ok = (res: ReturnType<typeof run>) => expect({ code: res.code, err: res.err }).toEqual({ code: 0, err: "" });
const originHead = (r: Rig) => git(r.dir, "--git-dir", r.origin, "rev-parse", "main");
const originRef = (r: Rig, ref: string) => Bun.spawnSync(["git", "--git-dir", r.origin, "rev-parse", "--verify", "--quiet", ref]).stdout.toString().trim();
const originFile = (r: Rig, rev: string, path: string) => Bun.spawnSync(["git", "--git-dir", r.origin, "show", `${rev}:${path}`]).stdout.toString();
const result = (r: Rig) => (existsSync(r.out) ? readFileSync(r.out, "utf8") : null);
const originBranches = (r: Rig) => git(r.dir, "--git-dir", r.origin, "for-each-ref", "--format=%(refname)").split("\n").sort();

function pushOther(r: Rig, file: string, text: string) {
  const other = join(r.dir, `other-${counter++}`);
  git(r.dir, "clone", "--quiet", r.origin, other);
  writeFileSync(join(other, file), text);
  git(other, "add", "-A");
  git(other, "commit", "--quiet", "-m", "someone else");
  git(other, "push", "--quiet", "origin", "main");
  return git(other, "rev-parse", "HEAD");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "panel-tailnet-test-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const suite = ready ? describe : describe.skip;

suite("panel-tailnet job script", () => {
  let r: Rig;
  beforeEach(() => {
    r = rig();
  });

  describe("kind hosts", () => {
    test("commits one changed line of hosts.yml to main and prints the commit", () => {
      const res = run(r, hostsReq("w1", { "key.warn_days": 45, "prefs.accept_dns": false }, { lockout_ack: true }));
      ok(res);
      const head = originHead(r);
      expect(head).not.toBe(r.base);
      expect(result(r)).toBe(`commit ${head}\n`);
      expect(res.out.trim().split("\n").pop()).toBe(`commit ${head}`);
      const now = originFile(r, "main", "infra/tailnet/hosts.yml");
      const w1 = REAL_HOSTS.indexOf("  w1:");
      const tail = REAL_HOSTS.slice(w1).replace("      accept_dns: true\n", "      accept_dns: false\n").replace("      warn_days: 30\n", "      warn_days: 45\n");
      expect(now).toBe(REAL_HOSTS.slice(0, w1) + tail);
      expect(git(r.dir, "--git-dir", r.origin, "diff", "--name-only", r.base, head)).toBe("infra/tailnet/hosts.yml");
      expect(git(r.dir, "--git-dir", r.origin, "rev-parse", "main~1")).toBe(r.base);
      expect(originFile(r, "main", "infra/tailnet/access.yml")).toBe(REAL_ACCESS);
    });

    test("the commit names the host, the key names and the id, and records the actor but no value", () => {
      ok(run(r, hostsReq("w1", { "key.warn_days": 45, "key.critical_days": 7 }, { actor: "operator-zq7" })));
      const message = git(r.dir, "--git-dir", r.origin, "log", "-1", "--format=%B", "main");
      expect(message.split("\n")[0]).toBe("panel: tailnet w1 key.warn_days (a1b2c3d4e5)");
      expect(message).toContain("requested-by: operator-zq7");
      expect(message).not.toContain("45");
      expect(git(r.dir, "--git-dir", r.origin, "log", "-1", "--format=%an <%ae>", "main")).toBe("panel-tailnet <panel-tailnet@example.org>");
    });

    test("a request that changes nothing ends as unchanged without a commit", () => {
      const res = run(r, hostsReq("w1", { "prefs.ssh.mode": "openssh", "key.warn_days": 30 }));
      ok(res);
      expect(result(r)).toBe("unchanged\n");
      expect(originHead(r)).toBe(r.base);
    });

    test("lockout-prone keys need lockout_ack and a real change is what counts", () => {
      const refused = run(r, hostsReq("w1", { "prefs.accept_dns": false }));
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("lockout_ack must be true");
      expect(originHead(r)).toBe(r.base);
      expect(result(r)).toBeNull();
      ok(run(r, hostsReq("w1", { "prefs.accept_dns": false }, { lockout_ack: true })));
      expect(originFile(r, "main", "infra/tailnet/hosts.yml")).toContain("      accept_dns: false\n");
    });

    test("keys that are never editable and hosts that are not managed are refused by name", () => {
      for (const [set, host, text] of [
        [{ role: "agent" }, "w1", '"role" cannot be edited'],
        [{ apply: "adopt" }, "w1", '"apply" cannot be edited'],
        [{ "key.expiry": "disabled" }, "w1", '"key.expiry" cannot be edited'],
        [{ "prefs.exit_node": "x" }, "w1", '"prefs.exit_node" cannot be edited'],
        [{ checks: [] }, "w1", '"checks" cannot be edited'],
        [{ "key.warn_days": 40 }, "laptop", "not a managed host"],
      ] as const) {
        const res = run(r, hostsReq(host, set, { lockout_ack: true }));
        expect(res.code).toBe(1);
        expect(res.err).toContain(text);
        expect(originHead(r)).toBe(r.base);
        expect(git(r.work, "status", "--porcelain")).toBe("");
      }
    });

    test("a routed key on the direct path is refused, whatever the request says, and nothing is pushed", () => {
      for (const [key, value] of [["name", "w1b"], ["tags", ["tag:agent"]], ["prefs.ssh.mode", "tailscale"], ["prefs.shields_up", true]] as const) {
        const res = run(r, hostsReq("w1", { [key]: value }, { kind: "hosts", lockout_ack: true, id: "d3d3d3d4e5" }));
        expect(res.code).toBe(1);
        expect(res.err).toMatch(/^refused: /);
        expect(res.err).toContain(key);
        expect(res.err).toContain("hosts_proposal");
        expect(originHead(r)).toBe(r.base);
        expect(originRef(r, "refs/heads/panel/tailnet-d3d3d3d4e5")).toBe("");
        expect(result(r)).toBeNull();
      }
      const mixed = run(r, hostsReq("w1", { "key.warn_days": 45, name: "w1b" }, { kind: "hosts", lockout_ack: true }));
      expect(mixed.code).toBe(1);
      expect(originHead(r)).toBe(r.base);
    });

    test("the desired-state checker has the last word: its rejection stops the push", () => {
      writeFileSync(join(r.work, "inventory.yml"), "all:\n  hosts:\n    s1: {}\n");
      git(r.work, "commit", "--quiet", "-am", "inventory without w1");
      git(r.work, "push", "--quiet", "origin", "main");
      r.base = git(r.work, "rev-parse", "HEAD");
      const res = run(r, hostsReq("w1", { "key.warn_days": 45 }));
      expect(res.code).toBe(1);
      expect(res.err).toContain("validation failed");
      expect(res.err).toContain("not an inventory host");
      expect(originHead(r)).toBe(r.base);
      expect(result(r)).toBeNull();
    });

    test("never runs the policy gate", () => {
      const marker = join(r.dir, "gate-ran");
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 }), { GATE_CMD: `touch ${marker}` }));
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe("kind hosts_proposal", () => {
    const PROPOSAL = { id: "d2d2d3d4e5" };

    test("pushes only the proposal branch, from main, runs the offline checks and leaves main untouched", () => {
      const marker = join(r.dir, "gate-ran");
      const res = run(r, hostsReq("w1", { "prefs.ssh.mode": "tailscale", "key.warn_days": 45 }, { ...PROPOSAL, lockout_ack: true }), { GATE_CMD: `touch ${marker}` });
      ok(res);
      expect(existsSync(marker)).toBe(true);
      const branch = originRef(r, "refs/heads/panel/tailnet-d2d2d3d4e5");
      expect(branch).toMatch(/^[0-9a-f]{40}$/);
      expect(result(r)).toBe(`branch panel/tailnet-d2d2d3d4e5 ${branch}\n`);
      expect(originHead(r)).toBe(r.base);
      expect(originFile(r, "main", "infra/tailnet/hosts.yml")).toBe(REAL_HOSTS);
      expect(git(r.dir, "--git-dir", r.origin, "rev-parse", `${branch}^`)).toBe(r.base);
      expect(git(r.dir, "--git-dir", r.origin, "diff", "--name-only", r.base, branch)).toBe("infra/tailnet/hosts.yml");
      expect(originFile(r, branch, "infra/tailnet/hosts.yml")).toContain("        mode: tailscale\n");
      const message = git(r.dir, "--git-dir", r.origin, "log", "-1", "--format=%B", branch);
      expect(message.split("\n")[0]).toBe("panel: tailnet proposal d2d2d3d4e5 (w1 prefs.ssh.mode,key.warn_days)");
      expect(message).toContain("requested-by: operator-a");
      expect(message).not.toContain("45");
      expect(originBranches(r)).toEqual(["refs/heads/main", "refs/heads/panel/tailnet-d2d2d3d4e5"]);
    });

    test("a failing check pushes nothing and says so", () => {
      const res = run(r, hostsReq("w1", { name: "w1b" }, { ...PROPOSAL, lockout_ack: true }), { GATE_CMD: "echo stage 2 failed; exit 1" });
      expect(res.code).toBe(1);
      expect(res.err).toMatch(/^gate failed/);
      expect(res.err).toContain("stage 2 failed");
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
      expect(result(r)).toBeNull();
    });

    test("it must carry a routed key; direct keys alone belong on the direct path", () => {
      for (const set of [{ "key.warn_days": 45 }, { "prefs.accept_dns": false }]) {
        const res = run(r, hostsReq("w1", set, { ...PROPOSAL, kind: "hosts_proposal", lockout_ack: true }));
        expect(res.code).toBe(1);
        expect(res.err).toMatch(/^refused: /);
        expect(originBranches(r)).toEqual(["refs/heads/main"]);
      }
    });

    test("lockout-prone routed keys need lockout_ack", () => {
      const res = run(r, hostsReq("w1", { "prefs.shields_up": true }, PROPOSAL));
      expect(res.code).toBe(1);
      expect(res.err).toContain("lockout_ack must be true");
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
    });

    test("tags outside the catalog or the replacement workflow are refused", () => {
      for (const tags of [["tag:nope"], ["tag:candidate"], ["tag:retired"], ["tag:production"]]) {
        const res = run(r, hostsReq("w1", { tags }, PROPOSAL));
        expect(res.code).toBe(1);
        expect(res.err).toMatch(/^refused: /);
      }
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
    });

    test("an existing proposal branch is never overwritten and a proposal is never pushed to main", () => {
      ok(run(r, hostsReq("w1", { name: "w1b" }, { ...PROPOSAL, lockout_ack: true })));
      const again = run(r, hostsReq("w1", { name: "w1c" }, { ...PROPOSAL, lockout_ack: true }));
      expect(again.code).toBe(1);
      expect(again.err).toContain("already exists");
      const onMain = run(r, hostsReq("w1", { name: "w1d" }, { id: "d6d6d3d4e5", lockout_ack: true }), { BRANCH: "panel/tailnet-d6d6d3d4e5" });
      expect(onMain.code).toBe(1);
      expect(onMain.err).toMatch(/^refused: a proposal is never pushed/);
      expect(originHead(r)).toBe(r.base);
    });

    test("stale bases are refused like any other request", () => {
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 })));
      const res = sh(r.dir, ["bash", SCRIPT], { EDIT: JSON.stringify({ base: r.base, ...hostsReq("w1", { name: "w1b" }, { ...PROPOSAL, lockout_ack: true }) }), WORK_DIR: r.work, OUTPUT_FILE: r.out, GATE_CMD: "true", TMPDIR: r.tmp, PUSH_RETRY_SLEEP: "0" });
      expect(res.code).toBe(1);
      expect(res.err).toMatch(/^stale: /);
    });
  });

  describe("kind access", () => {
    test("pushes only the proposal branch, from main, and leaves main untouched", () => {
      const marker = join(r.dir, "gate-saw");
      const gate = `grep -q admins-ssh-agent infra/tailnet/access.yml && pwd > ${marker}`;
      const res = run(r, accessReq([GRANT]), { GATE_CMD: gate });
      ok(res);
      const branch = originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5");
      expect(branch).toMatch(/^[0-9a-f]{40}$/);
      expect(result(r)).toBe(`branch panel/tailnet-b1b2c3d4e5 ${branch}\n`);
      expect(readFileSync(marker, "utf8").trim()).toBe(r.work);
      expect(originHead(r)).toBe(r.base);
      expect(originBranches(r)).toEqual(["refs/heads/main", "refs/heads/panel/tailnet-b1b2c3d4e5"]);
      expect(originFile(r, "main", "infra/tailnet/access.yml")).toBe(REAL_ACCESS);
      const proposed = originFile(r, branch, "infra/tailnet/access.yml");
      expect(proposed).toContain("  - id: admins-ssh-agent\n");
      expect(proposed).toContain('    - {src: "group:admins", dst: "tag:agent", proto: tcp, port: 22}\n');
      expect(git(r.dir, "--git-dir", r.origin, "rev-parse", `${branch}~1`)).toBe(r.base);
      expect(git(r.dir, "--git-dir", r.origin, "diff", "--name-only", r.base, branch)).toBe("infra/tailnet/access.yml");
      const message = git(r.dir, "--git-dir", r.origin, "log", "-1", "--format=%B", branch);
      expect(message.split("\n")[0]).toBe("panel: tailnet proposal b1b2c3d4e5 (add_grant)");
      expect(message).toContain("requested-by: operator-a");
      expect(message).toContain("reason: agents need the new route");
      expect(git(r.work, "branch", "--show-current")).toBe("panel/tailnet-b1b2c3d4e5");
    });

    test("a failing gate pushes nothing and shows the last 20 lines of its output", () => {
      const gate = "for i in $(seq 1 30); do echo gate-line-$i; done; exit 3";
      const res = run(r, accessReq([GRANT]), { GATE_CMD: gate });
      expect(res.code).toBe(1);
      expect(res.err.startsWith("gate failed")).toBe(true);
      expect(res.err).toContain("gate-line-30");
      expect(res.err).toContain("gate-line-11");
      expect(res.err).not.toContain("gate-line-10\n");
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
      expect(originHead(r)).toBe(r.base);
      expect(result(r)).toBeNull();
    });

    test("runs the gate command from the checkout, and by default the single offline gate script", () => {
      const res = run(r, accessReq([GRANT]), { GATE_CMD: undefined });
      ok(res);
      expect(originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5")).toMatch(/^[0-9a-f]{40}$/);
      expect(readFileSync(SCRIPT, "utf8")).toContain("GATE_CMD:-bash tests/tailnet-policy-offline.sh");
    });

    test("an invalid proposal never reaches the gate", () => {
      const marker = join(r.dir, "gate-ran");
      const res = run(r, accessReq([{ op: "add_ssh_rule", id: "x-root", src: ["tag:ci"], dst: ["tag:production"], users: ["root"], action: "accept" }]), { GATE_CMD: `touch ${marker}` });
      expect(res.code).toBe(1);
      expect(res.err).toContain("never be a login user");
      expect(existsSync(marker)).toBe(false);
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
    });

    test("refuses a branch name that already exists on the remote", () => {
      ok(run(r, accessReq([GRANT])));
      const before = originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5");
      const res = run(r, accessReq([GRANT]));
      expect(res.code).toBe(1);
      expect(res.err).toContain("already exists");
      expect(originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5")).toBe(before);
      expect(originHead(r)).toBe(r.base);
    });

    test("never pushes main: a branch setting that would make main the target is refused before any fetch", () => {
      git(r.work, "push", "--quiet", "origin", "main:refs/heads/panel/tailnet-b1b2c3d4e5");
      const before = originBranches(r);
      const res = run(r, accessReq([GRANT]), { BRANCH: "panel/tailnet-b1b2c3d4e5" });
      expect(res.code).toBe(1);
      expect(res.err).toContain("never pushed to panel/tailnet-b1b2c3d4e5");
      expect(originBranches(r)).toEqual(before);
      expect(originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5")).toBe(r.base);
      expect(originHead(r)).toBe(r.base);
    });

    test("never pushes main: with every setting at its default only the proposal ref is created", () => {
      const refs = (x: Rig) => git(x.dir, "--git-dir", x.origin, "for-each-ref", "--format=%(refname) %(objectname)");
      const before = refs(r);
      ok(run(r, accessReq([GRANT])));
      const after = refs(r);
      expect(after.split("\n").filter((l) => !before.includes(l))).toEqual([`refs/heads/panel/tailnet-b1b2c3d4e5 ${originRef(r, "refs/heads/panel/tailnet-b1b2c3d4e5")}`]);
    });

    test("the rules of the contract are enforced before the gate (a legacy tag, a wildcard, an exception that is too long)", () => {
      const soon = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
      const cases: [unknown, string][] = [
        [{ ...GRANT, id: "g-legacy", src: ["tag:server"] }, "legacy tag"],
        [{ ...GRANT, id: "g-wild", dst: ["*"] }, "wildcard"],
        [{ op: "add_exception", id: "e-long", rule: "ci-deploy-production", reason: "r", expires: soon(120) }, "at most 90 days"],
        [{ op: "revoke", rule: "legacy-allow-all" }, "legacy rule"],
      ];
      for (const [op, text] of cases) {
        const res = run(r, accessReq([op]));
        expect(res.code).toBe(1);
        expect(res.err).toContain(text);
      }
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
    });
  });

  describe("the reviewed revision", () => {
    test("main moving on other files is fine, and the proposal is built on the newest main", () => {
      const theirs = pushOther(r, "README", "hello\n");
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 })));
      expect(git(r.dir, "--git-dir", r.origin, "rev-parse", "main~1")).toBe(theirs);
      expect(originFile(r, "main", "README")).toBe("hello\n");
    });

    test("a change to access.yml or hosts.yml on main since the base makes the request stale", () => {
      pushOther(r, "infra/tailnet/access.yml", `${REAL_ACCESS}# a reviewed change\n`);
      const hostsRes = run(r, hostsReq("w1", { "key.warn_days": 45 }));
      expect(hostsRes.code).toBe(1);
      expect(hostsRes.err).toContain("stale");
      const accessRes = run(r, accessReq([GRANT]));
      expect(accessRes.code).toBe(1);
      expect(accessRes.err).toContain("stale");
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
      expect(result(r)).toBeNull();

      const r2 = rig();
      pushOther(r2, "infra/tailnet/hosts.yml", `${REAL_HOSTS}# a reviewed change\n`);
      const again = run(r2, accessReq([GRANT]));
      expect(again.code).toBe(1);
      expect(again.err).toContain("stale");
    });

    test("a base that is not part of main, or not a commit at all, is stale", () => {
      git(r.work, "checkout", "--quiet", "-b", "side");
      writeFileSync(join(r.work, "side.txt"), "x\n");
      git(r.work, "add", "-A");
      git(r.work, "commit", "--quiet", "-m", "side");
      const side = git(r.work, "rev-parse", "HEAD");
      git(r.work, "checkout", "--quiet", "main");
      for (const base of [side, side.slice(0, 7), "0123456789abcdef0123456789abcdef01234567", "deadbee"]) {
        const res = run(r, hostsReq("w1", { "key.warn_days": 45 }, { base }));
        expect(res.code).toBe(1);
        expect(res.err).toContain("stale");
      }
      expect(originHead(r)).toBe(r.base);
    });

    test("an abbreviated base (7 hex characters) of main's tip is accepted", () => {
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 }, { base: r.base.slice(0, 7) })));
    });
  });

  describe("the request", () => {
    test("is never printed: not in the output, the result file or the logs of a success or a refusal", () => {
      const payload = accessReq([{ ...GRANT, description: "desc-zq7 for the route" }], { actor: "actor-zq7", reason: "reason-zq7 because" });
      const res = run(r, payload);
      ok(res);
      const everything = [res.out, res.err, result(r) ?? ""].join("\n");
      expect(everything).not.toContain("zq7");
      expect(everything).not.toContain("admins-ssh-agent");
      expect(everything).not.toContain(JSON.stringify(payload));
      const bad = run(r, hostsReq("w1", { role: "zq7-role" }, { actor: "actor-zq7", id: "f1f2f3f4f5" }));
      expect(bad.code).toBe(1);
      expect([bad.out, bad.err].join("\n")).not.toContain("zq7");
      const gate = run(r, accessReq([{ ...GRANT, id: "other-route", description: "desc-zq7" }], { actor: "actor-zq7", reason: "reason-zq7", id: "c1c2c3d4e5" }), { GATE_CMD: "echo gate-output; exit 1" });
      expect(gate.code).toBe(1);
      expect([gate.out, gate.err].join("\n")).not.toContain("zq7");
    });

    test("is rejected when it is malformed, oversize, has duplicate keys or unknown keys", () => {
      const good = JSON.stringify({ base: r.base, ...hostsReq("w1", { "key.warn_days": 45 }) });
      const cases: [string, string][] = [
        ["not json", "not valid JSON"],
        ["[1]", "must be a JSON object"],
        [good.replace('"schema":1', '"schema":1,"schema":1'), "duplicate key"],
        [good.replace('"host":"w1"', '"host":"w1","extra":1'), "unknown key"],
        [good.replace('"schema":1', '"schema":2'), "schema must be 1"],
        [JSON.stringify({ base: r.base, ...hostsReq("w1", { "key.warn_days": 45 }, { actor: "x".repeat(70_000) }) }), "larger than 8192"],
        [good.replace(r.base, "main"), "base must be"],
      ];
      for (const [edit, text] of cases) {
        const res = sh(r.dir, ["bash", SCRIPT], { EDIT: edit, WORK_DIR: r.work, OUTPUT_FILE: r.out, GATE_CMD: "true", TMPDIR: r.tmp });
        expect(res.code).toBe(1);
        expect(res.err).toContain(text);
        expect(res.err).not.toContain(edit.slice(0, 200));
      }
      expect(originHead(r)).toBe(r.base);
      const empty = sh(r.dir, ["bash", SCRIPT], { EDIT: "", WORK_DIR: r.work, TMPDIR: r.tmp });
      expect(empty.code).toBe(1);
    });

    test("is required: without EDIT the job stops", () => {
      const res = sh(r.dir, ["bash", SCRIPT], { WORK_DIR: r.work, TMPDIR: r.tmp });
      expect(res.code).not.toBe(0);
      expect(originHead(r)).toBe(r.base);
    });
  });

  describe("pushing", () => {
    test("retries a rejected push against the newest main, never forces, and gives up after the limit", () => {
      const hook = join(r.origin, "hooks", "pre-receive");
      const counter = join(r.dir, "pushes");
      writeFileSync(hook, `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0)\necho $((n+1)) > "${counter}"\n[ "$n" -ge 1 ] || { echo rejected >&2; exit 1; }\n`);
      chmodSync(hook, 0o755);
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 })));
      expect(readFileSync(counter, "utf8").trim()).toBe("2");

      writeFileSync(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n");
      const before = originHead(r);
      rmSync(r.out);
      const res = run(r, hostsReq("w1", { "key.warn_days": 50 }, { base: before, id: "a2b2c3d4e5" }), { PUSH_ATTEMPTS: "2" });
      expect(res.code).toBe(1);
      expect(res.err).toContain("rejected 2 times");
      expect(originHead(r)).toBe(before);
      expect(result(r)).toBeNull();
    });

    test("a commit that lands on main between the fetch and the push is kept as the parent, and the edit is applied again on top of it", () => {
      const hook = join(r.origin, "hooks", "pre-receive");
      const mark = join(r.dir, "raced");
      writeFileSync(
        hook,
        `#!/bin/sh\n[ -e "${mark}" ] && exit 0\ntouch "${mark}"\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\ntree=$(git rev-parse main^{tree})\nc=$(echo race | git -c user.name=x -c user.email=x@example.org commit-tree "$tree" -p main)\ngit update-ref refs/heads/main "$c"\necho rejected >&2\nexit 1\n`,
      );
      chmodSync(hook, 0o755);
      ok(run(r, hostsReq("w1", { "key.warn_days": 45 })));
      expect(existsSync(mark)).toBe(true);
      expect(git(r.dir, "--git-dir", r.origin, "log", "--format=%s", "main").split("\n").slice(0, 3)).toEqual(["panel: tailnet w1 key.warn_days (a1b2c3d4e5)", "race", "seed"]);
      expect(originFile(r, "main", "infra/tailnet/hosts.yml")).toContain("      warn_days: 45\n");
    });

    test("a rejected access push is retried only to the proposal branch and never lands on main", () => {
      const hook = join(r.origin, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      const res = run(r, accessReq([GRANT]), { PUSH_ATTEMPTS: "2" });
      expect(res.code).toBe(1);
      expect(res.err).toContain("rejected 2 times");
      expect(res.err).toContain("panel/tailnet-b1b2c3d4e5 moved or is protected");
      expect(originBranches(r)).toEqual(["refs/heads/main"]);
      expect(originHead(r)).toBe(r.base);
    });
  });

  describe("the interpreter", () => {
    test("fails closed with a clear message when no interpreter has PyYAML, before anything is edited", () => {
      const bin = join(r.dir, "fakebin");
      mkdirSync(bin);
      writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 1\n");
      writeFileSync(join(bin, "ansible-playbook"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, "python3"), 0o755);
      chmodSync(join(bin, "ansible-playbook"), 0o755);
      const res = run(r, hostsReq("w1", { "key.warn_days": 45 }), { PATH: `${bin}:${dirOf("git")}:${dirOf("bash")}:/usr/bin:/bin` });
      expect(res.code).toBe(1);
      expect(res.err).toContain("no interpreter with PyYAML found");
      expect(originHead(r)).toBe(r.base);
      expect(git(r.work, "status", "--porcelain")).toBe("");
    });
  });

  test("leaves no scratch directory behind, on success or on refusal", () => {
    ok(run(r, hostsReq("w1", { "key.warn_days": 45 })));
    run(r, hostsReq("w1", { role: "x" }, { id: "a9b9c3d4e5" }));
    run(r, accessReq([GRANT], { id: "d9d9c3d4e5" }), { GATE_CMD: "exit 1" });
    expect(readdirSync(r.tmp)).toEqual([]);
  });
});

function dirOf(bin: string): string {
  const path = Bun.which(bin) ?? "/usr/bin";
  return path.slice(0, path.lastIndexOf("/")) || "/usr/bin";
}

suite("panel-tailnet.Jenkinsfile under /bin/sh", () => {
  const stage = /sh '''([\s\S]*?)'''/.exec(JENKINSFILE)?.[1] ?? "";
  const cleanup = /post\s*\{\s*always\s*\{\s*sh '([^']*)'/.exec(JENKINSFILE)?.[1] ?? "";
  let r: Rig;
  beforeEach(() => {
    r = rig();
  });

  const stageEnv = (x: Rig, edit: unknown, extra: Record<string, string> = {}) => {
    const ws = join(x.dir, "ws");
    mkdirSync(ws, { recursive: true });
    return { ws, env: { ...process.env, WORKSPACE: ws, PANEL_TAILNET_REPO: x.origin, EDIT: JSON.stringify({ base: x.base, ...(edit as object) }), PUSH_RETRY_SLEEP: "0", TMPDIR: x.tmp, ...extra } as Record<string, string> };
  };

  test("the stage script and the cleanup command can be extracted from the Jenkinsfile", () => {
    expect(stage).toContain("panel-tailnet.sh");
    expect(cleanup).toContain("$WORKSPACE/repo");
  });

  test.skipIf(!have("dash"))("the stage clones main, runs the copied script and pushes the edit, with the default gate script for an access request", () => {
    const hosts = stageEnv(r, hostsReq("w1", { "key.warn_days": 45 }));
    const res = Bun.spawnSync(["dash", "-c", stage], { cwd: r.dir, env: hosts.env, stdout: "pipe", stderr: "pipe" });
    expect({ code: res.exitCode, err: res.stderr.toString() }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(hosts.ws, "result.txt"), "utf8")).toBe(`commit ${originHead(r)}\n`);
    expect(existsSync(join(hosts.ws, "repo"))).toBe(false);

    const access = stageEnv(r, accessReq([GRANT], { base: originHead(r) }));
    const second = Bun.spawnSync(["dash", "-c", stage], { cwd: r.dir, env: access.env, stdout: "pipe", stderr: "pipe" });
    expect({ code: second.exitCode, err: second.stderr.toString() }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(access.ws, "result.txt"), "utf8")).toMatch(/^branch panel\/tailnet-b1b2c3d4e5 [0-9a-f]{40}\n$/);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  test.skipIf(!have("dash"))("a refused request fails the stage and leaves no result and no scratch", () => {
    const { ws, env } = stageEnv(r, hostsReq("w1", { role: "x" }));
    const res = Bun.spawnSync(["dash", "-c", stage], { cwd: r.dir, env, stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain('"role" cannot be edited');
    expect(existsSync(join(ws, "result.txt"))).toBe(false);
    expect(existsSync(join(ws, "repo"))).toBe(false);
    expect(readdirSync(r.tmp)).toEqual([]);
    expect(originHead(r)).toBe(r.base);
  });

  test("the script and the helper are copied out of the checkout before they run, so an edit cannot change the code that edits it", () => {
    const copy = stage.indexOf('cp "$WORKSPACE/repo/infra/jenkins/panel-tailnet.sh" "$WORKSPACE/repo/infra/jenkins/panel_tailnet_edit.py" "$scratch/"');
    const exec = stage.indexOf('bash "$scratch/panel-tailnet.sh"');
    expect(copy).toBeGreaterThan(stage.indexOf("git clone"));
    expect(exec).toBeGreaterThan(copy);
    expect(stage).not.toMatch(/bash "?\$WORKSPACE\/repo\/infra/);
  });

  test("the post-always step removes scratch directories the stage could not", () => {
    const ws = join(r.dir, "ws2");
    mkdirSync(join(ws, "repo"), { recursive: true });
    writeFileSync(join(ws, "result.txt"), "x");
    mkdirSync(join(r.tmp, "panel-tailnet.AbC123"));
    mkdirSync(join(r.tmp, "something-else"));
    const res = sh(ws, ["sh", "-c", cleanup], { WORKSPACE: ws, TMPDIR: r.tmp });
    expect(res.code).toBe(0);
    expect(readdirSync(r.tmp)).toEqual(["something-else"]);
    expect(existsSync(join(ws, "repo"))).toBe(false);
    expect(existsSync(join(ws, "result.txt"))).toBe(false);
  });

  test("binds the write key only, no vault password, and no Tailscale credential", () => {
    expect(JENKINSFILE).toContain("sshagent(credentials: ['github-write-ssh-key'])");
    expect(JENKINSFILE).toContain("PANEL_TAILNET_REPO");
    expect(JENKINSFILE).not.toMatch(/withCredentials|ansible-vault|vault/i);
    expect(JENKINSFILE).toContain("set +x");
  });
});
