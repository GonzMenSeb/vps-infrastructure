import capture from "../fixtures/jenkins-jobs.json";

type Raw = Record<string, any>;

export const APP_JOBS_OFF = ["miplata-deploy", "categorizer-deploy", "decabot-deploy", "brujula-deploy", "huella-deploy"];

export interface FakeJenkinsOptions {
  disabled?: readonly string[];
  now?: () => number;
  seedRunMs?: number;
  triggeredRunMs?: number;
  startDelayMs?: number;
  seedRunning?: string;
  seedQueued?: string;
  secrets?: { job: string; applyJob: string; secretRunMs?: number; deployRunMs?: number; onApply: (name: string, value: string) => void };
  tailnet?: {
    job: string;
    applyJob: string;
    runMs?: number;
    deployRunMs?: number;
    onEdit: (edit: Record<string, unknown>) => { ok: true } | { ok: false; message: string };
    onDeploy: (edit: Record<string, unknown>, sha: string) => void;
    onProposal: (edit: Record<string, unknown>, sha: string, branch: string) => void;
  };
}

export interface FakeJenkins {
  url: string;
  runApply: (sha: string, edit: Record<string, unknown>) => void;
  requests: { method: string; path: string }[];
  stop: () => Promise<void>;
}

interface Running {
  job: string;
  number: number;
  startedAt: number;
  endsAt: number;
  estimatedMs: number;
  endedAt: number | null;
  result: string | null;
  description?: string | null;
  sha?: string;
  params?: Record<string, string>;
  applies?: { name: string; value: string }[];
  logText?: string;
  tnEdit?: Record<string, unknown>;
}

interface QueueItem {
  id: number;
  job: string;
  since: number;
  startsAt: number;
  build: number | null;
  params?: Record<string, string>;
}

const NOTE = "\u001b[8mha:////4AFakeNoteForTheDevFixtureOnly==\u001b[0m";

