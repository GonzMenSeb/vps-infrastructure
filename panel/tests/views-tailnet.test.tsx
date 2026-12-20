import { describe, expect, test } from "bun:test";
import { Layout } from "../src/views/layout";
import {
  AccessFrame,
  AccessPage,
  ChangesFrame,
  ChangesPage,
  DevicesFrame,
  DevicesPage,
  ReviewPage,
  SettingsPage,
  TAILNET_PATH,
  WorkflowFrame,
  WorkflowPage,
} from "../src/views/tailnet";
import * as F from "./tailnet-vm-fixtures";
import { chrome, render, styleAttrs } from "./views-fixtures";

const join = (...parts: string[]) => parts.join("");
const BANNED = [
  join("infra/tailnet/", "policy"),
  join("tailscale", "_acl"),
  join("TAILSCALE_OAUTH", "_CLIENT"),
  join("TAILNET_RECORD", "_CMD"),
  join("TAILNET_POLICY", "_ENV"),
  join("TAILNET_STATE", "_DIR"),
  join("policy", ".env"),
  join("state/tailnet", "-policy"),
  join("APPROVE_PLAN", "_SHA256"),
  join("guard", "-apply"),
  join("infra/tailnet/", "enroll"),
  join("mint", "_key"),
  join("replace", ".py"),
  join("tailnet", "_api"),
  join("promote", "-playbook"),
  join("tailscale-enroll", "-playbook"),
];

const forms = (html: string) => [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map((m) => m[0]);
const postForms = (html: string) => forms(html).filter((f) => /^<form[^>]*method="post"/.test(f));
const names = (html: string) => [...html.matchAll(/<(?:input|select|textarea)\b[^>]*\sname="([^"]+)"/g)].map((m) => m[1]!);
const tones = (html: string) => [...html.matchAll(/class="vp-state ([a-z]+)"/g)].map((m) => m[1]!);
const without = (html: string, tag: string) => html.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, "g"), "");
const section = (html: string, label: string) => {
  const at = html.indexOf(`aria-label="${label}"`);
  return html.slice(at, html.indexOf("</section>", at));
};

async function everyPage(): Promise<Record<string, string>> {
  const pages: Record<string, unknown> = {
    "devices mixed": <DevicesPage chrome={chrome} vm={F.devicesMixed()} />,
    "devices open": <DevicesPage chrome={chrome} vm={{ ...F.devicesMixed(), detailsOpen: true }} />,
    "devices clear": <DevicesPage chrome={chrome} vm={F.devicesAllClear()} />,
    "devices outage": <DevicesPage chrome={chrome} vm={F.devicesOutage()} />,
    "access allowed": <AccessPage chrome={chrome} vm={F.accessAllowed()} />,
    "access blocked": <AccessPage chrome={chrome} vm={F.accessBlocked()} />,
    "access uncertain": <AccessPage chrome={chrome} vm={F.accessUncertain()} />,
    "access port": <AccessPage chrome={chrome} vm={F.accessPort()} />,
    "access reach": <AccessPage chrome={chrome} vm={F.accessAllowed("reach")} />,
    "access rules": <AccessPage chrome={chrome} vm={F.accessAllowed("rules")} />,
    "access add": <AccessPage chrome={chrome} vm={F.accessAllowed("add")} />,
    settings: <SettingsPage chrome={chrome} vm={F.settingsVm()} />,
    "settings error": <SettingsPage chrome={chrome} vm={F.settingsVm({}, "The warning threshold must be higher than the critical one.")} />,
    "review default": <ReviewPage chrome={chrome} vm={F.reviewDefault()} />,
    "review lockout": <ReviewPage chrome={chrome} vm={F.reviewLockout()} />,
    "review stale": <ReviewPage chrome={chrome} vm={F.reviewStale()} />,
    "review writes off": <ReviewPage chrome={chrome} vm={F.reviewWritesOff()} />,
    "review ack": <ReviewPage chrome={chrome} vm={F.reviewNeedsAck()} />,
    "review revert": <ReviewPage chrome={chrome} vm={F.reviewRevert()} />,
    "changes queued": <ChangesPage chrome={chrome} vm={F.changesQueued()} />,
    "changes applied": <ChangesPage chrome={chrome} vm={F.changesApplied()} />,
    "changes verified": <ChangesPage chrome={chrome} vm={F.changesVerified()} />,
    "changes failed": <ChangesPage chrome={chrome} vm={F.changesFailed()} />,
    "changes idle": <ChangesPage chrome={chrome} vm={F.changesIdle()} />,
    "workflow replace": <WorkflowPage chrome={chrome} vm={F.workflowReplace()} />,
    "workflow enroll": <WorkflowPage chrome={chrome} vm={F.workflowEnroll()} />,
    "workflow none": <WorkflowPage chrome={chrome} vm={F.workflowNone()} />,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(pages)) out[k] = await render(v);
  return out;
}

