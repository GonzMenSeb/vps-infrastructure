import { z } from "zod";

const port = z.union([z.number().int().min(1).max(65535), z.string().regex(/^(\*|\d+(-\d+)?)$/)]);
const selector = z.string().min(1).max(128);

const rule = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  src: z.array(selector).min(1),
  dst: z.array(selector).min(1),
  proto: z.enum(["tcp", "udp", "icmp", "any"]).optional(),
  ports: z.array(port).min(1),
});

const sshRule = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  src: z.array(selector).min(1),
  dst: z.array(selector).min(1),
  users: z.array(z.string().min(1)).min(1),
  action: z.enum(["accept", "check"]),
  check_period: z.string().optional(),
});

const exception = z.object({ id: z.string().min(1), rule: z.string().min(1), reason: z.string(), expires: z.string() });

const netTest = z.object({
  src: selector,
  dst: selector,
  proto: z.enum(["tcp", "udp", "icmp"]).optional(),
  port: z.number().int(),
  from_stage: z.union([z.literal(1), z.literal(2)]).optional(),
});

const sshTest = z.object({
  src: selector,
  dst: selector,
  user: z.string().min(1),
  action: z.enum(["accept", "check"]).optional(),
  from_stage: z.union([z.literal(1), z.literal(2)]).optional(),
});

const tag = z.object({ role: z.string().min(1), owners: z.array(z.string()), legacy: z.boolean(), description: z.string().optional() });

export const accessSchema = z.object({
  schema_version: z.literal(1),
  groups: z.record(z.string(), z.object({ description: z.string().optional() }).nullable()),
  tags: z.record(z.string(), tag),
  grants: z.array(rule).optional(),
  ssh_rules: z.array(sshRule).optional(),
  legacy_rules: z.array(rule).optional(),
  exceptions: z.array(exception).optional(),
  tests: z
    .object({
      accept: z.array(netTest).optional(),
      deny: z.array(netTest).optional(),
      ssh_accept: z.array(sshTest).optional(),
      ssh_deny: z.array(sshTest).optional(),
    })
    .optional(),
});

const hostPrefs = z.object({
  ssh: z.object({ mode: z.enum(["tailscale", "openssh"]) }),
  accept_dns: z.boolean().optional(),
  accept_routes: z.boolean().optional(),
  advertise_routes: z.array(z.string()).optional(),
  advertise_exit_node: z.boolean().optional(),
  exit_node: z.string().optional(),
  shields_up: z.boolean().optional(),
});

const host = z.object({
  kind: z.literal("managed"),
  role: z.enum(["production", "agent", "ci"]),
  name: z.string().min(1),
  tags: z.array(z.string()),
  apply: z.enum(["observe", "adopt"]),
  prefs: hostPrefs,
  key: z.object({ expiry: z.enum(["enabled", "disabled"]), warn_days: z.number().int(), critical_days: z.number().int() }),
});

const check = z.object({
  id: z.string().min(1),
  type: z.enum(["identity", "reachability", "key_expiry", "ssh", "session"]),
  source: z.string().min(1),
  target: z.string().optional(),
  user: z.string().optional(),
  schedule: z.enum(["timer", "manual"]),
  max_age: z.number().int().positive(),
});

export const hostsSchema = z.object({
  schema_version: z.literal(1),
  tailnet: z.object({ magic_dns: z.boolean().optional() }).optional(),
  hosts: z.record(z.string(), host),
  checks: z.array(check).nullish().transform((v) => v ?? []),
});

export const projectionSchema = z.object({
  schema_version: z.literal(1),
  source_revision: z.string().regex(/^[0-9a-f]{7,40}$/),
  access_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  hosts: hostsSchema,
  access: accessSchema,
});

export type Rule = z.infer<typeof rule>;
export type SshRule = z.infer<typeof sshRule>;
export type Exception = z.infer<typeof exception>;
export type NetTest = z.infer<typeof netTest>;
export type SshTest = z.infer<typeof sshTest>;
export type Tag = z.infer<typeof tag>;
export type Access = z.infer<typeof accessSchema>;
export type Host = z.infer<typeof host>;
export type HostPrefs = z.infer<typeof hostPrefs>;
export type CheckDef = z.infer<typeof check>;
export type Hosts = z.infer<typeof hostsSchema>;
export type Projection = z.infer<typeof projectionSchema>;
export type Proto = "tcp" | "udp" | "icmp" | "any";
export type Port = number | string;

export interface Finding {
  code: string;
  message: string;
}

export type Stage = 1 | 2;
export const STAGES: readonly Stage[] = [1, 2];
export const TEST_KINDS = ["accept", "deny", "ssh_accept", "ssh_deny"] as const;
