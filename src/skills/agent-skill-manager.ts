import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { z } from "zod";

import type { VoxLoomPaths } from "../config/paths.ts";
import { assertAgentSkillSourcePath } from "./agent-skill-source-path.ts";
import { hostSkillsInfoInstructions } from "./skill-install-rule.ts";
import { SKILL_UPLOAD_MAX_BASE64, SKILL_UPLOAD_MAX_BYTES, SKILL_UPLOAD_MAX_FILES } from "./workspace-upload-limits.ts";
import { collectionPackages } from "./skill-library-import.ts";
import { agentSkillRefSchema, agentSkillsSchema, idSchema, type AgentDefinition, type AgentSkillRef } from "../domain.ts";
import type { AgentSkillOperationRecord, Registry } from "../storage/registry.ts";
import {
  AgentSkillStore,
  type AgentSkillPackage,
  type AgentSkillPreparedInstall,
} from "./agent-skill-store.ts";

export type HostSkillManagementOperation = "info" | "list" | "install" | "enable";

export interface HostSkillManagementContext {
  subject_id: string;
  subject_revision: number;
  session_id: string;
  run_id: string;
  call_id: string;
  signal: AbortSignal;
}

export interface AgentSkillSourceProvenance {
  /** `upload`: files an executor read from the run's own workspace (`source` is `workspace:<relative path>`). */
  kind: "local" | "git" | "archive" | "raw" | "upload";
  source: string;
  ref?: string;
  commit?: string;
  /** Archive sources: digest of the downloaded bytes. */
  sha256?: string;
}

export interface ResolvedAgentSkillSource {
  path: string;
  provenance: AgentSkillSourceProvenance;
  cleanup?: () => Promise<void> | void;
}

export interface AgentSkillSourceResolver {
  resolve(input: {
    subjectId: string;
    source: string;
    subdirectory?: string;
    ref?: string;
    /** Single-file raw URL to import when the Git form of a raw link cannot be cloned. */
    fallbackSkillMd?: string;
    signal: AbortSignal;
  }): Promise<ResolvedAgentSkillSource>;
  /** Hosts a link may use; absent means no host policy (tests and local-only resolvers). */
  allowedHosts?: () => readonly string[];
  /** Branch and tag names of a remote repository, for tree and blob links. */
  listRemoteRefs?: (repoUrl: string, signal?: AbortSignal) => Promise<string[]>;
  /** Commit a ref (default: HEAD) currently points to, via `git ls-remote`; null when the ref does not exist. */
  remoteCommit?: (repoUrl: string, ref: string | undefined, signal?: AbortSignal) => Promise<string | null>;
}

export interface AgentSkillManagerServiceOptions {
  paths: VoxLoomPaths;
  registry: Registry;
  sourceResolver: AgentSkillSourceResolver;
}

const emptyArgsSchema = z.object({}).strict();
const relativeSubdirectorySchema = z.string().trim().min(1).max(1_024).refine(value => {
  if (isAbsolute(value) || value.includes("\0")) return false;
  const normalized = value.replaceAll("\\", "/");
  return !normalized.split("/").some(part => part === ".." || part === "");
}, "Skill subdirectory must be a safe relative path");
/**
 * A folder the executor read from the run's own workspace (executor/skill-upload.ts): the worker cannot read the executor's
 * files, so they arrive here. Bounded again on this side; the store's SKILL.md and package checks still apply when staging.
 */
