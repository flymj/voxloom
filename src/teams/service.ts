/** The rules of teams. Every method takes the caller's account; a team the caller is not in is "not found", like one that does not exist. */
import type { PersonalAgentView } from "../accounts/personal-tools/http-contract.ts";
import {
  digestTeamCode, newCodeId, newTeamCode, newTeamId, TEAM_LIMITS, TeamError,
  type TeamBotView, type TeamCodeView, type TeamPreview, type TeamRole, type TeamView,
} from "./model.ts";
import { TEAM_RELAY, type TeamRelay } from "./relay.ts";
import type { CodeRow, MemberRow, TeamRow, TeamStore } from "./store.ts";

export interface TeamAgentPort {
  /** The account's own enabled local Agent, with the description other people may see; null when there is none. */
  getOwnedLocal(accountId: string, agentId: string): { agentId: string; name: string; description: string; view: PersonalAgentView } | null;
  /** One A2A JSON-RPC request for the Agent, as a run of its owner caused by `caller`. */
  rpc(request: Request, input: { caller: string; ownerAccountId: string; view: PersonalAgentView }): Promise<{ response: Response; isNewTask: boolean }>;
  /** Ends the unfinished runs of one caller, of all Agents or of one. */
  cancel(caller: string, agent?: { ownerAccountId: string; agentId: string }): Promise<void>;
}

export interface TeamServiceOptions {
  store: TeamStore;
  directory: { accountLabel(accountId: string): string | null; accountEnabled(accountId: string): boolean };
  /** Keeps the text of each team's current code. */
  secrets: { get(teamId: string): string | null; put(teamId: string, code: string): void; delete(teamId: string): void };
  agents?: TeamAgentPort;
  /** To members' own computers; absent: only Agents of this server can be opened. */
  relay?: TeamRelay;
  /** Told for every account whose view of a team changed. */
  publish?(accountId: string, teamId: string): void;
  audit?(event: string, accountId: string, detail: Record<string, unknown>): void;
  now?: () => number;
}

const DAY_MS = 86_400_000;
const TEAM_ID = new RegExp(TEAM_LIMITS.teamIdPattern, "u");
const CODE = new RegExp(TEAM_LIMITS.codePattern, "u");
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (message: string): TeamError => new TeamError("invalid_request", "invalid_team", message);

/** Who a team bot answers: the same person in another team is another caller, so conversations never mix. */
export const teamCaller = (teamId: string, accountId: string): string => `${teamId}:${accountId}`;