describe("tailnet views: the rules every page follows", () => {
  test("no inline style, no inline event handler, no script, no javascript: link", async () => {
    for (const [name, html] of Object.entries(await everyPage())) {
      expect({ name, styles: styleAttrs(html) }).toEqual({ name, styles: [] });
      expect({ name, handlers: html.match(/\son[a-z]+=/g) ?? [] }).toEqual({ name, handlers: [] });
      expect({ name, inlineScripts: [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>/g)].map((m) => m[0]) }).toEqual({ name, inlineScripts: [] });
      expect(html).not.toContain("javascript:");
    }
  });

  test("every post form carries the csrf token", async () => {
    let seen = 0;
    for (const [name, html] of Object.entries(await everyPage())) {
      for (const f of postForms(html)) {
        seen++;
        expect({ name, csrf: f.includes('name="_csrf" value="csrf-token"') }).toEqual({ name, csrf: true });
      }
    }
    expect(seen).toBeGreaterThan(20);
  });

  test("nothing printed names the policy or enrollment tooling", async () => {
    for (const [name, html] of Object.entries(await everyPage())) {
      for (const s of BANNED) expect({ name, s, hit: html.includes(s) }).toEqual({ name, s, hit: false });
    }
  });

  test("the new sources do not contain those names either", async () => {
    const files = ["src/views/tailnet.tsx", "src/views/tailnet-kit.tsx", "src/views/tailnet-review.tsx", "src/views/tailnet-flow.tsx", "public/app.css", "public/controllers/autosubmit.js", "tests/tailnet-vm-fixtures.ts", "tests/views-tailnet.test.tsx"];
    for (const f of files) {
      const text = await Bun.file(f).text();
      for (const s of BANNED) expect({ f, s, hit: text.includes(s) }).toEqual({ f, s, hit: false });
    }
  });

  test("the live pages are one Turbo frame, and the others have none", async () => {
    const pages = await everyPage();
    for (const [name, html] of Object.entries(pages)) {
      const live = name.startsWith("settings") || name.startsWith("review") ? 0 : 1;
      expect({ name, frames: (html.match(/<turbo-frame id="live"/g) ?? []).length }).toEqual({ name, frames: live });
    }
    expect(await render(<DevicesFrame vm={F.devicesMixed()} />)).toMatch(/^<turbo-frame id="live" refresh="morph" target="_top">/);
    expect(await render(<WorkflowFrame vm={F.workflowReplace()} />)).toContain("data-rail-state");
  });

  test("every disclosure is a native details element that keeps its own state key", async () => {
    for (const [name, html] of Object.entries(await everyPage())) {
      const opens = [...html.matchAll(/<details\b[^>]*>/g)].map((m) => m[0]);
      for (const d of opens) expect({ name, d, keyed: /\sdata-k="tn:[^"]+"/.test(d) }).toEqual({ name, d, keyed: true });
      expect(html).not.toContain("aria-expanded");
    }
  });

  test("the shell has the crumb, the environment chip, the tab bar and the banner", async () => {
    const html = await render(<DevicesFrame vm={F.devicesOutage()} />);
    expect(html).toContain('<nav class="crumb" aria-label="Breadcrumb">');
    expect(html).toContain("Rehearsal tailnet");
    expect(html).toContain('<nav class="tabs tn-tabs" aria-label="Tailnet sections">');
    expect(html).toContain('<a href="/tailnet" aria-current="page">Devices</a>');
    expect(html).toContain(`href="${TAILNET_PATH.access}"`);
    expect(html).toContain(`href="${TAILNET_PATH.changes}"`);
    expect(html).toContain('role="status"><span class="ic" aria-hidden="true">!</span>');
    expect(html).toContain("Tailnet data is 31 minutes old.");
    const busy = await render(<DevicesFrame vm={F.devicesMixed()} />);
    expect(busy).toContain('<span class="chip info tn-count" title="1 in flight">1</span>');
    expect(await render(<DevicesFrame vm={F.devicesAllClear()} />)).not.toContain("tn-count");
  });
});

describe("rail", () => {
  test("Tailnet sits right after Hosts, links to /tailnet and is current on its pages", async () => {
    const html = await render(<Layout title="x" login="operator-a" csrf="c" current="tailnet" refresh={false} />);
    const items = [...html.matchAll(/<a class="nav" href="([^"]+)"[^>]*>([A-Za-z]+)/g)].map((m) => [m[2], m[1]]);
    expect(items.map((i) => i[0]).slice(0, 4)).toEqual(["Overview", "Hosts", "Tailnet", "Services"]);
    expect(items[2]).toEqual(["Tailnet", "/tailnet"]);
    expect(html).toContain('<a class="nav" href="/tailnet" aria-current="page">Tailnet</a>');
    expect(html).toContain('<script src="/public/controllers/autosubmit.js" defer=""></script>');
    const page = await render(<DevicesPage chrome={chrome} vm={F.devicesMixed()} />);
    expect(page).toContain('<a class="nav" href="/tailnet" aria-current="page">Tailnet</a>');
    expect(page).toContain('<a class="nav" href="/hosts/s1">Hosts</a>');
  });
});

