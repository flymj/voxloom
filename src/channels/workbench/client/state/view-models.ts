import { t, type LocaleKey } from "@/lib/i18n";
import type { WorkbenchApprovalCard, WorkbenchTaskStatus } from "../../private-store.ts";
import type { SessionAgent, SessionUser, WorkbenchActivityCall, WorkbenchSessionTeam, WorkbenchStoredMessage } from "../transport/types.ts";
import { groupCalls, type ActivityGroup } from "./activity.ts";
import { defaultAddressee } from "./cards.ts";
import { hasVisibleAnswer, isNotice, type ConversationMessage } from "./events.ts";
import { formatRailTime } from "./selectors.ts";
import { conversationBusy, type ConversationState } from "./store.ts";

/** The newest rows a long conversation paints first. */
export const OPEN_WINDOW = 60;
/** Messages of one speaker closer together than this share a header. */
export const MERGE_MS = 300_000;

export interface RowContext {
  agent: SessionAgent;
  user: SessionUser | null;
  /** When above zero, only the newest `limit` messages are turned into rows. */
  limit?: number;
  /** The helper calls the lead made in this conversation. */
  activity?: readonly WorkbenchActivityCall[];
}

export interface DateRowModel {
  kind: "date";
  key: string;
  label: string;
}

export interface NoticeRowModel {
  kind: "notice";
  key: string;
  messageId: string;
  text: string;
  retryText: string;
  /** The client's own notice (a failed send); a notice the host stores, such as a room's chain cap, is information and not a failure. */
  local: boolean;
}

export interface ApprovalRowModel {
  kind: "approval";
  key: string;
  card: WorkbenchApprovalCard;
  sender: string;
  submitting: boolean;
}

export interface MessageRowModel {
  kind: "message";
  key: string;
  /**
   * own: sent by this account; forwarded: a row another Agent authored in a 1:1 thread, which only stored transcripts hold
   * (an inbound "【X 委派】brief" row whose actor is the forwarding Agent, or that Agent's copied-back answer); other: everything else.
   */
  variant: "own" | "forwarded" | "other";
  message: WorkbenchStoredMessage;
  name: string;
  actorId: string;
  at: number;
  merged: boolean;
  joinBelow: boolean;
  showSender: boolean;
  isAgent: boolean;
}

export interface StreamRowModel {
  kind: "stream";
  key: string;
  streamId: string;
  content: string;
  name: string;
  actorId: string;
  merged: boolean;
  joinBelow: boolean;
  showSender: boolean;
}

export interface StatusRowModel {
  kind: "status";
  key: string;
  name: string;
  actorId: string;
  /** The label without the clock: a host-reported activity, or the task's state. */
  label: string;
  task: WorkbenchTaskStatus | null;
}

export interface ActivityRowModel {
  kind: "activity";
  key: string;
  taskId: string;
  calls: WorkbenchActivityCall[];
}

