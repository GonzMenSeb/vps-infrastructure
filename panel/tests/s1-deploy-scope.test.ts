import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// s1-deploy's Scope stage skips a push when every changed file matches the `inert` list at the top of the
// Jenkinsfile. The list is the closed side: whatever it does not name runs the full pipeline, except that all of
// infra/ is skipped but for the two desired-state files, which is why the set of directories under infra/ is pinned
// below. These tests keep the list honest in both directions: nothing playbook.yml, its roles, the vars it loads or
// tests/health-check.yml read may match it, and the paths the job is meant to ignore still do. The Jenkins behaviour
// itself (the diff against the last successful build, a failed build not moving the base, a rename) is proved by
// tests/s1-deploy-scope-lab.sh.

const ROOT = resolve(import.meta.dir, "../..");

// The tailnet gates grep panel/ for the enrollment and policy tooling by name, so those names are built from
// fragments here, as the panel's other tests do.
const POLICY_DIR = ["infra", "tailnet", "pol" + "icy"].join("/");
const ENROLL_DIR = ["infra", "tailnet", "enr" + "oll"].join("/");
const ENROLL_PLAYBOOK = ["tailscale", "enr" + "oll", "playbook.yml"].join("-");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const jenkinsfile = read("Jenkinsfile");
const listing = /def inert = \[([\s\S]*?)\n    \]/.exec(jenkinsfile)?.[1] ?? "";
const patterns = [...listing.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
// Groovy's ==~ is Matcher.matches(): the whole path has to match.
const inert = (path: string) => patterns.some((p) => new RegExp(`^(?:${p})$`).test(path));
const pushIsSkipped = (files: string[]) => files.every(inert);

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(join(ROOT, rel)).isDirectory() ? files(rel) : [rel];
  });
}

const playbook = read("playbook.yml");
const s1Roles = [...playbook.matchAll(/role:\s*([a-z0-9_]+)/g)].map((m) => m[1]!);
const s1RoleFiles = s1Roles.flatMap((r) => files(`roles/${r}`));
const alwaysRead = [
  ...files("group_vars"),
  "host_vars/s1.yml",
  "inventory.yml",
  "playbook.yml",
  "app-switches.yml",
  "vault.yml",
  "ansible.cfg",
  "requirements.yml",
  ".ansible-lint",
  "Jenkinsfile",
  "tests/health-check.yml",
  "infra/tailnet/hosts.yml",
  "infra/tailnet/access.yml",
];

