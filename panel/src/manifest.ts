import { z } from "zod";

const host = z.enum(["s1", "jenkins", "w1"]);

const choice = z.union([
  z.string().min(1).transform((value) => ({ value, label: value, description: undefined as string | undefined })),
  z
    .object({ value: z.string().min(1), label: z.string().min(1).optional(), description: z.string().min(1).optional() })
    .transform((o) => ({ value: o.value, label: o.label ?? o.value, description: o.description })),
]);

export const FIELD_TYPES = ["password", "secret", "choice", "text"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export const RESTART_RULES = ["always", "never", "onAddRemove"] as const;
export type RestartRule = (typeof RESTART_RULES)[number];

const authField = z.object({
  id: z.string().min(1),
  type: z.enum(FIELD_TYPES),
  label: z.string().min(1),
  help: z.string().min(1).optional(),
  choices: z.array(choice).min(2).optional(),
  display: z.enum(["select", "segmented", "toggle"]).optional(),
  charset: z.string().min(1).optional(),
  max: z.number().int().positive().max(512).optional(),
  default: z.string().min(1).optional(),
  state_env: z.string().min(1).optional(),
  advanced: z.boolean().default(false),
  restart: z.enum(RESTART_RULES).optional(),
});

const authCard = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  icon: z.string().min(1).max(2).optional(),
  sub: z.string().min(1).optional(),
  default_sub: z.string().min(1).optional(),
  option: z.string().min(1).optional(),
  needs: z.string().min(1).optional(),
  warning: z.string().min(1).optional(),
  wide: z.boolean().default(false),
  cols: z.boolean().default(false),
  fields: z.array(z.string().min(1)).min(1),
});

const authSection = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  help: z.string().min(1).optional(),
  default_field: z.string().min(1).optional(),
  cards: z.array(authCard).min(1),
});

const service = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  tags: z.array(z.string()),
  playbook: z.string().min(1),
  host,
  dir: z.string().startsWith("/"),
  containers: z.array(z.string().min(1)).min(1),
  images: z.array(z.string().min(1)),
  hostname: z.string().min(1).nullable(),
  jenkins_job: z.string().min(1).nullable(),
  enabled: z.boolean().default(true),
  db: z.array(z.object({ kind: z.enum(["mariadb", "postgres", "redis"]), container: z.string().min(1) })),
  core: z.boolean(),
  auth: z.object({
    kind: z.enum(["basic-auth-hash", "env", "vault", "none"]),
    vault_vars: z.array(z.string()),
    env_keys: z.array(z.string()),
    env_vars: z.record(z.string().min(1), z.string().min(1)).default({}),
    hash: z.object({ var: z.string().min(1), user: z.string().min(1), note: z.string().optional() }).optional(),
    apply_note: z.string().min(1).optional(),
    strip: z.string().min(1).optional(),
    sections: z.array(authSection).default([]),
    fields: z.array(authField).default([]),
  }),
});

const secrets = z.object({
  editable: z.array(z.string().min(1)).default([]),
  locked: z.record(z.string().min(1), z.string()).default({}),
  rotatable: z.array(z.string().min(1)).default([]),
  clearable: z.array(z.string().min(1)).default([]),
  min_length: z.record(z.string().min(1), z.number().int().positive()).default({}),
});

