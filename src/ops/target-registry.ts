import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import {
  agentTargetBindingInputSchema, agentTargetBindingPatchSchema, agentTargetBindingSchema,
  enforcementAttestationSchema, executionTargetConfigDigest, executionTargetConfigSchema,
  executionTargetPatchSchema, executionTargetSchema, publicExecutionTarget,
  targetRevisionSchema, targetTimestampSchema,
  type AgentTargetBinding, type AgentTargetBindingInput, type AgentTargetBindingPatch, type AgentTargetEligibility,
  type EnforcementAttestation, type ExecutionTarget, type ExecutionTargetConfigInput, type ExecutionTargetPatch,
  type PublicExecutionTarget, type TargetEligibilityReason,
} from "./target-model.ts";

export class TargetRevisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetRevisionConflictError";
  }
}

export interface TargetRegistryOptions { now?: () => number }
export interface TargetListOptions { includeRetired?: boolean }
export interface BindingReadOptions { includeUnbound?: boolean }
export interface BindingListOptions extends BindingReadOptions { agentId?: string; targetId?: string }

interface TargetRow {
  target_id: string; display_name: string; transport: "ssh"; host: string; ssh_user: string; port: number;
  credential_ref: string; host_key_policy: "strict" | "accept-new"; known_hosts_ref: string | null;
  host_key_fingerprints_json: string; default_cwd: string; enforcement: "restricted_ro" | "supervised";
  path_scopes_json: string; limits_json: string; attestation_interval_days: number; enabled: number;
  config_version: number; created_at: number; updated_at: number; retired_at: number | null;
  enforcement_attestation_json: string | null;
}
interface BindingRow {
  binding_id: string; agent_id: string; target_id: string; enabled: number; revision: number;
  created_at: number; updated_at: number; unbound_at: number | null;
}

function targetFromRow(row: TargetRow): ExecutionTarget {
  return executionTargetSchema.parse({
    targetId: row.target_id, displayName: row.display_name, transport: row.transport, host: row.host,
    user: row.ssh_user, port: row.port, credentialRef: row.credential_ref, hostKeyPolicy: row.host_key_policy,
    ...(row.known_hosts_ref === null ? {} : { knownHostsRef: row.known_hosts_ref }),
    hostKeyFingerprints: JSON.parse(row.host_key_fingerprints_json), defaultCwd: row.default_cwd,
    enforcement: row.enforcement, pathScopes: JSON.parse(row.path_scopes_json), limits: JSON.parse(row.limits_json),
    attestationIntervalDays: row.attestation_interval_days, enabled: row.enabled === 1, configVersion: row.config_version,
    createdAt: row.created_at, updatedAt: row.updated_at, retiredAt: row.retired_at,
    enforcementAttestation: row.enforcement_attestation_json === null ? null : JSON.parse(row.enforcement_attestation_json),
  });
}
function bindingFromRow(row: BindingRow): AgentTargetBinding {
  return agentTargetBindingSchema.parse({
    bindingId: row.binding_id, agentId: row.agent_id, targetId: row.target_id, enabled: row.enabled === 1,
    revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at, unboundAt: row.unbound_at,
  });
}
function assertVersion(actual: number, expected: number): void {
  targetTimestampSchema.parse(expected); // zero denotes a never-created identity
  if (actual !== expected) throw new TargetRevisionConflictError("target or binding revision conflict");
}
function nextVersion(current: number): number {
  return targetRevisionSchema.parse(current + 1);
}
function assertChanged(changes: number): void {
  if (changes !== 1) throw new TargetRevisionConflictError("target or binding revision conflict");
}

/**
 * DAL over the caller's account registry Database; never opens/closes a DB,
 * migrates schema_meta, runs SSH, resolves credentials, or issues task grants.
 * Install EXECUTION_TARGET_TABLES_DDL before constructing this store.
 */
export class TargetRegistry {
  private readonly clock: () => number;
  constructor(private readonly db: Database, options: TargetRegistryOptions = {}) {
    this.clock = options.now ?? Date.now;
  }

  /** New identity expects 0; recreation MUST supply the retired tombstone's version. */
  createTarget(input: ExecutionTargetConfigInput, expectedConfigVersion = 0): ExecutionTarget {
    const config = executionTargetConfigSchema.parse(input);
    return this.db.transaction(() => {
      const old = this.getTarget(config.targetId, { includeRetired: true });
      assertVersion(old?.configVersion ?? 0, expectedConfigVersion);
      if (old !== null && old.retiredAt === null) throw new TargetRevisionConflictError("target already exists");
      const now = Math.max(this.#now(), old?.updatedAt ?? 0);
      const target: ExecutionTarget = {
        ...config, configVersion: nextVersion(old?.configVersion ?? 0), createdAt: now, updatedAt: now,
        retiredAt: null, enforcementAttestation: null,
      };
      this.#saveTarget(target, expectedConfigVersion);
      this.#audit(old === null ? "execution_target.created" : "execution_target.recreated", "execution_target", target.targetId,
        { configVersion: target.configVersion }, now);
      return target;
    }).immediate();
  }