export type TranscriptRow = DateRowModel | NoticeRowModel | ApprovalRowModel | MessageRowModel | StreamRowModel | StatusRowModel | ActivityRowModel;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function clockText(at: number, seconds = false): string {
  const date = new Date(at);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}${seconds ? `:${pad2(date.getSeconds())}` : ""}`;
}

export function dayText(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function validTime(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function elapsedText(since: number, now: number): string {
  const total = Math.max(0, Math.floor((now - (Number(since) || now)) / 1000));
  const minutes = Math.floor(total / 60);
  return minutes > 0
    ? t("wb.task.elapsedMin", { minutes, seconds: total % 60 })
    : t("wb.task.elapsedSec", { seconds: total % 60 });
}

const TASK_KEYS: Readonly<Record<string, LocaleKey>> = {
  queued: "wb.task.queued",
  running: "wb.task.running",
  waiting_for_input: "wb.task.waiting_for_input",
  waiting_for_approval: "wb.task.waiting_for_approval",
  account_needed: "wb.task.account_needed",
};

/** The state of a private task as a person reads it; only a running task shows its clock. */
export function taskLabel(task: WorkbenchTaskStatus, now: number, withClock = true): string {
  const base = t(TASK_KEYS[task.state] ?? "wb.task.running");
  return task.state === "running" && withClock ? `${base} · ${elapsedText(task.since, now)}` : base;
}

/** What a conversation shows while it works, with the task's clock when one runs. */
export function activityLabel(conversation: ConversationState, now: number, withClock = true): string {
  if (conversation.task) return taskLabel(conversation.task, now, withClock);
  return conversation.busy?.label || t("wb.conv.thinking");
}

/** Agents in a room are told apart from people by actor id: "<ownerId>:<agentId>" in messages, kind "agent" in the member list. */
export function isAgentActor(agent: SessionAgent, actorId: string): boolean {
  if (!agent.isRoom || !actorId) return false;
  return actorId.includes(":") || (agent.members || []).some((member) => member.kind === "agent" && member.id === actorId);
}

function isOwn(message: WorkbenchStoredMessage, user: SessionUser | null): boolean {
  return message.direction === "inbound" && (!message.actorId || message.actorId === "local-operator" || (user !== null && message.actorId === user.userId));
}

/**
 * Where each task's helper calls go. A task that has a stored answer (an assistant text message carrying its id) shows them
 * right after the last such message; one that has none yet shows them in time order, before the first message that is newer
 * than its first call.
 */
export function placeActivity(messages: readonly WorkbenchStoredMessage[], calls: readonly WorkbenchActivityCall[]): { after: Map<number, ActivityGroup>; byTime: ActivityGroup[] } {
  const last = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.direction === "assistant" && message.messageType === "text" && message.requestId) last.set(message.requestId, index);
  });
  const after = new Map<number, ActivityGroup>();
  const byTime: ActivityGroup[] = [];
  for (const group of groupCalls(calls)) {
    const index = last.get(group.taskId);
    if (index === undefined) byTime.push(group);
    else after.set(index, group);
  }
  return { after, byTime };
}

/** Ordered row descriptors: stable keys, date separators, merged speakers, then the live stream or status row. */
export function transcriptRows(conversation: ConversationState, context: RowContext, now: number = Date.now()): TranscriptRow[] {
  const { agent, user, limit = 0 } = context;
  const rows: TranscriptRow[] = [];
  const used = new Set<string>();
  const add = (row: TranscriptRow) => {
    let key = row.key;
    for (let n = 1; used.has(key); ) key = `${row.key}#${++n}`;
    used.add(key);
    rows.push(key === row.key ? row : { ...row, key });
  };
  const all = conversation.messages as readonly ConversationMessage[];
  const first = limit > 0 && all.length > limit ? all.length - limit : 0;
  let prev: { actorId: string; at: number; day: string } | null = null;
  let lastDay = "";
  const placed = placeActivity(all, context.activity ?? []);
  const floor = first > 0 ? validTime(all[first]!.occurredAt) : 0;
  const waiting = placed.byTime.filter((group) => group.startedAt >= floor);
  const addActivity = (group: ActivityGroup) => {
    add({ kind: "activity", key: `activity:${group.taskId}`, taskId: group.taskId, calls: group.calls });
    prev = null;
  };
  for (let index = first; index < all.length; index += 1) {
    const message = all[index]!;
    const id = message.messageId || `index:${index}`;
    const at = validTime(message.occurredAt);
    const before = index > first ? placed.after.get(index - 1) : undefined;
    if (before) addActivity(before);
    while (waiting.length > 0 && at > 0 && waiting[0]!.startedAt < at) addActivity(waiting.shift()!);
    const day = at ? dayText(at) : "";
    if (day && lastDay && day !== lastDay) add({ kind: "date", key: `date:${day}`, label: day });
    if (day) lastDay = day;
    if (isNotice(message)) {
      add({ kind: "notice", key: `notice:${id}`, messageId: id, text: message.text, retryText: message.retryText ?? "", local: message.retryText !== undefined || id.startsWith("local:") });
      prev = null;
      continue;
    }
    if (message.messageType === "approval_card" && message.card) {
      const card = message.card;
      add({ kind: "approval", key: `approval:${card.approvalId}`, card, sender: message.actorDisplayName || agent.displayName, submitting: Boolean(conversation.approving[card.approvalId]) });
      prev = null;
      continue;
    }
    const actorId = message.actorId || "";
    const own = isOwn(message, user);
    const forwarded = !agent.isRoom && !own && Boolean(actorId) && actorId !== agent.agentId;
    if (own || forwarded) {
      const name = forwarded
        ? message.direction === "inbound"
          ? t("wb.conv.delegated", { name: message.actorDisplayName || t("wb.conv.colleague") })
          : message.actorDisplayName || agent.displayName
        : "";
      add({ kind: "message", key: id, variant: own ? "own" : "forwarded", message, name, actorId, at, merged: false, joinBelow: false, showSender: forwarded, isAgent: false });
      prev = null;
      continue;
    }
    const merged = Boolean(prev && prev.actorId === actorId && at && prev.at && at >= prev.at && at - prev.at < MERGE_MS && prev.day === day);
    add({
      kind: "message", key: id, variant: "other", message, name: message.actorDisplayName || agent.displayName, actorId: actorId || agent.agentId, at,
      merged, joinBelow: false, showSender: !merged, isAgent: isAgentActor(agent, actorId),
    });
    prev = { actorId, at, day };
  }
  const tail = all.length > first ? placed.after.get(all.length - 1) : undefined;
  if (tail) addActivity(tail);
  for (const group of waiting) addActivity(group);
  const stream = conversation.stream;
  if (stream && hasVisibleAnswer(stream.content)) {
    const merged = Boolean(prev && prev.at && prev.actorId === (agent.agentId || "") && now - prev.at < MERGE_MS && prev.day === dayText(now));
    add({ kind: "stream", key: `stream:${stream.streamId || ""}`, streamId: stream.streamId, content: stream.content, name: agent.displayName, actorId: agent.agentId, merged, joinBelow: false, showSender: !merged });
  } else if (conversationBusy(conversation)) {
    add({ kind: "status", key: "thinking", name: agent.displayName, actorId: agent.agentId, label: activityLabel(conversation, now, false), task: conversation.task });
  }
  for (let index = 0; index + 1 < rows.length; index += 1) {
    const row = rows[index]!;
    const next = rows[index + 1]!;
    if ((row.kind === "message" && row.variant === "other") || row.kind === "stream") {
      if ((next.kind === "message" && next.variant === "other" && next.merged) || (next.kind === "stream" && next.merged)) rows[index] = { ...row, joinBelow: true };
    }
  }
  return rows;
}

