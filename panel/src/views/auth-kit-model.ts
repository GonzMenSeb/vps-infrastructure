import type { Service } from "../manifest";
import type { Credential } from "../secrets/credentials";
import type { Deployed } from "../secrets/deployed";
import {
  appDefaultText,
  deployedRaw,
  effectiveMode,
  keyConsequence,
  qualifiedLabel,
  settingsOf,
  valueText,
  type Setting,
  type SettingDisplay,
} from "../secrets/settings";
import { describeCharset, SAFE_VALUE_RULE } from "../secrets/values";
import { buildRow, STAGE_TEXT, type AuthRowVM, type PendingState, type SecretsView } from "./auth-model";
import { fmtSince, jobsHref, type ViewInput } from "./model";

const enc = encodeURIComponent;

export interface KitOption {
  value: string;
  label: string;
  description: string | null;
}

export interface KitSetting {
  id: string;
  name: string;
  label: string;
  fullLabel: string;
  help: string | null;
  display: SettingDisplay;
  mode: "raw" | "effective";
  options: KitOption[];
  initial: string;
  on: string | null;
  off: string | null;
  appDefaultText: string;
  maxLength: number | null;
  pattern: string | null;
  rule: string | null;
  disabled: boolean;
  readOnlyReason: string | null;
  restart: string;
  alsoUsedBy: string[];
  advanced: boolean;
  stateUnknown: boolean;
}

export interface KitDialog {
  id: string;
  title: string;
  body: string[];
  ok: string;
  url: string;
}

export interface KitKey {
  id: string;
  label: string;
  help: string | null;
  state: "configured" | "missing" | "unknown";
  chip: string;
  tone: "ok" | "warn" | "";
  editable: boolean;
  readOnlyReason: string | null;
  canRemove: boolean;
  set: KitDialog;
  remove: KitDialog | null;
  rule: string;
  advanced: boolean;
}

export type KitItem = { kind: "setting"; setting: KitSetting } | { kind: "key"; key: KitKey };

export interface KitCard {
  id: string;
  title: string;
  icon: string;
  sub: string | null;
  defaultSub: string | null;
  option: { name: string; value: string; checked: boolean; disabled: boolean } | null;
  isDefault: boolean;
  warning: string | null;
  wide: boolean;
  cols: boolean;
  items: KitItem[];
  advanced: KitItem[];
}

export interface KitSection {
  id: string;
  title: string;
  help: string | null;
  defaultSetting: KitSetting | null;
  cards: KitCard[];
}

export interface KitStatus {
  state: PendingState;
  title: string;
  text: string;
  message: string | null;
  editHref: string | null;
  deployHref: string | null;
  ageText: string;
}

export interface HoodRow {
  what: string;
  tech: string;
  state: string;
}

export interface KitVM {
  serviceId: string;
  serviceName: string;
  strip: { label: string; row: AuthRowVM } | null;
  sections: KitSection[];
  placed: Set<string>;
  hood: HoodRow[];
  statuses: KitStatus[];
  busy: boolean;
  canApply: boolean;
  reviewUrl: string;
  note: string;
}

const ACTIVE: PendingState = "pending";

function settingVM(svc: Service, s: Setting, d: Deployed | undefined, enabled: boolean): KitSetting {
  const f = s.cred.field!;
  const raw = deployedRaw(d);
  const options: KitOption[] = (f.choices ?? []).map((c) => ({ value: c.value, label: c.label, description: c.description ?? null }));
  const mode = effectiveMode(s) ? "effective" : "raw";
  const first = options[0]?.value ?? "";
  const initial = mode === "raw" ? raw ?? "" : raw ?? s.appDefault ?? first;
  const toggle = s.display === "toggle";
  return {
    id: s.id,
    name: `v.${s.id}`,
    label: f.label,
    fullLabel: s.label,
    help: f.help,
    display: s.display,
    mode,
    options,
    initial,
    on: toggle ? options[1]!.value : null,
    off: toggle ? options[0]!.value : null,
    appDefaultText: appDefaultText(s),
    maxLength: f.max,
    pattern: f.charset ? `[${f.charset}]*` : null,
    rule: f.charset ? `Up to ${f.max} characters: only ${describeCharset(f.charset)}.` : null,
    disabled: !enabled || !s.cred.editable,
    readOnlyReason: s.cred.editable ? null : s.cred.readOnlyReason,
    restart: s.restart,
    alsoUsedBy: s.cred.alsoUsedBy.map((o) => o.name),
    advanced: f.advanced,
    stateUnknown: d?.kind === "unknown" || d === undefined,
  };
}

