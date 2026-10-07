import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  agentTargetBindingInputSchema, executionTargetConfigDigest, executionTargetConfigSchema, executionTargetPatchSchema,
  publicExecutionTarget, targetIdSchema, targetRevisionSchema, targetTimestampSchema,
  type AgentTargetBinding, type ExecutionTarget, type ExecutionTargetConfig, type ExecutionTargetConfigInput,
  type ExecutionTargetPatch, type PublicExecutionTarget,
} from "./target-model.ts";
import type { TargetListOptions } from "./target-registry.ts";
import {
  learnedTargetKnownHosts, normalizeTargetKnownHosts, normalizeTargetPrivateKey, readTargetCredential, targetCredentialDocument,
  TargetCredentialError, type TargetAdminDependencies, type TargetCredentialStatus,
} from "./target-credentials.ts";

export interface TargetCredentialInput {
  privateKey: string;
  knownHosts?: string | null;
  /** Per-target, explicit TOFU consent. Not inferred from other profiles or host names. */
  confirmAcceptNew?: boolean;
}
export type TargetCreateInput = Omit<ExecutionTargetConfigInput, "credentialRef" | "knownHostsRef"> & TargetCredentialInput;
export type TargetUpdateInput = Omit<ExecutionTargetPatch, "credentialRef" | "knownHostsRef"> & Partial<TargetCredentialInput>;
export type TargetView = PublicExecutionTarget & { credentialStatus: TargetCredentialStatus };
export class TargetAdminInputError extends Error {
  constructor() { super("target_input_invalid"); this.name = "TargetAdminInputError"; }
}

const patchSchema = executionTargetPatchSchema.omit({ credentialRef: true, knownHostsRef: true }).extend({
  privateKey: z.string().max(8192).optional(), knownHosts: z.string().max(4096).nullable().optional(),
  confirmAcceptNew: z.boolean().optional(),
}).strict();
const createSchema = patchSchema.extend({ targetId: targetIdSchema, privateKey: z.string().max(8192) }).strict();
const listOptionsSchema = z.object({ includeRetired: z.boolean().optional() }).strict();

function validate<T>(operation: () => T): T {
  try { return operation(); } catch { throw new TargetAdminInputError(); }
}
function configOf(target: ExecutionTarget): ExecutionTargetConfig {
  const { configVersion, createdAt, updatedAt, retiredAt, enforcementAttestation, ...config } = target;
  return config;
}
function configWithMaterial(config: Record<string, unknown>, ref: string, knownHosts: string): ExecutionTargetConfig {
  return executionTargetConfigSchema.parse({ ...config, credentialRef: ref, knownHostsRef: knownHosts ? ref : undefined });
}

/** Trusted-owner service: construct only with the authenticated account's dependencies.
 * HTTP callers authenticate ownership BEFORE calling; no body can supply authority or refs.
 * Every public method returns public projection/binding data only. Runtime resolution lives
 * in the separate TargetConnectionResolver, never on this public facade. */
