import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { GrantItemSchema, itemsProblem } from "../../../grants/model.ts";
import { fail, integer, text } from "../control-validation.ts";
import type { TwinCandidate, TwinCandidateInput, TwinConfig, TwinConfigInput, TwinGroup, TwinGroupPatch, TwinIdentity, TwinShareScope, TwinShareSelection } from "./model.ts";

export const TWIN_SCHEMA = `
CREATE TABLE twin_configs(owner TEXT PRIMARY KEY, agent_id TEXT NOT NULL, identity_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991));
CREATE TABLE twin_candidates(id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, name TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX twin_candidates_owner ON twin_candidates(owner);
CREATE TABLE twin_groups(id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity_json TEXT NOT NULL, organization_id TEXT NOT NULL, subject_id TEXT NOT NULL, generation INTEGER NOT NULL, conversation_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), reply_mode TEXT NOT NULL CHECK(reply_mode IN ('approval','automatic')), scope_json TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  UNIQUE(owner,organization_id,subject_id,generation,conversation_id));
CREATE INDEX twin_groups_owner ON twin_groups(owner);
`;
const level = z.enum(["read", "write", "high"]);
const scopeSchema = z.object({
  plugins: z.array(z.object({ pluginId: z.string().min(1).max(128), confirmedLevel: level, requestedLevel: level.optional() }).strict()).max(256),
  mcp: z.array(z.object({ serverId: z.string().min(1).max(128), fingerprint: z.string().min(1).max(256), confirmedAt: z.number().int().nonnegative().optional(), tools: z.array(z.object({ name: z.string().min(1).max(256), level, requestedLevel: level, confirmedLevel: level }).strict()).max(256) }).strict()).max(256),
  confirmations: z.array(z.object({ item: z.string().min(1).max(512), level, confirmedBy: z.object({ kind: z.enum(["account", "operator"]), id: z.string().optional() }).strict(), confirmedAt: z.number().int().nonnegative(), fingerprint: z.string().max(256) }).strict()).max(512),
  skills: z.object({ items: z.array(GrantItemSchema).max(256), maxLevel: level }).strict(),
}).strict();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
function scope(input: TwinShareSelection): TwinShareScope {
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success || itemsProblem("skill", parsed.data.skills.items)) fail("INVALID_INPUT");
  const selection = JSON.parse(JSON.stringify(parsed.data)) as TwinShareSelection;
  return { ...selection, fingerprint: createHash("sha256").update(canonical(selection)).digest("hex") };
}
const emptyScope = () => scope({ plugins: [], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" } });
function identity(value: TwinIdentity): string {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "generation,organizationId,ownerAccountId,subjectId") fail("INVALID_INPUT");
  return JSON.stringify({ ownerAccountId: text(value.ownerAccountId), organizationId: text(value.organizationId), subjectId: text(value.subjectId), generation: integer(value.generation, 1) });
}
type ConfigRow = { owner: string; agent_id: string; identity_json: string; enabled: number; revision: number };
type GroupRow = { id: string; identity_json: string; conversation_id: string; name: string; enabled: number; reply_mode: "approval" | "automatic"; scope_json: string; revision: number };
const configView = (r: ConfigRow): TwinConfig => ({ ownerAccountId: r.owner, agentId: r.agent_id, identity: JSON.parse(r.identity_json), enabled: !!r.enabled, revision: r.revision });
const groupView = (r: GroupRow): TwinGroup => ({ id: r.id, identity: JSON.parse(r.identity_json), conversationId: r.conversation_id, name: r.name, enabled: !!r.enabled, replyMode: r.reply_mode, shareScope: JSON.parse(r.scope_json), revision: r.revision });

export class TwinStore {
  constructor(private readonly db: Database, private readonly isEnabled: (owner: string) => boolean) {}
  private owner(owner: string) { text(owner); if (!this.isEnabled(owner)) fail("NOT_FOUND"); }
  getConfig(owner: string): TwinConfig | null {
    this.owner(owner); const row = this.db.query<ConfigRow, [string]>("SELECT * FROM twin_configs WHERE owner=?").get(owner); return row ? configView(row) : null;
  }
  saveConfig(owner: string, input: TwinConfigInput, expectedRevision: number): TwinConfig {
    this.owner(owner); integer(expectedRevision); integer(expectedRevision + 1, 1); const ident = identity(input.identity); text(input.agentId);
    if (input.identity.ownerAccountId !== owner || (input.enabled !== undefined && typeof input.enabled !== "boolean")) fail("INVALID_INPUT");
    return this.db.transaction(() => {
      const old = this.getConfig(owner); if ((old?.revision ?? 0) !== expectedRevision) fail("CONFLICT");
      if (!old && input.enabled === true) fail("CONFLICT");
      if (old && identity(old.identity) !== ident) {
        this.db.query("DELETE FROM twin_candidates WHERE owner=?").run(owner);
        this.db.query("UPDATE twin_groups SET enabled=0,scope_json=?,revision=revision+1 WHERE owner=?").run(JSON.stringify(emptyScope()), owner);
      }
      this.db.query(`INSERT INTO twin_configs VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET agent_id=excluded.agent_id,identity_json=excluded.identity_json,enabled=excluded.enabled,revision=excluded.revision`).run(owner, input.agentId, ident, old && identity(old.identity) === ident ? Number(input.enabled ?? old.enabled) : 0, expectedRevision + 1);
      return this.getConfig(owner)!;
    }).immediate();
  }
  private current(i: TwinIdentity): string {
    const ident = identity(i); this.owner(i.ownerAccountId); const c = this.getConfig(i.ownerAccountId);
    if (!c || identity(c.identity) !== ident) fail("CONFLICT"); return ident;
  }
  saveCandidates(i: TwinIdentity, candidates: TwinCandidateInput[], now: number): TwinCandidate[] {
    integer(now); const ident = this.current(i); if (!Array.isArray(candidates) || candidates.length > 500) fail("INVALID_INPUT");
    const values = candidates.map(c => ({ id: randomUUID(), conversationId: text(c.conversationId), name: text(c.name), expiresAt: integer(now + 600_000) }));
    return this.db.transaction(() => {
      this.current(i); this.db.query("DELETE FROM twin_candidates WHERE owner=?").run(i.ownerAccountId);
      for (const c of values) this.db.query("INSERT INTO twin_candidates VALUES(?,?,?,?,?,?)").run(c.id, i.ownerAccountId, ident, c.conversationId, c.name, c.expiresAt);
      return values;
    }).immediate();
  }
  selectGroups(i: TwinIdentity, ids: string[], now: number): TwinGroup[] {
    integer(now); const ident = this.current(i);
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length) fail("INVALID_INPUT");
    return this.db.transaction(() => {
      this.current(i); const result: TwinGroup[] = [];
      for (const id of ids) {
        text(id); const c = this.db.query<{ conversation_id: string; name: string }, [string, string, string, number]>("SELECT conversation_id,name FROM twin_candidates WHERE id=? AND owner=? AND identity_json=? AND expires_at>?").get(id, i.ownerAccountId, ident, now);
        if (!c) fail("CONFLICT");
        this.db.query("INSERT OR IGNORE INTO twin_groups VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(randomUUID(), i.ownerAccountId, ident, i.organizationId, i.subjectId, i.generation, c.conversation_id, c.name, 0, "approval", JSON.stringify(emptyScope()), 1);
        const row = this.db.query<GroupRow, [string, string, string, number, string]>("SELECT * FROM twin_groups WHERE owner=? AND organization_id=? AND subject_id=? AND generation=? AND conversation_id=?").get(i.ownerAccountId, i.organizationId, i.subjectId, i.generation, c.conversation_id)!;
        result.push(groupView(row));
      }
      return result;
    }).immediate();
  }
  listGroups(owner: string): TwinGroup[] { this.owner(owner); return this.db.query<GroupRow, [string]>("SELECT * FROM twin_groups WHERE owner=? ORDER BY id").all(owner).map(groupView); }
  updateGroup(owner: string, id: string, patch: TwinGroupPatch, expectedRevision: number): TwinGroup {
    this.owner(owner); text(id); integer(expectedRevision, 1); integer(expectedRevision + 1, 1);
    if (!patch || typeof patch !== "object" || Object.keys(patch).some(k => !["enabled", "replyMode", "shareScope"].includes(k)) || (patch.enabled !== undefined && typeof patch.enabled !== "boolean") || (patch.replyMode !== undefined && patch.replyMode !== "approval" && patch.replyMode !== "automatic")) fail("INVALID_INPUT");
    const newScope = patch.shareScope === undefined ? undefined : scope(patch.shareScope);
    return this.db.transaction(() => {
      const row = this.db.query<GroupRow, [string, string]>("SELECT * FROM twin_groups WHERE owner=? AND id=?").get(owner, id); if (!row) fail("NOT_FOUND");
      if (row.revision !== expectedRevision) fail("CONFLICT"); this.current(JSON.parse(row.identity_json));
      this.db.query("UPDATE twin_groups SET enabled=?,reply_mode=?,scope_json=?,revision=revision+1 WHERE owner=? AND id=?").run(Number(patch.enabled ?? !!row.enabled), patch.replyMode ?? row.reply_mode, newScope ? JSON.stringify(newScope) : row.scope_json, owner, id);
      return groupView(this.db.query<GroupRow, [string, string]>("SELECT * FROM twin_groups WHERE owner=? AND id=?").get(owner, id)!);
    }).immediate();
  }
}