/** Fixed subtitle of a team or a room; empty for a plain Agent. */
export function idleSubtitle(agent: SessionAgent, team: WorkbenchSessionTeam | null, agents: readonly SessionAgent[]): string {
  if (team) {
    const coordinator = agents.find((item) => item.agentId === team.coordinatorAgentId);
    return t("wb.conv.subtitleTeam", { name: coordinator?.displayName || team.name });
  }
  if (agent.isRoom) {
    const answerer = defaultAddressee(agent);
    const params = { count: (agent.members || []).length, owner: agent.ownerDisplayName || "" };
    return answerer ? t("wb.conv.subtitleRoomDefault", { ...params, name: answerer.displayName }) : t("wb.conv.subtitleRoom", params);
  }
  return "";
}

export function lastTimeText(agent: SessionAgent, now: number): string {
  const last = agent.lastMessage;
  return last && typeof last.occurredAt === "number" ? t("wb.conv.lastTime", { time: formatRailTime(last.occurredAt, now) }) : "";
}

/** The header's second line: a team's or room's fixed text, else the activity while busy, else when the Agent last spoke. */
export function headerSubtitle(input: { agent: SessionAgent; team: WorkbenchSessionTeam | null; agents: readonly SessionAgent[]; conversation: ConversationState | null; now: number }): string {
  const fixed = idleSubtitle(input.agent, input.team, input.agents);
  if (fixed) return fixed;
  if (input.conversation && conversationBusy(input.conversation)) return activityLabel(input.conversation, input.now);
  return lastTimeText(input.agent, input.now);
}

/** True while something on screen changes with the clock: a running task's elapsed time or a pending card's countdown. */
export function needsClock(conversation: ConversationState): boolean {
  return conversation.task?.state === "running" || conversation.messages.some((message) => message.card?.state === "pending");
}
