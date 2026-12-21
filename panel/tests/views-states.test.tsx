import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/manifest";
import { railState, upNote } from "../src/views/layout";
import { buildDatabases } from "../src/views/databases-model";
import { availability, buildJobs, buildOverview, buildService, buildServices, type JenkinsData } from "../src/views/model";
import { OverviewPage } from "../src/views/overview";
import { ServiceFrame } from "../src/views/service";
import { ServicesPage } from "../src/views/services";
import { JobsPage } from "../src/views/jobs";
import { chrome, input, manifest, render, snap, styleAttrs } from "./views-fixtures";

const withOff = (...off: string[]) => ({ ...input(), manifest: { ...manifest, services: manifest.services.map((s) => ({ ...s, enabled: !off.includes(s.id) })) } });
const stateOf = (i: ReturnType<typeof input>) => Object.fromEntries(buildServices(i).rows.map((r) => [r.id, r.state]));

describe("the switch in the manifest", () => {
  const minimal = { id: "x", name: "X", role: "x", tags: [], playbook: "playbook.yml", host: "s1", dir: "/opt/x", containers: ["x"], images: [], hostname: null, jenkins_job: null, db: [], core: false, auth: { kind: "none", vault_vars: [], env_keys: [] } };

  test("a service is on unless its entry says enabled: false", () => {
    expect(parseManifest({ services: [minimal] }).services[0]!.enabled).toBe(true);
    expect(parseManifest({ services: [{ ...minimal, enabled: false }] }).services[0]!.enabled).toBe(false);
  });

  test("a string where Ansible should have rendered a boolean is refused, so the panel keeps its last good manifest", () => {
    expect(() => parseManifest({ services: [{ ...minimal, enabled: "False" }] })).toThrow(/enabled/);
  });
});

describe("up, down, off and off but running", () => {
  test("with every service switched on, a missing, restarting or stopped container is down and nothing is off", () => {
    expect(stateOf(input())).toEqual({
      traefik: "running", judicabot: "running", monitoring: "degraded", llm_inference: "failing", huella: "stopped", miplata: "absent", jenkins: "reporting",
    });
    const up = buildOverview(input()).up;
    expect(up).toEqual({ running: 3, total: 7, building: 0, off: 0, down: 3, degraded: 1, offRunning: 0, unknown: 0, attention: 4 });
    expect(upNote(up)).toBe("3 hosts · 3 up · 0 off · 3 down · 1 degraded");
  });

  test("a service switched off is off when nothing of it runs, whatever is left of it, and off but running when a container does", () => {
    const i = withOff("miplata", "huella", "llm_inference");
    expect(stateOf(i)).toMatchObject({ miplata: "off", huella: "off", llm_inference: "offRunning", traefik: "running", monitoring: "degraded" });
    const up = buildOverview(i).up;
    expect(up).toEqual({ running: 3, total: 7, building: 0, off: 2, down: 0, degraded: 1, offRunning: 1, unknown: 0, attention: 2 });
    expect(upNote(up)).toBe("3 hosts · 3 up · 2 off · 0 down · 1 degraded · 1 off but running");
  });

  test("a running container of a service that is switched off is what makes it off but running, a stopped one is not", () => {
    expect(stateOf(withOff("judicabot")).judicabot).toBe("offRunning");
    expect(stateOf(withOff("huella")).huella).toBe("off");
  });

  test("an unknown Docker state stays unknown whatever the switch says", () => {
    const i = { ...withOff("miplata"), sources: { ...input().sources, docker: null } };
    expect(buildServices(i).rows.find((r) => r.id === "miplata")!.state).toBe("unknown");
  });

  test("availability folds the nine states into the six the page counts", () => {
    expect(["running", "reporting", "failing", "stopped", "absent", "degraded", "off", "offRunning", "unknown"].map((s) => availability(s as never))).toEqual([
      "up", "up", "down", "down", "down", "degraded", "off", "offRunning", "unknown",
    ]);
  });

  test("the sidebar badge counts what needs attention (down, degraded, off but running) and is empty at zero; off services add nothing", () => {
    expect(railState(buildOverview(input()).up).services).toBe("4");
    expect(railState(buildOverview(withOff("miplata", "huella", "llm_inference")).up).services).toBe("2");
    const calm = withOff("miplata", "huella", "llm_inference", "monitoring");
    expect(railState(buildOverview({ ...calm, manifest: { ...calm.manifest, services: calm.manifest.services.filter((s) => s.id !== "monitoring") } }).up).services).toBe("1");
    expect(railState({ running: 5, total: 5, off: 0, down: 0, degraded: 0, offRunning: 0, unknown: 0, attention: 0 }).services).toBe("");
  });
});