describe("devices", () => {
  test("one summary line, the next actions, one line per host, one detail open", async () => {
    const html = await render(<DevicesFrame vm={F.devicesMixed()} />);
    expect(html).toContain("3 things need attention");
    expect(html).toContain("Observed 2 min ago · repository a3f9c1e");
    expect(html).toContain('<span class="vp-state bad"><i></i>Attention</span>');
    expect(html).toContain('<summary class="vp-sum">');
    const lines = section(html, "Needs attention");
    expect((lines.match(/<li class="vp-li">/g) ?? []).length).toBe(2);
    expect(lines).toContain('<a class="vp-btn p" href="/tailnet/workflow?host=s1&amp;mode=replace">Start replacement</a>');
    expect(lines).toContain('<a class="vp-btn" href="/tailnet/hosts/w1/settings">Match the repository</a>');
    expect((lines.match(/class="vp-btn p"/g) ?? []).length).toBe(1);
    expect(lines).toContain('<span class="vp-chev" aria-hidden="true">›</span>');
    expect(lines).toContain("The name s1 belongs to device n-1b09d8");
    expect(lines).toContain("desired s1 → n-1b09d8");
    expect(lines).toContain('<a class="vp-btn" href="/tailnet/changes">Open the observer log</a>');
    expect(html).toContain('<a class="vp-btn lnk" href="/tailnet?all=1">Show 1 more</a>');
    const hosts = section(html, "Hosts");
    expect((hosts.match(/<li class="vp-li">/g) ?? []).length).toBe(3);
    expect(hosts).toContain('data-k="tn:h:s1" open=""');
    expect(hosts).not.toContain('data-k="tn:h:w1" open');
    expect(hosts).toContain("Name conflict");
    expect(hosts).toContain("Name: repository s1, observed s1-1");
    expect(hosts).toContain("Who can reach it?");
    expect(hosts).toContain('<a class="vp-btn" href="/tailnet/workflow?host=s1&amp;mode=replace">Replace this host</a>');
    expect(hosts.match(/Replace this host/g)?.length).toBe(1);
    expect(hosts).toContain('<span class="vp-state warn"><i></i>Key expires in 9 d</span>');
    expect(html).toContain("Personal devices and an employer-managed host are never listed here.");
    expect(html).toContain('<a class="btn" href="/tailnet/workflow">Add or replace a host</a>');
  });

  test("details hold the data sources and the status words", async () => {
    const html = await render(<DevicesFrame vm={{ ...F.devicesMixed(), detailsOpen: true }} />);
    expect(html).toContain('data-k="tn:details" open=""');
    const d = section(html, "Data sources and status words");
    for (const t of ["Desired", "Observed", "Peer checks", "Repository main @ a3f9c1e", "1 failed", "2 stale"]) expect(d).toContain(t);
    for (const t of ["Online", "Offline", "Unknown", "Allowed, not tested", "Stale", "Not testable here"]) expect(d).toContain(`<i></i>${t}</span>`);
    expect(d).toContain("Last check over 24 h ago; not a pass, not a failure.");
    expect(await render(<DevicesFrame vm={F.devicesMixed()} />)).not.toContain('data-k="tn:details" open');
  });

  test("the settings behind a host sit under Show all settings and a drift is not drawn as in sync", async () => {
    const html = await render(<DevicesFrame vm={F.devicesMixed()} />);
    const all = html.slice(html.indexOf('data-k="tn:all:s1"'));
    expect(all).toContain("Show all settings");
    expect(all).toContain('<tr class="vp-mismatch"><td>Name</td><td data-l="Repository">s1</td><td data-l="Observed">s1-1</td>');
    expect(all).toContain('<span class="vp-state warn"><i></i>Differs</span>');
    expect(all).toContain('<span class="vp-state unknown"><i></i>Unknown</span>');
    expect(all).toContain('<span class="vp-state lock"><i></i>Not managed</span>');
    expect(all).toContain('<span class="vp-state ok"><i></i>In sync</span>');
  });

  test("all clear shows no attention list and no primary action", async () => {
    const html = await render(<DevicesFrame vm={F.devicesAllClear()} />);
    expect(html).toContain("Everything is in order");
    expect(html).not.toContain("Needs attention");
    expect(html).not.toContain('class="vp-btn p"');
    expect(html).not.toContain("Show 0 more");
    expect(tones(section(html, "Hosts")).filter((t) => t === "ok").length).toBeGreaterThan(0);
  });

  test("an unknown or stale snapshot is never drawn as ok", async () => {
    const html = await render(<DevicesFrame vm={F.devicesOutage()} />);
    const bar = html.slice(html.indexOf('<summary class="vp-sum">'), html.indexOf("</summary>"));
    expect(bar).toContain('<span class="vp-state stale"><i></i>Stale</span>');
    expect(bar).toContain("Showing a stale snapshot");
    expect(tones(bar)).not.toContain("ok");
    const hosts = section(html, "Hosts");
    expect(new Set(tones(hosts))).toEqual(new Set(["unknown", "stale"]));
    expect(hosts).not.toContain("In sync");
    expect(hosts).not.toContain("Healthy");
    expect(section(html, "Needs attention")).toContain("Retry observer");
    expect(html).toContain('<span class="vp-state bad"><i></i>Stale · 31 min old</span>');
    for (const tone of ["unknown", "stale", "untested", "off", "lock"] as const) {
      const vm = F.devicesMixed();
      const out = await render(<DevicesFrame vm={{ ...vm, summary: { ...vm.summary, badge: { tone, label: "Probe" } } }} />);
      expect(out).toContain(`<span class="vp-state ${tone}"><i></i>Probe</span>`);
      expect(out).not.toContain('<span class="vp-state ok"><i></i>Probe</span>');
    }
  });
});

