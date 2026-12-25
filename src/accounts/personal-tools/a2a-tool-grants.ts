/**
 * What an Agent's owner lets ONE outside A2A caller do, kept on the owner's engine. Without a grant an inbound A2A run may talk and look
 * things up (run-restrictions.ts). There are two kinds, both per caller and per Agent:
 *
 *  - `servers`: exactly the listed MCP tools, with the owner's connection, run without asking: nobody sits in front of the conversation.
 *    Files, commands and plugins stay closed.
 *  - `full`: the run may do what the Agent does in the owner's own private chat (files, commands, MCP, plugins, knowledge, web). Calls that ask
 *    the owner there ask here too, except the tools listed in `servers`. The caller's memory stays its own and the owner's is not put into
 *    the run; but a run with commands can read files on the computer, so this is trust, not a boundary.
 *
 *  - The caller is an A2A key (its token id) or a contact (`contact:<id>`), as the inbound server names it. Teams cannot be granted tools.
 *  - The level of a tool (read / write / high) is what the server said when the owner granted it. A tool that became more dangerous since,
 *    or a server that now points elsewhere, is refused until the owner grants it again.
 *  - `only` holds a tool's argument to fixed values (`{ project: ["team/app"] }`): a call without the argument, or with another value, is refused.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { MCP_SERVER_ID_PATTERN, type McpServerConfig } from "../../config/settings.ts";
import { sharedMcpFingerprint } from "../../mcp/shared-mcp.ts";
import type { PersonalSharedMcpLayer } from "./shared-mcp-layer.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS a2a_tool_grants (
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  caller TEXT NOT NULL,
  full_access INTEGER NOT NULL DEFAULT 0 CHECK(full_access IN (0,1)),
  servers_json TEXT NOT NULL CHECK(json_valid(servers_json)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner_account_id, agent_id, caller)
);
`;

export const A2A_TOOL_GRANT_LIMITS = {
  servers: 16, toolsPerServer: 64, argumentsPerTool: 8, valuesPerArgument: 64, valueChars: 256,
  /** Per run. A review reads many files; what changes something stays few. */
  calls: 200, writeCalls: 20, highCalls: 10, resultChars: 48_000,
} as const;

const argumentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u);
const argumentValue = z.string().min(1).max(A2A_TOOL_GRANT_LIMITS.valueChars).refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const only = z.record(argumentName, z.array(argumentValue).min(1).max(A2A_TOOL_GRANT_LIMITS.valuesPerArgument))
  .refine(value => Object.keys(value).length <= A2A_TOOL_GRANT_LIMITS.argumentsPerTool);
const toolName = z.string().min(1).max(256);
const serverId = z.string().regex(new RegExp(MCP_SERVER_ID_PATTERN));
const distinct = <T>(key: (item: T) => string) => (items: readonly T[]): boolean => new Set(items.map(key)).size === items.length;

/** `<token id>` of an A2A key, or `contact:<contact id>`. */
export const a2aToolCallerSchema = z.string().regex(/^(?:contact:ct_[A-Za-z0-9_-]{22}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u);

/** What the owner submits; levels and the server's identity are read from the server itself. */
const grantServersSchema = z.array(z.object({
  serverId,
  tools: z.array(z.object({ name: toolName, only: only.optional() }).strict()).min(1).max(A2A_TOOL_GRANT_LIMITS.toolsPerServer).refine(distinct(tool => tool.name)),
}).strict()).max(A2A_TOOL_GRANT_LIMITS.servers).refine(distinct(server => server.serverId));
/** Replaces the caller's whole grant. `full: false` with no servers takes everything back. */
export const a2aToolGrantInputSchema = z.object({ full: z.boolean(), servers: grantServersSchema }).strict();
export type A2aToolGrantInput = z.infer<typeof a2aToolGrantInputSchema>;

const storedServers = z.array(z.object({
  serverId, fingerprint: z.string(),
  tools: z.array(z.object({ name: toolName, level: z.enum(["read", "write", "high"]), only: only.optional() }).strict()).min(1),
}).strict());
export type A2aGrantedServer = z.infer<typeof storedServers>[number];
export interface A2aToolGrant { caller: string; full: boolean; servers: A2aGrantedServer[]; updatedAt: number }

/** The owner's view of a grant. `changed`: the server now points elsewhere (or is gone), so its tools are refused until granted again. */
export interface A2aToolGrantView { caller: string; full: boolean; updatedAt: number; servers: Array<Omit<A2aGrantedServer, "fingerprint"> & { changed: boolean }> }

interface Row { caller: string; full_access: number; servers_json: string; updated_at: number }

export class A2aToolGrantStore {
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) { this.db.exec(SCHEMA); }

  get(ownerAccountId: string, agentId: string, caller: string): A2aToolGrant | null {
    const row = this.db.query<Row, [string, string, string]>("SELECT caller, full_access, servers_json, updated_at FROM a2a_tool_grants WHERE owner_account_id=? AND agent_id=? AND caller=?").get(ownerAccountId, agentId, caller);
    return row === null ? null : grantOf(row);
  }
  list(ownerAccountId: string, agentId: string): A2aToolGrant[] {
    return this.db.query<Row, [string, string]>("SELECT caller, full_access, servers_json, updated_at FROM a2a_tool_grants WHERE owner_account_id=? AND agent_id=? ORDER BY caller").all(ownerAccountId, agentId)
      .flatMap(row => grantOf(row) ?? []);
  }
  put(ownerAccountId: string, agentId: string, caller: string, grant: { full: boolean; servers: readonly A2aGrantedServer[] }): void {
    if (!grant.full && grant.servers.length === 0) {
      this.db.query("DELETE FROM a2a_tool_grants WHERE owner_account_id=? AND agent_id=? AND caller=?").run(ownerAccountId, agentId, caller);
      return;
    }
    this.db.query(`INSERT INTO a2a_tool_grants(owner_account_id, agent_id, caller, full_access, servers_json, updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner_account_id, agent_id, caller) DO UPDATE SET full_access=excluded.full_access, servers_json=excluded.servers_json, updated_at=excluded.updated_at`)
      .run(ownerAccountId, agentId, caller, grant.full ? 1 : 0, JSON.stringify(storedServers.parse(grant.servers)), this.now());
  }
}
/** A row this version cannot read grants nothing. */
function grantOf(row: Row): A2aToolGrant | null {
  try { return { caller: row.caller, full: row.full_access === 1, servers: storedServers.parse(JSON.parse(row.servers_json)), updatedAt: row.updated_at }; } catch { return null; }
}