export function startFakeJenkins(opts: FakeJenkinsOptions = {}): FakeJenkins {
  const now = opts.now ?? (() => Date.now());
  const seedRunMs = opts.seedRunMs ?? 10 * 60_000;
  const triggeredRunMs = opts.triggeredRunMs ?? 20_000;
  const startDelayMs = opts.startDelayMs ?? 1500;
  const seedRunning = opts.seedRunning ?? "s1-deploy";
  const seedQueued = opts.seedQueued ?? "decabot-deploy";
  const jobs = structuredClone((capture as { jobs: Raw[] }).jobs);
  for (const j of jobs) if ((opts.disabled ?? APP_JOBS_OFF).includes(j.name)) j.buildable = false;
  const sec = opts.secrets;
  const tn = opts.tailnet;
  if (tn && !jobs.some((j) => j.name === tn.job)) {
    jobs.push({
      _class: "org.jenkinsci.plugins.workflow.job.WorkflowJob",
      name: tn.job,
      buildable: true,
      inQueue: false,
      queueItem: null,
      property: [{ parameterDefinitions: [{ name: "EDIT", type: "TextParameterDefinition" }] }],
      lastCompletedBuild: null,
      builds: [],
    });
  }
  if (sec && !jobs.some((j) => j.name === sec.job)) {
    jobs.push({
      _class: "org.jenkinsci.plugins.workflow.job.WorkflowJob",
      name: sec.job,
      buildable: true,
      inQueue: false,
      queueItem: null,
      property: [{ parameterDefinitions: [{ name: "VAR_NAME", type: "StringParameterDefinition" }, { name: "VAR_VALUE", type: "PasswordParameterDefinition" }, { name: "VAR_BATCH", type: "PasswordParameterDefinition" }] }],
      lastCompletedBuild: null,
      builds: [],
    });
  }
  const t0 = now();
  const newest = Math.max(...jobs.flatMap((j) => j.builds.map((b: Raw) => b.timestamp as number)));
  const shift = t0 - 2 * 3_600_000 - newest;
  for (const j of jobs) for (const b of j.builds) b.timestamp += shift;

  const runs: Running[] = [];
  const queue: QueueItem[] = [];
  let nextQueueId = 900;
  const lastNumber = (job: string) => Math.max(0, ...(jobs.find((j) => j.name === job)?.builds ?? []).map((b: Raw) => b.number as number), ...runs.filter((r) => r.job === job).map((r) => r.number));

  const startRun = (job: string, at: number, runMs: number, by: string, extra: Partial<Running> = {}): Running => {
    const r: Running = { job, number: lastNumber(job) + 1, startedAt: at, endsAt: at + runMs, estimatedMs: runMs, endedAt: null, result: null, ...extra };
    runs.push(r);
    byWho.set(`${job}#${r.number}`, by);
    return r;
  };
  const byWho = new Map<string, string>();
  if (jobs.some((j) => j.name === seedRunning)) startRun(seedRunning, t0 - 40_000, seedRunMs, "owner");
  if (jobs.some((j) => j.name === seedQueued)) queue.push({ id: nextQueueId++, job: seedQueued, since: t0 - 12_000, startsAt: Number.POSITIVE_INFINITY, build: null });

  let commits = 0;
  const fakeSha = () => (++commits).toString(16).padStart(40, "a");

  const settle = () => {
    const t = now();
    for (const r of [...runs]) {
      if (r.endedAt !== null || t < r.endsAt) continue;
      const failing = sec && r.job === sec.job && `${r.params?.VAR_VALUE ?? ""}${r.params?.VAR_BATCH ?? ""}`.includes("FAILME");
      Object.assign(r, { endedAt: r.endsAt, result: failing ? "FAILURE" : "SUCCESS" });
      if (tn && r.job === tn.job && r.params?.EDIT) {
        let edit: Record<string, unknown> = {};
        try {
          edit = JSON.parse(r.params.EDIT) as Record<string, unknown>;
        } catch {
          r.result = "FAILURE";
          r.logText = "refused: the EDIT parameter is not valid JSON\n";
          continue;
        }
        const verdict = tn.onEdit(edit);
        if (!verdict.ok) {
          r.result = "FAILURE";
          r.logText = `${verdict.message}\n`;
          continue;
        }
        const sha = fakeSha();
        if (edit.kind === "access" || edit.kind === "hosts_proposal") {
          const branch = `panel/tailnet-${String(edit.id)}`;
          r.description = `branch ${branch} ${sha}`;
          tn.onProposal(edit, sha, branch);
        } else {
          r.description = `commit ${sha}`;
          startRun(tn.applyJob, r.endsAt + 600, tn.deployRunMs ?? 8000, "panel-tailnet", { sha, tnEdit: edit });
        }
        continue;
      }
      if (tn && r.job === tn.applyJob && r.tnEdit && r.sha) {
        tn.onDeploy(r.tnEdit, r.sha);
        continue;
      }
      if (!sec) continue;
      if (r.job === sec.job && !failing && r.params) {
        const sha = fakeSha();
        r.description = `commit ${sha}`;
        startRun(sec.applyJob, r.endsAt + 600, sec.deployRunMs ?? 8000, "panel-secrets", {
          sha,
          applies: r.params.VAR_BATCH
            ? r.params.VAR_BATCH.split("\n").map((line) => ({ name: line.slice(0, line.indexOf("=")), value: line.slice(line.indexOf("=") + 1) }))
            : [{ name: r.params.VAR_NAME ?? "", value: r.params.VAR_VALUE ?? "" }],
        });
      } else if (r.job === sec.applyJob && r.applies) {
        for (const a of r.applies) sec.onApply(a.name, a.value);
      }
    }
    for (const q of queue) {
      if (q.build !== null || t < q.startsAt) continue;
      const isSecret = sec && q.job === sec.job;
      const isTailnet = tn && q.job === tn.job;
      q.build = startRun(q.job, q.startsAt, isSecret ? (sec.secretRunMs ?? 4000) : isTailnet ? (tn.runMs ?? 3000) : triggeredRunMs, "owner", q.params ? { params: q.params } : {}).number;
    }
  };

  const runningOf = (job: string, n: number) => runs.find((r) => r.job === job && r.number === n);
  const isBuilding = (r: Running) => r.endedAt === null;

  const rawRun = (r: Running): Raw => ({
    _class: "org.jenkinsci.plugins.workflow.job.WorkflowRun",
    number: r.number,
    building: isBuilding(r),
    result: r.result,
    timestamp: r.startedAt,
    duration: isBuilding(r) ? 0 : r.endedAt! - r.startedAt,
    estimatedDuration: r.estimatedMs,
    description: r.description ?? null,
    actions: [...(r.sha ? [{ lastBuiltRevision: { SHA1: r.sha } }] : []), { causes: [{ _class: "hudson.model.Cause$UserIdCause", shortDescription: `Started by user ${byWho.get(`${r.job}#${r.number}`) ?? "owner"}`, userId: "owner" }] }],
  });

  const jobJson = (j: Raw): Raw => {
    const mine = runs.filter((r) => r.job === j.name).map(rawRun);
    const pending = queue.find((q) => q.job === j.name && q.build === null);
    const builds = [...mine, ...j.builds].sort((a, b) => b.number - a.number).slice(0, 10);
    const done = builds.find((b) => !b.building);
    return {
      ...j,
      builds,
      inQueue: Boolean(pending),
      queueItem: pending
        ? { id: pending.id, why: "Waiting for next available executor", inQueueSince: pending.since, stuck: false, blocked: false, buildable: true }
        : null,
      lastCompletedBuild: done ? { number: done.number, result: done.result } : j.lastCompletedBuild,
    };
  };

  const consoleText = (job: string, n: number): { text: string; more: boolean } | null => {
    const r = runningOf(job, n);
    const seeded = jobs.find((j) => j.name === job)?.builds.find((b: Raw) => b.number === n);
    if (!r && !seeded) return null;
    const building = r ? isBuilding(r) : false;
    const result = r ? r.result : (seeded.result as string);
    const elapsed = r ? (building ? now() - r.startedAt : r.endedAt! - r.startedAt) : 0;
    const count = building ? 6 + Math.floor(elapsed / 700) : r ? 6 + Math.floor(elapsed / 700) : 48;
    if (r?.logText && !building) return { text: `Started by user owner${NOTE}\n${r.logText}Finished: FAILURE\n`, more: false };
    const lines = [`Started by user owner${NOTE}`, `Running in Durability level: MAX_SURVIVABILITY`, `[Pipeline] Start of Pipeline`, `[Pipeline] node`, `Running on built-in in /var/jenkins_home/workspace/${job}`, `[Pipeline] stage`];
    for (let i = 0; lines.length < count; i++) {
      const step = i % 6;
      lines.push(
        step === 0 ? `[Pipeline] { (Stage ${i / 6 + 1})` : step === 1 ? `+ ansible-playbook --check playbook.yml --tags step${i}` : step === 2 ? `\u001b[0;32mok: [s1] => (item=step${i})\u001b[0m` : step === 3 ? `\u001b[0;33mchanged: [s1] => task ${i}\u001b[0m` : step === 4 ? `PLAY RECAP: ok=${i} changed=0 failed=0` : `[Pipeline] }`,
      );
    }
    if (!building) lines.push("[Pipeline] End of Pipeline", `Finished: ${result ?? "SUCCESS"}`);
    return { text: `${lines.join("\n")}\n`, more: building };
  };

  const requests: FakeJenkins["requests"] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const path = u.pathname;
      requests.push({ method: req.method, path });
      if (!req.headers.get("authorization")?.startsWith("Basic ")) return new Response("Authentication required", { status: 403 });
      settle();
      if (req.method === "GET" && path === "/api/json") return Response.json({ _class: "hudson.model.Hudson", jobs: jobs.map(jobJson) });
      if (req.method === "GET" && path === "/computer/api/json") {
        return Response.json({ busyExecutors: runs.filter(isBuilding).length, totalExecutors: 2 });
      }
      let m = /^\/job\/([^/]+)\/api\/json$/.exec(path);
      if (m && req.method === "GET") {
        const j = jobs.find((x) => x.name === decodeURIComponent(m![1]!));
        if (!j) return new Response("Not Found", { status: 404 });
        const jj = jobJson(j);
        const last = jj.builds[0];
        return Response.json({ inQueue: jj.inQueue, buildable: jj.buildable, lastBuild: last ? { number: last.number, building: last.building } : null, property: j.property, builds: jj.builds });
      }
      m = /^\/job\/([^/]+)\/(build|buildWithParameters)$/.exec(path);
      if (m && req.method === "POST") {
        const job = decodeURIComponent(m[1]!);
        if (!jobs.some((x) => x.name === job)) return new Response("Not Found", { status: 404 });
        const params = m[2] === "buildWithParameters" ? Object.fromEntries(new URLSearchParams(await req.text())) : undefined;
        const q: QueueItem = { id: nextQueueId++, job, since: now(), startsAt: now() + startDelayMs, build: null, params };
        queue.push(q);
        return new Response(null, { status: 201, headers: { location: `${u.origin}/queue/item/${q.id}/` } });
      }
      m = /^\/queue\/item\/(\d+)\/api\/json$/.exec(path);
      if (m && req.method === "GET") {
        const q = queue.find((x) => x.id === Number(m![1]));
        if (!q) return new Response("Not Found", { status: 404 });
        return Response.json({ cancelled: false, why: q.build === null ? "Waiting for next available executor" : null, executable: q.build === null ? null : { number: q.build } });
      }
      m = /^\/job\/([^/]+)\/(\d+)\/api\/json$/.exec(path);
      if (m && req.method === "GET") {
        const r = runningOf(decodeURIComponent(m[1]!), Number(m[2]));
        const seeded = jobs.find((x) => x.name === decodeURIComponent(m![1]!))?.builds.find((b: Raw) => b.number === Number(m![2]));
        if (!r && !seeded) return new Response("Not Found", { status: 404 });
        return Response.json(r ? { building: isBuilding(r), result: r.result, description: r.description ?? null } : { building: false, result: seeded.result, description: null });
      }
      m = /^\/job\/([^/]+)\/(\d+)\/stop$/.exec(path);
      if (m && req.method === "POST") {
        const r = runningOf(decodeURIComponent(m[1]!), Number(m[2]));
        if (!r) return new Response("Not Found", { status: 404 });
        if (isBuilding(r)) Object.assign(r, { endedAt: now(), result: "ABORTED" });
        return new Response(null, { status: 302, headers: { location: `${u.origin}/job/${m[1]}/${m[2]}/` } });
      }
      m = /^\/job\/([^/]+)\/(\d+)\/logText\/progressiveText$/.exec(path);
      if (m && req.method === "GET") {
        const c = consoleText(decodeURIComponent(m[1]!), Number(m[2]));
        if (!c) return new Response("Not Found", { status: 404 });
        const bytes = Buffer.from(c.text);
        const start = Math.min(Math.max(Number(u.searchParams.get("start") ?? 0), 0), bytes.length);
        return new Response(bytes.subarray(start), {
          headers: { "content-type": "text/plain;charset=utf-8", "x-text-size": String(bytes.length), ...(c.more ? { "x-more-data": "true" } : {}) },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    runApply: (sha, edit) => {
      if (tn) startRun(tn.applyJob, now(), tn.deployRunMs ?? 8000, "panel-tailnet", { sha, tnEdit: edit });
    },
    requests,
    stop: async () => {
      await server.stop(true);
    },
  };
}
