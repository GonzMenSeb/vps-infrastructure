import { z } from "zod";

const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);
const optional = <T extends z.ZodType>(t: T) => z.preprocess(blankToUndefined, t.optional());

export const DEV_ENVS: readonly (string | undefined)[] = ["development", "test"];

const schema = z
  .object({
    NODE_ENV: optional(z.string()),
    PUBLIC_URL: z.string().url(),
    PORT: z.coerce.number().int().positive().default(3000),
    PANEL_HOST: optional(z.string()),
    DATA_DIR: z.string().min(1).default("/data"),
    SERVICES_MANIFEST_PATH: z.string().min(1),
    GITHUB_CLIENT_ID: z.string().min(1),
    GITHUB_CLIENT_SECRET: z.string().min(1),
    GITHUB_ALLOWED_LOGIN: z.string().min(1),
    GITHUB_ALLOWED_ID: optional(z.coerce.number().int().positive()),
    SESSION_SECRET: z.string().min(32),
    SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 12),
    PROMETHEUS_URL: z.string().url().default("http://prometheus:9090"),
    LOKI_URL: optional(z.string().url()),
    ZOT_URL: optional(z.string().url()),
    ZOT_USER: optional(z.string()),
    ZOT_PASSWORD: optional(z.string()),
    ZOT_GC_DELAY: z.string().min(1).default("1h"),
    ZOT_GC_INTERVAL: z.string().min(1).default("24h"),
    PDNS_API_URL: optional(z.string().url()),
    PDNS_API_KEY: optional(z.string()),
    PDNS_DB_CONTAINER: z.string().min(1).default("pdns-db"),
    JENKINS_URL: optional(z.string().url()),
    JENKINS_USER: optional(z.string()),
    JENKINS_TOKEN: optional(z.string()),
    DOCKER_SOCKET: z.string().min(1).default("/var/run/docker.sock"),
    TIME_ZONE: z.string().min(1).default("UTC"),
    UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
    BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(3),
    BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(15000),
    POLL_DEMAND_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    POLL_IDLE_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
    POLL_TICK_MS: z.coerce.number().int().positive().default(1000),
    HEALTH_MAX_LOOP_LAG_MS: z.coerce.number().int().positive().default(500),
    HEALTH_MIN_SNAPSHOT_AGE_MS: z.coerce.number().int().positive().default(120000),
    AUDIT_ANON_MAX_ROWS: z.coerce.number().int().positive().default(10_000),
    SECRETS_JOB: z.string().min(1).default("panel-secrets"),
    SECRETS_APPLY_JOB: z.string().min(1).default("vps-deploy"),
    SECRETS_REAUTH_SECONDS: z.coerce.number().int().positive().default(900),
    SECRETS_REVEAL_SECONDS: z.coerce.number().int().positive().default(20),
    SECRETS_TRACK_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(2400),
    ENV_FILES_ROOT: optional(z.string().startsWith("/")),
    TAILNET_PROJECTION_PATH: optional(z.string().startsWith("/")),
    TAILNET_JOB: z.string().min(1).default("panel-tailnet"),
    TAILNET_WRITES: optional(z.enum(["0", "1"])),
    TAILNET_REPO: optional(z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)),
    TAILNET_GITHUB_API: z.string().url().default("https://api.github.com"),
    TAILNET_LABEL: optional(z.string().max(40)),
    TAILNET_REVIEW_SECONDS: z.coerce.number().int().positive().default(900),
    TAILNET_TRACK_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(2400),
    TAILNET_PROPOSAL_DAYS: z.coerce.number().int().positive().default(14),
    TAILNET_GITHUB_POLL_SECONDS: z.coerce.number().int().positive().default(300),
    TAILNET_TICK_MS: z.coerce.number().int().positive().default(4000),
    TAILNET_OBSERVE_TTL_MS: z.coerce.number().int().positive().default(15_000),
    DEV_AUTH_BYPASS: optional(z.enum(["0", "1"])),
    DRY_RUN_ACTIONS: optional(z.enum(["0", "1"])),
    ZOT_REGISTRY_HOST: optional(z.string().regex(/^[a-z0-9.-]+(:\d+)?$/)),
    ACTION_VERIFY_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    ACTION_PULL_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
    COMPOSE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  })
  .superRefine((v, ctx) => {
    if (v.DEV_AUTH_BYPASS === "1" && !DEV_ENVS.includes(v.NODE_ENV)) {
      ctx.addIssue({ code: "custom", path: ["DEV_AUTH_BYPASS"], message: "needs NODE_ENV=development or NODE_ENV=test" });
    }
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: v.TIME_ZONE });
    } catch {
      ctx.addIssue({ code: "custom", path: ["TIME_ZONE"], message: `unknown time zone ${v.TIME_ZONE}` });
    }
  });

export type Config = z.infer<typeof schema> & { origin: string; secureCookies: boolean; devAuthBypass: boolean; dryRunActions: boolean; tailnetWrites: boolean };

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid configuration: ${detail}`);
  }
  const url = new URL(parsed.data.PUBLIC_URL);
  return {
    ...parsed.data,
    origin: url.origin,
    secureCookies: url.protocol === "https:",
    devAuthBypass: parsed.data.DEV_AUTH_BYPASS === "1" && DEV_ENVS.includes(parsed.data.NODE_ENV),
    dryRunActions: parsed.data.DRY_RUN_ACTIONS === "1",
    tailnetWrites: parsed.data.TAILNET_WRITES === "1",

  };
}

export function configWarnings(cfg: Pick<Config, "GITHUB_ALLOWED_ID">): string[] {
  return cfg.GITHUB_ALLOWED_ID === undefined
    ? ["GITHUB_ALLOWED_ID is not set: sign-in is pinned to the GitHub login only, so a renamed or recycled login would be admitted. Set it to the numeric account id"]
    : [];
}