/** What a server is, so that a grant does not follow its id to another service. A local program counts with its arguments. */
export function a2aToolServerFingerprint(config: McpServerConfig): string {
  const base = sharedMcpFingerprint(config);
  return config.transport !== "stdio" ? base : createHash("sha256").update(JSON.stringify([base, config.args])).digest("hex").slice(0, 16);
}

/** The caller of an inbound run's source; null for a caller that cannot hold a grant. */
export function a2aToolCallerOf(connectionScope: string): string | null {
  const parsed = a2aToolCallerSchema.safeParse(connectionScope.startsWith("a2a:") ? connectionScope.slice(4) : "");
  return parsed.success ? parsed.data : null;
}

/** Whether `args` keep every argument the owner fixed at one of its allowed values. */
const withinLimits = (limits: Readonly<Record<string, readonly string[]>> | undefined, args: Record<string, unknown>): boolean =>
  Object.entries(limits ?? {}).every(([name, values]) => Object.hasOwn(args, name) && typeof args[name] === "string" && values.includes(args[name]));

/** Under full access: whether this very call is on the caller's tool list and so runs without asking the owner. */
export function a2aToolCallGranted(input: {
  current: () => A2aToolGrant | null; serverMatches: (serverId: string, fingerprint: string) => boolean;
}, call: { serverId: string; tool: string; level: string; args: Record<string, unknown> }): boolean {
  const server = input.current()?.servers.find(item => item.serverId === call.serverId);
  const tool = server?.tools.find(item => item.name === call.tool);
  return server !== undefined && tool !== undefined && tool.level === call.level && withinLimits(tool.only, call.args) && input.serverMatches(server.serverId, server.fingerprint);
}

/**
 * The MCP tools of an inbound A2A run that has no workspace, as a mount layer under the owner's identity: every read-level tool of the servers
 * the Agent uses (`readServerIds`, open to any caller), and what this caller was granted on top. Null when there is neither. `current`,
 * `serverMatches` and `live` are asked again on every call, so a grant that is taken back or changed ends inside a running task too.
 */
export function createA2aToolLayer(input: {
  ownerAccountId: string;
  caller: string;
  readServerIds: readonly string[];
  live: () => boolean;
  current: () => A2aToolGrant | null;
  serverMatches: (serverId: string, fingerprint: string) => boolean;
}): PersonalSharedMcpLayer | null {
  const granted = input.current()?.servers.filter(server => input.serverMatches(server.serverId, server.fingerprint)) ?? [];
  const readRest = new Set(input.readServerIds);
  const serverIds = [...new Set([...readRest, ...granted.map(server => server.serverId)])];
  if (serverIds.length === 0) return null;
  const frozen = new Map(granted.map(server => [server.serverId, { text: JSON.stringify(server), tools: new Set(server.tools.filter(tool => tool.level !== "read" || tool.only !== undefined || !readRest.has(server.serverId)).map(tool => tool.name)) }] as const));
  const grantHolds = (id: string): boolean => {
    const now = input.current()?.servers.find(server => server.serverId === id);
    return now !== undefined && JSON.stringify(now) === frozen.get(id)?.text && input.serverMatches(id, now.fingerprint);
  };
  return {
    installationId: `a2a:${input.caller}`, ownerAccountId: input.ownerAccountId, principalAccountId: input.ownerAccountId,
    serverIds, ownServerIds: [], sourceLabel: "主人",
    restrict: {
      tools: new Map(granted.map(server => [server.serverId, new Map(server.tools.map(tool => [tool.name, tool.level] as const))] as const)),
      only: new Map(granted.map(server => [server.serverId, new Map(server.tools.flatMap(tool => tool.only === undefined ? [] : [[tool.name, tool.only] as const]))] as const)),
      readRest, preapproved: true,
      maxCalls: A2A_TOOL_GRANT_LIMITS.calls, maxWriteCalls: A2A_TOOL_GRANT_LIMITS.writeCalls, maxHighCalls: A2A_TOOL_GRANT_LIMITS.highCalls,
      maxResultChars: A2A_TOOL_GRANT_LIMITS.resultChars,
      // A ticked tool stands and falls with the grant, unless every caller may use it anyway.
      guard: (id, tool) => input.live() && (tool !== null && frozen.get(id)?.tools.has(tool) === true ? grantHolds(id) : readRest.has(id) || grantHolds(id)),
    },
    hourlyLimitReached: () => false,
    audit: () => { /* Every call is on the mount host's audit log, with this caller as the requester. */ },
  };
}
