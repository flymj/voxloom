import { t, type LocaleKey } from "@/lib/i18n";
import type {
  RailLastMessage,
  SessionAgent,
  SessionDirectAgent,
  SessionRoom,
  SessionSharedAgent,
  WorkbenchSessionTeam,
  WorkbenchSessionTeamMember,
} from "../transport/types.ts";

const WEEKDAY_KEYS: readonly LocaleKey[] = [
  "wb.time.sun", "wb.time.mon", "wb.time.tue", "wb.time.wed", "wb.time.thu", "wb.time.fri", "wb.time.sat",
];

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Right-aligned rail time: HH:mm today, yesterday, weekday within 7 days, MM-dd this year, YYYY-MM-dd otherwise. */
export function formatRailTime(ms: unknown, now: number = Date.now()): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const at = new Date(ms);
  const current = new Date(now);
  const startOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOf(current) - startOf(at)) / 86_400_000);
  if (days <= 0) return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  if (days === 1) return t("wb.time.yesterday");
  if (days < 7) return t(WEEKDAY_KEYS[at.getDay()]!);
  const monthDay = `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
  return at.getFullYear() === current.getFullYear() ? monthDay : `${at.getFullYear()}-${monthDay}`;
}

const AVATAR_TONES = ["#d2a085", "#8ebba3", "#8db7cf", "#b6a5cc", "#cfa5bb", "#c4b885"] as const;

/** Stable per-id colour: the same 31-multiplier hash and six tones the previous client used. */
export function avatarTone(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return AVATAR_TONES[(hash % 360) % 6]!;
}

export function avatarMark(name: string | undefined): string {
  return String(name || "·").slice(0, 1);
}

function lastAt(item: { lastMessage: RailLastMessage | null }): number {
  return item.lastMessage && typeof item.lastMessage.occurredAt === "number" ? item.lastMessage.occurredAt : -1;
}

function byTitle(left: { displayName: string }, right: { displayName: string }): number {
  return String(left.displayName || "").localeCompare(String(right.displayName || ""), "zh-Hans-CN");
}

export function byRecent(left: SessionAgent, right: SessionAgent): number {
  return lastAt(right) - lastAt(left) || byTitle(left, right);
}

export function snippetOf(lastMessage: RailLastMessage | null, busy: boolean): string {
  if (busy) return t("wb.rail.thinking");
  return lastMessage && lastMessage.text ? lastMessage.text : t("wb.rail.noMessages");
}

export function roomSnippet(room: SessionRoom): string {
  const last = room.lastMessage;
  if (last && last.text) return (last.direction === "inbound" ? t("wb.rail.mine") : "") + last.text;
  return t("wb.rail.roomSub", { count: (room.members || []).length, owner: room.ownerDisplayName || "" });
}

export interface TeamNode {
  team: WorkbenchSessionTeam;
  members: WorkbenchSessionTeamMember[];
}

export interface RailModel {
  searching: boolean;
  rooms: { rows: SessionRoom[]; visible: boolean; canCreate: boolean };
  teams: TeamNode[];
  direct: SessionAgent[];
  /** `none`: no Agents to talk to at all; `no-match`: the filter hides everything. */
  empty: "none" | "no-match" | null;
}

export interface RailInput {
  agents: readonly SessionAgent[];
  teams: readonly WorkbenchSessionTeam[];
  filter: string;
  operator: boolean;
  sharingAvailable: boolean;
}

/** Grouping, filtering and ordering of the rail: 群聊 by recency, 团队 with their visible members, 私聊 own before shared. */
export function buildRail({ agents, teams, filter, operator, sharingAvailable }: RailInput): RailModel {
  const query = filter.trim().toLowerCase();
  const matches = (text: string | undefined) => String(text || "").toLowerCase().includes(query);
  const inTeam = new Set<string>();
  for (const team of teams) {
    if (!team.enabled) continue;
    for (const member of team.members) inTeam.add(member.agentId);
  }
  const canCreate = Boolean(sharingAvailable && !operator);
  const rooms = agents
    .filter((item): item is SessionRoom => item.isRoom === true && (!query || matches(item.displayName)))
    .sort(byRecent) as SessionRoom[];
  const teamNodes: TeamNode[] = [];
  for (const team of teams) {
    const nameHit = !query || matches(team.name);
    const members = team.members.filter((member) => nameHit || matches(member.displayName) || matches(member.role));
    if (members.length) teamNodes.push({ team, members });
  }
  const direct = agents.filter(
    (item): item is SessionDirectAgent | SessionSharedAgent => item.isRoom !== true && !inTeam.has(item.agentId) && (!query || matches(item.displayName)),
  );
  const ordered = [...direct.filter((item) => !item.shared).sort(byRecent), ...direct.filter((item) => item.shared).sort(byRecent)];
  const visibleRooms = rooms.length > 0 || (canCreate && !query);
  const groups = Number(visibleRooms) + Number(teamNodes.length > 0) + Number(ordered.length > 0);
  return {
    searching: query !== "",
    rooms: { rows: rooms, visible: visibleRooms, canCreate },
    teams: teamNodes,
    direct: ordered,
    empty: ordered.length === 0 && !query ? "none" : groups === 0 ? "no-match" : null,
  };
}

/** The Agents an `@` chip offers: a room's agents, a team's other openable members, otherwise every other own Agent. */
export function mentionMates(
  agent: SessionAgent,
  team: WorkbenchSessionTeam | null,
  agents: readonly SessionAgent[],
): Array<{ displayName: string }> {
  if (agent.isRoom) {
    return (agent.members || []).filter((member) => member.kind === "agent").map((member) => ({ displayName: member.handle }));
  }
  if (!team) return agents.filter((item) => !item.shared && item.agentId !== agent.agentId);
  const seen = new Set<string>();
  const mates: SessionAgent[] = [];
  for (const member of team.members) {
    if (!member.openable || member.agentId === agent.agentId || seen.has(member.agentId)) continue;
    const known = agents.find((item) => item.agentId === member.agentId);
    if (!known) continue;
    seen.add(member.agentId);
    mates.push(known);
  }
  return mates;
}

/** Who the open conversation offers to hand work to: nobody in a shared Agent's one-to-one chat. */
export function conversationMates(agent: SessionAgent, team: WorkbenchSessionTeam | null, agents: readonly SessionAgent[]): Array<{ displayName: string }> {
  return agent.shared && !agent.isRoom ? [] : mentionMates(agent, team, agents);
}

/** The Console address: same host and protocol on port 47821, unless the session names an http(s) origin. */
export function consoleUrl(pageHref: string, consoleOrigin: string): string {
  const url = new URL(pageHref);
  url.port = "47821";
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  if (consoleOrigin) {
    try {
      const configured = new URL(consoleOrigin);
      if (["http:", "https:"].includes(configured.protocol)) url.href = `${configured.origin}/`;
    } catch {
      // keep the derived address
    }
  }
  url.username = "";
  url.password = "";
  return url.href;
}