const uploadedPackageSchema = z.object({
  kind: z.literal("workspace"),
  path: z.string().min(1).max(1_024).refine(value => !isAbsolute(value) && !value.split("/").includes(".."), "Uploaded Skill path must be relative"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  files: z.array(z.object({
    path: relativeSubdirectorySchema,
    executable: z.boolean(),
    data: z.string().max(SKILL_UPLOAD_MAX_BASE64).regex(/^[A-Za-z0-9+/]*={0,2}$/u),
  }).strict()).min(1).max(SKILL_UPLOAD_MAX_FILES),
}).strict();
const installArgsSchema = z.object({
  source: z.string().trim().min(1).max(8_192).optional(),
  package: uploadedPackageSchema.optional(),
  subdirectory: relativeSubdirectorySchema.optional(),
  ref: z.string().trim().min(1).max(512).optional(),
  force: z.boolean().default(false),
  enable: z.boolean().default(false),
}).strict().refine(value => (value.source === undefined) !== (value.package === undefined), "Give exactly one of source or package")
  .refine(value => value.package === undefined || (value.subdirectory === undefined && value.ref === undefined), "An uploaded package takes no subdirectory or ref");

/** Writes an uploaded package to a private temporary folder; the caller stages it like any other source and removes it. */
function materializeUpload(upload: z.infer<typeof uploadedPackageSchema>): ResolvedAgentSkillSource {
  const folder = mkdtempSync(join(tmpdir(), "vox-skill-upload-"));
  const cleanup = () => rmSync(folder, { recursive: true, force: true });
  try {
    let total = 0;
    const seen = new Set<string>();
    for (const file of upload.files) {
      if (seen.has(file.path)) throw new Error("Agent Skill package contains a duplicate path");
      seen.add(file.path);
      const bytes = Buffer.from(file.data, "base64");
      total += bytes.length;
      if (total > SKILL_UPLOAD_MAX_BYTES) throw new Error("Agent Skill package total size is too large");
      const target = join(folder, ...file.path.split("/"));
      if (!isInside(folder, target)) throw new Error("Agent Skill path traversal is not allowed");
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { mode: file.executable ? 0o700 : 0o600, flag: "wx" });
    }
    const digest = createHash("sha256");
    for (const file of upload.files) digest.update(`${file.path}\0${file.executable ? 1 : 0}\0${file.data}\0`);
    if (digest.digest("hex") !== upload.sha256) throw new Error("Agent Skill package digest does not match its files");
    return { path: folder, provenance: { kind: "upload", source: `workspace:${upload.path}`, sha256: upload.sha256 }, cleanup };
  } catch (error) { cleanup(); throw error; }
}
const enableArgsSchema = z.object({
  names: z.array(agentSkillRefSchema.shape.name).max(64).refine(
    names => new Set(names).size === names.length,
    "Agent Skill names must be unique",
  ),
  expected_revision: z.number().int().positive(),
}).strict();
const contextIdentitySchema = z.object({
  subject_id: idSchema,
  subject_revision: z.number().int().positive(),
  session_id: z.string().trim().min(1).max(512),
  run_id: z.string().trim().min(1).max(512),
  call_id: z.string().trim().min(1).max(512),
}).strict();

type InstalledSummary = {
  name: string;
  digest: string;
  description: string;
  selection:
    | { state: "unselected" }
    | { state: "selected_current"; selected_digest: string }
    | { state: "selected_older_digest"; selected_digest: string };
};

type InstallPrepared = {
  kind: "install";
  package: AgentSkillPreparedInstall;
  provenance: AgentSkillSourceProvenance;
  force: boolean;
  enable: boolean;
  previousDigest: string | null;
  expectedRevision: number;
  targetSkills: AgentSkillRef[];
};

type InstallCollectionPrepared = {
  kind: "install_collection";
  packages: Array<{ package: AgentSkillPreparedInstall; previousDigest: string | null }>;
  provenance: AgentSkillSourceProvenance;
  force: boolean;
  enable: boolean;
  expectedRevision: number;
  targetSkills: AgentSkillRef[];
};

const REMOTE_COLLECTION_MAX = 16;

type EnablePrepared = {
  kind: "enable";
  expectedRevision: number;
  targetSkills: AgentSkillRef[];
};

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Agent Skill operation contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  throw new Error("Agent Skill operation contains an unsupported value");
}

function requestDigest(operation: HostSkillManagementOperation, args: Record<string, unknown>): string {
  return createHash("sha256").update(canonical({ operation, args })).digest("hex");
}

function isInside(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix));
}

function sourceLabel(provenance: AgentSkillSourceProvenance): string {
  if (provenance.kind === "git") {
    const revision = provenance.commit ?? provenance.ref;
    return revision === undefined ? `git:${provenance.source}` : `git:${provenance.source}@${revision}`;
  }
  if (provenance.kind === "archive") return `archive:${provenance.source}#sha256=${provenance.sha256 ?? ""}`;
  if (provenance.kind === "raw") return `raw:${provenance.source}#sha256=${provenance.sha256 ?? ""}`;
  if (provenance.kind === "upload") return `${provenance.source}#sha256=${provenance.sha256 ?? ""}`;
  return `local:${provenance.source}`;
}