export class TargetAdmin {
  readonly #dependencies: TargetAdminDependencies;
  constructor(dependencies: TargetAdminDependencies) { this.#dependencies = dependencies; }

  create(input: unknown, expectedConfigVersion = 0): TargetView {
    const prepared = validate(() => {
      targetTimestampSchema.parse(expectedConfigVersion);
      const { privateKey, knownHosts, confirmAcceptNew, ...config } = createSchema.parse(input);
      const ref = `ssh-target:${randomUUID()}`;
      const target = configWithMaterial(config, ref, knownHosts ?? "");
      const secret = normalizeTargetPrivateKey(privateKey);
      const material = knownHosts == null ? "" : normalizeTargetKnownHosts(knownHosts, target);
      if (target.hostKeyPolicy === "accept-new" && confirmAcceptNew !== true) throw new TargetAdminInputError();
      return { target, document: targetCredentialDocument(target, targetRevisionSchema.parse(expectedConfigVersion + 1),
        secret, material, target.hostKeyPolicy === "accept-new" && confirmAcceptNew === true) };
    });
    const { registry, credentials } = this.#dependencies;
    // Only the registry commit is inside the credential lock/rollback callback.
    const created = credentials.putDingTalkSecretAndCommit(prepared.target.credentialRef, prepared.document,
      () => registry.createTarget(prepared.target, expectedConfigVersion));
    return this.#view(created);
  }

  update(targetId: string, expectedConfigVersion: number, input: unknown): TargetView {
    const parsed = validate(() => {
      targetIdSchema.parse(targetId); targetRevisionSchema.parse(expectedConfigVersion);
      return patchSchema.parse(input);
    });
    const { registry, credentials } = this.#dependencies;
    const current = registry.getTarget(targetId);
    if (!current) throw new TargetCredentialError("target_unavailable");
    const { privateKey, knownHosts, confirmAcceptNew, ...rawPatch } = parsed;
    const patch = Object.fromEntries(Object.entries(rawPatch).filter(([, value]) => value !== undefined));
    const previous = readTargetCredential(credentials, current);
    const prepared = validate(() => {
      const config = { ...configOf(current), ...patch };
      const endpointChanged = config.host !== current.host || config.port !== current.port;
      const freshTrust = endpointChanged && config.hostKeyPolicy === "accept-new" && knownHosts === undefined;
      const material = freshTrust ? "" : knownHosts === undefined ? previous.knownHosts : knownHosts === null ? "" : knownHosts;
      if (freshTrust && patch.hostKeyFingerprints === undefined) config.hostKeyFingerprints = [];
      const target = configWithMaterial(config, current.credentialRef, material);
      const identityChanged = target.host !== current.host || target.user !== current.user || target.port !== current.port ||
        privateKey !== undefined || knownHosts !== undefined || JSON.stringify(target.hostKeyFingerprints) !== JSON.stringify(current.hostKeyFingerprints);
      if (target.hostKeyPolicy === "accept-new" && (current.hostKeyPolicy !== "accept-new" || identityChanged) && confirmAcceptNew !== true) {
        throw new TargetAdminInputError();
      }
      const rotating = privateKey !== undefined || knownHosts !== undefined;
      if (!rotating && executionTargetConfigDigest(target) === executionTargetConfigDigest(current)) return null;
      // A new document for each changed config keeps identity/version/digest checks exact.
      // Even resubmitting identical secret material is an explicit immutable rotation.
      const retainedHosts = knownHosts === undefined && target.host === current.host && target.port === current.port
        ? learnedTargetKnownHosts(this.#dependencies, current) : material;
      const ref = `ssh-target:${randomUUID()}`;
      const changed = configWithMaterial(target, ref, retainedHosts);
      const document = targetCredentialDocument(changed, targetRevisionSchema.parse(current.configVersion + 1),
        privateKey ?? previous.secret, retainedHosts, changed.hostKeyPolicy === "accept-new" && (confirmAcceptNew === true || previous.acceptNewConfirmed));
      const { targetId: stableId, ...changes } = changed;
      return { ref, document, changes: { ...changes, knownHostsRef: changed.knownHostsRef ?? null } };
    });
    if (prepared === null) return this.#view(registry.updateTarget(targetId, expectedConfigVersion, {}));
    const updated = credentials.putDingTalkSecretAndCommit(prepared.ref, prepared.document,
      () => registry.updateTarget(targetId, expectedConfigVersion, prepared.changes));
    return this.#view(updated);
  }

  retire(targetId: string, expectedConfigVersion: number): TargetView {
    validate(() => { targetIdSchema.parse(targetId); targetRevisionSchema.parse(expectedConfigVersion); });
    return this.#view(this.#dependencies.registry.retireTarget(targetId, expectedConfigVersion));
  }

  list(options: TargetListOptions = {}): TargetView[] {
    validate(() => listOptionsSchema.parse(options));
    return this.#dependencies.registry.listTargets(options).map((target) => this.#view(target));
  }

  detail(targetId: string, options: TargetListOptions = {}): TargetView | null {
    validate(() => { targetIdSchema.parse(targetId); listOptionsSchema.parse(options); });
    const target = this.#dependencies.registry.getTarget(targetId, options);
    return target === null ? null : this.#view(target);
  }

  bind(input: unknown, expectedRevision = 0): AgentTargetBinding {
    const binding = validate(() => { targetTimestampSchema.parse(expectedRevision); return agentTargetBindingInputSchema.parse(input); });
    return this.#dependencies.registry.bind(binding, expectedRevision);
  }

  unbind(bindingId: string, expectedRevision: number): AgentTargetBinding {
    validate(() => { z.string().uuid().parse(bindingId); targetRevisionSchema.parse(expectedRevision); });
    return this.#dependencies.registry.unbind(bindingId, expectedRevision);
  }

  #view(target: ExecutionTarget): TargetView {
    let credentialStatus: TargetCredentialStatus = "inactive";
    if (target.retiredAt === null && target.enabled) {
      try {
        const document = readTargetCredential(this.#dependencies.credentials, target);
        credentialStatus = target.hostKeyPolicy === "strict" && !document.knownHosts ? "needs_runtime_key_verification" : "configured";
      } catch (error) {
        credentialStatus = error instanceof TargetCredentialError && error.code === "credential_missing" ? "missing" : "invalid";
      }
    }
    return { ...publicExecutionTarget(target), credentialStatus };
  }
}