describe("access", () => {
  test("a GET question with an Ask button, one verdict and one reason", async () => {
    const html = await render(<AccessFrame vm={F.accessAllowed()} />);
    const form = forms(html)[0]!;
    expect(form).toContain('method="get" action="/tailnet/access"');
    expect(form).toContain('data-controller="autosubmit"');
    expect(names(form)).toEqual(["src", "dst", "service", "user"]);
    expect(form).toContain('<option value="jenkins" selected="">jenkins</option>');
    expect(form).toContain('<option value="deploy" selected="">deploy</option>');
    expect(form).toContain('<option value="root" disabled="">root: never from the panel</option>');
    expect(form).toContain('data-action="change-&gt;autosubmit#submit"');
    expect(form).toContain('<button type="submit" class="vp-btn p tn-ask-go">Ask</button>');
    expect(form).toContain('class="vp-ask n4"');
    expect(html).toContain('<div class="big ok" aria-hidden="true">✓</div>');
    expect(html).toContain("<h2>Allowed and confirmed</h2>");
    expect(html).toContain("<p>Allowed by G3. A live check passed 2 h ago.</p>");
    expect(html).toContain('role="status" aria-live="polite"');
    expect(html).not.toContain("<script");
  });

  test("the port and account fields only exist when the VM asks for them", async () => {
    const port = await render(<AccessFrame vm={F.accessPort()} />);
    expect(names(forms(port)[0]!)).toEqual(["src", "dst", "service", "port"]);
    expect(port).toContain('class="vp-ask n4"');
    expect(port).toContain('value="8443"');
    const blocked = await render(<AccessFrame vm={F.accessBlocked()} />);
    expect(names(forms(blocked)[0]!)).toEqual(["src", "dst", "service"]);
    expect(blocked).toContain('class="vp-ask n3"');
  });

  test("blocked and uncertain verdicts keep their own tone", async () => {
    const blocked = await render(<AccessFrame vm={F.accessBlocked()} />);
    expect(blocked).toContain('<div class="big bad" aria-hidden="true">⊘</div>');
    expect(blocked).toContain("No rule connects Personal devices to s1 for HTTPS.");
    expect(blocked).toContain("PT-05 passed.");
    const unc = await render(<AccessFrame vm={F.accessUncertain()} />);
    expect(unc).toContain('<div class="big unk" aria-hidden="true">?</div>');
    expect(unc).not.toContain('class="big ok"');
    expect(unc).toContain("only the existence of the rule is known");
    const warn = await render(<AccessFrame vm={{ ...F.accessAllowed(), verdict: F.accessBase().verdict }} />);
    expect(warn).toContain('<div class="big warn" aria-hidden="true">◇</div>');
    expect(warn).toContain("Allowed, not live-tested");
  });

  test("Why? is a disclosure with the rules, the evidence and what the data cannot establish", async () => {
    const open = await render(<AccessFrame vm={F.accessAllowed()} />);
    expect(open).toContain('<details class="tn-why" data-k="tn:why" open="">');
    expect(open).toContain('<summary class="vp-btn">Why?</summary>');
    for (const t of ["Rules that permit it", "Deployments to production", "Evidence", "Live check", "What the data can&#39;t establish", "ubuntu is accepted depends on sshd settings"]) expect(open).toContain(t);
    const closed = await render(<AccessFrame vm={F.accessBase()} />);
    expect(closed).toContain('<details class="tn-why" data-k="tn:why">');
    expect(without(open, "details")).not.toContain("Deployments to production");
  });

  test("three secondary entries, one open at a time", async () => {
    const none = await render(<AccessFrame vm={F.accessAllowed()} />);
    expect(none).toContain("What can w1 reach");
    expect(none).toContain("Rules · 5");
    expect(none).toContain('<a href="/tailnet/access?src=personal&amp;dst=w1&amp;service=ssh&amp;user=ubuntu&amp;panel=add">Add a rule</a>');
    expect(none).not.toContain('aria-current="true"');
    expect(none).not.toContain("aria-label=\"Access rules\"");
    for (const [panel, label] of [["reach", "What a source can reach"], ["rules", "Access rules"], ["add", "Add a rule"]] as const) {
      const html = await render(<AccessFrame vm={F.accessAllowed(panel)} />);
      expect(html).toContain(`<section class="panel" aria-label="${label}">`);
      expect((html.match(/aria-current="true"/g) ?? []).length).toBe(1);
      expect(html).toContain(`panel=${panel}" aria-current="true">`);
    }
  });

  test("what a source can reach is a table of rows that open the explanation", async () => {
    const html = await render(<AccessFrame vm={F.accessAllowed("reach")} />);
    const panel = section(html, "What a source can reach");
    expect(panel).toContain("<h2>What can w1 reach?</h2>");
    expect(panel).toContain('method="get" action="/tailnet/access"');
    expect(names(panel)).toEqual(["panel", "src", "dst", "service", "user", "from"]);
    expect(panel).toContain('<a class="rowlink" href="/tailnet/access?src=w1&amp;dst=s1&amp;service=ssh&amp;user=ubuntu"><b class="nm">s1</b></a>');
    expect(panel).toContain('<td data-l="Allowed by"><span class="rid">X1</span></td>');
    expect(panel).toContain('<span class="vp-state stale"><i></i>Stale · 26 h ago</span>');
    expect(panel).toContain('<span class="vp-state untested"><i></i>Not tested</span>');
    expect(panel).toContain("Not allowed at all: Personal devices.");
    expect(panel).toContain('<option value="w1" selected="">w1</option>');
  });

  test("the rules list revokes through a post form and locks what cannot be revoked", async () => {
    const html = await render(<AccessFrame vm={F.accessAllowed("rules")} />);
    const panel = section(html, "Access rules");
    expect(panel).toContain("5 rules · exceptions expire on their own");
    const posts = postForms(panel);
    expect(posts.length).toBe(1);
    expect(posts[0]).toContain('action="/tailnet/review"');
    expect(names(posts[0]!)).toEqual(["_csrf", "kind", "op", "rule", "reason"]);
    expect(posts[0]).toContain('name="rule" value="x1"');
    expect(posts[0]).toContain('<button type="submit" class="vp-btn d" aria-label="Revoke X1: Copy a session archive during the s1 move">Revoke</button>');
    expect(panel).toContain('<span class="vp-state lock" title="Removing or narrowing this rule would lock operators out"><i></i>Protected</span>');
    expect(panel).toContain("Owned by the policy maintainers.");
    expect(panel).toContain('<span class="vp-state lock"><i></i>Locked</span>');
    expect(panel).toContain("Expires in 2 d 15 h");
    expect(panel).toContain('<span class="vp-state warn"><i></i>Exception</span>');
    const queued = await render(<AccessFrame vm={{ ...F.accessAllowed("rules"), pendingNote: "C-0141 is waiting for approval." }} />);
    expect(queued).toContain("C-0141 is waiting for approval.");
  });

  test("the add form posts one field set to the review route", async () => {
    const html = await render(<AccessFrame vm={F.accessAllowed("add")} />);
    const form = postForms(section(html, "Add a rule"))[0]!;
    expect(form).toContain('action="/tailnet/review"');
    expect(form).toContain("data-refresh-hold");
    expect(names(form)).toEqual(["_csrf", "kind", "op", "src", "dst", "reason", "proto", "ports", "users", "action", "check_period"]);
    expect(form).toContain('name="kind" value="access"');
    expect(form).toContain('<option value="add_grant">Network port</option>');
    expect(form).toContain('<option value="add_ssh_rule">SSH login</option>');
    expect(form).toContain('name="reason" required="" maxlength="120"');
    expect(form).toContain("Only for a network port");
    expect(form).toContain("Only for an SSH login");
    expect(form).toContain("Wildcard destinations and root are not available from the panel.");
    expect(form).toContain('<button type="submit" class="btn primary">Review rule</button>');
  });
});