describe("where the states show", () => {
  test("Overview: each tile carries its state as a word and a class, and Off is a different tile from Down", async () => {
    const html = await render(<OverviewPage chrome={chrome} vm={buildOverview(withOff("miplata", "huella", "llm_inference"))} />);
    expect(html).toContain('<a class="svc off" href="/services/miplata"');
    expect(html).toContain('<a class="svc off" href="/services/huella"');
    expect(html).toContain('<a class="svc running" href="/services/judicabot"');
    expect(html).toContain('<span class="st">Off</span>');
    expect(html).toContain('<span class="st">Up</span>');
    expect(html).toContain("3 hosts · 3 up · 2 off · 0 down · 1 degraded · 1 off but running");
    const down = await render(<OverviewPage chrome={chrome} vm={buildOverview(input())} />);
    expect(down).toContain('<a class="svc absent" href="/services/miplata"');
    expect(down).toContain('<span class="st">Down</span>');
    expect(down).not.toContain('<span class="st">Off</span>');
    expect(styleAttrs(html)).toEqual([]);
  });

  test("Needs attention names the down service in red, the off-but-running one in amber and says nothing about the off ones", () => {
    const base = buildOverview(input()).attention.map((a) => `${a.tone}|${a.tag}: ${a.title}`);
    expect(base).toContain("bad|Down: Miplata is down");
    expect(base).toContain("bad|Down: Huella is down");
    expect(base).toContain("bad|Down: LLM inference is failing");
    const off = buildOverview(withOff("miplata", "huella", "llm_inference")).attention;
    expect(off.map((a) => `${a.tone}|${a.tag}: ${a.title}`)).toEqual([
      "warn|Partial: Monitoring is degraded",
      "warn|Space: s1 disk is 80% full",
      "warn|Off but running: LLM inference is turned off but still running",
    ]);
    expect(off.at(-1)!.detail).toBe("llm_inference_enabled is false, yet llama-server is running on s1. The next s1-deploy stops it.");
    expect(off.some((a) => /Miplata|Huella/.test(a.title))).toBe(false);
  });

  test("Services: down first, then off but running and degraded, then up, then off, under their own headings", async () => {
    const vm = buildServices(withOff("miplata", "huella", "llm_inference"));
    expect(vm.rows.map((r) => r.id)).toEqual(["llm_inference", "monitoring", "traefik", "judicabot", "jenkins", "miplata", "huella"]);
    const html = await render(<ServicesPage chrome={chrome} vm={vm} />);
    expect([...html.matchAll(/<th colspan="7" scope="rowgroup">([^<]+)<\/th>/g)].map((m) => m[1])).toEqual(["Needs attention", "Up", "Off on purpose"]);
    expect(html).toContain("Off but running");
    expect(html).toContain("Turned off on purpose");
    const all = await render(<ServicesPage chrome={chrome} vm={buildServices(input())} />);
    expect(all.indexOf("Down")).toBeGreaterThan(-1);
    expect(all).not.toContain("Off on purpose");
    expect(all).toContain("No container");
    expect(all).toContain("Restarting");
    expect(styleAttrs(html)).toEqual([]);
  });

  test("Service page: an off service says it is not down, an off-but-running one says the config and the host disagree, a down one says it is switched on", async () => {
    const page = async (i: ReturnType<typeof input>, id: string) => render(<ServiceFrame vm={buildService(i, id)!} />);
    const off = await page(withOff("miplata"), "miplata");
    expect(off).toContain("is turned off on purpose");
    expect(off).toContain("It is not down");
    expect(off).not.toContain("is down:");
    const running = await page(withOff("llm_inference"), "llm_inference");
    expect(running).toContain("The config and the host disagree");
    const down = await page(input(), "miplata");
    expect(down).toContain("Miplata is down: it is switched on in the config but has no container.");
  });

  test("an off service gets no switch button, and a service that is on keeps its own", () => {
    const toggle = (i: ReturnType<typeof input>, id: string) => {
      const vm = buildService({ ...i, service: { dryRun: false, registryHost: null, zotConfigured: false, zot: null, locked: () => false, verifyTimeoutMs: 1000 }, csrf: "t" }, id)!;
      return vm.actions!.toggle;
    };
    expect(toggle(withOff("huella"), "huella")).toMatchObject({ kind: "disabled", label: "Switch on", reason: expect.stringContaining("turned off on purpose") });
    expect(toggle(withOff("llm_inference"), "llm_inference")).toMatchObject({ kind: "disabled", label: "Switch off" });
    expect(toggle(input(), "huella")).toMatchObject({ kind: "form" });
  });

  test("Databases: the database of an app that is off says Off, the same one of an app that is on says Missing in red", () => {
    const health = (i: ReturnType<typeof input>) => buildDatabases(i).cards.find((c) => c.container === "miplata-postgres")!.health;
    expect(health(withOff("miplata"))).toMatchObject({ label: "Off", tone: "" });
    expect(health(input())).toMatchObject({ label: "Missing", tone: "bad" });
  });

  test("Jobs: the job of an app that is off shows Off, offers no Run now and keeps its last result as a note, not as a red chip", async () => {
    const d: JenkinsData = {
      jobs: ["s1-deploy", "miplata-deploy", "judicabot-deploy"],
      disabled: ["miplata-deploy"],
      executors: { busy: 0, total: 2 },
      queue: [],
      builds: [
        { job: "miplata-deploy", number: 17, result: "FAILURE", building: false, timestamp: 1_790_000_000_000, duration: 100_000, estimatedDuration: 90_000, cause: null },
        { job: "judicabot-deploy", number: 7, result: "SUCCESS", building: false, timestamp: 1_799_000_000_000, duration: 100_000, estimatedDuration: 90_000, cause: null },
      ],
    };
    const jenkins = { snapshot: snap(d), baseUrl: "https://jenkins.web.example.test", actions: true, ttlMs: 5000, now: 1_800_000_000_000 };
    const on = buildJobs({ ...input(), csrf: "t", jenkins });
    expect(on.jobs.find((j) => j.name === "miplata-deploy")).toMatchObject({ off: false, jenkinsDisabled: true });
    const vm = buildJobs({ ...withOff("miplata"), csrf: "t", jenkins });
    const row = vm.jobs.find((j) => j.name === "miplata-deploy")!;
    expect(row).toMatchObject({ off: true, jenkinsDisabled: true, run: null });
    expect(vm.jobs.find((j) => j.name === "judicabot-deploy")).toMatchObject({ off: false, jenkinsDisabled: false });
    expect(vm.jobs.find((j) => j.name === "judicabot-deploy")!.run).not.toBeNull();
    const html = await render(<JobsPage chrome={chrome} vm={vm} />);
    expect(html).toContain(">Off<");
    expect(html).toContain("Last run #17 · Failed");
    expect(html).not.toContain("Off, but enabled in Jenkins");
    const mismatch = buildJobs({ ...withOff("miplata"), csrf: "t", jenkins: { ...jenkins, snapshot: snap({ ...d, disabled: [] }) } });
    expect(await render(<JobsPage chrome={chrome} vm={mismatch} />)).toContain("Off, but enabled in Jenkins");
  });
});
