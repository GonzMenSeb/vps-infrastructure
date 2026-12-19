import type { EditOp, EditStage } from "../actions/secrets";
import type { Service } from "../manifest";
import { credentialsFor, type Credential } from "../secrets/credentials";
import { describeCharset, SAFE_VALUE_RULE } from "../secrets/values";
import type { Deployed } from "../secrets/deployed";
import { fmtSince, jobsHref, type ViewInput } from "./model";

export interface EditView {
  service: string;
  cred: string;
  varName: string;
  op: EditOp;
  stage: EditStage;
  message: string | null;
  editBuild: number | null;
  deployBuild: number | null;
  commit: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SecretsView {
  enabled: boolean;
  disabledReason: string | null;
  fresh: boolean;
  reauthHref: string;
  revealSeconds: number;
  reauthMinutes: number;
  job: string;
  applyJob: string;
  edits: EditView[];
  deployed: Record<string, Deployed>;
  now: number;
}

export type PendingState = "pending" | "applied" | "unchanged" | "failed" | "unverified";

export interface PendingVM {
  state: PendingState;
  text: string;
  message: string | null;
  editHref: string | null;
  deployHref: string | null;
  ageText: string;
}

export interface Dialog {
  title: string;
  body: string;
  request: string;
  ok: string;
}

export type RowKind = "legacy" | "plain" | "key" | "choice" | "text";

export interface DeployedVM {
  chip: string | null;
  tone: "ok" | "warn" | "";
  value: string | null;
  detail: string | null;
}

export interface AuthRowVM {
  id: string;
  label: string;
  sub: string | null;
  source: Credential["source"];
  kind: RowKind;
  title: string;
  help: string | null;
  choices: string[] | null;
  rule: string | null;
  deployed: DeployedVM | null;
  revealable: boolean;
  editable: boolean;
  readOnlyReason: string | null;
  rotatable: boolean;
  clearable: boolean;
  showClear: boolean;
  minLength: number;
  maxLength: number;
  alsoUsedBy: string[];
  note: string | null;
  revealUrl: string;
  editUrl: string;
  rotateUrl: string;
  clearUrl: string;
  pending: PendingVM | null;
  edit: Dialog;
  rotate: Dialog;
  clear: Dialog;
}

export interface AuthSectionVM {
  id: string;
  title: string;
  help: string | null;
  rows: AuthRowVM[];
}

export interface AuthTabVM {
  kindText: string;
  gateText: string;
  rows: AuthRowVM[];
  sections: AuthSectionVM[] | null;
  applyNote: string | null;
  secrets: SecretsView | null;
  noSecrets: boolean;
}

const KIND_TEXT: Record<Service["auth"]["kind"], string> = {
  "basic-auth-hash": "Traefik basic-auth. Only a hash is stored, so the password can be changed but never shown.",
  env: "Secrets rendered into the service's .env",
  vault: "Secrets kept in vault.yml",
  none: "No secrets",
};

const STAGE_TEXT: Record<EditStage, { state: PendingState; text: string }> = {
  starting: { state: "pending", text: "Sending to Jenkins" },
  queued: { state: "pending", text: "Waiting for a Jenkins executor" },
  editing: { state: "pending", text: "Writing the change and pushing to main" },
  deploying: { state: "pending", text: "Pushed. Waiting for vps-deploy to apply it" },
  applied: { state: "applied", text: "Applied by vps-deploy" },
  unchanged: { state: "unchanged", text: "No change" },
  failed: { state: "failed", text: "Failed" },
  unverified: { state: "unverified", text: "Outcome unknown" },
};

const enc = encodeURIComponent;
export const MAX_PLAIN = 512;
export const MAX_HASH_PASSWORD = 72;

function pendingFor(v: SecretsView, svc: Service, c: Credential): PendingVM | null {
  const e = v.edits.find((x) => x.service === svc.id && x.varName === c.var);
  if (!e) return null;
  const t = STAGE_TEXT[e.stage];
  return {
    state: t.state,
    text: t.text,
    message: e.message,
    editHref: e.editBuild ? jobsHref(v.job, e.editBuild) : null,
    deployHref: e.deployBuild ? jobsHref(v.applyJob, e.deployBuild) : null,
    ageText: fmtSince(Math.max(0, v.now - e.updatedAt)),
  };
}

function request(v: SecretsView | null, c: Credential, op: "set" | "rotate" | "clear"): string {
  const job = v?.job ?? "panel-secrets";
  const file = c.source === "hash" ? "group_vars/all.yml" : "vault.yml";
  const value =
    op === "clear"
      ? "(removal marker, not a value)"
      : c.source === "hash"
        ? `${c.user}:<bcrypt hash of the ${op === "rotate" ? "generated" : "new"} password>`
        : "(hidden)";
  return [
    `POST /job/${job}/buildWithParameters`,
    `VAR_NAME=${c.var}`,
    `VAR_VALUE=${value}`,
    "",
    op === "clear" ? `Then: set the line in ${file} to an empty string and push to main` : `Then: commit ${file} and push to main`,
    `Then: ${v?.applyJob ?? "vps-deploy"} builds that commit`,
  ].join("\n");
}

function dialog(v: SecretsView | null, svc: Service, c: Credential, rotate: boolean): Dialog {
  const also = c.alsoUsedBy.map((s) => s.name);
  const lines = [
    `Nothing changes yet. The panel starts ${v?.job ?? "panel-secrets"}, which writes ${rotate ? "a new random value" : "the new value"} to ${c.source === "hash" ? "group_vars/all.yml" : "vault.yml"} and pushes it to main. That push triggers ${v?.applyJob ?? "vps-deploy"}, which applies it, and ${svc.name} restarts if its configuration changed.`,
  ];
  if (also.length) lines.push(`${c.var} also feeds ${also.join(", ")}, which restart too.`);
  if (c.note) lines.push(c.note);
  lines.push("A service that keeps its own copy of the secret (a database user, a registered OAuth app, a third-party account) keeps the old one until it is changed there too.");
  if (rotate) lines.push("The new value is shown once, on the next page. The panel does not keep it.");
  return {
    title: `${rotate ? "Rotate" : "Change"} ${c.label} for ${svc.name}?`,
    body: lines.join("\n\n"),
    request: request(v, c, rotate ? "rotate" : "set"),
    ok: rotate ? "Rotate and apply" : "Save and apply",
  };
}

function defaultText(c: Credential): string {
  return c.field?.default ? `the app uses its default, ${c.field.default}` : "the app uses its default";
}

function effectLine(svc: Service, c: Credential, deployed: Deployed | undefined, clearing: boolean): string {
  if (c.field?.kind === "key") {
    if (clearing) return `This deletes the key file and takes the key's line out of ${svc.name}'s .env, so ${svc.name} restarts once. Until a new key is set, ${svc.name} has no administration key for this provider.`;
    if (deployed?.kind === "key" && deployed.configured) return `A key is already configured, so ${svc.name} reads the new one from its file without restarting.`;
    if (deployed?.kind === "key") return `No key is configured yet, so ${svc.name} restarts once to be told where to find it.`;
    return `If no key is configured yet, ${svc.name} restarts once to be told where to find it; replacing a key that already exists needs no restart.`;
  }
  if (clearing) return `The setting is removed from ${svc.name}'s .env and ${defaultText(c)}. ${svc.name} restarts so it reads the change.`;
  return `${svc.name} restarts so it reads the new setting.`;
}

function fieldDialog(v: SecretsView | null, svc: Service, c: Credential, deployed: Deployed | undefined, clearing: boolean): Dialog {
  const label = c.field?.label ?? c.label;
  const key = c.field?.kind === "key";
  const lines = [
    `Nothing changes yet. The panel starts ${v?.job ?? "panel-secrets"}, which ${clearing ? "sets the value to empty in" : "writes the new value to"} vault.yml and pushes it to main. That push triggers ${v?.applyJob ?? "vps-deploy"}, which applies it; allow a few minutes.`,
    effectLine(svc, c, deployed, clearing),
  ];
  if (key && !clearing) lines.push("The panel never shows this key again, and neither the key nor any part of it is recorded in the audit log.");
  if (c.field?.secret === false && !clearing && c.field.choices) lines.push("Users can still choose differently inside Judicabot; their saved choice wins over this default.");
  return {
    title: `${clearing ? "Remove" : "Change"} ${label} for ${svc.name}?`,
    body: lines.join("\n\n"),
    request: request(v, c, clearing ? "clear" : "set"),
    ok: clearing ? (key ? "Remove and apply" : "Reset and apply") : "Save and apply",
  };
}

function deployedVM(c: Credential, d: Deployed | undefined): DeployedVM | null {
  const f = c.field;
  if (!f || (f.kind !== "key" && f.kind !== "choice" && f.kind !== "text")) return null;
  if (!d) return { chip: "Unknown", tone: "warn", value: null, detail: "The panel has not read the service's .env." };
  if (d.kind === "unknown") return { chip: "Unknown", tone: "warn", value: null, detail: d.reason };
  if (d.kind === "key") {
    return d.configured
      ? { chip: "Configured", tone: "ok", value: null, detail: "In the last deploy. The key itself is never shown." }
      : { chip: "Not configured", tone: "", value: null, detail: "No key in the last deploy." };
  }
  return d.value !== null
    ? { chip: null, tone: "", value: d.value, detail: "In the last deploy" }
    : { chip: null, tone: "", value: null, detail: `Not set: ${defaultText(c)}.` };
}

function ruleText(c: Credential): string | null {
  const f = c.field;
  if (!f) return null;
  if (f.kind === "key") return `One line, ${c.minLength}-${MAX_PLAIN} characters, only ${SAFE_VALUE_RULE}. The value is never echoed back, even in an error.`;
  if (f.kind === "text" && f.charset) return `Up to ${f.max ?? MAX_PLAIN} characters: only ${describeCharset(f.charset)}.`;
  return null;
}

export function buildAuthTab(input: ViewInput, svc: Service, gateText: string): AuthTabVM {
  const v = input.secrets ?? null;
  const rows = credentialsFor(input.manifest, svc).map<AuthRowVM>((c) => {
    const d = v?.deployed[c.id];
    return {
      id: c.id,
      label: c.label,
      sub: c.source === "env" ? (c.var ? c.var : "no vault variable mapped") : c.source === "hash" ? c.var : c.field ? c.field.stateEnv : null,
      source: c.source,
      kind: c.field?.kind ?? "legacy",
      title: c.field?.label ?? c.label,
      help: c.field?.help ?? null,
      choices: c.field?.choices ?? null,
      rule: ruleText(c),
      deployed: deployedVM(c, d),
      revealable: c.revealable,
      editable: c.editable,
      readOnlyReason: c.readOnlyReason,
      rotatable: c.rotatable,
      clearable: c.clearable,
      showClear: c.clearable && (!d || d.kind === "unknown" || (d.kind === "key" && d.configured) || (d.kind === "setting" && d.value !== null)),
      minLength: c.minLength,
      maxLength: c.source === "hash" ? MAX_HASH_PASSWORD : c.field?.max ?? MAX_PLAIN,
      alsoUsedBy: c.alsoUsedBy.map((s) => s.name),
      note: c.note,
      revealUrl: `/services/${enc(svc.id)}/auth/${enc(c.id)}/reveal`,
      editUrl: `/services/${enc(svc.id)}/auth/${enc(c.id)}`,
      rotateUrl: `/services/${enc(svc.id)}/auth/${enc(c.id)}/rotate`,
      clearUrl: `/services/${enc(svc.id)}/auth/${enc(c.id)}/clear`,
      pending: v ? pendingFor(v, svc, c) : null,
      edit: c.field && c.field.kind !== "plain" ? fieldDialog(v, svc, c, d, false) : dialog(v, svc, c, false),
      rotate: dialog(v, svc, c, true),
      clear: fieldDialog(v, svc, c, d, true),
    };
  });
  let sections: AuthSectionVM[] | null = null;
  if (svc.auth.fields.length) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    sections = svc.auth.groups.map((g) => ({
      id: g.id,
      title: g.title,
      help: g.help ?? null,
      rows: svc.auth.fields.filter((f) => f.group === g.id).flatMap((f) => byId.get(f.id) ?? []),
    }));
    const placed = new Set(svc.auth.fields.map((f) => f.id));
    const other = rows.filter((r) => !placed.has(r.id));
    if (other.length) sections.push({ id: "other", title: "Other credentials", help: null, rows: other });
    sections = sections.filter((x) => x.rows.length);
  }
  return {
    kindText: KIND_TEXT[svc.auth.kind],
    gateText,
    rows,
    sections,
    applyNote: svc.auth.apply_note ?? null,
    secrets: v,
    noSecrets: rows.length === 0,
  };
}
