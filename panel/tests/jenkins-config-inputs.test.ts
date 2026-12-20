import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

setDefaultTimeout(60_000);

// The jenkins-config job starts only for a push that touches a Jenkins input. The list of inputs is
// jenkins_config_input_regions in roles/jenkins/defaults/main.yml, rendered into the job's Git path
// restriction by casc.yml.j2. These tests keep that list honest: it has to cover every file that
// casc.yml.j2 and the jenkins role read, and it must not swallow the files other services edit.

const ROOT = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const yaml = (path: string) => Bun.YAML.parse(read(path)) as Record<string, any>;

const defaults = yaml("roles/jenkins/defaults/main.yml");
const switches = yaml("app-switches.yml");
const regions: string[] = defaults.jenkins_config_input_regions;
const shared: string[] = defaults.jenkins_config_shared_inputs;
// Java's Matcher.matches(), which is what the Git plugin's path restriction applies, is a whole-string match.
const covered = (path: string) => regions.some((r) => new RegExp(`^(?:${r})$`).test(path));

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = join(dir, name);
    return statSync(join(ROOT, rel)).isDirectory() ? files(rel) : [rel];
  });
}

const KEYWORDS = new Set(["not", "and", "or", "in", "if", "else", "elif", "endif", "for", "endfor", "set", "true", "false", "none", "True", "False", "None", "item", "loop", "is", "defined"]);

// Every identifier an expression could be reading. Filter names, tests and attributes are removed first; what is left may
// over-approximate (a registered variable, a fact) but never misses a variable the file reads.
function identifiers(expression: string): string[] {
  const text = expression
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, " ")
    .replace(/\|\s*[A-Za-z_]\w*/g, " ")
    .replace(/\bis\s+(?:not\s+)?[A-Za-z_]\w*/g, " ")
    .replace(/\.[A-Za-z_]\w*/g, " ");
  return [...text.matchAll(/\b[A-Za-z_]\w*\b/g)].map((m) => m[0]).filter((w) => !KEYWORDS.has(w));
}

function readsOf(path: string): Set<string> {
  const text = read(path);
  const out = new Set<string>();
  for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}|\{%([\s\S]*?)%\}/g)) for (const id of identifiers(m[1] ?? m[2] ?? "")) out.add(id);
  // bare expressions in tasks: when, until, failed_when, changed_when, loop, retries
  for (const m of text.matchAll(/^\s*(?:when|until|failed_when|changed_when|loop|retries|delay):\s*(.+)$/gm)) for (const id of identifiers(m[1] ?? "")) out.add(id);
  return out;
}

const definers: Record<string, Record<string, any>> = {
  "app-switches.yml": switches,
  "group_vars/all.yml": yaml("group_vars/all.yml"),
  "host_vars/jenkins.yml": yaml("host_vars/jenkins.yml"),
  "roles/jenkins/defaults/main.yml": defaults,
};
const vaultNames = new Set([...read("vault.yml.example").matchAll(/^(vault_[a-z0-9_]+):/gm)].map((m) => m[1]!));

const ROLE_FILES = files("roles/jenkins").filter((f) => !f.includes("/files/"));
const consumed = new Set<string>();
for (const f of ROLE_FILES) for (const id of readsOf(f)) consumed.add(id);

function definedIn(name: string): string[] {
  const where = Object.entries(definers).flatMap(([file, vars]) => (name in vars ? [file] : []));
  if (vaultNames.has(name)) where.push("vault.yml");
  return where;
}

// What a group_vars variable is itself built from.
function dependenciesOf(name: string): string[] {
  return identifiers([...JSON.stringify(definers["group_vars/all.yml"]![name] ?? "").matchAll(/\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]).join(" "));
}

