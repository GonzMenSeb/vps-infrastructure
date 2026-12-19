import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const run = (args: string[], stdin?: string) => {
  const r = Bun.spawnSync([process.execPath, "src/validate-manifest.ts", ...args], { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const good = readFileSync("tests/fixtures/dev-services.json", "utf8");
const parsed = () => JSON.parse(good);

describe("validate-manifest", () => {
  test("a manifest the panel accepts exits 0 and says how many services it holds", () => {
    const r = run(["tests/fixtures/dev-services.json"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(`services manifest ok: ${parsed().services.length} services\n`);
    expect(r.err).toBe("");
  });

  test("reads the manifest from stdin, which is how the panel role feeds it without writing a file", () => {
    const r = run(["/dev/stdin"], good);
    expect(r.code).toBe(0);
  });

  test("a manifest the panel would refuse at startup exits 2 with the parser's own message", () => {
    const m = parsed();
    const at = m.services.findIndex((s: any) => (s.auth.fields ?? []).some((f: any) => f.choices));
    const field = m.services[at].auth.fields.findIndex((f: any) => f.choices);
    m.services[at].auth.fields[field].choices[0] = { value: "apagado", label: false };
    const r = run(["/dev/stdin"], JSON.stringify(m));
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toBe(`invalid services manifest: services.${at}.auth.fields.${field}.choices.0: Invalid input\n`);
  });

  test("an unreadable file, bad JSON and a missing argument never exit 0", () => {
    expect(run(["tests/fixtures/no-such-manifest.json"]).code).toBe(2);
    const bad = run(["/dev/stdin"], "{ not json");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("is not valid JSON");
    expect(run([]).code).toBe(64);
    expect(run(["a.json", "b.json"]).code).toBe(64);
  });

  test("an invalid manifest's values are never echoed, only where and why it was refused", () => {
    const m = parsed();
    m.services[0].hostname = 12345678;
    m.services[0].auth.env_keys = ["SECRET_VALUE_THAT_MUST_NOT_PRINT"];
    m.services[0].auth.kind = "super-secret-kind";
    const r = run(["/dev/stdin"], JSON.stringify(m));
    expect(r.code).toBe(2);
    expect(r.err).not.toContain("SECRET_VALUE_THAT_MUST_NOT_PRINT");
    expect(r.err).not.toContain("super-secret-kind");
    expect(r.err).not.toContain("12345678");
  });
});
