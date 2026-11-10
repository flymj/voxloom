import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { z } from "zod";

import { knowledgeProvisionSourceSchema } from "./knowledge-provision-source.ts";

export const KNOWLEDGE_STATE_FILE = "knowledge-provisions-state.json";

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const issuanceIdSchema = z.string().min(1).max(80);
const currentKeySchema = z.string().min(1).max(200);

const authoritySchema = z.object({
  source: knowledgeProvisionSourceSchema,
  authorityId: z.string().min(1).max(512),
  issuerOrigin: z.string().min(1).max(2_000),
  mcpUrl: z.string().min(1).max(2_000),
}).strict();

const recordSchema = z.object({
  issuanceId: issuanceIdSchema,
  accountId: z.string().uuid(),
  knowledgeId: z.string().min(1).max(64),
  source: knowledgeProvisionSourceSchema,
  authority: authoritySchema,
  principal: z.string().min(1).max(199),
  tokenDigest: digestSchema.nullable(),
  kbIdsDigest: digestSchema,
  // Absent only on pre-epoch v2 rows and verified legacy rows awaiting revocation.
  authorizationEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  status: z.enum(["issuing", "active", "revoke_pending"]),
}).strict().superRefine((record, context) => {
  if ((record.status === "issuing" && record.tokenDigest !== null)
    || (record.status === "active" && record.tokenDigest === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid token digest for issuance status" });
  }
});

const legacyPendingSchema = z.object({
  accountId: z.string().uuid(),
  knowledgeId: z.string().min(1).max(64),
  sourceAccountId: z.string().uuid(),
  tokenDigest: digestSchema,
  kbIdsDigest: digestSchema,
  /** Present only when the last tenant credential disagreed with its described authority URL. */
  credentialUrlDigest: digestSchema.optional(),
  reason: z.literal("legacy_issuer_unverified"),
}).strict();

const stateSchema = z.object({
  schemaVersion: z.literal(2),
  nextIssuanceId: z.number().int().positive(),
  records: z.record(issuanceIdSchema, recordSchema),
  current: z.record(currentKeySchema, issuanceIdSchema),
  legacyPending: z.record(currentKeySchema, legacyPendingSchema),
}).strict().superRefine((state, context) => {
  for (const [issuanceId, record] of Object.entries(state.records)) {
    if (record.issuanceId !== issuanceId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Issuance record key mismatch" });
    }
  }
  for (const [key, issuanceId] of Object.entries(state.current)) {
    const record = state.records[issuanceId];
    if (record === undefined || key !== `${record.accountId}|${record.knowledgeId}`) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Current issuance reference mismatch" });
    }
  }
  for (const [key, pending] of Object.entries(state.legacyPending)) {
    if (key !== `${pending.accountId}|${pending.knowledgeId}`) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Legacy pending key mismatch" });
    }
  }
});

const legacyStateSchema = z.object({
  schemaVersion: z.literal(1),
  rows: z.record(z.string(), z.object({
    accountId: z.string().uuid(),
    knowledgeId: z.string().min(1).max(64),
    sourceAccountId: z.string().uuid(),
    tokenDigest: digestSchema,
    kbIdsDigest: digestSchema,
  }).strict()),
}).strict();

export type KnowledgeProvisionRecord = z.output<typeof recordSchema>;
export type KnowledgeProvisionState = z.output<typeof stateSchema>;
export type LegacyKnowledgeProvisionPending = z.output<typeof legacyPendingSchema>;
export type LegacyKnowledgeProvisionState = z.output<typeof legacyStateSchema>;
export type KnowledgeProvisionDiskState = KnowledgeProvisionState | LegacyKnowledgeProvisionState;

export function emptyKnowledgeProvisionState(): KnowledgeProvisionState {
  return { schemaVersion: 2, nextIssuanceId: 1, records: {}, current: {}, legacyPending: {} };
}

/** A malformed file is an explicit failure, never an implicit empty migration. */
export function readKnowledgeProvisionState(root: string): KnowledgeProvisionDiskState {
  const path = join(root, KNOWLEDGE_STATE_FILE);
  if (!existsSync(path)) return emptyKnowledgeProvisionState();
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Knowledge provision state is unreadable");
  }
  if (typeof payload === "object" && payload !== null && (payload as { schemaVersion?: unknown }).schemaVersion === 1) {
    const legacy = legacyStateSchema.safeParse(payload);
    if (legacy.success) return legacy.data;
  }
  const parsed = stateSchema.safeParse(payload);
  if (!parsed.success) throw new Error("Knowledge provision state is invalid");
  return parsed.data;
}

export function writeKnowledgeProvisionState(root: string, state: KnowledgeProvisionState): void {
  const path = join(root, KNOWLEDGE_STATE_FILE);
  const text = `${JSON.stringify(stateSchema.parse(state), null, 2)}\n`;
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {
    // The atomic write below either replaces the old file or leaves it intact.
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}