describe("settings", () => {
  test("one host, one card, four fields, advanced and under the hood", async () => {
    const html = await render(<SettingsPage chrome={chrome} vm={F.settingsVm()} />);
    const form = postForms(html).find((f) => f.includes("tn-settings-form"))!;
    expect(form).toContain('action="/tailnet/review"');
    expect(names(form)).toEqual(["_csrf", "kind", "host", "ssh_mode", "accept_dns", "shields_up", "warn_days", "critical_days", "name", "tags", "tags", "tags", "lockout_ack"]);
    expect(form).toContain('name="host" value="w1"');
    expect(form).toContain('name="kind" value="hosts"');
    expect(form).toContain('<option value="openssh" selected="">OpenSSH</option>');
    expect(form).toContain('<option value="tailscale">Tailscale SSH</option>');
    expect(form).toMatch(/name="accept_dns" value="on" checked=""/);
    expect(form).not.toMatch(/name="shields_up" value="on" checked/);
    expect(form).toContain('name="warn_days" min="1" max="3650" value="14"');
    expect(form).toContain('name="critical_days" min="1" max="3650" value="7"');
    expect(form).toContain('name="name" value="w1"');
    expect(form).toContain('<input type="checkbox" name="tags" value="tag:agent" checked=""/>');
    expect(form).toContain('<input type="checkbox" name="tags" value="tag:ci"/>');
    expect(form).toContain('<span class="vp-state stale"><i></i>Legacy</span>');
    expect(form).toContain('<input type="checkbox" name="lockout_ack" value="on"/>');
    expect(form).toContain('<button type="submit" class="btn primary">Review change</button>');
    expect(form).toContain("Observed Tailscale SSH is on; the repository says off.");
    expect(form).toContain('<details class="vp-adv" data-k="tn:adv">');
    expect(form).toContain('<details class="vp-hood" data-k="tn:hood">');
    expect(form).toContain("<td>tailscale_hostname</td><td>w1</td>");
    expect(form).toContain("File host_vars/w1.yml at a3f9c1e.");
    expect(form).toContain("Routing and exit-node duties are never editable here.");
    expect(form).toContain("Adopted host: the next deploy converges the setting on the host.");
    expect(html).toContain('<a href="/tailnet/hosts/s1/settings">s1</a>');
    expect(html).toContain('<a href="/tailnet/hosts/w1/settings" aria-current="true">w1</a>');
    expect(html).not.toContain("<turbo-frame");
  });

  test("a server error is shown and a current value outside the list is kept", async () => {
    const html = await render(<SettingsPage chrome={chrome} vm={F.settingsVm({ values: { ...F.settingsVm().form.values, sshMode: "legacy" } }, "The warning threshold must be higher than the critical one.")} />);
    expect(html).toContain('<div class="alert bad" role="alert"><span>!</span><span>The warning threshold must be higher than the critical one.</span></div>');
    expect(html).toContain('<option value="legacy" selected="">legacy (current)</option>');
    const on = await render(<SettingsPage chrome={chrome} vm={F.settingsVm({ values: { ...F.settingsVm().form.values, shieldsUp: true } })} />);
    expect(on).toMatch(/name="shields_up" value="on" checked=""/);
  });
});