function sameSkills(left: readonly AgentSkillRef[], right: readonly AgentSkillRef[]): boolean {
  return left.length === right.length && left.every((item, index) =>
    item.name === right[index]?.name && item.digest === right[index]?.digest
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Agent Skill operation was aborted");
}

export class AgentSkillManagerService {
  readonly #paths: VoxLoomPaths;
  readonly #registry: Registry;
  readonly #resolver: AgentSkillSourceResolver;
  readonly #store: AgentSkillStore;

  constructor(options: AgentSkillManagerServiceOptions) {
    this.#paths = options.paths;
    this.#registry = options.registry;
    this.#resolver = options.sourceResolver;
    this.#store = new AgentSkillStore(options.paths.root);
  }

  async invoke(
    context: HostSkillManagementContext,
    operation: HostSkillManagementOperation,
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const identity = contextIdentitySchema.parse({
      subject_id: context.subject_id,
      subject_revision: context.subject_revision,
      session_id: context.session_id,
      run_id: context.run_id,
      call_id: context.call_id,
    });
    const args = this.#parseArgs(operation, rawArgs);
    const digest = requestDigest(operation, args);
    if (!this.#registry.isHostSkillSessionCurrent(identity.session_id)) throw new Error("Host Skill session binding is stale");
    const existing = this.#registry.getAgentSkillOperation(identity.subject_id, identity.run_id, identity.call_id);
    if (existing !== null) {
      this.#assertSameRequest(existing, identity, operation, digest);
      if (existing.status === "completed") return existing.result!;
      if (existing.status === "failed") throw new Error(existing.error);
      return this.#resume(context, existing);
    }

    const { current, execution } = this.#authorize(identity.subject_id, identity.subject_revision);
    throwIfAborted(context.signal);
    if (operation === "info" || operation === "list") {
      const result = operation === "info"
        ? this.#info(current, execution)
        : this.#list(current, execution);
      const receipt = this.#registry.beginAgentSkillOperation({
        subjectId: identity.subject_id,
        subjectRevision: identity.subject_revision,
        sessionId: identity.session_id,
        runId: identity.run_id,
        callId: identity.call_id,
        operation,
        requestDigest: digest,
        prepared: { result },
      });
      return this.#replayed(receipt);
    }
    if (operation === "enable") {
      const parsed = enableArgsSchema.parse(args);
      if (parsed.expected_revision !== current.revision) {
        throw new Error(`Agent Skill mutation is stale: current revision is ${current.revision}, expected ${parsed.expected_revision}`);
      }
      const prepared: EnablePrepared = {
        kind: "enable",
        expectedRevision: parsed.expected_revision,
        targetSkills: this.#store.select(identity.subject_id, parsed.names),
      };
      const receipt = this.#registry.beginAgentSkillOperation({
        subjectId: identity.subject_id,
        subjectRevision: identity.subject_revision,
        sessionId: identity.session_id,
        runId: identity.run_id,
        callId: identity.call_id,
        operation,
        requestDigest: digest,
        prepared: prepared as unknown as Record<string, unknown>,
      });
      return this.#resume(context, receipt);
    }

    const parsed = installArgsSchema.parse(args);
    let resolved: ResolvedAgentSkillSource | undefined;
    let receipt: AgentSkillOperationRecord | undefined;
    try {
      resolved = parsed.package !== undefined ? materializeUpload(parsed.package) : await this.#resolver.resolve({
        subjectId: identity.subject_id,
        source: parsed.source!,
        ...(parsed.subdirectory === undefined ? {} : { subdirectory: parsed.subdirectory }),
        ...(parsed.ref === undefined ? {} : { ref: parsed.ref }),
        signal: context.signal,
      });
      throwIfAborted(context.signal);
      const authorizedSource = resolved.provenance.kind !== "local"
        ? this.#validatedResolvedPath(resolved.path)
        : this.#authorizeSource(identity.subject_id, resolved.path);
      const isDirectSkill = lstatSync(authorizedSource).isFile() || existsSync(join(authorizedSource, "SKILL.md"));
      if (!isDirectSkill && resolved.provenance.kind !== "upload") {
        const dirs = collectionPackages(authorizedSource);
        if (dirs.length > REMOTE_COLLECTION_MAX) {
          throw new Error(`Agent Skill collection exceeds limit (max ${REMOTE_COLLECTION_MAX} skills); narrow with subdirectory`);
        }
        const existingByName = new Map(this.#store.list(identity.subject_id).map(item => [item.name, item] as const));
        const seenNames = new Set<string>();
        const preparedPackages: InstallCollectionPrepared["packages"] = [];
        for (const dir of dirs) {
          const staged = this.#store.stage(identity.subject_id, dir);
          if (seenNames.has(staged.name)) throw new Error(`Agent Skill collection contains duplicate skill ${staged.name}`);
          seenNames.add(staged.name);
          const alreadyInstalled = existingByName.get(staged.name);
          if (alreadyInstalled !== undefined && !parsed.force) {
            throw new Error(`Agent Skill ${staged.name} is already installed; pass force to replace it`);
          }
          preparedPackages.push({
            package: { ...staged, source: sourceLabel(resolved.provenance) },
            previousDigest: alreadyInstalled?.digest ?? null,
          });
        }
        const replacing = new Set(preparedPackages.map(item => item.package.name));
        const targetSkills = parsed.enable
          ? agentSkillsSchema.parse([
            ...current.skills.filter(item => !replacing.has(item.name)),
            ...preparedPackages.map(item => ({ name: item.package.name, digest: item.package.digest })),
          ])
          : [];
        if (parsed.enable) this.#store.scope(identity.subject_id, targetSkills);
        const prepared: InstallCollectionPrepared = {
          kind: "install_collection",
          packages: preparedPackages,
          provenance: resolved.provenance,
          force: parsed.force,
          enable: parsed.enable,
          expectedRevision: current.revision,
          targetSkills,
        };
        receipt = this.#registry.beginAgentSkillOperation({
          subjectId: identity.subject_id,
          subjectRevision: identity.subject_revision,
          sessionId: identity.session_id,
          runId: identity.run_id,
          callId: identity.call_id,
          operation,
          requestDigest: digest,
          prepared: prepared as unknown as Record<string, unknown>,
        });
      } else {
        const staged = this.#store.stage(identity.subject_id, authorizedSource);
        const alreadyInstalled = this.#store.list(identity.subject_id).find(item => item.name === staged.name);
        if (alreadyInstalled !== undefined && !parsed.force) {
          throw new Error(`Agent Skill ${staged.name} is already installed; pass force to replace it`);
        }
        const packageForReceipt = { ...staged, source: sourceLabel(resolved.provenance) };
        const targetSkills = parsed.enable
          ? agentSkillsSchema.parse([
            ...current.skills.filter(item => item.name !== staged.name),
            { name: staged.name, digest: staged.digest },
          ])
          : [];
        if (parsed.enable) this.#store.scope(identity.subject_id, targetSkills);
        const prepared: InstallPrepared = {
          kind: "install",
          package: packageForReceipt,
          provenance: resolved.provenance,
          force: parsed.force,
          enable: parsed.enable,
          previousDigest: alreadyInstalled?.digest ?? null,
          expectedRevision: current.revision,
          targetSkills,
        };
        receipt = this.#registry.beginAgentSkillOperation({
          subjectId: identity.subject_id,
          subjectRevision: identity.subject_revision,
          sessionId: identity.session_id,
          runId: identity.run_id,
          callId: identity.call_id,
          operation,
          requestDigest: digest,
          prepared: prepared as unknown as Record<string, unknown>,
        });
      }
    } finally {
      try {
        await resolved?.cleanup?.();
      } catch {
        // The immutable snapshot and durable receipt no longer depend on a
        // resolver-owned temporary export. Cleanup is best effort.
      }
    }
    return this.#resume(context, receipt!);
  }

  #parseArgs(operation: HostSkillManagementOperation, args: Record<string, unknown>): Record<string, unknown> {
    if (operation === "info" || operation === "list") return emptyArgsSchema.parse(args);
    if (operation === "install") return installArgsSchema.parse(args);
    if (operation === "enable") return enableArgsSchema.parse(args);
    throw new Error(`Unsupported Agent Skill operation: ${String(operation)}`);
  }

  #authorize(subjectId: string, subjectRevision: number): { current: AgentDefinition; execution: AgentDefinition } {
    const current = this.#registry.getAgent(subjectId);
    if (current === null) throw new Error("Agent Skill subject does not exist");
    if (!current.enabled) throw new Error("Agent Skill subject is disabled");
    if (current.kind !== "local") throw new Error("Remote Agents do not support local Skills");
    const execution = this.#registry.getAgentRevision(subjectId, subjectRevision);
    if (execution === null) throw new Error(`Agent Skill subject revision ${subjectRevision} does not exist`);
    if (execution.kind !== "local") throw new Error("The bound Agent revision does not support local Skills");
    return { current, execution };
  }

  #authorizeSource(subjectId: string, candidate: string): string {
    return assertAgentSkillSourcePath(this.#paths, subjectId, this.#validatedResolvedPath(candidate));
  }

  #validatedResolvedPath(candidate: string): string {
    const canonical = realpathSync(candidate);
    const stat = lstatSync(canonical);
    if (!stat.isDirectory() && !stat.isFile()) throw new Error("Agent Skill source must be a directory or SKILL.md");
    return canonical;
  }

  #assertSameRequest(
    record: AgentSkillOperationRecord,
    identity: { subject_id: string; subject_revision: number; session_id: string },
    operation: HostSkillManagementOperation,
    digest: string,
  ): void {
    if (record.subjectRevision !== identity.subject_revision || record.sessionId !== identity.session_id ||
      record.operation !== operation || record.requestDigest !== digest) {
      throw new Error("Agent Skill operation idempotency conflict: request differs");
    }
  }

  #replayed(receipt: AgentSkillOperationRecord): Record<string, unknown> {
    if (receipt.status === "completed") return receipt.result!;
    if (receipt.status === "failed") throw new Error(receipt.error);
    const preparedResult = receipt.prepared.result;
    if (preparedResult === null || typeof preparedResult !== "object" || Array.isArray(preparedResult)) {
      throw new Error("Agent Skill read receipt is invalid");
    }
    return this.#complete(receipt, preparedResult as Record<string, unknown>);
  }

  async #resume(
    context: HostSkillManagementContext,
    receipt: AgentSkillOperationRecord,
  ): Promise<Record<string, unknown>> {
    if (receipt.status !== "prepared") return this.#replayed(receipt);
    let result: Record<string, unknown>;
    try {
      throwIfAborted(context.signal);
      // A prepared receipt proves call identity, not continuing authority.
      // Recheck the current subject before every recovered mutation.
      if (!this.#registry.isHostSkillSessionCurrent(receipt.sessionId)) throw new Error("Host Skill session binding is stale");
      this.#authorize(receipt.subjectId, receipt.subjectRevision);
      if (receipt.operation === "install") {
        const rawPrepared = receipt.prepared as unknown as InstallPrepared | InstallCollectionPrepared;
        if (rawPrepared.kind === "install_collection") {
          const existingMap = new Map(this.#store.list(receipt.subjectId).map(item => [item.name, item.digest] as const));
          for (const item of rawPrepared.packages) {
            const observed = existingMap.get(item.package.name) ?? null;
            if (observed !== item.previousDigest && observed !== item.package.digest) {
              throw new Error(
                `Agent Skill ${item.package.name} changed since this install was prepared; refusing to overwrite a newer installation`,
              );
            }
          }
          const installedPackages: AgentSkillPackage[] = [];
          for (const item of rawPrepared.packages) {
            installedPackages.push(this.#store.installPrepared(receipt.subjectId, item.package, {
              force: rawPrepared.force,
              replay: true,
              source: item.package.source,
            }));
          }
          let current = this.#registry.getAgent(receipt.subjectId)!;
          if (rawPrepared.enable) {
            try {
              current = this.#applySelection(receipt, rawPrepared.expectedRevision, rawPrepared.targetSkills);
            } catch (error) {
              throw new Error(`Agent Skills were installed, but enablement failed: ${errorMessage(error)}`);
            }
          }
          result = {
            collection: true,
            installed: installedPackages.map(pkg => this.#summary(pkg, current.skills)),
            provenance: rawPrepared.provenance,
            enabled: rawPrepared.enable,
            current_revision: current.revision,
            effective: rawPrepared.enable ? "future_run" : "installed_unselected",
          };
        } else {
          const prepared = rawPrepared;
          if (prepared.kind !== "install") throw new Error("Agent Skill install receipt is invalid");
          if (prepared.previousDigest !== null &&
            (typeof prepared.previousDigest !== "string" || !/^[0-9a-f]{64}$/u.test(prepared.previousDigest))) {
            throw new Error("Agent Skill install receipt has an invalid previous digest");
          }
          const observed = this.#store.list(receipt.subjectId)
            .find(item => item.name === prepared.package.name)?.digest ?? null;
          if (observed !== prepared.previousDigest && observed !== prepared.package.digest) {
            throw new Error(
              `Agent Skill ${prepared.package.name} changed since this install was prepared; refusing to overwrite a newer installation`,
            );
          }
          const installed = this.#store.installPrepared(receipt.subjectId, prepared.package, {
            force: prepared.force,
            replay: true,
            source: prepared.package.source,
          });
          let current = this.#registry.getAgent(receipt.subjectId)!;
          if (prepared.enable) {
            try {
              current = this.#applySelection(receipt, prepared.expectedRevision, prepared.targetSkills);
            } catch (error) {
              throw new Error(
                `Agent Skill ${prepared.package.name} was installed, but enablement failed: ${errorMessage(error)}`,
              );
            }
          }
          result = {
            installed: this.#summary(installed, current.skills),
            provenance: prepared.provenance,
            enabled: prepared.enable,
            current_revision: current.revision,
            effective: prepared.enable ? "future_run" : "installed_unselected",
          };
        }
      } else if (receipt.operation === "enable") {
        const prepared = receipt.prepared as unknown as EnablePrepared;
        if (prepared.kind !== "enable") {
          throw new Error("Agent Skill enable receipt is invalid");
        }
        const updated = this.#applySelection(
          receipt,
          prepared.expectedRevision,
          agentSkillsSchema.parse(prepared.targetSkills),
        );
        result = {
          agent_revision: updated.revision,
          selected: updated.skills,
          effective: "future_run",
        };
      } else {
        return this.#replayed(receipt);
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      const failed = this.#registry.failAgentSkillOperation({
        subjectId: receipt.subjectId,
        runId: receipt.runId,
        callId: receipt.callId,
        requestDigest: receipt.requestDigest,
        error: errorMessage(error),
      });
      throw new Error(failed.error);
    }
    // Keep a prepared receipt if SQLite completion itself is interrupted. The
    // next retry reconciles the already-applied deterministic effect.
    return this.#complete(receipt, result);
  }

  #applySelection(
    receipt: AgentSkillOperationRecord,
    expectedRevision: number,
    targetSkills: readonly AgentSkillRef[],
  ): AgentDefinition {
    const current = this.#registry.getAgent(receipt.subjectId);
    if (current === null || !current.enabled || current.kind !== "local") {
      throw new Error("Agent Skill subject is no longer an enabled local Agent");
    }
    if (current.revision === expectedRevision) {
      return this.#registry.updateAgent(receipt.subjectId, expectedRevision, { skills: [...targetSkills] });
    }
    if (current.revision === expectedRevision + 1 && sameSkills(current.skills, targetSkills)) {
      return current;
    }
    throw new Error(`Agent Skill mutation is stale: current revision is ${current.revision}, expected ${expectedRevision}`);
  }

  #complete(receipt: AgentSkillOperationRecord, result: Record<string, unknown>): Record<string, unknown> {
    return this.#registry.completeAgentSkillOperation({
      subjectId: receipt.subjectId,
      runId: receipt.runId,
      callId: receipt.callId,
      requestDigest: receipt.requestDigest,
      result,
    }).result!;
  }

  #info(current: AgentDefinition, execution: AgentDefinition): Record<string, unknown> {
    const locations = this.#store.locations(current.agentId);
    return {
      schema_version: "voxloom.host-skills.v1",
      subject_id: current.agentId,
      execution_revision: execution.revision,
      current_revision: current.revision,
      directories: {
        skills_dir: locations.skillsDir,
        snapshots_dir: locations.snapshotsDir,
        sources_dir: locations.sourcesDir,
      },
      run_selected: execution.skills,
      latest_selected: current.skills,
      activation: {
        current_run_frozen: true,
        install: "installed_unselected",
        enable: "future_run",
      },
      instructions: hostSkillsInfoInstructions(),
    };
  }

  #list(current: AgentDefinition, execution: AgentDefinition): Record<string, unknown> {
    return {
      schema_version: "voxloom.host-skills.v1",
      execution_revision: execution.revision,
      current_revision: current.revision,
      run_selected: execution.skills,
      latest_selected: current.skills,
      skills: this.#store.list(current.agentId).map(item => this.#summary(item, current.skills)),
    };
  }

  #summary(item: AgentSkillPackage, selected: readonly AgentSkillRef[]): InstalledSummary {
    const ref = selected.find(candidate => candidate.name === item.name);
    const selection: InstalledSummary["selection"] = ref === undefined
      ? { state: "unselected" }
      : ref.digest === item.digest
      ? { state: "selected_current", selected_digest: ref.digest }
      : { state: "selected_older_digest", selected_digest: ref.digest };
    return {
      name: item.name,
      digest: item.digest,
      description: item.description,
      selection,
    };
  }
}
