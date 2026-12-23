/**
 * This account's own Agents that it opened to a team on another server. The list is kept here, on the computer that runs them: the other
 * server can ask for nothing else, and the daily limit counts here too. A request runs like one from a team on this server: chat only.
 */
import { createHash } from "node:crypto";
import { TEAM_LIMITS, TeamError } from "./model.ts";
import { TEAM_RELAY } from "./relay.ts";
import type { TeamAgentPort } from "./service.ts";
import type { AwayRow, TeamStore } from "./store.ts";

const SERVER_ID = /^[a-f0-9-]{36}$/u;
const TEAM_ID = new RegExp(TEAM_LIMITS.teamIdPattern, "u");
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,128}$/u;
export const AWAY_CALLER_PREFIX = "aw_";

export interface AwayBotRef { serverId: string; teamId: string; agentId: string }
export interface AwayBotView extends AwayBotRef { dailyRuns: number; openedAt: number }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const line = (value: unknown, max: number): string => typeof value === "string" ? [...value.toWellFormed().replace(/[\u0000-\u001f\u007f]+/gu, " ").trim()].slice(0, max).join("") : "";

export class AwayTeams {
  constructor(private readonly o: { store: TeamStore; agents?: TeamAgentPort; audit?(event: string, accountId: string, detail: Record<string, unknown>): void; now?: () => number }) {}

  get #now(): number { return (this.o.now ?? Date.now)(); }
  #audit(event: string, accountId: string, detail: Record<string, unknown>): void { try { this.o.audit?.(event, accountId, detail); } catch { /* the change itself stands */ } }
  #ref(ref: AwayBotRef): AwayBotRef {
    if (!SERVER_ID.test(ref.serverId) || !TEAM_ID.test(ref.teamId) || !AGENT_ID.test(ref.agentId)) throw new TeamError("invalid_request", "invalid_team", "serverId, teamId or agentId is not valid.");
    return ref;
  }
  #open(accountId: string, ref: AwayBotRef): AwayRow {
    const row = this.o.store.away(accountId, this.#ref(ref));
    if (row === null) throw new TeamError("not_granted", "agent_not_open", "This Agent is not open to that team.");
    return row;
  }

  list(accountId: string): AwayBotView[] { return this.o.store.awayOf(accountId).map(({ serverId, teamId, agentId, dailyRuns, openedAt }) => ({ serverId, teamId, agentId, dailyRuns, openedAt })); }

  /** Answers what the other server shows of the Agent. */
  open(accountId: string, ref: AwayBotRef, input: { dailyRuns?: unknown }): { bot: AwayBotView; name: string; description: string } {
    const info = AGENT_ID.test(this.#ref(ref).agentId) ? this.o.agents?.getOwnedLocal(accountId, ref.agentId) ?? null : null;
    if (info === null) throw new TeamError("not_found", "agent_not_found", "You have no Agent of your own with this id that a team can use.");
    const { dailyRuns = this.o.store.away(accountId, ref)?.dailyRuns ?? TEAM_LIMITS.dailyRunsDefault } = input;
    if (!Number.isSafeInteger(dailyRuns) || (dailyRuns as number) < 1 || (dailyRuns as number) > TEAM_LIMITS.dailyRunsMax) throw new TeamError("invalid_request", "invalid_team", `dailyRuns must be a whole number from 1 to ${TEAM_LIMITS.dailyRunsMax}.`);
    if (this.o.store.away(accountId, ref) === null && this.o.store.awayOf(accountId).length >= TEAM_RELAY.agentsMax) throw new TeamError("invalid_request", "bots_full", `At most ${TEAM_RELAY.agentsMax} Agents can be open to teams on other servers.`);
    this.o.store.putAway({ accountId, ...ref, dailyRuns: dailyRuns as number, openedAt: this.#now });
    this.#audit("team.away_opened", accountId, { ...ref, dailyRuns });
    return { bot: this.list(accountId).find(bot => bot.serverId === ref.serverId && bot.teamId === ref.teamId && bot.agentId === ref.agentId)!, name: info.name, description: info.description };
  }

  async close(accountId: string, ref: AwayBotRef): Promise<void> {
    if (this.o.store.away(accountId, this.#ref(ref)) === null) return;
    const callers = this.o.store.awayCallers(accountId, ref);
    this.o.store.removeAway(accountId, ref);
    this.#audit("team.away_closed", accountId, { ...ref });
    await this.#cancel(accountId, ref.agentId, callers);
  }

  /** `memberId` lost access; null: everybody. */
  async cancel(accountId: string, ref: AwayBotRef, memberId: string | null): Promise<void> {
    this.#open(accountId, ref);
    await this.#cancel(accountId, ref.agentId, memberId === null ? this.o.store.awayCallers(accountId, ref) : [callerOf(accountId, ref, memberId)]);
  }
  async #cancel(ownerAccountId: string, agentId: string, callers: readonly string[]): Promise<void> {
    for (const caller of callers) { try { await this.o.agents?.cancel(caller, { ownerAccountId, agentId }); } catch { /* its next step is refused anyway */ } }
  }

  /** One request that the other server handed over. Who asks is that server's word: it separates conversations and names people, and opens nothing. */
  async rpc(accountId: string, ref: AwayBotRef, input: { caller?: unknown; request?: unknown }, signal: AbortSignal): Promise<Response> {
    const row = this.#open(accountId, ref);
    const { caller, request } = input;
    if (!isRecord(caller) || typeof caller.accountId !== "string" || !ACCOUNT_ID.test(caller.accountId) || !isRecord(request) || !(TEAM_RELAY.methods as readonly unknown[]).includes(request.method)) throw new TeamError("invalid_request", "invalid_team", "caller or request is not valid.");
    const info = this.o.agents?.getOwnedLocal(accountId, ref.agentId) ?? null;
    if (info === null || this.o.agents === undefined) throw new TeamError("unavailable", "team_bot_unavailable", "This Agent is not available now.");
    const id = callerOf(accountId, ref, caller.accountId);
    const message = request.method === "SendMessage" && isRecord(request.params) && isRecord(request.params.message) ? request.params.message : null;
    const counted = message !== null && !(typeof message.taskId === "string" && message.taskId !== ""), day = new Date(this.#now).toISOString().slice(0, 10);
    if (counted) {
      if (this.o.store.awayUsage(accountId, ref, day) >= row.dailyRuns) throw new TeamError("not_granted", "budget_exceeded", "The team used up this Agent's requests for today. They start again at 00:00 UTC.");
      this.o.store.addAwayUsage(accountId, ref, day, 1);
      const team = line(caller.teamName, TEAM_LIMITS.nameMaxChars);
      this.o.store.putAwayCaller(id, accountId, ref, `${line(caller.name, 80) || "?"}${team === "" ? "" : ` · ${team}`}`);
    }
    let used = false;
    try {
      const { response, isNewTask } = await this.o.agents.rpc(new Request("http://team.invalid/rpc", { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify(request), signal }), { caller: id, ownerAccountId: accountId, view: info.view });
      used = isNewTask && response.ok;
      return response;
    } finally { if (counted && !used) this.o.store.addAwayUsage(accountId, ref, day, -1); }
  }

  labelForCaller(caller: string): string | null { return this.o.store.awayCallerLabel(caller); }
}

/** The same person in another team, or on another server, is another caller. */
const callerOf = (accountId: string, { serverId, teamId, agentId }: AwayBotRef, memberId: string): string =>
  `${AWAY_CALLER_PREFIX}${createHash("sha256").update(JSON.stringify([accountId, serverId, teamId, agentId, memberId])).digest("base64url").slice(0, 32)}`;