describe("review", () => {
  test("the default review: the change, its effect, the disclosures and a primary submit", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewDefault()} />);
    const form = postForms(html).find((f) => f.includes("tn-sheet-in"))!;
    expect(form).toContain('action="/tailnet/review/submit"');
    expect(names(form)).toEqual(["_csrf", "edit", "token"]);
    expect(form).toContain('name="token" value="tok.sig"');
    expect(form).toContain("&quot;op&quot;:&quot;revoke&quot;");
    expect(form).not.toContain("revert_of");
    expect(form).toContain("<h2>Review 1 change</h2>");
    expect(form).toContain("Revoke X1");
    expect(form).toContain('<span class="vp-state info"><i></i>Proposal on GitHub</span>');
    expect(form).toContain("A panel session alone can never apply it.");
    expect(form).toContain('<span class="vp-state info"><i></i>Lost access</span>');
    expect(form).toContain("w1 loses SSH login to s1 as ubuntu.");
    expect(form).toContain('<button type="submit" class="btn primary">Submit proposal</button>');
    expect(form).not.toContain("disabled");
    expect(form).not.toContain("Sign in again");
    expect(form).toContain('<a class="btn" href="/tailnet/access?panel=rules">Back</a>');
    for (const k of ["diff", "tests", "pins", "approval"]) expect(form).toContain(`data-k="tn:rv:${k}"`);
    expect(form).toContain("Exact change");
    expect(form).toContain('<div class="f">ssh_rules.x1</div>');
    expect(form).toContain("w1 → s1 as ubuntu");
    expect(form).toContain("<b>9c2e41ab</b>");
    expect(form).toContain("<b>not observed</b>");
    expect(form).toContain("Expires in <b>15 min</b>");
    expect(form).toContain("Signed in 4 min ago.");
    expect(form).not.toContain('name="ack"');
    expect(form).toContain("Access changes are sent as a proposal.");
    expect(form).toContain('<span class="meta">12 run, none fail</span>');
    expect(form).toContain("Policy tests run: 12 before this change, 12 after.");
  });

  test("a lockout is always visible, outside every disclosure, and cannot be submitted", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewLockout()} />);
    const flat = without(html, "details");
    expect(flat).toContain('<div class="vp-banner bad" role="alert">');
    expect(flat).toContain("This change is blocked.");
    expect(flat).toContain("Lockout blocked: group:operators would lose SSH (tcp/22) to w1.");
    expect(flat).toContain("Policy tests fail: PT-01 Operators can SSH to agent hosts as ubuntu.");
    expect(flat).toContain("The panel cannot override this");
    expect((html.match(/Lockout blocked: group:operators/g) ?? []).length).toBe(1);
    expect(html).toContain('<button type="submit" class="btn primary" disabled="" aria-describedby="tn-submit-note">Blocked</button>');
    expect(html).toContain('id="tn-submit-note" role="status">This change is blocked, so it cannot be submitted.</span>');
    expect(html).toContain('data-k="tn:rv:tests" open=""');
    expect(html).toContain('<span class="meta">1 would fail</span>');
    expect(html).toContain("PT-01 Operators can SSH to agent hosts as ubuntu");
  });

  test("a stale sign-in offers Sign in again and keeps the submit disabled", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewStale()} />);
    expect(html).toContain('<a class="btn primary" href="/auth/reauth?next=%2Ftailnet%2Freview">Sign in again</a>');
    expect(html).toContain('<button type="submit" class="btn" disabled="" aria-describedby="tn-submit-note">Submit proposal</button>');
    expect(html).toContain("Sign in again to submit: the last sign-in is older than 15 minutes.");
    expect(html).toContain("Signed in 38 min ago, which is too old.");
    expect(html).not.toContain('class="btn primary" disabled');
  });

  test("writes off disables the submit and says why", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewWritesOff()} />);
    expect(html).toContain('disabled="" aria-describedby="tn-submit-note">Submit disabled</button>');
    expect(html).toContain("Production writes are off. You can review, but submitting is disabled until the switch is turned on in the deployment settings.");
    const noReason = await render(<ReviewPage chrome={chrome} vm={{ ...F.reviewWritesOff(), disabledReason: null }} />);
    expect(noReason).toContain("Submitting is not available for this review.");
  });

  test("an acknowledgement is a required checkbox before the footer", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewNeedsAck()} />);
    expect(html).toContain('<input type="checkbox" name="ack" value="on" required=""/>');
    expect(html).toContain("I understand w1 stops accepting SSH from the tailnet.");
    expect(html).toContain("Needs your acknowledgement.");
    expect(html).toContain("Shields up also refuses SSH from an operator.");
    expect(html).toContain('<span class="vp-state info"><i></i>Applied from the panel</span>');
    expect(html.indexOf('name="ack"')).toBeLessThan(html.indexOf("tn-sheet-foot"));
  });

  test("a revert carries its origin and every effect status has its own chip", async () => {
    const html = await render(<ReviewPage chrome={chrome} vm={F.reviewRevert()} />);
    expect(html).toContain('<input type="hidden" name="revert_of" value="140"/>');
    expect(html).toContain("This undoes C-0140");
    for (const chip of ["warn\"><i></i>New access", "warn\"><i></i>Still allowed", "off\"><i></i>Already allowed"]) expect(html).toContain(`<span class="vp-state ${chip}</span>`);
    expect(html).toContain("Through G1.");
    expect(html).not.toContain("Personal devices can still reach w1 on tcp/22, through G1.</span></li><li");
    const info = await render(<ReviewPage chrome={chrome} vm={{ ...F.reviewDefault(), effects: [{ status: "changed", text: "w1 changes." }, { status: "lost", text: "w1 loses it." }] }} />);
    expect(info).toContain('<span class="vp-state info"><i></i>Changed</span>');
    expect(info).toContain('<span class="vp-state info"><i></i>Lost access</span>');
  });
});