describe("the jenkins-config path filter covers what Jenkins reads", () => {
  test("the list exists, has no backslashes (it becomes a Groovy string) and every entry compiles", () => {
    expect(regions.length).toBeGreaterThan(0);
    for (const r of regions) {
      expect({ r, backslash: r.includes("\\") }).toEqual({ r, backslash: false });
      expect(() => new RegExp(`^(?:${r})$`)).not.toThrow();
    }
  });

  test("every file of the jenkins role, the two playbooks it runs from and the vault are covered", () => {
    const missing = [...files("roles/jenkins"), "jenkins-playbook.yml", "vault.yml"].filter((f) => !covered(f));
    expect(missing).toEqual([]);
  });

  test("the files that carry what casc.yml.j2 embeds are covered, wherever the variable is defined", () => {
    const direct = [...consumed].filter((name) => definedIn(name).length > 0);
    const unreachable: string[] = [];
    const fromGroupVars: string[] = [];
    for (const name of direct) {
      for (const file of definedIn(name)) {
        if (covered(file)) continue;
        if (file === "group_vars/all.yml") fromGroupVars.push(name);
        else unreachable.push(`${name} (${file})`);
      }
    }
    expect(unreachable).toEqual([]);
    expect([...new Set(fromGroupVars)].sort()).toEqual([...shared].sort());
  });

  test("the shared group_vars variables are built only from each other and the vault", () => {
    const queue = [...shared];
    const seen = new Set<string>();
    const outside: string[] = [];
    while (queue.length) {
      const name = queue.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      for (const dep of dependenciesOf(name)) {
        const where = definedIn(dep);
        if (where.includes("group_vars/all.yml")) queue.push(dep);
        else if (where.length && !where.every(covered)) outside.push(`${name} -> ${dep}`);
      }
    }
    expect(outside).toEqual([]);
    expect([...seen].sort()).toEqual([...new Set(["web_subdomain", ...shared])].sort());
  });

  test("nothing in the role reads a host_vars/jenkins.yml variable, which no path in the filter would announce", () => {
    expect([...consumed].filter((n) => definedIn(n).includes("host_vars/jenkins.yml"))).toEqual([]);
  });

  test("the Jenkins-only variables are not in group_vars/all.yml any more", () => {
    const group = definers["group_vars/all.yml"]!;
    for (const name of ["github_repo_ssh_url", "miplata_repo_ssh_url", "decabot_repo_ssh_url", "categorizer_repo_ssh_url", "judicabot_repo_url", "coros_repo_ssh_url", "jenkins_image"]) {
      expect({ name, inGroupVars: name in group, inRoleDefaults: name in defaults }).toEqual({ name, inGroupVars: false, inRoleDefaults: true });
    }
  });

  test("a push that only touches other services' files, shared files or the panel does not match", () => {
    const unrelated = [
      "group_vars/all.yml",
      "host_vars/jenkins.yml",
      "host_vars/s1.yml",
      "inventory.yml",
      "playbook.yml",
      "Jenkinsfile",
      "roles/judicabot/tasks/main.yml",
      "roles/judicabot/templates/env.j2",
      "roles/panel/templates/services.json.j2",
      "roles/traefik/tasks/main.yml",
      "roles/jenkinsish/tasks/main.yml",
      "panel/src/server.ts",
      "panel/tests/jenkins-config-inputs.test.ts",
      "infra/jenkins/panel-secrets.sh",
      "infra/jenkins/jenkins-config.sh",
      "tests/jenkins-config-lab.sh",
      "vault.yml.example",
      "CLAUDE.md",
      "notvault.yml",
      "vault.yml.bak",
    ];
    expect(unrelated.filter(covered)).toEqual([]);
  });

  test("a push that only flips an app switch starts jenkins-config and is not skipped by s1-deploy; an unrelated group_vars edit starts neither the one nor skips the other", () => {
    const inertList = /def inert = \[([\s\S]*?)\n    \]/.exec(read("Jenkinsfile"))?.[1] ?? "";
    const inert = [...inertList.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
    const skipped = (path: string) => inert.some((p) => new RegExp(`^(?:${p})$`).test(path));
    expect(inert.length).toBeGreaterThan(8);
    expect({ startsJenkinsConfig: covered("app-switches.yml"), skippedByS1Deploy: skipped("app-switches.yml") }).toEqual({ startsJenkinsConfig: true, skippedByS1Deploy: false });
    expect({ startsJenkinsConfig: covered("group_vars/all.yml"), skippedByS1Deploy: skipped("group_vars/all.yml") }).toEqual({ startsJenkinsConfig: false, skippedByS1Deploy: false });
    expect(covered("app-switches.yml.bak")).toBe(false);
  });

  test("the plays that render casc.yml.j2, the monitoring templates, the roles and the health check load app-switches.yml", () => {
    for (const [file, expected] of [["playbook.yml", "app-switches.yml"], ["jenkins-playbook.yml", "app-switches.yml"], ["jenkins-config-playbook.yml", "app-switches.yml"], ["tests/health-check.yml", "../app-switches.yml"]] as const) {
      const vars = (Bun.YAML.parse(read(file)) as any[])[0].vars_files as string[];
      expect({ file, loads: vars.includes(expected) }).toEqual({ file, loads: true });
    }
  });

  test("a push that touches a Jenkins input matches", () => {
    for (const f of ["roles/jenkins/templates/casc.yml.j2", "roles/jenkins/files/plugins.txt", "roles/jenkins/files/Dockerfile", "roles/jenkins/defaults/main.yml", "roles/jenkins/handlers/main.yml", "jenkins-playbook.yml", "vault.yml", "app-switches.yml"]) {
      expect({ f, covered: covered(f) }).toEqual({ f, covered: true });
    }
  });
});

describe("the restart fingerprint covers what only a restart applies", () => {
  const fingerprint = read("roles/jenkins/tasks/fingerprint.yml");

  test("it hashes the Dockerfile, plugins.txt, the compose template and the two variables the compose file reads", () => {
    for (const part of ["files/Dockerfile", "files/plugins.txt", "templates/docker-compose.yml.j2", "jenkins_host", "jenkins_data_dir"]) expect(fingerprint).toContain(part);
  });

  test("the compose template reads no other variable than the ones fingerprinted, besides the host's docker group id", () => {
    const reads = [...readsOf("roles/jenkins/templates/docker-compose.yml.j2")].filter((n) => definedIn(n).length > 0 || n === "jenkins_host_docker_gid");
    expect(reads.sort()).toEqual(["jenkins_data_dir", "jenkins_host", "jenkins_host_docker_gid"]);
  });

  test("the role writes the stamp after the stack is up and before any restart handler can run", () => {
    const tasks = read("roles/jenkins/tasks/main.yml");
    expect(tasks.indexOf("Start Jenkins stack")).toBeGreaterThan(-1);
    expect(tasks.indexOf("Record what the running Jenkins was built from")).toBeGreaterThan(tasks.indexOf("Start Jenkins stack"));
    expect(tasks).toContain("jenkins_restart_stamp");
  });
});

const have = (bin: string) => Bun.which(bin) !== null;
const scratch = mkdtempSync(join(tmpdir(), "jenkins-config-inputs-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

(have("ansible-playbook") ? describe : describe.skip)("what casc.yml.j2 renders", () => {
  function render(extraVars: Record<string, unknown> = {}) {
    const names = new Set<string>();
    for (const f of ["group_vars/all.yml", "app-switches.yml", "host_vars/jenkins.yml", "roles/jenkins/templates/casc.yml.j2"]) for (const m of read(f).matchAll(/\bvault_[a-z0-9_]+/g)) names.add(m[0]);
    writeFileSync(join(scratch, "stubs.json"), JSON.stringify(Object.fromEntries([...names].map((n) => [n, `stub-${n}`]))));
    writeFileSync(join(scratch, "extra.json"), JSON.stringify(extraVars));
    writeFileSync(
      join(scratch, "play.json"),
      JSON.stringify([
        {
          hosts: "localhost",
          connection: "local",
          gather_facts: false,
          vars_files: [join(ROOT, "group_vars/all.yml"), join(ROOT, "app-switches.yml"), join(ROOT, "host_vars/jenkins.yml"), join(ROOT, "roles/jenkins/defaults/main.yml"), join(scratch, "stubs.json")],
          tasks: [{ "ansible.builtin.template": { src: join(ROOT, "roles/jenkins/templates/casc.yml.j2"), dest: join(scratch, "out.yml") } }],
        },
      ]),
    );
    const r = Bun.spawnSync(["ansible-playbook", "-e", `@${join(scratch, "extra.json")}`, join(scratch, "play.json")], {
      cwd: scratch,
      env: { ...process.env, ANSIBLE_LOCALHOST_WARNING: "False", ANSIBLE_INVENTORY_UNPARSED_WARNING: "False", ANSIBLE_NOCOLOR: "True" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(`casc render failed:\n${(r.stdout.toString() + r.stderr.toString()).slice(-1500)}`);
    return readFileSync(join(scratch, "out.yml"), "utf8");
  }

  const jobScript = (text: string) => (Bun.YAML.parse(text) as any).jobs.map((j: any) => j.script as string).find((s: string) => s.includes("pipelineJob('jenkins-config')"))!;

  test("the jenkins-config job's path restriction is exactly the list in the role defaults", () => {
    const script = jobScript(render());
    const m = /includedRegions\('([^']*)'\)/.exec(script);
    expect(m).not.toBeNull();
    expect(m![1]!.split("\\n")).toEqual(regions);
    expect(script).toContain("githubPush()");
    expect(script).toContain("scriptPath('infra/jenkins/jenkins-config.Jenkinsfile')");
    expect(script).toContain("disableConcurrentBuilds()");
  });

  test("a new entry in the list reaches the job, so the list in the defaults is the only place to edit", () => {
    const script = jobScript(render({ jenkins_config_input_regions: [...regions, "extra/path[.]yml"] }));
    expect(/includedRegions\('([^']*)'\)/.exec(script)![1]!.split("\\n")).toEqual([...regions, "extra/path[.]yml"]);
  });

  const jobOf = (text: string, name: string): string => (Bun.YAML.parse(text) as any).jobs.map((j: any) => j.script as string).find((script: string) => script.includes(`pipelineJob('${name}')`))!;

  test("panel-tailnet mirrors panel-secrets: started by the panel only, one text parameter, the same SCM, retention and concurrency, its own repo variable", () => {
    const text = render();
    const tailnet = jobOf(text, "panel-tailnet");
    const secrets = jobOf(text, "panel-secrets");
    expect(tailnet).toBeDefined();
    for (const shared of ["cpsScm", "credentials('github-ssh-key')", "branches('*/main')", "logRotator(-1, 10)", "disableConcurrentBuilds()", "GonzMenSeb/vps-infrastructure.git')"]) {
      expect({ shared, secrets: secrets.includes(shared), tailnet: tailnet.includes(shared) }).toEqual({ shared, secrets: true, tailnet: true });
    }
    expect(tailnet).toContain("scriptPath('infra/jenkins/panel-tailnet.Jenkinsfile')");
    expect(tailnet).toContain("textParam('EDIT'");
    expect(tailnet).not.toMatch(/passwordParam|PasswordParameterDefinition|triggers|githubPush/);
    expect(secrets).not.toMatch(/triggers|githubPush/);
    const env = (Bun.YAML.parse(text) as any).jenkins.globalNodeProperties[0].envVars.env as { key: string; value: string }[];
    expect(env.find((e) => e.key === "PANEL_TAILNET_REPO")?.value).toBe(env.find((e) => e.key === "PANEL_SECRETS_REPO")?.value);
    const key = (Bun.YAML.parse(text) as any).credentials.system.domainCredentials[0].credentials.find((c: any) => c.basicSSHUserPrivateKey?.id === "github-write-ssh-key").basicSSHUserPrivateKey;
    expect(key.description).toContain("panel-tailnet");
  });

  const APP_JOBS = { miplata: "miplata-deploy", categorizer: "categorizer-deploy", decabot: "decabot-deploy", brujula: "brujula-deploy", huella: "huella-deploy" } as const;
  const disabledOf = (text: string, job: string) => /^\s*disabled\((true|false)\)/m.exec(jobOf(text, job))?.[1];

  test("an app turned off on purpose keeps its job defined but disabled, and each switch enables only its own job", () => {
    const off = render();
    for (const job of Object.values(APP_JOBS)) expect({ job, disabled: disabledOf(off, job) }).toEqual({ job, disabled: "true" });
    for (const app of Object.keys(APP_JOBS) as (keyof typeof APP_JOBS)[]) {
      const text = render({ [`${app}_enabled`]: true });
      for (const [other, job] of Object.entries(APP_JOBS)) expect({ job, disabled: disabledOf(text, job) }).toEqual({ job, disabled: other === app ? "false" : "true" });
    }
  });

  test("flipping a switch changes nothing in the rendered configuration but that app's disabled(...) line", () => {
    const off = render().split("\n");
    const on = render({ miplata_enabled: true }).split("\n");
    expect(on.length).toBe(off.length);
    const changed = off.map((line, i) => [line, on[i]!] as const).filter(([a, b]) => a !== b);
    expect(changed).toEqual([["        disabled(true)", "        disabled(false)"]]);
  });

  test("no job but the five app jobs is ever disabled", () => {
    const text = render();
    const others = (Bun.YAML.parse(text) as any).jobs.map((j: any) => j.script as string).filter((script: string) => !Object.values(APP_JOBS).some((job) => script.includes(`pipelineJob('${job}')`)));
    expect(others.length).toBeGreaterThan(5);
    expect(others.filter((script: string) => script.includes("disabled("))).toEqual([]);
  });

  test("the five switches are read by casc.yml.j2, defined only in app-switches.yml, off, and the file holds nothing else", () => {
    for (const app of Object.keys(APP_JOBS)) {
      expect(consumed.has(`${app}_enabled`)).toBe(true);
      expect(definedIn(`${app}_enabled`)).toEqual(["app-switches.yml"]);
      expect(switches[`${app}_enabled`]).toBe(false);
    }
    expect(Object.keys(switches).sort()).toEqual(Object.keys(APP_JOBS).map((a) => `${a}_enabled`).sort());
  });

  test("the job holds no Tailscale credential: nothing in the rendered configuration names one", () => {
    const text = render();
    expect(text.toLowerCase()).not.toMatch(/tskey|tailscale_oauth|tailscale-oauth|oauth_client/);
  });

  test("the Jenkins-only variables still render the same URLs they did in group_vars", () => {
    const text = render();
    for (const url of [
      "git@github.com:GonzMenSeb/vps-infrastructure.git",
      "git@github.com:GonzMenSeb/miplata.git",
      "git@github.com:GonzMenSeb/Los-Prompteros-Project.git",
      "git@github.com:GonzMenSeb/miplata-categorizer.git",
      "https://github.com/GonzMenSeb/judicabot.git",
      "git@github.com:GonzMenSeb/corosBot.git",
    ]) expect(text).toContain(`'${url}'`);
  });
});

test("the files this test reads exist where the repository layout puts them", () => {
  expect(relative(ROOT, resolve(import.meta.dir, ".."))).toBe("panel");
});