const manifestSchema = z
  .object({ services: z.array(service).min(1), secrets: secrets.default({ editable: [], locked: {}, rotatable: [], clearable: [], min_length: {} }) })
  .superRefine((m, ctx) => {
    const ids = new Set<string>();
    const containers = new Set<string>();
    m.services.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: "custom", path: ["services", i, "id"], message: `duplicate id: ${s.id}` });
      ids.add(s.id);
      for (const c of s.containers) {
        const key = `${s.host}/${c}`;
        if (containers.has(key)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "containers"], message: `duplicate container: ${key}` });
        }
        containers.add(key);
      }
      for (const d of s.db) {
        if (!s.containers.includes(d.container)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "db"], message: `db container not in service: ${d.container}` });
        }
      }
      if (s.auth.kind === "env" && s.auth.env_keys.length === 0) {
        ctx.addIssue({ code: "custom", path: ["services", i, "auth", "env_keys"], message: "env auth needs env_keys" });
      }
      for (const [key, v] of Object.entries(s.auth.env_vars)) {
        if (!s.auth.env_keys.includes(key)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "auth", "env_vars", key], message: `env_vars key not in env_keys: ${key}` });
        }
        if (!s.auth.vault_vars.includes(v)) {
          ctx.addIssue({ code: "custom", path: ["services", i, "auth", "env_vars", key], message: `env_vars value not in vault_vars: ${v}` });
        }
      }
      const mapped = new Set(Object.values(s.auth.env_vars));
      const credentials = new Set([...s.auth.env_keys, ...s.auth.vault_vars.filter((v) => !mapped.has(v))]);
      const byId = new Map(s.auth.fields.map((f) => [f.id, f]));
      const seen = new Set<string>();
      s.auth.fields.forEach((f, j) => {
        const at = (message: string) => ctx.addIssue({ code: "custom", path: ["services", i, "auth", "fields", j], message });
        if (seen.has(f.id)) at(`duplicate field: ${f.id}`);
        seen.add(f.id);
        if (!credentials.has(f.id)) at(`field is not a credential of ${s.id}: ${f.id}`);
        const only = (...allowed: (keyof typeof f)[]) => {
          for (const key of ["choices", "display", "charset", "max", "state_env"] as const) {
            if (f[key] !== undefined && !allowed.includes(key)) at(`a ${f.type} field takes no ${key}: ${f.id}`);
          }
        };
        if (f.type === "password") {
          only();
          if (f.advanced) at(`a password field cannot be advanced: ${f.id}`);
          if (s.auth.strip !== f.id) at(`a password field must be the strip of ${s.id}: ${f.id}`);
        }
        if (f.type === "secret") {
          only("state_env");
          if (!f.state_env) at(`secret field ${f.id} needs state_env`);
          if (s.auth.env_keys.includes(f.id)) at(`secret field ${f.id} must not be an env key, or the panel would offer to reveal it`);
        }
        if (f.type === "choice") {
          only("choices", "display");
          if (!f.choices) at(`choice field ${f.id} needs choices`);
          if (!s.auth.env_keys.includes(f.id)) at(`field ${f.id} must be an env key so the panel can show its deployed value`);
          if (f.choices && new Set(f.choices.map((c) => c.value)).size !== f.choices.length) at(`field ${f.id} lists a choice twice`);
          if (f.default !== undefined && f.choices && !f.choices.some((c) => c.value === f.default)) at(`field ${f.id} has a default that is not one of its choices`);
          if (f.display === "toggle" && f.choices?.length !== 2) at(`toggle field ${f.id} needs exactly two choices`);
        }
        if (f.type === "text") {
          only("charset", "max");
          if (f.charset === undefined) at(`text field ${f.id} needs a charset`);
          if (f.max === undefined) at(`field ${f.id} needs max next to charset`);
          if (!s.auth.env_keys.includes(f.id)) at(`field ${f.id} must be an env key so the panel can show its deployed value`);
          if (f.charset !== undefined) {
            try {
              new RegExp(`^[${f.charset}]+$`);
            } catch {
              at(`field ${f.id} has a charset that is not a valid character class`);
            }
          }
        }
        if (f.type !== "choice" && f.type !== "text" && f.default !== undefined) at(`only a choice or text field takes default: ${f.id}`);
        if (f.restart === "onAddRemove" && f.type !== "secret") at(`only a secret field restarts on add and remove: ${f.id}`);
      });
      const strip = s.auth.strip;
      if (strip !== undefined && byId.get(strip)?.type !== "password") {
        ctx.addIssue({ code: "custom", path: ["services", i, "auth", "strip"], message: `strip must be a password field of ${s.id}: ${strip}` });
      }
      const placed = new Map<string, string>();
      const cardIds = new Set<string>();
      const sectionIds = new Set<string>();
      s.auth.sections.forEach((sec, j) => {
        const at = (message: string) => ctx.addIssue({ code: "custom", path: ["services", i, "auth", "sections", j], message });
        if (sectionIds.has(sec.id)) at(`duplicate section: ${sec.id}`);
        sectionIds.add(sec.id);
        const group = sec.default_field !== undefined ? byId.get(sec.default_field) : undefined;
        if (sec.default_field !== undefined) {
          if (group?.type !== "choice") at(`default_field of section ${sec.id} must be a choice field: ${sec.default_field}`);
          if (sec.cards.length < 2) at(`section ${sec.id} needs two cards or more to choose a default between`);
          if (placed.has(sec.default_field)) at(`field ${sec.default_field} is placed twice`);
          placed.set(sec.default_field, `${sec.id}:default`);
        }
        const options = new Set<string>();
        for (const card of sec.cards) {
          if (cardIds.has(card.id)) at(`duplicate card: ${card.id}`);
          cardIds.add(card.id);
          if (group) {
            if (card.option === undefined) at(`card ${card.id} needs an option: its section picks a default`);
            else if (!group.choices?.some((c) => c.value === card.option)) at(`card ${card.id} has an option that is not a choice of ${group.id}: ${card.option}`);
            else if (options.has(card.option)) at(`two cards stand for the option ${card.option}`);
            options.add(card.option ?? "");
          } else {
            if (card.option !== undefined) at(`card ${card.id} has an option but its section picks no default`);
            if (card.needs !== undefined) at(`card ${card.id} warns about a missing key but its section picks no default`);
            if (card.default_sub !== undefined) at(`card ${card.id} has a default_sub but its section picks no default`);
          }
          if (card.needs !== undefined) {
            if (!card.fields.includes(card.needs) || byId.get(card.needs)?.type !== "secret") at(`card ${card.id} needs a secret field of its own: ${card.needs}`);
            if (card.warning === undefined) at(`card ${card.id} needs a warning to show when ${card.needs} has no key`);
          } else if (card.warning !== undefined) at(`card ${card.id} has a warning but needs no key`);
          for (const id of card.fields) {
            const f = byId.get(id);
            if (!f) at(`card ${card.id} lists an unknown field: ${id}`);
            else if (f.type === "password") at(`a password field is the strip, not a card field: ${id}`);
            if (placed.has(id)) at(`field ${id} is placed twice`);
            placed.set(id, card.id);
          }
        }
        if (group && group.choices && options.size !== group.choices.length) at(`section ${sec.id} needs one card for each choice of ${group.id}`);
      });
      s.auth.fields.forEach((f, j) => {
        if (f.type === "password" || placed.has(f.id)) return;
        ctx.addIssue({ code: "custom", path: ["services", i, "auth", "fields", j], message: `field ${f.id} is in no card of ${s.id}` });
      });
      if (strip !== undefined && s.auth.fields.length === 0) {
        ctx.addIssue({ code: "custom", path: ["services", i, "auth", "strip"], message: `strip needs fields in ${s.id}` });
      }
    });

  });

export const HOST_IDS = host.options;
export type ServiceHost = z.infer<typeof host>;
export type Service = z.infer<typeof service>;
export type Manifest = z.infer<typeof manifestSchema>;

export function parseManifest(raw: unknown): Manifest {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid services manifest: ${detail}`);
  }
  return parsed.data;
}

export async function loadManifest(path: string): Promise<Manifest> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (err) {
    throw new Error(`cannot read services manifest ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`services manifest ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseManifest(raw);
}

export interface ManifestIndex {
  byId: Map<string, Service>;
  byContainer: Map<string, Service>;
}

export function indexManifest(m: Manifest): ManifestIndex {
  const byId = new Map<string, Service>();
  const byContainer = new Map<string, Service>();
  for (const s of m.services) {
    byId.set(s.id, s);
    for (const c of s.containers) byContainer.set(`${s.host}/${c}`, s);
  }
  return { byId, byContainer };
}