describe("changes", () => {
  test("a queued change shows one status, the one thing it waits for and a Details disclosure", async () => {
    const html = await render(<ChangesFrame vm={F.changesQueued()} />);
    const latest = section(html, "Latest change");
    expect(latest).toContain("C-0141");
    expect(latest).toContain("Revoke exception X1");
    expect(latest).toContain('<div class="vp-pills" role="status" aria-live="polite" aria-label="Change progress">');
    const order = ["Queued", "Applied", "Verified"].map((t) => latest.indexOf(`<i></i>${t}</span>`));
    expect(order.every((n) => n > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(latest).toContain('<span class="vp-state info"><i></i>Queued</span>');
    expect(latest).toContain('<span class="vp-state untested"><i></i>Applied</span>');
    expect(latest).toContain('<span class="vp-state ghost"><i></i><span class="tn-vh">Not </span>Failed</span>');
    expect(latest).toContain("Waiting for your approval on GitHub.");
    expect(latest).toContain("Proposal #61 changes access");
    expect(latest).toContain('<summary class="vp-btn lnk">Details</summary>');
    expect(html).toContain('<span class="chip info tn-count" title="1 in flight">1</span>');
  });

  test("applied, not verified is a warning and is never counted as success", async () => {
    const html = await render(<ChangesFrame vm={F.changesBase(F.changeApplied(), [F.changeApplied()])} />);
    const latest = section(html, "Latest change");
    expect(latest).toContain('<span class="vp-state warn"><i></i>Not verified</span>');
    expect(latest).toContain("Applied, but not verified.");
    expect(latest).toContain("Not counted as success.");
    expect(html).not.toContain('<span class="vp-state ok"><i></i>Verified</span>');
    expect(section(html, "Audit trail")).toContain('<span class="vp-state warn"><i></i>Not verified</span>');
  });

  test("verified and failed read as what the VM says", async () => {
    const ok = await render(<ChangesFrame vm={F.changesVerified()} />);
    expect(ok).toContain('<span class="vp-state ok"><i></i>Verified</span>');
    const bad = await render(<ChangesFrame vm={F.changesFailed()} />);
    expect(bad).toContain('<span class="vp-state bad"><i></i>Failed</span>');
    expect(bad).toContain('<span class="vp-state bad"><i></i>Applied?</span>');
    expect(bad).toContain("Apply failed.");
    expect(bad).not.toContain('class="vp-state ghost"');
    expect(bad).toContain('<div class="vp-banner warn" role="status"><span class="ic" aria-hidden="true">!</span><div><b>Merged, not applied.</b> Proposal #58 was merged at 05:12');
  });

  test("idle is one line", async () => {
    const html = await render(<ChangesFrame vm={F.changesIdle()} />);
    expect(html).toContain('<span class="vp-state ok"><i></i>Idle</span><span class="t">No change in flight</span>');
    expect(html).not.toContain('aria-label="Latest change"');
    expect(html).not.toContain("tn-count");
    const none = await render(<ChangesFrame vm={{ ...F.changesIdle(), idle: false, history: [] }} />);
    expect(none).toContain("No change to show yet");
    expect(none).toContain("No change has been requested yet.");
  });

  test("the audit trail has one line per change and its record behind a chevron", async () => {
    const html = await render(<ChangesFrame vm={F.changesQueued()} />);
    const trail = section(html, "Audit trail");
    expect((trail.match(/<li class="vp-li">/g) ?? []).length).toBe(4);
    expect(trail).toContain('<span class="vp-id mono">C-0140</span>');
    expect(trail).toContain('data-k="tn:c:140"');
    expect(trail).toContain('<span class="vp-chev" aria-hidden="true">›</span>');
    expect(trail).toContain("<dt>Approval</dt><dd>approved on GitHub 21:26</dd>");
    expect(trail).toContain("<dt>Actor</dt><dd>operator-a</dd>");
    expect(trail).toContain('<div class="f">ssh_rules.x1</div>');
    expect(trail).toContain('<ul class="tn-steps" aria-label="Stages of this change">');
    expect(trail).toContain("Known-good revision <span class=\"mono\">9be21d0</span>");
    expect(trail).toContain('data-k="tn:recovery"');
    expect(trail).toContain("If the panel is unreachable");
    expect(trail).toContain("Use the second login path to the host");
    const bare = await render(<ChangesFrame vm={{ ...F.changesQueued(), knownGood: null }} />);
    expect(bare).toContain("No known-good revision is recorded yet");
  });

  test("a revert is a post form with only the token, and only where the VM allows it", async () => {
    const html = await render(<ChangesFrame vm={F.changesApplied()} />);
    const posts = postForms(html).filter((f) => f.includes("/revert"));
    expect(posts.length).toBe(3);
    for (const p of posts) {
      expect(names(p)).toEqual(["_csrf"]);
      expect(p).toContain('<button type="submit" class="vp-btn">Revert…</button>');
    }
    expect(posts[0]).toContain('action="/tailnet/changes/140/revert"');
    const none = await render(<ChangesFrame vm={F.changesFailed()} />);
    expect(postForms(none).filter((f) => f.includes("/revert")).length).toBe(1);
  });
});

describe("workflow", () => {
  test("one step is shown, the finished ones collapse to a line and later ones are not shown", async () => {
    const html = await render(<WorkflowFrame vm={F.workflowReplace()} />);
    expect(html).toContain("Step 2 of 6 · Pick the candidate");
    expect(html).toContain('<div class="vp-done"><span class="ck" aria-hidden="true">✓</span><b>Confirm the source</b><span class="mu">The old machine is lost (confirmed by typing s1)</span></div>');
    expect((html.match(/class="vp-done"/g) ?? []).length).toBe(1);
    for (const later of ["Preflight</b>", "Verify the candidate", "Promote", "Verify the cutover"]) expect(html).not.toContain(later);
    expect(html).toContain('role="img" aria-label="Step 2 of 6"');
    expect(html).toContain('<i class="done"></i><i class="cur"></i><i></i>');
    expect(html).toContain("Replace s1");
  });

  test("the identity cards sit side by side and highlight only the rows that differ", async () => {
    const html = await render(<WorkflowFrame vm={F.workflowReplace()} />);
    const ident = html.slice(html.indexOf('<div class="vp-ident">'), html.indexOf("</div></section><ul"));
    expect((ident.match(/<section>/g) ?? []).length).toBe(2);
    expect(ident).toContain("Current identity");
    expect(ident).toContain("Candidate identity");
    expect(ident).toContain('<span class="vp-state off"><i></i>Offline</span>');
    expect(ident).toContain('<span class="vp-state ok"><i></i>Online</span>');
    expect((ident.match(/<dd class="mono diff">/g) ?? []).length).toBe(6);
    expect((ident.match(/<dd class="diff">/g) ?? []).length).toBe(2);
    expect(ident).toContain('<dd class="mono">tag:production</dd>');
    expect(ident).toContain('<dd class="mono diff">n-1b09d8<span class="tn-vh"> (differs from the other identity)</span></dd>');
    expect(ident).toContain('<dd class="mono diff">n-7f3a05');
  });

  test("preflight, the next safe action, the never-automatic note and recovery", async () => {
    const html = await render(<WorkflowFrame vm={F.workflowReplace()} />);
    expect(html).toContain('<ul class="vp-pre tn-pre" aria-label="Preflight">');
    expect(html).toContain('<span class="vp-state warn"><i></i>Warning</span>');
    expect(html).toContain('<span class="vp-state ok"><i></i>Passed</span>');
    expect(html).toContain("It is removed by device ID n-1b09d8, never by name.");
    expect(html).toContain("Next safe action");
    expect(html).toContain("Use s1-1 as the candidate");
    expect(html).toContain("It runs from the controller; the steps are in the tailnet runbook.");
    expect(html).toContain("Runbook: Tailnet runbook, section Replace a host.");
    expect(html).toContain('<span class="vp-state lock"><i></i>Never automatic</span>');
    expect(html).toContain("The panel never replaces, deletes or promotes a device by itself.");
    expect(html).toContain('data-k="tn:wf:recovery"');
    expect(html).toContain("Do not delete the old machine&#39;s disk.");
    expect(html).toContain('<a class="btn" href="/tailnet">Back to Devices</a>');
  });

  test("it shows state only: no post form and no button that runs anything", async () => {
    for (const vm of [F.workflowReplace(), F.workflowEnroll(), F.workflowNone()]) {
      const html = await render(<WorkflowFrame vm={vm} />);
      expect(postForms(html)).toEqual([]);
      expect(html).not.toMatch(/<button[^>]*type="button"/);
      const buttons = [...html.matchAll(/<button[^>]*>([^<]*)</g)].map((m) => m[1]);
      expect(buttons).toEqual(["Show status"]);
      expect(forms(html).length).toBe(1);
      expect(forms(html)[0]).toContain('method="get" action="/tailnet/workflow"');
    }
    const page = await render(<WorkflowPage chrome={chrome} vm={F.workflowReplace()} />);
    expect(postForms(page).map((f) => f.match(/action="([^"]+)"/)![1])).toEqual(["/logout"]);
  });

  test("a blocked step says so, and with no mode the page asks what to look at", async () => {
    const blocked = await render(<WorkflowFrame vm={F.workflowEnroll()} />);
    expect(blocked).toContain("Step 3 of 4 · Candidate appears");
    expect(blocked).toContain('<section class="panel vp-step bad" aria-label="Current step">');
    expect(blocked).toContain('<span class="vp-state bad"><i></i>Blocked</span>');
    expect(blocked).toContain('<span class="vp-state bad"><i></i>Failed</span>');
    expect(blocked).toContain("No device holds the name w2.");
    expect(blocked).toContain('<i class="done"></i><i class="done"></i><i class="stuck"></i><i></i>');
    expect((blocked.match(/class="vp-done"/g) ?? []).length).toBe(2);
    const none = await render(<WorkflowFrame vm={F.workflowNone()} />);
    expect(names(forms(none)[0]!)).toEqual(["host", "mode"]);
    expect(none).toContain('<option value="replace">Replace a host</option>');
    expect(none).not.toContain("vp-step");
    expect(none).not.toContain('class="vp-prog"');
    const host = await render(<WorkflowFrame vm={F.workflowReplace()} />);
    expect(host).toContain('<input type="hidden" name="mode" value="replace"/>');
    expect(host).toContain('<option value="s1" selected="">s1</option>');
  });
});
