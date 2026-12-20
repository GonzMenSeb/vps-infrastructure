import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launch } from "./cdp";

const base = process.argv[2] ?? "http://localhost:3000";
const out = resolve(process.argv[3] ?? "tests/screens-tailnet");
const control = (process.env.TAILNET_CONTROL ?? readFileSync("/tmp/tailnet-control-url", "utf8")).trim();
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const WIDTHS = [1440, 390];

mkdirSync(out, { recursive: true });
const ctl = (path: string) => fetch(`${control}${path}`, { method: "POST" }).then((r) => r.json());
const browser = await launch();
const page = await browser.page();
await page.goto(`${base}/auth/dev?next=/`, 1440);

const on = (name: string) => !only || only.test(name);
const settle = (ms = 900) => Bun.sleep(ms);
const quote = (v: string) => JSON.stringify(v);

async function shoot(name: string, url: string, before?: string, wait = 600) {
  if (!on(name)) return;
  for (const w of WIDTHS) {
    page.logs.length = 0;
    await page.goto(url, w);
    if (before) {
      await page.eval(before);
      await settle(300);
    }
    await settle(wait);
    const overflow = await page.eval<number>("document.documentElement.scrollWidth - window.innerWidth");
    const file = join(out, `${name}-${w}.png`);
    await page.screenshot(file, w);
    console.log(`${file}${overflow > 0 ? ` horizontal-overflow=${overflow}px` : ""}`);
    for (const l of new Set(page.logs)) console.log(`  ${l}`);
  }
}

const post = (action: string, fields: Record<string, string | string[]>) => `(() => {
  const f = document.createElement("form");
  f.method = "post"; f.action = ${quote(action)}; f.setAttribute("data-turbo", "false");
  const add = (n, v) => { const i = document.createElement("input"); i.type = "hidden"; i.name = n; i.value = v; f.appendChild(i); };
  add("_csrf", document.querySelector('input[name="_csrf"]').value);
  for (const [k, v] of Object.entries(${JSON.stringify(fields)})) for (const x of [].concat(v)) add(k, x);
  document.body.appendChild(f); f.requestSubmit();
})()`;

async function shootPost(name: string, from: string, action: string, fields: Record<string, string | string[]>, wait = 1200) {
  if (!on(name)) return;
  for (const w of WIDTHS) {
    page.logs.length = 0;
    await page.goto(`${base}${from}`, w);
    await page.eval(post(action, fields));
    await settle(wait);
    const file = join(out, `${name}-${w}.png`);
    const overflow = await page.eval<number>("document.documentElement.scrollWidth - window.innerWidth");
    await page.screenshot(file, w);
    console.log(`${file}${overflow > 0 ? ` horizontal-overflow=${overflow}px` : ""}`);
    for (const l of new Set(page.logs)) console.log(`  ${l}`);
  }
}

const openAll = "document.querySelectorAll('details').forEach((d) => (d.open = true))";
const openFirst = "document.querySelector('details').open = true";

await ctl("/scenario/mixed");
await shoot("01-devices-mixed", `${base}/tailnet`);
await shoot("02-devices-attention-explained", `${base}/tailnet?all=1`, "document.querySelector('.vp-li details, details.vp-li, details')?.setAttribute('open','')");
await shoot("03-devices-host-detail", `${base}/tailnet?open=w1`);
await shoot("04-devices-sources", `${base}/tailnet?details=1`);
await ctl("/scenario/clear");
await shoot("05-devices-all-clear", `${base}/tailnet`);
await ctl("/scenario/outage");
await settle(2500);
await shoot("06-devices-observer-outage", `${base}/tailnet`, undefined, 800);
await ctl("/scenario/clear");
for (let i = 0; i < 6; i++) {
  await page.goto(`${base}/tailnet`, 1440);
  await settle(4000);
}

if (!only || only.test("40-")) {
  await ctl("/scenario/mixed");
  for (let i = 0; i < 3; i++) {
    await page.goto(`${base}/tailnet`, 1440);
    await settle(3500);
  }
  await shoot("40-hosts-strip-w1-drift", `${base}/hosts/w1`);
  await ctl("/scenario/clear");
  for (let i = 0; i < 3; i++) {
    await page.goto(`${base}/tailnet`, 1440);
    await settle(3500);
  }
  await shoot("41-hosts-strip-s1-healthy", `${base}/hosts/s1`);
}

const Q = "src=group:operators&dst=w1&service=ssh&user=ubuntu";
await shoot("07-access-allowed", `${base}/tailnet/access?${Q}`);
await shoot("08-access-why", `${base}/tailnet/access?${Q}&why=1`);
await shoot("09-access-blocked-root", `${base}/tailnet/access?src=group:operators&dst=w1&service=ssh&user=root&why=1`);
await shoot("10-access-legacy-only", `${base}/tailnet/access?src=w1&dst=s1&service=https&why=1`);
await shoot("11-access-reach", `${base}/tailnet/access?${Q}&panel=reach&from=group:operators`);
await shoot("12-access-rules", `${base}/tailnet/access?${Q}&panel=rules`);
await shoot("13-access-add-rule", `${base}/tailnet/access?${Q}&panel=add`);

await shoot("14-settings-w1", `${base}/tailnet/hosts/w1/settings`);
await shoot("15-settings-jenkins", `${base}/tailnet/hosts/jenkins/settings`);

