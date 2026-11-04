import {
  MemoryPortError, MemoryPortScopeError, MemoryPortUnavailableError,
} from "../../node_modules/@aerie/agent-core/src/memory-port/errors.ts";
import type {
  MemoryForgetResult, MemoryPort, MemoryRecord, MemoryScope as RuntimeScope, MemorySearchQuery, MemoryWriteRequest,
} from "../../node_modules/@aerie/agent-core/src/memory-port/types.ts";
import type { MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { PersonalMemoryError, type MemoryScope, type MemoryService } from "./memory-service.ts";

/**
 * P2-2 a read-only Runtime `MemoryPort` over {@link MemoryService}.
 *
 * NOT wired into RuntimeHost: `memoryTools` stays "disabled". Enabling Runtime memory tools would key memory by Runtime identities
 * (principal / profile ids chosen by the Runtime) and bypass VoxLoom's owner x agent governance (steward-only writes, sensitive and
 * episode hiding, forget epochs, the person-layer budget). Wiring needs Runtime support for host-governed read-only ports. Until
 * then this adapter only proves the shape: it is what such a port would serve.
 *
 * Scope mapping (exact, no wildcards):
 *   - `{ kind: "profile", principalId: accountId, profileId: agentId }` -> the personal (account, Agent) store
 *   - `{ kind: "principal", principalId: accountId }`                   -> the account's person store
 *   - anything else                                                      -> `memory_port_unauthorized_scope`
 * Sensitive and episode entries are never returned. `write` / `forget` are refused with `memory_port_control_unsupported`: writes go
 * through VoxLoom governance (remember / Dream / the owner's Console).
 */

export interface VoxloomMemoryPortOptions {
  /** Upper bound of one search; default 20 (the recall cap). */
  maxLimit?: number;
  now?: () => number;
}

const DEFAULT_LIMIT = 6;
const SOURCE = "voxloom";

function resolve(scope: RuntimeScope): MemoryScope {
  if (typeof scope.principalId !== "string" || scope.principalId === "") throw new MemoryPortScopeError("memory_port_missing_principal", "principalId is required.");
  if (scope.kind === "profile") {
    if (typeof scope.profileId !== "string" || scope.profileId === "") throw new MemoryPortScopeError("memory_port_missing_scope_dimension", "profile scope requires profileId.");
    return { kind: "personal", accountId: scope.principalId, agentId: scope.profileId };
  }
  if (scope.kind === "principal") return { kind: "person", accountId: scope.principalId };
  throw new MemoryPortScopeError("memory_port_unauthorized_scope", `scope kind ${scope.kind} is not served by the voxloom provider.`);
}

function translate(error: unknown, absent: "empty" | "throw" = "throw"): null {
  if (error instanceof MemoryPortError) throw error;
  if (error instanceof PersonalMemoryError) {
    if (error.code === "not_found" && absent === "empty") return null;
    if (error.code === "invalid_arguments") throw new MemoryPortScopeError("memory_port_invalid_scope", error.message);
    if (error.code === "not_found") return null;
  }
  throw new MemoryPortUnavailableError("voxloom memory is unavailable.");
}

function visible(entry: MemoryEntry, now: number): boolean {
  return entry.status === "active" && !entry.sensitive && entry.factType !== "episode" && entry.kind !== "outcome"
    && (entry.expiresAt === null || entry.expiresAt > now) && (entry.validUntil === null || entry.validUntil > now);
}

function toRecord(entry: MemoryEntry, scope: RuntimeScope): MemoryRecord {
  return {
    id: entry.candidateId,
    scope: scope.kind,
    ownerScope: { ...scope },
    kind: entry.factType ?? entry.kind,
    content: entry.content,
    status: "active",
    createdAt: new Date(entry.createdAt).toISOString(),
    updatedAt: new Date(entry.updatedAt).toISOString(),
    metadata: { source: SOURCE, shortCode: entry.shortCode, sensitive: false, confidence: entry.confidence ?? null },
  };
}

export function createVoxloomMemoryPort(service: MemoryService, options: VoxloomMemoryPortOptions = {}): MemoryPort {
  const now = options.now ?? Date.now;
  const maxLimit = options.maxLimit ?? 20;
  return {
    providerId: "voxloom",

    async search(scope: RuntimeScope, query: MemorySearchQuery): Promise<MemoryRecord[]> {
      const target = resolve(scope);
      const text = typeof query?.query === "string" ? query.query.trim() : "";
      if (text === "") throw new MemoryPortError("memory_port_invalid_query", "query is required.");
      const limit = query.limit ?? DEFAULT_LIMIT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) throw new MemoryPortError("memory_port_invalid_query", `limit must be 1-${maxLimit}.`);
      const at = now();
      try {
        // Over-fetch: hidden entries (sensitive, episodes) and the topic filter are dropped after the lifecycle's own ranking.
        const { hits } = service.recall(target, { query: text, limit: Math.min(20, limit * 3) });
        const out: MemoryRecord[] = [];
        for (const hit of hits) {
          const entry = service.peek(target, hit.candidateId);
          if (entry === null || !visible(entry, at)) continue;
          if (query.topic !== undefined && (entry.factType ?? entry.kind) !== query.topic) continue;
          out.push(toRecord(entry, scope));
          if (out.length >= limit) break;
        }
        return out;
      } catch (error) {
        translate(error, "empty");
        return [];
      }
    },

    async get(scope: RuntimeScope, id: string): Promise<MemoryRecord | null> {
      const target = resolve(scope);
      if (typeof id !== "string" || id === "" || id.length > 128) throw new MemoryPortError("memory_port_invalid_query", "id is invalid.");
      try {
        const entry = service.peek(target, id);
        return entry !== null && visible(entry, now()) ? toRecord(entry, scope) : null;
      } catch (error) {
        translate(error, "empty");
        return null;
      }
    },

    async write(_scope: RuntimeScope, _request: MemoryWriteRequest): Promise<MemoryRecord> {
      throw new MemoryPortError("memory_port_control_unsupported", "voxloom memory is written through VoxLoom governance, not the port.");
    },

    async forget(_scope: RuntimeScope, _id: string): Promise<MemoryForgetResult> {
      throw new MemoryPortError("memory_port_control_unsupported", "voxloom memory is forgotten by its owner through VoxLoom, not the port.");
    },
  };
}
