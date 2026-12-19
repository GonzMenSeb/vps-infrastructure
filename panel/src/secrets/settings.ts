import type { RestartRule, Service } from "../manifest";
import type { Credential } from "./credentials";
import type { Deployed } from "./deployed";
import { CLEAR_SENTINEL, validateValue } from "./values";

export const MAX_BATCH = 12;

// How a setting's control reports its value. A select or a text box reports exactly what is stored,
// and an empty value means "use the app default" (the variable is cleared). A segmented control, a
// toggle and the default marker of an option group always have one option selected, so they report
// the option that is in effect, and are compared with the effective value (stored or app default).
export type SettingDisplay = "select" | "text" | "segmented" | "toggle" | "option";

export interface Setting {
  id: string;
  label: string;
  display: SettingDisplay;
  restart: RestartRule;
  appDefault: string | null;
  cred: Credential;
}

export interface Change {
  id: string;
  label: string;
  var: string;
  from: string | null;
  to: string | null;
  fromText: string;
  toText: string;
  restart: boolean;
  alsoUsedBy: string[];
}

export type Draft = Record<string, string>;
export type Diff = { ok: true; changes: Change[] } | { ok: false; error: string };

export const effectiveMode = (s: Pick<Setting, "display">) => s.display === "segmented" || s.display === "toggle" || s.display === "option";

export function settingsOf(svc: Service, creds: Credential[]): Setting[] {
  const defaults = new Set(svc.auth.sections.map((s) => s.default_field).filter((x): x is string => x !== undefined));
  const cardOf = new Map<string, string>();
  for (const sec of svc.auth.sections) for (const card of sec.cards) for (const id of card.fields) cardOf.set(id, card.title);
  const out: Setting[] = [];
  for (const cred of creds) {
    const f = cred.field;
    if (!f || (f.kind !== "choice" && f.kind !== "text")) continue;
    const display: SettingDisplay = defaults.has(cred.id) ? "option" : f.kind === "text" ? "text" : f.display ?? "select";
    const card = cardOf.get(cred.id);
    out.push({ id: cred.id, label: card ? `${card} ${f.label.toLowerCase()}` : f.label, display, restart: f.restart, appDefault: f.default, cred });
  }
  return out;
}

export const deployedRaw = (d: Deployed | undefined): string | null => (d?.kind === "setting" ? d.value : null);

export function optionLabel(s: Setting, value: string | null): string {
  const choice = s.cred.field?.choices?.find((c) => c.value === value);
  return choice?.label ?? value ?? "";
}

export function appDefaultText(s: Setting): string {
  return s.appDefault === null ? "App default" : `App default (${optionLabel(s, s.appDefault)})`;
}

export function valueText(s: Setting, raw: string | null): string {
  if (raw === null || raw === "") return appDefaultText(s);
  return optionLabel(s, raw);
}

export function qualifiedLabel(svc: Service, id: string, label: string): string {
  for (const sec of svc.auth.sections) for (const card of sec.cards) if (card.fields.includes(id)) return `${card.title} ${label.toLowerCase()}`;
  return label;
}

export function draftFrom(body: Record<string, unknown>, settings: Setting[]): Draft {
  const out: Draft = {};
  for (const s of settings) {
    const raw = body[`v.${s.id}`];
    if (s.display === "toggle") {
      const [off, on] = s.cred.field!.choices!;
      out[s.id] = raw === on!.value ? on!.value : off!.value;
    } else if (typeof raw === "string") out[s.id] = raw;
  }
  return out;
}

export function diffSettings(settings: Setting[], deployed: Record<string, Deployed>, draft: Draft): Diff {
  const changes: Change[] = [];
  for (const s of settings) {
    const want = draft[s.id];
    if (want === undefined) continue;
    const raw = deployedRaw(deployed[s.id]);
    const stored = raw ?? "";
    const effective = raw ?? s.appDefault ?? "";
    const changed = effectiveMode(s) ? want !== effective : want !== stored;
    if (!changed) continue;
    if (!s.cred.editable) return { ok: false, error: `${s.label} cannot be changed from the panel.` };
    let to: string | null;
    if (want === "" && !effectiveMode(s)) {
      if (!s.cred.clearable) return { ok: false, error: `${s.label} cannot be reset to its default from the panel.` };
      to = null;
    } else {
      const valid = validateValue(s.cred, want);
      if (!valid.ok) return { ok: false, error: `${s.label}: ${valid.error}` };
      to = valid.value;
    }
    changes.push({
      id: s.id,
      label: s.label,
      var: s.cred.var,
      from: raw,
      to,
      fromText: valueText(s, raw ?? (effectiveMode(s) ? s.appDefault : null)),
      toText: valueText(s, to),
      restart: s.restart !== "never",
      alsoUsedBy: s.cred.alsoUsedBy.map((o) => o.name),
    });
  }
  return { ok: true, changes };
}

export interface Consequence {
  restart: boolean;
  services: string[];
}

export function settingsConsequence(serviceName: string, changes: Pick<Change, "restart" | "alsoUsedBy">[]): Consequence {
  const restarting = changes.filter((c) => c.restart);
  if (restarting.length === 0) return { restart: false, services: [] };
  const names = [serviceName, ...restarting.flatMap((c) => c.alsoUsedBy)];
  return { restart: true, services: [...new Set(names)] };
}

export function consequenceText(c: Consequence): string {
  if (!c.restart) return "Applies without a restart";
  return `Applying restarts ${listNames(c.services)} once`;
}

export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// What saving or removing a key does to the running service, from the field's restart rule and
// whether a key is configured as of the last deploy (null when the panel could not tell).
export interface KeyConsequence {
  restart: boolean;
  certain: boolean;
}

export function keyConsequence(rule: RestartRule, op: "set" | "clear", configured: boolean | null): KeyConsequence {
  if (rule === "always") return { restart: true, certain: true };
  if (rule === "never") return { restart: false, certain: true };
  if (configured === null) return { restart: true, certain: false };
  return { restart: op === "set" ? !configured : configured, certain: true };
}

export interface BatchChange {
  id: string;
  value: string | null;
}

export function batchPayload(vars: { var: string; value: string | null }[]): string {
  return vars.map((v) => `${v.var}=${v.value ?? CLEAR_SENTINEL}`).join("\n");
}