  getTarget(targetId: string, options: TargetListOptions = {}): ExecutionTarget | null {
    const row = this.db.query("SELECT * FROM execution_targets WHERE target_id=? AND (?=1 OR retired_at IS NULL)")
      .get(targetId, options.includeRetired ? 1 : 0) as TargetRow | null;
    return row === null ? null : targetFromRow(row);
  }

  listTargets(options: TargetListOptions = {}): ExecutionTarget[] {
    return (this.db.query("SELECT * FROM execution_targets WHERE ?=1 OR retired_at IS NULL ORDER BY display_name,target_id")
      .all(options.includeRetired ? 1 : 0) as TargetRow[]).map(targetFromRow);
  }

  getPublicTarget(targetId: string, options: TargetListOptions = {}): PublicExecutionTarget | null {
    const target = this.getTarget(targetId, options);
    return target === null ? null : publicExecutionTarget(target, this.#now());
  }

  listPublicTargets(options: TargetListOptions = {}): PublicExecutionTarget[] {
    const now = this.#now();
    return this.listTargets(options).map((target) => publicExecutionTarget(target, now));
  }

  updateTarget(targetId: string, expectedConfigVersion: number, input: ExecutionTargetPatch): ExecutionTarget {
    const patch = executionTargetPatchSchema.parse(input);
    return this.db.transaction(() => {
      const current = this.#requireTarget(targetId);
      assertVersion(current.configVersion, expectedConfigVersion);
      const { configVersion, createdAt, updatedAt, retiredAt, enforcementAttestation, ...config } = current;
      const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, value === null ? undefined : value]));
      const changed = executionTargetConfigSchema.parse({ ...config, ...changes });
      if (executionTargetConfigDigest(changed) === executionTargetConfigDigest(current)) return current;
      const now = Math.max(this.#now(), updatedAt);
      const target: ExecutionTarget = {
        ...changed, configVersion: nextVersion(configVersion), createdAt, updatedAt: now, retiredAt,
        // Keep the old result for owner inspection, but its version no longer matches.
        enforcementAttestation,
      };
      this.#saveTarget(target, expectedConfigVersion);
      this.#audit("execution_target.updated", "execution_target", targetId,
        { configVersion: target.configVersion, fields: Object.keys(patch) }, now);
      return target;
    }).immediate();
  }

  /** Soft-delete only. Tombstones prevent old grants/CAS from matching recreated IDs. */
  retireTarget(targetId: string, expectedConfigVersion: number): ExecutionTarget {
    return this.db.transaction(() => {
      const current = this.#requireTarget(targetId);
      assertVersion(current.configVersion, expectedConfigVersion);
      const now = Math.max(this.#now(), current.updatedAt);
      const retired: ExecutionTarget = {
        ...current, enabled: false, configVersion: nextVersion(current.configVersion), updatedAt: now, retiredAt: now,
      };
      this.#saveTarget(retired, expectedConfigVersion);
      for (const binding of this.listBindings({ targetId })) this.#endBinding(binding, Math.max(now, binding.updatedAt));
      this.#audit("execution_target.retired", "execution_target", targetId, { configVersion: retired.configVersion }, now);
      return retired;
    }).immediate();
  }

  /**
   * Trusted Runtime ingestion only, not a model-facing API. The Runtime must
   * anchor the probe to the version/digest it actually inspected. No remote probe
   * is performed here. Identity/configuration and their timestamps never change.
   */
  recordAttestation(input: EnforcementAttestation): ExecutionTarget {
    const result = enforcementAttestationSchema.parse(input);
    return this.db.transaction(() => {
      const target = this.#requireTarget(result.targetId);
      assertVersion(target.configVersion, result.configVersion);
      const now = this.#now();
      if (result.configDigest !== executionTargetConfigDigest(target) || result.probedAt < target.updatedAt || result.probedAt > now) {
        throw new TargetRevisionConflictError("attestation configuration or probe timestamp conflict");
      }
      const previous = target.enforcementAttestation;
      if (previous !== null && previous.configVersion === result.configVersion && previous.probedAt >= result.probedAt) {
        if (JSON.stringify(previous) === JSON.stringify(result)) return target;
        throw new TargetRevisionConflictError("attestation is older than or conflicts with the recorded probe");
      }
      assertChanged(this.db.query(
        "UPDATE execution_targets SET enforcement_attestation_json=? WHERE target_id=? AND config_version=? AND retired_at IS NULL",
      ).run(JSON.stringify(result), target.targetId, result.configVersion).changes);
      this.#audit("execution_target.attested", "execution_target", target.targetId,
        { configVersion: result.configVersion, probedAt: result.probedAt }, now);
      return { ...target, enforcementAttestation: result };
    }).immediate();
  }

  /** Rebind requires the unbound pair's revision; its UUID and revision history survive. */
  bind(input: AgentTargetBindingInput, expectedRevision = 0): AgentTargetBinding {
    const parsed = agentTargetBindingInputSchema.parse(input);
    return this.db.transaction(() => {
      this.#requireTarget(parsed.targetId);
      if (this.db.query("SELECT agent_id FROM agents WHERE agent_id=?").get(parsed.agentId) === null) throw new Error("agent not found");
      const old = this.bindingFor(parsed.agentId, parsed.targetId, { includeUnbound: true });
      assertVersion(old?.revision ?? 0, expectedRevision);
      if (old !== null && old.unboundAt === null) throw new TargetRevisionConflictError("agent is already bound to target");
      const now = Math.max(this.#now(), old?.updatedAt ?? 0);
      const binding: AgentTargetBinding = {
        ...parsed, bindingId: old?.bindingId ?? randomUUID(), revision: nextVersion(old?.revision ?? 0),
        createdAt: old?.createdAt ?? now, updatedAt: now, unboundAt: null,
      };
      assertChanged(this.db.query(`
        INSERT INTO agent_target_bindings(binding_id,agent_id,target_id,enabled,revision,created_at,updated_at,unbound_at)
        VALUES(?,?,?,?,?,?,?,NULL)
        ON CONFLICT(agent_id,target_id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,
          updated_at=excluded.updated_at,unbound_at=NULL
        WHERE agent_target_bindings.revision=? AND agent_target_bindings.unbound_at IS NOT NULL
      `).run(binding.bindingId, binding.agentId, binding.targetId, binding.enabled ? 1 : 0,
        binding.revision, binding.createdAt, binding.updatedAt, expectedRevision).changes);
      this.#audit("agent_target_binding.bound", "agent_target_binding", binding.bindingId,
        { agentId: binding.agentId, targetId: binding.targetId, revision: binding.revision }, now);
      return binding;
    }).immediate();
  }

  getBinding(bindingId: string, options: BindingReadOptions = {}): AgentTargetBinding | null {
    const row = this.db.query("SELECT * FROM agent_target_bindings WHERE binding_id=? AND (?=1 OR unbound_at IS NULL)")
      .get(bindingId, options.includeUnbound ? 1 : 0) as BindingRow | null;
    return row === null ? null : bindingFromRow(row);
  }

  bindingFor(agentId: string, targetId: string, options: BindingReadOptions = {}): AgentTargetBinding | null {
    const row = this.db.query("SELECT * FROM agent_target_bindings WHERE agent_id=? AND target_id=? AND (?=1 OR unbound_at IS NULL)")
      .get(agentId, targetId, options.includeUnbound ? 1 : 0) as BindingRow | null;
    return row === null ? null : bindingFromRow(row);
  }

  listBindings(filter: BindingListOptions = {}): AgentTargetBinding[] {
    return (this.db.query(`SELECT * FROM agent_target_bindings
      WHERE (?1 IS NULL OR agent_id=?1) AND (?2 IS NULL OR target_id=?2) AND (?3=1 OR unbound_at IS NULL)
      ORDER BY created_at,binding_id`).all(filter.agentId ?? null, filter.targetId ?? null, filter.includeUnbound ? 1 : 0) as BindingRow[])
      .map(bindingFromRow);
  }

  updateBinding(bindingId: string, expectedRevision: number, input: AgentTargetBindingPatch): AgentTargetBinding {
    const patch = agentTargetBindingPatchSchema.parse(input);
    return this.db.transaction(() => {
      const current = this.#requireBinding(bindingId);
      assertVersion(current.revision, expectedRevision);
      const enabled = patch.enabled ?? current.enabled;
      if (enabled === current.enabled) return current;
      const now = Math.max(this.#now(), current.updatedAt);
      const revision = nextVersion(current.revision);
      assertChanged(this.db.query(`UPDATE agent_target_bindings SET enabled=?,revision=?,updated_at=?
        WHERE binding_id=? AND revision=? AND unbound_at IS NULL`)
        .run(enabled ? 1 : 0, revision, now, bindingId, expectedRevision).changes);
      this.#audit("agent_target_binding.updated", "agent_target_binding", bindingId, { revision, enabled }, now);
      return { ...current, enabled, revision, updatedAt: now };
    }).immediate();
  }

  unbind(bindingId: string, expectedRevision: number): AgentTargetBinding {
    return this.db.transaction(() => {
      const current = this.#requireBinding(bindingId);
      assertVersion(current.revision, expectedRevision);
      return this.#endBinding(current, Math.max(this.#now(), current.updatedAt));
    }).immediate();
  }

  /** Snapshot eligibility, NOT a grant; Runtime must revalidate the binding/version before use. */
  eligibilityForAgent(agentId: string): AgentTargetEligibility[] {
    return this.db.transaction(() => {
      const agent = this.db.query("SELECT enabled FROM agents WHERE agent_id=?").get(agentId) as { enabled: number } | null;
      const now = this.#now();
      return this.listBindings({ agentId }).flatMap((binding): AgentTargetEligibility[] => {
        const config = this.getTarget(binding.targetId);
        if (config === null) return [];
        const target = publicExecutionTarget(config, now);
        let reason: TargetEligibilityReason = "eligible";
        if (agent === null) reason = "agent_missing";
        else if (agent.enabled !== 1) reason = "agent_disabled";
        else if (!binding.enabled) reason = "binding_disabled";
        else if (!target.enabled) reason = "target_disabled";
        else if (target.attestationStatus !== "fresh" && target.attestationStatus !== "n/a") reason = `attestation_${target.attestationStatus}`;
        return [{ binding, target, eligible: reason === "eligible", reason }];
      });
    }).deferred();
  }

  #requireTarget(targetId: string): ExecutionTarget {
    const target = this.getTarget(targetId);
    if (target === null) throw new Error("target not found");
    return target;
  }

  #requireBinding(bindingId: string): AgentTargetBinding {
    const binding = this.getBinding(bindingId);
    if (binding === null) throw new Error("target binding not found");
    return binding;
  }

  #endBinding(current: AgentTargetBinding, now: number): AgentTargetBinding {
    const revision = nextVersion(current.revision);
    assertChanged(this.db.query(`UPDATE agent_target_bindings SET enabled=0,revision=?,updated_at=?,unbound_at=?
      WHERE binding_id=? AND revision=? AND unbound_at IS NULL`)
      .run(revision, now, now, current.bindingId, current.revision).changes);
    this.#audit("agent_target_binding.unbound", "agent_target_binding", current.bindingId,
      { agentId: current.agentId, targetId: current.targetId, revision }, now);
    return { ...current, enabled: false, revision, updatedAt: now, unboundAt: now };
  }

  #saveTarget(target: ExecutionTarget, expectedConfigVersion: number): void {
    assertChanged(this.db.query(`
      INSERT INTO execution_targets(target_id,display_name,transport,host,ssh_user,port,credential_ref,host_key_policy,
        known_hosts_ref,host_key_fingerprints_json,default_cwd,enforcement,path_scopes_json,limits_json,
        attestation_interval_days,enabled,config_version,created_at,updated_at,retired_at,enforcement_attestation_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target_id) DO UPDATE SET display_name=excluded.display_name,transport=excluded.transport,
        host=excluded.host,ssh_user=excluded.ssh_user,port=excluded.port,credential_ref=excluded.credential_ref,
        host_key_policy=excluded.host_key_policy,known_hosts_ref=excluded.known_hosts_ref,
        host_key_fingerprints_json=excluded.host_key_fingerprints_json,default_cwd=excluded.default_cwd,
        enforcement=excluded.enforcement,path_scopes_json=excluded.path_scopes_json,limits_json=excluded.limits_json,
        attestation_interval_days=excluded.attestation_interval_days,enabled=excluded.enabled,config_version=excluded.config_version,
        created_at=excluded.created_at,updated_at=excluded.updated_at,retired_at=excluded.retired_at,
        enforcement_attestation_json=excluded.enforcement_attestation_json
      WHERE execution_targets.config_version=?
    `).run(target.targetId, target.displayName, target.transport, target.host, target.user, target.port, target.credentialRef,
      target.hostKeyPolicy, target.knownHostsRef ?? null, JSON.stringify(target.hostKeyFingerprints), target.defaultCwd,
      target.enforcement, JSON.stringify(target.pathScopes), JSON.stringify(target.limits), target.attestationIntervalDays,
      target.enabled ? 1 : 0, target.configVersion, target.createdAt, target.updatedAt, target.retiredAt,
      target.enforcementAttestation === null ? null : JSON.stringify(target.enforcementAttestation), expectedConfigVersion).changes);
  }

  #now(): number { return targetTimestampSchema.parse(this.clock()); }

  #audit(action: string, entityType: string, entityId: string, detail: Record<string, unknown>, now: number): void {
    this.db.query("INSERT INTO audit(audit_id,action,entity_type,entity_id,detail_json,created_at) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), action, entityType, entityId, JSON.stringify(detail), now);
  }
}