function keyText(svc: Service, c: Credential, op: "set" | "clear", configured: boolean | null): string {
  const rule = c.field!.restart;
  const k = keyConsequence(rule, op, configured);
  const name = svc.name;
  if (op === "clear") return k.restart ? `Removing the key restarts ${name} once.` : `Removing the key does not restart ${name}.`;
  if (rule === "onAddRemove") {
    if (configured === null) return `If no key is set yet, ${name} restarts once; replacing a key that is already set needs no restart.`;
    return configured ? `A key is already set, so replacing it needs no restart.` : `This is the first key, so ${name} restarts once.`;
  }
  return k.restart ? `${name} restarts once.` : `${name} does not restart.`;
}

function keyVM(svc: Service, c: Credential, d: Deployed | undefined, label: string, applyJob: string, job: string, qualified: string): KitKey {
  const f = c.field!;
  const configured = d?.kind === "key" ? d.configured : null;
  const state = configured === null ? "unknown" : configured ? "configured" : "missing";
  const common = [`Applies on its own: ${job} writes it to the vault and ${applyJob} deploys it, which takes a few minutes. Nothing else on this page is part of that deploy.`];
  const canRemove = c.clearable && state !== "missing";
  return {
    id: c.id,
    label,
    help: f.help,
    state,
    chip: state === "configured" ? "Configured" : state === "missing" ? "Not configured" : "Unknown",
    tone: state === "configured" ? "ok" : state === "unknown" ? "warn" : "",
    editable: c.editable,
    readOnlyReason: c.editable ? null : c.readOnlyReason,
    canRemove,
    rule: `One line, ${c.minLength}-512 characters, only ${SAFE_VALUE_RULE}. The key is never echoed back, even in an error.`,
    advanced: f.advanced,
    set: {
      id: `vp-key-${c.id}`,
      title: `${state === "configured" ? "Replace" : "Set"} ${qualified}`,
      body: ["Paste the key. It is saved in the vault and never shown again, not even here.", keyText(svc, c, "set", configured), ...common],
      ok: "Save key & deploy",
      url: `/services/${enc(svc.id)}/auth/${enc(c.id)}`,
    },
    remove: canRemove
      ? {
          id: `vp-rm-${c.id}`,
          title: `Remove ${qualified}?`,
          body: [keyText(svc, c, "clear", configured), ...common, "Until a new key is set there is no administration key for this provider."],
          ok: "Remove & deploy",
          url: `/services/${enc(svc.id)}/auth/${enc(c.id)}/clear`,
        }
      : null,
  };
}

function statusesFor(v: SecretsView | null, svc: Service, labelOf: Map<string, string>, creds: Map<string, Credential>): KitStatus[] {
  if (!v) return [];
  const units = new Map<string, SecretsView["edits"]>();
  for (const e of v.edits) {
    if (e.service !== svc.id) continue;
    const c = creds.get(e.cred);
    if (!c?.field || (c.field.kind !== "choice" && c.field.kind !== "text" && c.field.kind !== "secret")) continue;
    const key = e.batchId ?? `edit:${e.cred}:${e.createdAt}`;
    units.set(key, [...(units.get(key) ?? []), e]);
  }
  const out: { at: number; status: KitStatus }[] = [];
  for (const newestFirst of units.values()) {
    const rows = [...newestFirst].reverse();
    const lead = rows[0]!;
    const t = STAGE_TEXT[lead.stage];
    const names = rows.map((r) => labelOf.get(r.cred) ?? r.cred);
    const single = rows.length === 1 ? rows[0]! : null;
    const title = single
      ? single.op === "clear"
        ? `${names[0]}: ${creds.get(single.cred)!.field!.kind === "secret" ? "removed" : "reset to the app default"}`
        : `${names[0]}: ${creds.get(single.cred)!.field!.kind === "secret" ? "saved" : "changed"}`
      : `${rows.length} settings: ${names.join(", ")}`;
    out.push({
      at: lead.updatedAt,
      status: {
        state: t.state,
        title,
        text: t.text,
        message: lead.message,
        editHref: lead.editBuild ? jobsHref(v.job, lead.editBuild) : null,
        deployHref: lead.deployBuild ? jobsHref(v.applyJob, lead.deployBuild) : null,
        ageText: fmtSince(Math.max(0, v.now - lead.updatedAt)),
      },
    });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 3).map((o) => o.status);
}

