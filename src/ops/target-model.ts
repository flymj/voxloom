import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { posix } from "node:path";
import { z } from "zod";

export const TARGET_LIMIT_BOUNDS = {
  timeoutMs: 3_600_000,
  maxOutputBytes: 16_777_216,
  maxConcurrency: 32,
  attestationIntervalDays: 365,
} as const;
export const DEFAULT_ATTESTATION_INTERVAL_DAYS = 7;

const controls = /[\u0000-\u001f\u007f-\u009f]/u;
export const targetIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u, "expected a stable target ID");
export const targetTimestampSchema = z.number().finite().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const targetRevisionSchema = z.number().finite().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Opaque, namespaced handles only (e.g. credential:lab-key); never file contents. */
export const targetReferenceSchema = z.string().max(256)
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9._/-]*$/u, "expected a namespaced reference, not a credential value");

function validHost(host: string): boolean {
  if (host.length > 253 || !/^[A-Za-z0-9:.-]+$/u.test(host)) return false;
  if (isIP(host) !== 0) return true;
  // Do not reinterpret malformed numeric addresses as DNS names.
  if (host.includes(":") || /^[0-9.]+$/u.test(host)) return false;
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return name.split(".").every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u.test(label));
}

export const targetPathSchema = z.string().min(1).max(4096).refine(
  (value) => posix.isAbsolute(value) && !controls.test(value) && !value.includes("\\") && !value.split("/").includes(".."),
  "expected an absolute POSIX path without control characters or parent traversal",
).transform((value) => {
  const normalized = posix.normalize(value);
  return normalized === "/" ? normalized : normalized.replace(/\/+$/u, "");
});

export const targetHostKeyFingerprintSchema = z.string().refine((value) => {
  if (!/^SHA256:[A-Za-z0-9+/]{43}=?$/u.test(value)) return false;
  const base64 = value.slice(7).replace(/=$/u, "");
  const decoded = Buffer.from(base64, "base64");
  return decoded.length === 32 && decoded.toString("base64").replace(/=$/u, "") === base64;
}, "expected an OpenSSH SHA256 fingerprint").transform((value) => value.replace(/=$/u, ""));

/** Resource limits are trusted configuration, not executable/command allowlists. */
export const executionTargetLimitsSchema = z.object({
  timeoutMs: z.number().finite().int().min(1).max(TARGET_LIMIT_BOUNDS.timeoutMs),
  maxOutputBytes: z.number().finite().int().min(1).max(TARGET_LIMIT_BOUNDS.maxOutputBytes),
  maxConcurrency: z.number().finite().int().min(1).max(TARGET_LIMIT_BOUNDS.maxConcurrency),
}).strict();

const configObjectSchema = z.object({
  targetId: targetIdSchema,
  displayName: z.string().min(1).max(120).refine((value) => !controls.test(value), "control characters are not allowed").pipe(z.string().trim().min(1)),
  transport: z.literal("ssh"),
  host: z.string().refine(validHost, "expected a DNS name, IPv4, or unbracketed IPv6 address").transform((value) => value.toLowerCase()),
  user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\$?$/u, "expected an SSH account name, not user@host or options"),
  port: z.number().finite().int().min(1).max(65535).default(22),
  credentialRef: targetReferenceSchema,
  hostKeyPolicy: z.enum(["strict", "accept-new"]).default("strict"),
  knownHostsRef: targetReferenceSchema.optional(),
  hostKeyFingerprints: z.array(targetHostKeyFingerprintSchema).max(32).default([])
    .transform((values) => [...new Set(values)].sort()),
  defaultCwd: targetPathSchema,
  enforcement: z.enum(["restricted_ro", "supervised"]),
  pathScopes: z.array(targetPathSchema).max(64).default([]).transform((values) => [...new Set(values)].sort()),
  limits: executionTargetLimitsSchema.default({ timeoutMs: 30_000, maxOutputBytes: 1_048_576, maxConcurrency: 1 }),
  attestationIntervalDays: z.number().finite().int().min(1).max(TARGET_LIMIT_BOUNDS.attestationIntervalDays).default(DEFAULT_ATTESTATION_INTERVAL_DAYS),
  enabled: z.boolean().default(true),
}).strict();

function validateConfig(config: z.output<typeof configObjectSchema>, ctx: z.RefinementCtx): void {
  if (config.hostKeyPolicy === "strict" && config.knownHostsRef === undefined && config.hostKeyFingerprints.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hostKeyPolicy"], message: "strict host-key policy requires verification material" });
  }
  if (config.enforcement === "restricted_ro" && config.pathScopes.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pathScopes"], message: "restricted_ro requires nonempty pathScopes" });
  }
}

export const executionTargetConfigSchema = configObjectSchema.superRefine(validateConfig);
/** Strict patches: undefined means unchanged; knownHostsRef: null explicitly clears the reference. */
export const executionTargetPatchSchema = configObjectSchema.omit({ targetId: true }).partial()
  .extend({ knownHostsRef: targetReferenceSchema.nullable().optional() }).strict();
export type ExecutionTargetConfigInput = z.input<typeof executionTargetConfigSchema>;
export type ExecutionTargetConfig = z.output<typeof executionTargetConfigSchema>;
export type ExecutionTargetPatch = z.input<typeof executionTargetPatchSchema>;
export type ExecutionTargetLimits = z.output<typeof executionTargetLimitsSchema>;