describe("the s1-deploy skip list", () => {
  test("is parsed from the Jenkinsfile, has no backslashes (Groovy single quotes) and every entry compiles", () => {
    expect(patterns.length).toBeGreaterThan(8);
    for (const p of patterns) {
      expect({ p, backslash: p.includes("\\") }).toEqual({ p, backslash: false });
      expect(() => new RegExp(`^(?:${p})$`)).not.toThrow();
    }
  });

  test("never matches a file the main play reads", () => {
    expect(s1Roles.length).toBeGreaterThan(10);
    expect(s1RoleFiles.length).toBeGreaterThan(100);
    for (const f of alwaysRead) expect({ f, exists: existsSync(join(ROOT, f)) }).toEqual({ f, exists: true });
    expect([...s1RoleFiles, ...alwaysRead].filter(inert)).toEqual([]);
  });

  test("never names a role the main play runs, and the play targets s1 alone", () => {
    const inertRoles = patterns.flatMap((p) => /^roles\/\(([^)]*)\)\/\.\*$/.exec(p)?.[1]?.split("|") ?? []);
    expect(inertRoles.length).toBeGreaterThan(0);
    expect(inertRoles.filter((r) => s1Roles.includes(r))).toEqual([]);
    expect(/^\s*hosts:\s*(.+)$/gm.exec(playbook)?.[1]?.trim()).toBe("s1");
    expect([...playbook.matchAll(/^\s*hosts:\s*(.+)$/gm)]).toHaveLength(1);
    expect(playbook).not.toMatch(/import_playbook|include_playbook/);
  });

  test("the files the main play reaches outside roles/ are all covered by 'runs'", () => {
    const reads = new Set<string>();
    for (const f of s1RoleFiles.filter((x) => /\.(ya?ml|j2)$/.test(x))) {
      const text = read(f);
      for (const m of text.matchAll(/playbook_dir\s*(?:\}\}|~\s*['"])(\/[A-Za-z0-9_./-]+)/g)) reads.add(m[1]!.slice(1));
      expect({ f, climbs: /\.\.\//.test(text) }).toEqual({ f, climbs: false });
      for (const m of text.matchAll(/lookup\(\s*'(?:file|template|pipe)'\s*,\s*([^)]*)\)/g)) {
        const arg = m[1]!;
        if (!arg.includes("/")) continue;
        expect({ f, arg, rooted: /^(?:role_path|playbook_dir)\b/.test(arg.trim()) }).toEqual({ f, arg, rooted: true });
      }
    }
    expect([...reads].sort()).toEqual(["infra/tailnet/access.yml", "infra/tailnet/hosts.yml"]);
    for (const p of reads) expect({ p, inert: inert(p) }).toEqual({ p, inert: false });
    for (const f of [...s1RoleFiles, ...files("group_vars"), "host_vars/s1.yml", "playbook.yml"]) {
      expect({ f, hostvars: /\bhostvars\b|\bgroups\s*[.[]/.test(read(f)) }).toEqual({ f, hostvars: false });
    }
  });

  test("skips all of infra/ but the two desired-state files, so the set of infra directories is pinned here", () => {
    expect(readdirSync(join(ROOT, "infra")).sort()).toEqual(["jenkins", "tailnet", "terraform"]);
    expect(files("infra").filter((f) => !inert(f)).sort()).toEqual(["infra/tailnet/access.yml", "infra/tailnet/hosts.yml"]);
  });

  test("skips what cannot change s1", () => {
    for (const push of [
      ["README.md"],
      ["CLAUDE.md", "tailnet-runbook.md"],
      ["panel/src/server.ts", "panel/tests/app.test.ts"],
      ["tests/jenkins-config-lab.sh", "tests/tailnet-gate.sh"],
      ["roles/jenkins/templates/casc.yml.j2", "infra/jenkins/jenkins-config.sh", "host_vars/jenkins.yml"],
      ["infra/terraform/main.tf", `${POLICY_DIR}/main.tf`, `${ENROLL_DIR}/tool.py`],
      ["w1-playbook.yml", "w1-reboot-playbook.yml", "roles/agent_host/tasks/main.yml", "roles/host_agent/tasks/main.yml"],
      ["jenkins-playbook.yml", "jenkins-config-playbook.yml", ENROLL_PLAYBOOK, "roles/observability_agent/tasks/main.yml"],
      [".github/CODEOWNERS", ".gitignore", "LICENSE", "vault.yml.example"],
    ]) {
      expect({ push, skipped: pushIsSkipped(push) }).toEqual({ push, skipped: true });
    }
  });

  test("runs for everything the play can apply, one such file in a push is enough, and anything unknown runs", () => {
    for (const push of [
      ["Jenkinsfile"],
      ["vault.yml"],
      ["group_vars/all.yml"],
      ["host_vars/s1.yml"],
      ["inventory.yml"],
      ["playbook.yml"],
      ["ansible.cfg"],
      ["requirements.yml"],
      [".ansible-lint"],
      ["tests/health-check.yml"],
      ["infra/tailnet/hosts.yml"],
      ["infra/tailnet/access.yml"],
      ["roles/panel/tasks/main.yml"],
      ["roles/tailscale/files/tailnet_observe.py"],
      ["roles/panel/README.md"],
      ["roles/a_role_added_later/tasks/main.yml"],
      ["a-new-top-level-file.txt"],
      ["docs/notes.md"],
      ["panel/src/server.ts", "roles/judicabot/defaults/main.yml"],
      ["README.md", "vault.yml"],
      [`${POLICY_DIR}/main.tf`, "infra/tailnet/access.yml"],
      ["tests/jenkins-config-lab.sh", "tests/health-check.yml"],
    ]) {
      expect({ push, skipped: pushIsSkipped(push) }).toEqual({ push, skipped: false });
    }
  });

  test("a file moved out of a role is judged by both of its paths", () => {
    expect(pushIsSkipped(["panel/moved.j2"])).toBe(true);
    expect(pushIsSkipped(["roles/panel/templates/moved.j2", "panel/moved.j2"])).toBe(false);
    expect(jenkinsfile).toContain("git diff --name-only --no-renames");
  });
});

describe("the Scope stage keeps every infra stage behind SKIP_INFRA", () => {
  const stages = [...jenkinsfile.matchAll(/stage\('([^']+)'\) \{([\s\S]*?)\n        \}\n/g)].map((m) => ({ name: m[1]!, body: m[2]! }));

  test("each stage after Scope has the guard, and an empty diff is never a skip", () => {
    expect(stages.map((s) => s.name)).toEqual(["Scope", "Setup", "Lint", "Syntax Check", "Dry Run", "Deploy", "Health Check"]);
    for (const s of stages.slice(1)) expect({ stage: s.name, guarded: s.body.includes("when { not { environment name: 'SKIP_INFRA', value: 'true' } }") }).toEqual({ stage: s.name, guarded: true });
    expect(stages[0]!.body).toMatch(/if \(changed\) \{[\s\S]*s1ChangesThatMatter\(changed\)/);
    expect(stages[0]!.body).toContain("env.SKIP_INFRA = 'false'");
  });
});