export function buildKit(input: ViewInput, svc: Service, creds: Credential[], _gateText: string): KitVM {
  const v = input.secrets ?? null;
  const enabled = v?.enabled ?? false;
  const deployed = v?.deployed ?? {};
  const byId = new Map(creds.map((c) => [c.id, c]));
  const settings = new Map(settingsOf(svc, creds).map((s) => [s.id, s]));
  const placed = new Set<string>();
  const labelOf = new Map<string, string>();
  const hood: HoodRow[] = [];
  const job = v?.job ?? "panel-secrets";
  const applyJob = v?.applyJob ?? "vps-deploy";

  let strip: KitVM["strip"] = null;
  if (svc.auth.strip) {
    const c = byId.get(svc.auth.strip)!;
    placed.add(c.id);
    strip = { label: c.field!.label, row: buildRow(v, svc, c) };
    hood.push({ what: c.field!.label, tech: c.var || c.id, state: "kept in vault.yml, never read by the panel" });
  }

  const itemFor = (id: string): KitItem => {
    const c = byId.get(id)!;
    placed.add(id);
    const f = c.field!;
    const qualified = qualifiedLabel(svc, id, f.label);
    labelOf.set(id, qualified);
    const d = deployed[id];
    if (f.kind === "secret") {
      const key = keyVM(svc, c, d, f.label, applyJob, job, qualified);
      hood.push({ what: qualified, tech: `${c.var} / ${f.stateEnv}`, state: d?.kind === "key" ? (d.configured ? "key file present" : "no key file") : "unknown" });
      return { kind: "key", key };
    }
    const s = settings.get(id)!;
    hood.push({ what: s.label, tech: `${c.envKey} / ${c.var}`, state: d?.kind === "setting" ? (d.value ?? "(not set)") : "unknown" });
    return { kind: "setting", setting: settingVM(svc, s, d, enabled) };
  };

  const sections: KitSection[] = svc.auth.sections.map((sec) => {
    const def = sec.default_field !== undefined ? settings.get(sec.default_field)! : null;
    const defVM = def ? settingVM(svc, def, deployed[def.id], enabled) : null;
    if (def) {
      placed.add(def.id);
      labelOf.set(def.id, def.label);
      const d = deployed[def.id];
      hood.push({ what: def.label, tech: `${def.cred.envKey} / ${def.cred.var}`, state: d?.kind === "setting" ? (d.value ?? "(not set)") : "unknown" });
    }
    return {
      id: sec.id,
      title: sec.title,
      help: sec.help ?? null,
      defaultSetting: defVM,
      cards: sec.cards.map((card) => {
        const items = card.fields.map(itemFor);
        const needsState = card.needs ? deployed[card.needs] : undefined;
        const missing = card.needs !== undefined && needsState?.kind === "key" && !needsState.configured;
        return {
          id: card.id,
          title: card.title,
          icon: card.icon ?? card.title.slice(0, 1).toUpperCase(),
          sub: card.sub ?? null,
          defaultSub: card.default_sub ?? null,
          option:
            defVM && card.option !== undefined
              ? { name: defVM.name, value: card.option, checked: defVM.initial === card.option, disabled: defVM.disabled }
              : null,
          isDefault: defVM !== null && defVM.initial === card.option,
          warning: missing ? card.warning ?? null : null,
          wide: card.wide,
          cols: card.cols,
          items: items.filter((i) => !(i.kind === "key" ? i.key.advanced : i.setting.advanced)),
          advanced: items.filter((i) => (i.kind === "key" ? i.key.advanced : i.setting.advanced)),
        };
      }),
    };
  });

  const statuses = statusesFor(v, svc, labelOf, byId);
  const active = v?.edits.some((e) => e.service === svc.id && STAGE_TEXT[e.stage].state === ACTIVE) ?? false;
  void valueText;
  return {
    serviceId: svc.id,
    serviceName: svc.name,
    strip,
    sections,
    placed,
    hood,
    statuses,
    busy: active,
    canApply: enabled && (v?.fresh ?? false) && !active,
    reviewUrl: `/services/${enc(svc.id)}/auth/review`,
    note: svc.auth.apply_note ?? "Changes are saved in the vault and applied by a deploy: a few minutes, never live.",
  };
}