export const targetProbeSchema = z.object({
  path: targetPathSchema,
  result: z.enum(["write_denied", "write_succeeded", "error"]),
}).strict();
export const enforcementAttestationSchema = z.object({
  targetId: targetIdSchema,
  configVersion: targetRevisionSchema,
  probedAt: targetTimestampSchema,
  probes: z.array(targetProbeSchema).min(1).max(512),
  configDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  verifier: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/u),
}).strict();
export type EnforcementAttestation = z.output<typeof enforcementAttestationSchema>;
export type TargetProbe = z.output<typeof targetProbeSchema>;

export const executionTargetSchema = configObjectSchema.extend({
  configVersion: targetRevisionSchema,
  createdAt: targetTimestampSchema,
  updatedAt: targetTimestampSchema,
  retiredAt: targetTimestampSchema.nullable(),
  enforcementAttestation: enforcementAttestationSchema.nullable(),
}).strict().superRefine(validateConfig);
export type ExecutionTarget = z.output<typeof executionTargetSchema>;

export const agentTargetBindingInputSchema = z.object({
  agentId: targetIdSchema,
  targetId: targetIdSchema,
  enabled: z.boolean().default(true),
}).strict();
export const agentTargetBindingPatchSchema = z.object({ enabled: z.boolean().optional() }).strict();
export const agentTargetBindingSchema = agentTargetBindingInputSchema.extend({
  bindingId: z.string().uuid(),
  revision: targetRevisionSchema,
  createdAt: targetTimestampSchema,
  updatedAt: targetTimestampSchema,
  unboundAt: targetTimestampSchema.nullable(),
}).strict();
export type AgentTargetBindingInput = z.input<typeof agentTargetBindingInputSchema>;
export type AgentTargetBindingPatch = z.input<typeof agentTargetBindingPatchSchema>;
export type AgentTargetBinding = z.output<typeof agentTargetBindingSchema>;

/** Digest of normalized profile configuration, excluding versions, timestamps and probe results. */
export function executionTargetConfigDigest(target: ExecutionTargetConfigInput): string {
  const configuration = executionTargetConfigSchema.parse(Object.fromEntries(
    Object.keys(configObjectSchema.shape).map((key) => [key, Reflect.get(target, key)]),
  ));
  return createHash("sha256").update("voxloom.execution-target.config.v1\0").update(JSON.stringify(configuration)).digest("hex");
}

export type AttestationStatus = "fresh" | "stale" | "failed" | "missing" | "n/a";

/** Freshness covers only this recorded probe matrix, never every path's OS permissions. */
export function deriveAttestationStatus(target: ExecutionTarget, now = Date.now()): AttestationStatus {
  if (target.enforcement === "supervised") return "n/a";
  if (target.enforcementAttestation === null) return "missing";
  const parsed = enforcementAttestationSchema.safeParse(target.enforcementAttestation);
  if (!parsed.success) return "failed";
  const result = parsed.data;
  if (!targetTimestampSchema.safeParse(now).success || result.targetId !== target.targetId || result.configVersion !== target.configVersion ||
    result.configDigest !== executionTargetConfigDigest(target) || result.probedAt < target.updatedAt || result.probedAt > now ||
    now - result.probedAt >= target.attestationIntervalDays * 86_400_000) return "stale";
  if (target.pathScopes.length === 0 || result.probes.some((probe) => probe.result !== "write_denied") ||
    !target.pathScopes.every((root) => result.probes.some((probe) => probe.path === root))) return "failed";
  return "fresh";
}

export type PublicExecutionTarget = Omit<ExecutionTarget, "credentialRef" | "knownHostsRef" | "enforcementAttestation"> & {
  attestationStatus: AttestationStatus;
  enforcementAttestation: Omit<EnforcementAttestation, "configDigest"> | null;
};

/** Owner-UI projection: explicit allowlist, no references, raw Runtime text, or credential values. */
export function publicExecutionTarget(target: ExecutionTarget, now = Date.now()): PublicExecutionTarget {
  const attestation = target.enforcementAttestation;
  return {
    targetId: target.targetId, displayName: target.displayName, transport: target.transport,
    host: target.host, user: target.user, port: target.port, hostKeyPolicy: target.hostKeyPolicy,
    hostKeyFingerprints: [...target.hostKeyFingerprints], defaultCwd: target.defaultCwd,
    enforcement: target.enforcement, pathScopes: [...target.pathScopes],
    limits: { timeoutMs: target.limits.timeoutMs, maxOutputBytes: target.limits.maxOutputBytes, maxConcurrency: target.limits.maxConcurrency },
    attestationIntervalDays: target.attestationIntervalDays, enabled: target.enabled, configVersion: target.configVersion,
    createdAt: target.createdAt, updatedAt: target.updatedAt, retiredAt: target.retiredAt,
    attestationStatus: deriveAttestationStatus(target, now),
    enforcementAttestation: attestation === null ? null : {
      targetId: attestation.targetId, configVersion: attestation.configVersion, probedAt: attestation.probedAt,
      probes: attestation.probes.map(({ path, result }) => ({ path, result })), verifier: attestation.verifier,
    },
  };
}

export type TargetEligibilityReason = "eligible" | "agent_missing" | "agent_disabled" | "binding_disabled" | "target_disabled" |
  "attestation_missing" | "attestation_stale" | "attestation_failed";
export interface AgentTargetEligibility {
  binding: AgentTargetBinding;
  target: PublicExecutionTarget;
  /** Configuration eligibility only. The caller still needs execution/task authorization. */
  eligible: boolean;
  reason: TargetEligibilityReason;
}