function text(value: unknown, max: number, field: string, required: boolean): string {
  if (typeof value !== "string" || !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid(`${field} must be text on one line.`);
  const clean = value.trim();
  if ((required && clean === "") || [...clean].length > max) throw invalid(`${field} must have ${required ? "1" : "0"} to ${max} characters.`);
  return clean;
}
function integer(value: unknown, max: number, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw invalid(`${field} must be a whole number from 1 to ${max}.`);
  return value as number;
}

export class TeamService {
  readonly #o: TeamServiceOptions;
  readonly #store: TeamStore;
  readonly #failures = new Map<string, { count: number; until: number }>();

  constructor(options: TeamServiceOptions) {
    this.#o = options;
    this.#store = options.store;
    if (options.relay !== undefined) options.relay.onChange = ownerId => { for (const teamId of this.#store.remoteTeamsOf(ownerId)) this.#changed(teamId); };
  }

  get #now(): number { return (this.#o.now ?? Date.now)(); }
  get #day(): string { return new Date(this.#now).toISOString().slice(0, 10); }
  #name(accountId: string): string { return this.#o.directory.accountLabel(accountId) ?? "?"; }

  #team(accountId: string, teamId: unknown): { team: TeamRow; me: MemberRow } {
    const team = typeof teamId === "string" && TEAM_ID.test(teamId) ? this.#store.team(teamId) : null;
    const me = team === null || !this.#o.directory.accountEnabled(accountId) ? null : this.#store.member(team.teamId, accountId);
    if (team === null || me === null) throw new TeamError("not_found", "team_not_found", "Team not found.");
    return { team, me };
  }
  #managed(accountId: string, teamId: unknown): { team: TeamRow; me: MemberRow } {
    const found = this.#team(accountId, teamId);
    if (found.me.role === "member") throw new TeamError("not_granted", "not_team_admin", "Only the team's owner or an admin can do this.");
    return found;
  }
  #owned(accountId: string, teamId: unknown): { team: TeamRow; me: MemberRow } {
    const found = this.#team(accountId, teamId);
    if (found.me.role !== "owner") throw new TeamError("not_granted", "not_team_owner", "Only the team's owner can do this.");
    return found;
  }

  #audit(event: string, accountId: string, detail: Record<string, unknown>): void { try { this.#o.audit?.(event, accountId, detail); } catch { /* the change itself stands */ } }
  #changed(teamId: string, also: readonly string[] = []): void {
    for (const accountId of new Set([...this.#store.members(teamId).map(row => row.accountId), ...also])) { try { this.#o.publish?.(accountId, teamId); } catch { /* the next read shows it */ } }
  }

  #bots(teamId: string, viewer: string): TeamBotView[] {
    return this.#store.bots(teamId).flatMap(row => {
      if (row.remoteName !== null) return !this.#o.directory.accountEnabled(row.ownerId) ? [] : [{ ownerAccountId: row.ownerId, ownerName: this.#name(row.ownerId), agentId: row.agentId, name: row.remoteName, description: row.remoteDescription ?? "",
        dailyRuns: row.dailyRuns, usedToday: this.#store.usage(teamId, row.ownerId, row.agentId, this.#day), yours: row.ownerId === viewer, remote: this.#o.relay?.online(row.ownerId, row.agentId) === true ? "online" as const : "offline" as const }];
      const info = this.#o.directory.accountEnabled(row.ownerId) ? this.#o.agents?.getOwnedLocal(row.ownerId, row.agentId) ?? null : null;
      return info === null ? [] : [{ ownerAccountId: row.ownerId, ownerName: this.#name(row.ownerId), agentId: row.agentId, name: info.name, description: info.description,
        dailyRuns: row.dailyRuns, usedToday: this.#store.usage(teamId, row.ownerId, row.agentId, this.#day), yours: row.ownerId === viewer }];
    });
  }
  #view(accountId: string, { team, me }: { team: TeamRow; me: MemberRow }): TeamView {
    return {
      teamId: team.teamId, name: team.name, description: team.description, createdAt: team.createdAt, role: me.role,
      members: this.#store.members(team.teamId).filter(row => this.#o.directory.accountLabel(row.accountId) !== null).map(row => ({
        accountId: row.accountId, name: this.#name(row.accountId), role: row.role, joinedAt: row.joinedAt, you: row.accountId === accountId,
        ...(me.role === "member" || row.codeId === null ? {} : { codeId: row.codeId }),
      })),
      bots: this.#bots(team.teamId, accountId),
    };
  }

  // ---- teams

  list(accountId: string): TeamView[] { return this.#store.teamsOf(accountId).map(team => this.get(accountId, team.teamId)); }
  get(accountId: string, teamId: unknown): TeamView { return this.#view(accountId, this.#team(accountId, teamId)); }

  create(accountId: string, input: { name?: unknown; description?: unknown }): TeamView {
    const name = text(input.name, TEAM_LIMITS.nameMaxChars, "name", true), description = text(input.description ?? "", TEAM_LIMITS.descriptionMaxChars, "description", false);
    const team: TeamRow = { teamId: newTeamId(), name, description, createdAt: this.#now };
    this.#store.transaction(() => {
      this.#roomFor(accountId);
      this.#store.addTeam(team);
      this.#store.addMember(team.teamId, { accountId, role: "owner", codeId: null, joinedAt: team.createdAt });
    });
    this.#newCode(team.teamId, {});
    this.#audit("team.created", accountId, { teamId: team.teamId });
    this.#changed(team.teamId);
    return this.get(accountId, team.teamId);
  }
  #roomFor(accountId: string): void {
    if (this.#store.teamsOf(accountId).length >= TEAM_LIMITS.teamsPerAccountMax) throw new TeamError("invalid_request", "teams_full", `An account can be in at most ${TEAM_LIMITS.teamsPerAccountMax} teams.`);
  }

  update(accountId: string, teamId: unknown, input: { name?: unknown; description?: unknown }): TeamView {
    const { team } = this.#managed(accountId, teamId);
    this.#store.updateTeam(team.teamId, input.name === undefined ? team.name : text(input.name, TEAM_LIMITS.nameMaxChars, "name", true),
      input.description === undefined ? team.description : text(input.description, TEAM_LIMITS.descriptionMaxChars, "description", false));
    this.#changed(team.teamId);
    return this.get(accountId, team.teamId);
  }

  async delete(accountId: string, teamId: unknown): Promise<void> {
    const { team } = this.#owned(accountId, teamId);
    const members = this.#store.members(team.teamId).map(row => row.accountId);
    for (const bot of this.#store.bots(team.teamId)) if (bot.remoteName !== null) this.#o.relay?.cancel(bot.ownerId, { teamId: team.teamId, agentId: bot.agentId }, null);
    this.#store.deleteTeam(team.teamId);
    this.#o.secrets.delete(team.teamId);
    this.#audit("team.deleted", accountId, { teamId: team.teamId });
    this.#changed(team.teamId, members);
    await this.#cancel(members.map(member => teamCaller(team.teamId, member)));
  }

  // ---- the team code

  #newCode(teamId: string, input: { expiresInDays?: unknown; maxUses?: unknown }): void {
    const days = integer(input.expiresInDays, TEAM_LIMITS.codeMaxDays, TEAM_LIMITS.codeDefaultDays, "expiresInDays");
    const maxUses = integer(input.maxUses, TEAM_LIMITS.codeMaxUses, TEAM_LIMITS.codeDefaultUses, "maxUses");
    const code = newTeamCode(), now = this.#now;
    this.#store.putCode({ teamId, codeId: newCodeId(), createdAt: now, expiresAt: now + days * DAY_MS, maxUses, uses: 0 }, digestTeamCode(code));
    this.#o.secrets.put(teamId, code);
  }
  #state(row: CodeRow): TeamCodeView["state"] { return row.expiresAt <= this.#now ? "expired" : row.uses >= row.maxUses ? "full" : "open"; }

  /** Null when there is no code to show: make a new one. */
  code(accountId: string, teamId: unknown): TeamCodeView | null {
    const { team } = this.#managed(accountId, teamId);
    const row = this.#store.code(team.teamId), code = this.#o.secrets.get(team.teamId);
    if (row === null || code === null || this.#store.codeByDigest(digestTeamCode(code))?.codeId !== row.codeId) return null;
    return { codeId: row.codeId, code, createdAt: row.createdAt, expiresAt: row.expiresAt, maxUses: row.maxUses, uses: row.uses, state: this.#state(row) };
  }

  /** The old code stops working at once. People who joined with it stay; `removeJoinedWith` removes them. */
  resetCode(accountId: string, teamId: unknown, input: { expiresInDays?: unknown; maxUses?: unknown }): TeamCodeView {
    const { team } = this.#managed(accountId, teamId);
    this.#newCode(team.teamId, input);
    this.#audit("team.code_reset", accountId, { teamId: team.teamId });
    this.#changed(team.teamId);
    return this.code(accountId, team.teamId)!;
  }

  #codeRow(accountId: string, code: unknown): CodeRow {
    const now = this.#now, failures = this.#failures.get(accountId);
    if (failures !== undefined && failures.until <= now) this.#failures.delete(accountId);
    else if (failures !== undefined && failures.count >= TEAM_LIMITS.codeFailuresMax) throw new TeamError("not_granted", "code_attempts", "Too many wrong team codes. Try again in 15 minutes.");
    const row = typeof code === "string" && CODE.test(code) ? this.#store.codeByDigest(digestTeamCode(code)) : null;
    if (row === null) {
      const current = this.#failures.get(accountId);
      this.#failures.set(accountId, { count: (current?.count ?? 0) + 1, until: current?.until ?? now + TEAM_LIMITS.codeFailuresWindowMs });
      throw new TeamError("not_found", "code_invalid", "This team code does not work. Ask for the current one.");
    }
    return row;
  }
  #requireOpen(row: CodeRow): void {
    const state = this.#state(row);
    if (state === "expired") throw new TeamError("not_granted", "code_expired", "This team code has expired. Ask for a new one.");
    if (state === "full") throw new TeamError("not_granted", "code_full", "This team code was used the most times it allows. Ask for a new one.");
  }

  preview(accountId: string, code: unknown): TeamPreview {
    const row = this.#codeRow(accountId, code), team = this.#store.team(row.teamId)!, members = this.#store.members(row.teamId);
    const joined = members.some(member => member.accountId === accountId);
    if (!joined) this.#requireOpen(row);
    return { teamId: team.teamId, name: team.name, description: team.description, ownerName: this.#name(members.find(member => member.role === "owner")?.accountId ?? ""), memberCount: members.length, joined };
  }

  /** Whether somebody could join with this code now. For the sign-in door, which limits attempts itself. */
  codeWorks(code: unknown): boolean {
    const row = typeof code === "string" && CODE.test(code) ? this.#store.codeByDigest(digestTeamCode(code)) : null;
    return row !== null && this.#state(row) === "open" && this.#store.members(row.teamId).length < TEAM_LIMITS.membersMax;
  }

  /** Nobody approves: having the code is enough. Joining opens none of the person's own Agents. */
  join(accountId: string, code: unknown): TeamView {
    const row = this.#codeRow(accountId, code);
    const joined = this.#store.transaction(() => {
      if (this.#store.member(row.teamId, accountId) !== null) return false;
      const current = this.#store.code(row.teamId);
      if (current?.codeId !== row.codeId) throw new TeamError("not_found", "code_invalid", "This team code does not work. Ask for the current one.");
      this.#requireOpen(current);
      this.#roomFor(accountId);
      if (this.#store.members(row.teamId).length >= TEAM_LIMITS.membersMax) throw new TeamError("invalid_request", "members_full", `A team has at most ${TEAM_LIMITS.membersMax} members.`);
      this.#store.addMember(row.teamId, { accountId, role: "member", codeId: row.codeId, joinedAt: this.#now });
      this.#store.useCode(row.teamId);
      return true;
    });
    if (joined) { this.#audit("team.joined", accountId, { teamId: row.teamId, codeId: row.codeId }); this.#changed(row.teamId); }
    return this.get(accountId, row.teamId);
  }

  // ---- members

  setRole(accountId: string, teamId: unknown, memberId: string, role: unknown): TeamView {
    const { team } = this.#owned(accountId, teamId);
    if (role !== "admin" && role !== "member") throw invalid("role must be admin or member.");
    const member = this.#store.member(team.teamId, memberId);
    if (member === null || member.role === "owner") throw new TeamError("not_found", "member_not_found", "There is no such member to change.");
    this.#store.setRole(team.teamId, memberId, role);
    this.#audit("team.role_changed", accountId, { teamId: team.teamId, memberId, role });
    this.#changed(team.teamId);
    return this.get(accountId, team.teamId);
  }

  async removeMember(accountId: string, teamId: unknown, memberId: string): Promise<TeamView> {
    const { team, me } = this.#managed(accountId, teamId);
    const member = this.#store.member(team.teamId, memberId);
    if (member === null) throw new TeamError("not_found", "member_not_found", "There is no such member.");
    if (member.role === "owner" || (member.role === "admin" && me.role !== "owner")) throw new TeamError("not_granted", "not_team_owner", "Only the team's owner can remove an admin.");
    await this.#remove(team.teamId, [memberId], accountId);
    return this.get(accountId, team.teamId);
  }

  /** Everyone who joined with one code, in one step (a leaked code). Admins stay: someone chose them. */
  async removeJoinedWith(accountId: string, teamId: unknown, codeId: unknown): Promise<{ removed: number; team: TeamView }> {
    const { team } = this.#managed(accountId, teamId);
    const ids = this.#store.members(team.teamId).filter(row => row.role === "member" && row.codeId !== null && row.codeId === codeId && row.accountId !== accountId).map(row => row.accountId);
    await this.#remove(team.teamId, ids, accountId);
    return { removed: ids.length, team: this.get(accountId, team.teamId) };
  }

  async leave(accountId: string, teamId: unknown): Promise<void> {
    const { team, me } = this.#team(accountId, teamId);
    if (me.role === "owner") throw new TeamError("invalid_request", "owner_cannot_leave", "The owner cannot leave the team. Delete it instead.");
    await this.#remove(team.teamId, [accountId], accountId);
  }

  async #remove(teamId: string, accountIds: readonly string[], by: string): Promise<void> {
    if (accountIds.length === 0) return;
    const others = this.#store.members(teamId).map(row => row.accountId).filter(id => !accountIds.includes(id));
    const opened = this.#store.bots(teamId), bots = opened.filter(row => accountIds.includes(row.ownerId));
    for (const bot of opened) if (bot.remoteName !== null) for (const id of accountIds.includes(bot.ownerId) ? [null] : accountIds) this.#o.relay?.cancel(bot.ownerId, { teamId, agentId: bot.agentId }, id);
    this.#store.transaction(() => { for (const id of accountIds) this.#store.removeMember(teamId, id); });
    for (const id of accountIds) this.#audit(id === by ? "team.left" : "team.member_removed", by, { teamId, memberId: id });
    this.#changed(teamId, accountIds);
    await this.#cancel(accountIds.map(id => teamCaller(teamId, id)));
    // Their Agents left too: what the others had running on them ends.
    for (const bot of bots) await this.#cancel(others.map(id => teamCaller(teamId, id)), { ownerAccountId: bot.ownerId, agentId: bot.agentId });
  }
  async #cancel(callers: readonly string[], agent?: { ownerAccountId: string; agentId: string }): Promise<void> {
    for (const caller of callers) { try { await this.#o.agents?.cancel(caller, agent); } catch { /* its next step is refused anyway */ } }
  }

  // ---- team bots

  /**
   * Only an Agent's owner opens it. The team can chat with it and nothing else. With `remote`, the Agent is on the member's own computer
   * (`relay.ts`), which allows it there first and is asked for every request.
   */
  openBot(accountId: string, teamId: unknown, agentId: string, input: { dailyRuns?: unknown; remote?: unknown }): TeamView {
    const { team } = this.#team(accountId, teamId);
    const here = AGENT_ID.test(agentId) ? this.#o.agents?.getOwnedLocal(accountId, agentId) ?? null : null;
    const remote = input.remote === undefined ? null : isRecord(input.remote) && this.#o.relay !== undefined && AGENT_ID.test(agentId) ? input.remote : undefined;
    if (remote === undefined || (remote !== null && here !== null)) throw invalid("remote must be {name, description} of an Agent that is not on this server.");
    if (remote === null && here === null) throw new TeamError("not_found", "agent_not_found", "You have no Agent of your own with this id that a team can use.");
    const current = this.#store.bot(team.teamId, accountId, agentId);
    const dailyRuns = integer(input.dailyRuns, TEAM_LIMITS.dailyRunsMax, current?.dailyRuns ?? TEAM_LIMITS.dailyRunsDefault, "dailyRuns");
    if (current === null && this.#store.bots(team.teamId).filter(row => row.ownerId === accountId).length >= TEAM_LIMITS.botsPerMemberMax) throw new TeamError("invalid_request", "bots_full", `A member can open at most ${TEAM_LIMITS.botsPerMemberMax} Agents to one team.`);
    this.#store.putBot(team.teamId, { ownerId: accountId, agentId, dailyRuns, openedAt: this.#now,
      remoteName: remote === null ? null : text(remote.name, TEAM_LIMITS.nameMaxChars, "remote.name", true), remoteDescription: remote === null ? null : text(remote.description ?? "", 400, "remote.description", false) });
    this.#audit("team.bot_opened", accountId, { teamId: team.teamId, agentId, dailyRuns, ...(remote === null ? {} : { remote: true }) });
    this.#changed(team.teamId);
    return this.get(accountId, team.teamId);
  }

  /** The owner closes their Agent; an admin may take anyone's Agent down. */
  async closeBot(accountId: string, teamId: unknown, ownerId: string, agentId: string): Promise<TeamView> {
    const { team } = ownerId === accountId ? this.#team(accountId, teamId) : this.#managed(accountId, teamId);
    const bot = this.#store.bot(team.teamId, ownerId, agentId);
    if (bot === null) throw new TeamError("not_found", "agent_not_open", "This Agent is not open to the team.");
    if (bot.remoteName !== null) this.#o.relay?.cancel(ownerId, { teamId: team.teamId, agentId }, null);
    this.#store.removeBot(team.teamId, ownerId, agentId);
    this.#audit("team.bot_closed", accountId, { teamId: team.teamId, ownerId, agentId });
    this.#changed(team.teamId);
    await this.#cancel(this.#store.members(team.teamId).map(row => teamCaller(team.teamId, row.accountId)), { ownerAccountId: ownerId, agentId });
    return this.get(accountId, team.teamId);
  }

  /** One A2A request from a member to a team bot. Membership and the opening are read again on every request. */
  async rpc(accountId: string, teamId: unknown, ownerId: string, agentId: string, request: Request): Promise<Response> {
    const { team } = this.#team(accountId, teamId);
    const body = await request.text();
    // Read after the body: a removal while it was arriving counts.
    const grant = this.#store.member(team.teamId, accountId) === null ? null : this.#store.bot(team.teamId, ownerId, agentId);
    if (grant === null) throw new TeamError("not_granted", "agent_not_open", "This Agent is not open to the team.");
    const info = this.#o.directory.accountEnabled(ownerId) ? this.#o.agents?.getOwnedLocal(ownerId, agentId) ?? null : null;
    const remote = grant.remoteName !== null;
    if (remote ? !this.#o.directory.accountEnabled(ownerId) : info === null || this.#o.agents === undefined) throw new TeamError("unavailable", "team_bot_unavailable", "This Agent is not available now.");
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
    if (remote) {
      if (!isRecord(parsed) || !(TEAM_RELAY.methods as readonly unknown[]).includes(parsed.method)) throw invalid(`An Agent on a member's computer takes ${TEAM_RELAY.methods.join(", ")}.`);
      if (this.#o.relay?.online(ownerId, agentId) !== true) throw new TeamError("unavailable", "team_bot_offline", "The computer this Agent runs on is not connected now.");
    }
    const message = isRecord(parsed) && (parsed.method === "SendMessage" || parsed.method === "SendStreamingMessage") && isRecord(parsed.params) && isRecord(parsed.params.message) ? parsed.params.message : null;
    const counted = message !== null && !(typeof message.taskId === "string" && message.taskId !== "") && ownerId !== accountId;
    const day = this.#day;
    if (counted) {
      if (this.#store.usage(team.teamId, ownerId, agentId, day) >= grant.dailyRuns) throw new TeamError("not_granted", "budget_exceeded", "The team used up this Agent's requests for today. They start again at 00:00 UTC.");
      this.#store.addUsage(team.teamId, ownerId, agentId, day, 1);
    }
    let used = false;
    if (remote) {
      try {
        const answer = await this.#o.relay!.ask(ownerId, { teamId: team.teamId, agentId }, { accountId, name: this.#name(accountId), teamName: team.name }, parsed);
        if (answer === null) throw new TeamError("unavailable", "team_bot_offline", "The computer this Agent runs on is not connected now.");
        // Its own limit is the stricter of the two, or it closed the Agent: said like a refusal of this server.
        if (answer.status !== 200) throw answer.body === "budget_exceeded" ? new TeamError("not_granted", "budget_exceeded", "The team used up this Agent's requests for today. They start again at 00:00 UTC.")
          : answer.body === "agent_not_open" ? new TeamError("not_granted", "agent_not_open", "This Agent is not open to the team.") : new TeamError("unavailable", "team_bot_unavailable", "This Agent is not available now.");
        let result: unknown;
        try { result = JSON.parse(answer.body); } catch { throw new TeamError("unavailable", "team_bot_unavailable", "This Agent is not available now."); }
        used = isRecord(result) && result.error === undefined;
        return Response.json(result, { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
      } finally { if (counted && !used) this.#store.addUsage(team.teamId, ownerId, agentId, day, -1); }
    }
    const headers = new Headers(request.headers);
    if (!headers.has("a2a-version")) headers.set("a2a-version", "1.0");
    try {
      const { response, isNewTask } = await this.#o.agents!.rpc(new Request(request.url, { method: "POST", headers, body, signal: request.signal }), { caller: teamCaller(team.teamId, accountId), ownerAccountId: ownerId, view: info!.view });
      used = isNewTask && response.ok;
      return response;
    } finally { if (counted && !used) this.#store.addUsage(team.teamId, ownerId, agentId, day, -1); }
  }

  /** The name an Agent's owner sees for a caller of a team bot; null when it is not one. */
  labelForCaller(caller: string): string | null {
    const [teamId, accountId] = caller.split(":", 2);
    if (teamId === undefined || accountId === undefined) return null;
    const team = this.#store.team(teamId);
    return `${this.#name(accountId)}${team === null ? "" : ` · ${team.name}`}`;
  }
}

export type { TeamRole };
