import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// s1-deploy repeats an ansible run once, after 20 s, when it exits 4 (host unreachable): always for the Dry Run, which
// applies nothing, and for the Deploy only when the failed run's recap shows changed=0. The shell that does it lives in the
// Jenkinsfile (ansibleRetry()); these tests run exactly that text under the shell Jenkins gives an sh step (dash, with -xe)
// against a fake ansible-playbook that exits with a scripted code and prints recaps copied from real ansible output
// (ANSIBLE_FORCE_COLOR=true, ansible-core 2.22, an ssh host that refuses the connection). tests/s1-deploy-scope-lab.sh
// proves the same decisions on a real Jenkins.

const ROOT = resolve(import.meta.dir, "../..");
const jenkinsfile = readFileSync(join(ROOT, "Jenkinsfile"), "utf8");
const helper = /String ansibleRetry\(\) \{\s*return '''([\s\S]*?)'''/.exec(jenkinsfile)?.[1] ?? "";
const have = (bin: string) => Bun.which(bin) !== null;
const shell = have("dash") ? "dash" : "sh";

const ESC = "\x1b";
const recap = (ok: number, changed: number, unreachable: number) =>
  [
    "PLAY RECAP *********************************************************************",
    `${ESC}[0;31ms1${ESC}[0m                         : ` +
      (ok ? `${ESC}[0;32mok=${String(ok).padEnd(4)}${ESC}[0m ` : `ok=${String(ok).padEnd(4)} `) +
      (changed ? `${ESC}[0;33mchanged=${String(changed).padEnd(4)}${ESC}[0m ` : `changed=${String(changed).padEnd(4)} `) +
      (unreachable ? `${ESC}[1;31munreachable=${String(unreachable).padEnd(3)}${ESC}[0m ` : `unreachable=${String(unreachable).padEnd(3)} `) +
      "failed=0    skipped=0    rescued=0    ignored=0   ",
    "",
  ].join("\n");
const unreachableOut = (ok: number, changed: number) =>
  `${ESC}[1;31mfatal: [s1]: UNREACHABLE! => {"changed": false, "msg": "Timeout (12s) waiting for privilege escalation prompt: ", "unreachable": true}${ESC}[0m\n` +
  recap(ok, changed, 1);

describe("the retry shell in the Jenkinsfile", () => {
  test("is extractable, free of backslashes (it is Groovy text) and is not used by the other stages", () => {
    expect(helper).toContain("ansible_retrying()");
    expect(helper).not.toContain("\\");
    const stage = (name: string) => new RegExp(`stage\\('${name}'\\) \\{[\\s\\S]*?\\n        \\}\\n`).exec(jenkinsfile)?.[0] ?? "";
    expect(stage("Dry Run")).toContain("sh(ansibleRetry() + '''");
    expect(stage("Dry Run")).toMatch(/ansible_retrying check --check/);
    expect(stage("Deploy")).toContain("sh(ansibleRetry() + '''");
    expect(stage("Deploy")).toMatch(/ansible_retrying apply \\\n/);
    expect(stage("Deploy")).not.toContain("--check");
    expect(stage("Health Check")).not.toContain("ansible_retrying");
    expect(stage("Syntax Check")).not.toContain("ansible_retrying");
  });

  test("Scope clears the marker and the post step reports it", () => {
    expect(/stage\('Scope'\)[\s\S]*?sh 'rm -f \.ansible_retried'/.test(jenkinsfile)).toBe(true);
    expect(/always \{[\s\S]*?fileExists\('\.ansible_retried'\)[\s\S]*?currentBuild\.description/.test(jenkinsfile)).toBe(true);
  });
});

describe.skipIf(helper === "")(`ansible_retrying under ${shell} -xe`, () => {
  let dir: string;
  const state = () => join(dir, "state");
  const calls = () => (existsSync(join(state(), "calls")) ? readFileSync(join(state(), "calls"), "utf8").trim().split("\n") : []);
  const ansibleCalls = () => calls().filter((l) => l.startsWith("ansible-playbook"));
  const sleeps = () => calls().filter((l) => l.startsWith("sleep"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "s1-retry-"));
    for (const d of ["state", "bin", "tmp", "ws"]) mkdirSync(join(dir, d));
    writeFileSync(
      join(dir, "bin", "ansible-playbook"),
      [
        "#!/bin/sh",
        'n=$(cat "$RETRY_STATE/n" 2>/dev/null || echo 0)',
        "n=$((n + 1))",
        'echo "$n" > "$RETRY_STATE/n"',
        'echo "ansible-playbook $*" >> "$RETRY_STATE/calls"',
        '[ ! -f "$RETRY_STATE/out.$n" ] || cat "$RETRY_STATE/out.$n"',
        'exit "$(sed -n "${n}p" "$RETRY_STATE/rc")"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(dir, "bin", "sleep"), '#!/bin/sh\necho "sleep $*" >> "$RETRY_STATE/calls"\n');
    chmodSync(join(dir, "bin", "ansible-playbook"), 0o755);
    chmodSync(join(dir, "bin", "sleep"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Each attempt is [exit code, what ansible printed].
  function run(mode: "check" | "apply", attempts: Array<[number, string?]>, args = "--vault-password-file .vault_pass_tmp playbook.yml") {
    writeFileSync(join(state(), "rc"), attempts.map(([rc]) => rc).join("\n") + "\n");
    attempts.forEach(([, out], i) => out && writeFileSync(join(state(), `out.${i + 1}`), out));
    const script = `${helper}\nansible_retrying ${mode} ${args}\necho reached-after-the-run\n`;
    const res = Bun.spawnSync([shell, "-xe", "-c", script], {
      cwd: join(dir, "ws"),
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, RETRY_STATE: state(), TMPDIR: join(dir, "tmp") },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  }
  const marker = () => existsSync(join(dir, "ws", ".ansible_retried"));

  test("a run that succeeds is not repeated and leaves no marker", () => {
    const r = run("apply", [[0, recap(5, 3, 0)]]);
    expect(r.code).toBe(0);
    expect(ansibleCalls()).toEqual(["ansible-playbook --vault-password-file .vault_pass_tmp playbook.yml"]);
    expect(sleeps()).toEqual([]);
    expect(r.out).toContain("PLAY RECAP");
    expect(r.out).toContain("reached-after-the-run");
    expect(r.out).not.toContain("RETRY");
    expect(marker()).toBe(false);
  });

  test("the Dry Run's exit 4 is repeated once after 20 s, the console says so, and a green repeat is green", () => {
    const r = run("check", [[4, unreachableOut(0, 0)], [0, recap(159, 5, 0)]], "--check --vault-password-file .vault_pass_tmp playbook.yml");
    expect(r.code).toBe(0);
    expect(ansibleCalls()).toEqual(Array(2).fill("ansible-playbook --check --vault-password-file .vault_pass_tmp playbook.yml"));
    expect(sleeps()).toEqual(["sleep 20"]);
    expect(r.out).toContain("RETRY: ansible exited 4 (host unreachable)");
    expect(r.out).toContain("RETRY RESULT: the second run exited 0.");
    expect(r.out).toContain("UNREACHABLE");
    expect(marker()).toBe(true);
  });

  test("the Dry Run is repeated whatever its recap says: check mode applies nothing", () => {
    const r = run("check", [[4, unreachableOut(7, 2)], [0]], "--check playbook.yml");
    expect(r.code).toBe(0);
    expect(ansibleCalls().length).toBe(2);
  });

  test("a second exit 4 is the end: red with the same code, and no third run", () => {
    const r = run("check", [[4, unreachableOut(0, 0)], [4, unreachableOut(0, 0)], [0]]);
    expect(r.code).toBe(4);
    expect(ansibleCalls().length).toBe(2);
    expect(sleeps()).toEqual(["sleep 20"]);
    expect(r.out).toContain("RETRY RESULT: the second run exited 4.");
    expect(r.out).not.toContain("reached-after-the-run");
  });

  test("a repeat that fails some other way keeps that code", () => {
    const r = run("check", [[4, unreachableOut(0, 0)], [2]]);
    expect(r.code).toBe(2);
    expect(ansibleCalls().length).toBe(2);
    expect(r.out).toContain("RETRY RESULT: the second run exited 2.");
  });

  for (const code of [1, 2, 3, 5, 99, 250]) {
    test(`exit ${code} is never repeated, in either mode, and keeps its code`, () => {
      for (const mode of ["check", "apply"] as const) {
        rmSync(join(state(), "n"), { force: true });
        rmSync(join(state(), "calls"), { force: true });
        const r = run(mode, [[code, recap(3, 0, 0)], [0]]);
        expect(r.code).toBe(code);
        expect(ansibleCalls().length).toBe(1);
        expect(sleeps()).toEqual([]);
        expect(r.out).not.toContain("RETRY");
        expect(marker()).toBe(false);
      }
    });
  }

  test("the Deploy is repeated when the failed run changed nothing", () => {
    const r = run("apply", [[4, unreachableOut(0, 0)], [0, recap(181, 5, 0)]]);
    expect(r.code).toBe(0);
    expect(ansibleCalls().length).toBe(2);
    expect(sleeps()).toEqual(["sleep 20"]);
    expect(r.out).toContain("RETRY: ansible exited 4");
    expect(marker()).toBe(true);
  });

  test("the Deploy is repeated when tasks ran and none changed anything (ok=40 changed=0)", () => {
    const r = run("apply", [[4, unreachableOut(40, 0)], [0]]);
    expect(r.code).toBe(0);
    expect(ansibleCalls().length).toBe(2);
  });

  for (const changed of [1, 5, 10, 100]) {
    test(`the Deploy is NOT repeated when the failed run had changed ${changed}: a notified handler could be lost`, () => {
      const r = run("apply", [[4, unreachableOut(12, changed)], [0]]);
      expect(r.code).toBe(4);
      expect(ansibleCalls().length).toBe(1);
      expect(sleeps()).toEqual([]);
      expect(r.out).toContain("RETRY SKIPPED: ansible exited 4");
      expect(r.out).not.toContain("RETRY: ");
      expect(marker()).toBe(false);
    });
  }

  test("the Deploy is not repeated when the output carries no recap at all (the safe side)", () => {
    const r = run("apply", [[4, "ansible died before printing anything\n"], [0]]);
    expect(r.code).toBe(4);
    expect(ansibleCalls().length).toBe(1);
    expect(r.out).toContain("RETRY SKIPPED");
  });

  test("temporary files are removed on every path, and arguments with spaces arrive unchanged", () => {
    run("apply", [[4, unreachableOut(0, 0)], [0]], `--extra-vars 'a b' "c d" playbook.yml`);
    run("apply", [[4, unreachableOut(3, 3)]]);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    expect(ansibleCalls()[0]).toBe("ansible-playbook --extra-vars a b c d playbook.yml");
  });
});