const keys = { kind: "hosts", host: "jenkins", name: "jenkins", tags: "tag:ci", ssh_mode: "openssh", accept_dns: "on", critical_days: "7" };
await shootPost("16-review-host-change", "/tailnet/hosts/jenkins/settings", "/tailnet/review", { ...keys, warn_days: "25" });
await shootPost("17-review-lockout-acknowledged", "/tailnet/hosts/w1/settings", "/tailnet/review", { kind: "hosts", host: "w1", name: "w1", tags: "tag:agent", ssh_mode: "tailscale", accept_dns: "on", warn_days: "30", critical_days: "7", lockout_ack: "on" });
await shootPost("18-review-add-rule", "/tailnet/access?panel=add", "/tailnet/review", { kind: "access", op: "add_grant", src: "tag:ci", dst: "tag:production", proto: "tcp", ports: "8443", reason: "CI reaches the production admin port" });
await shootPost("19-review-revoke-lockout-blocked", "/tailnet/access?panel=rules", "/tailnet/review", { kind: "access", op: "revoke", rule: "operators-ssh-agent", reason: "tidy" });
await shootPost("20-review-revoke-ci-grant", "/tailnet/access?panel=rules", "/tailnet/review", { kind: "access", op: "revoke", rule: "ci-deploy-production", reason: "CI no longer deploys over the tailnet" });
await shootPost("21-review-revoke-half-capy", "/tailnet/access?panel=rules", "/tailnet/review", { kind: "access", op: "revoke", rule: "capy-to-production-ssh,capy-ssh-production-user", reason: "retire the Capy route" });

await ctl("/scenario/mixed");
await settle(2500);
await shoot("22-workflow-replace-name-conflict", `${base}/tailnet/workflow?host=s1`);
await shoot("23-workflow-renew-key", `${base}/tailnet/workflow?host=jenkins&mode=renew`);
await ctl("/scenario/clear");
await settle(2500);
await shoot("24-workflow-enroll-done", `${base}/tailnet/workflow?host=w1&mode=enroll`);

async function submitFrom(from: string, fields: Record<string, string | string[]>) {
  await page.goto(`${base}${from}`, 1440);
  await page.eval(post("/tailnet/review", fields));
  await settle(1200);
  await page.eval(`(() => { const a = document.querySelector('input[name="ack"]'); if (a) a.checked = true; document.querySelector('form[action="/tailnet/submit"]').requestSubmit(); })()`);
  await settle(1500);
}

if (!only || only.test("30-")) {
  await ctl("/scenario/clear");
  await settle(2500);
  await submitFrom("/tailnet/hosts/jenkins/settings", { ...keys, warn_days: "28" });
  await shoot("30-changes-host-queued", `${base}/tailnet/changes`, undefined, 400);
  await settle(9000);
  await shoot("31-changes-host-verified", `${base}/tailnet/changes`);
  await submitFrom("/tailnet/hosts/w1/settings", { kind: "hosts", host: "w1", name: "w1", tags: "tag:agent", ssh_mode: "openssh", accept_dns: "on", warn_days: "21", critical_days: "7" });
  await settle(7000);
  await shoot("32-changes-observe-mode-applied", `${base}/tailnet/changes`);
  await submitFrom("/tailnet/access?panel=add", { kind: "access", op: "add_grant", src: "tag:ci", dst: "tag:production", proto: "tcp", ports: "8443", reason: "CI reaches the production admin port" });
  await settle(7000);
  await shoot("33-changes-waiting-for-github", `${base}/tailnet/changes`);
  await ctl("/merge");
  await settle(4500);
  await shoot("34-changes-merged-not-applied", `${base}/tailnet/changes`);
  await ctl("/apply");
  await settle(3500);
  await shoot("35-changes-applied-awaiting-checks", `${base}/tailnet/changes`);
  await ctl("/verify");
  await settle(5500);
  await shoot("36-changes-verified", `${base}/tailnet/changes?open=1`);
  const id = await page.eval<string>("(document.querySelector('form[action*=\"/revert\"]')?.getAttribute('action') ?? '')");
  if (id) await shootPost("37-review-revert", "/tailnet/changes", id, {});
  await ctl("/stale");
  await submitFrom("/tailnet/hosts/jenkins/settings", { ...keys, warn_days: "26" });
  await settle(9000);
  await shoot("38-changes-failed-stale", `${base}/tailnet/changes`);
  await ctl("/rerender");
  await ctl("/scenario/mixed");
  await settle(3000);
  await submitFrom("/tailnet/hosts/jenkins/settings", { ...keys, warn_days: "24" });
  await settle(16000);
  await shoot("39-changes-applied-not-verified", `${base}/tailnet/changes`);
}

if (!only || only.test("42-")) {
  await ctl("/rerender");
  await ctl("/scenario/clear");
  for (let i = 0; i < 3; i++) {
    await page.goto(`${base}/tailnet`, 1440);
    await settle(3500);
  }
  await submitFrom("/tailnet/hosts/jenkins/settings", { ...keys, warn_days: "30", shields_up: "on", lockout_ack: "on" });
  await settle(7000);
  await shoot("42-changes-host-proposal-waiting-for-github", `${base}/tailnet/changes`);
  await ctl("/merge");
  await settle(2500);
  await shoot("43-changes-host-proposal-merged-waiting-for-deploy", `${base}/tailnet/changes`, undefined, 200);
  await settle(9000);
  await shoot("44-changes-host-proposal-verified", `${base}/tailnet/changes`);
}

await browser.close();
