import type { AgentDefinition, ChannelEvent } from "../../domain.ts";
import { CAPABILITY_MISSING_TEXT, publicCapabilitySummary } from "../../accounts/agent-capability.ts";
import { canFrontConversation } from "../../qca/remote-agent.ts";
import { WORKBENCH_SENDER_ID } from "./model.ts";

export const WORKBENCH_TEAM_ROUTE_SCOPE = "team-route";

export interface WorkbenchIngestInput {
  connectionId: string;
  conversationId: string;
  text: string;
  conversationTitle?: string;
  senderId?: string;
  senderDisplayName?: string;
  replyToConversationId?: string;
}

export interface WorkbenchPeerAnnouncement {
  agentId: string;
  displayName: string;
  text: string;
}

export interface WorkbenchCollaboration {
  openAgentThread(
    connectionId: string,
    agentId: string,
  ): { conversationId: string; installationId: string };
  ingest(
    input: WorkbenchIngestInput,
  ): Promise<{ inboxId: string; duplicate: boolean; transportEventId: string }>;
  announcePeer(conversationId: string, input: WorkbenchPeerAnnouncement): void;
}

export type WorkbenchTeamDecision =
  | { action: "handle" }
  | { action: "delegate"; agentId: string; brief: string; note: string };

export function isWorkbenchOperator(senderId: string): boolean {
  return senderId === WORKBENCH_SENDER_ID;
}

export function parseWorkbenchMention(
  text: string,
): { token: string; rest: string } | null {
  const match = text.trim().match(/^@([^\s@]+)\s+([\s\S]+)$/u);
  if (match === null) return null;
  const rest = match[2]!.trim();
  if (rest === "") return null;
  return { token: match[1]!, rest };
}

export function resolveWorkbenchTeammate(
  agents: readonly AgentDefinition[],
  token: string,
  currentAgentId: string,
): AgentDefinition | null {
  const enabled = agents.filter(
    (agent) => agent.enabled &&
      canFrontConversation(agent) &&
      agent.agentId !== currentAgentId,
  );
  if (enabled.length === 0) return null;
  const exactId = enabled.find((agent) => agent.agentId === token);
  if (exactId !== undefined) return exactId;
  const lowered = token.toLowerCase();
  const exactName = enabled.filter(
    (agent) => agent.displayName.toLowerCase() === lowered,
  );
  if (exactName.length === 1) return exactName[0]!;
  const prefixed = enabled.filter((agent) =>
    agent.displayName.toLowerCase().startsWith(lowered)
  );
  if (prefixed.length === 1) return prefixed[0]!;
  return null;
}

export function parseWorkbenchTeamDecision(text: string): WorkbenchTeamDecision {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/u);
  const candidate = fenced === null ? trimmed : fenced[1]!.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return { action: "handle" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return { action: "handle" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { action: "handle" };
  }
  const body = parsed as Record<string, unknown>;
  if (body.action !== "delegate") return { action: "handle" };
  const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  if (agentId === "" || brief === "") return { action: "handle" };
  const note = typeof body.note === "string" ? body.note.trim() : "";
  return {
    action: "delegate",
    agentId,
    brief,
    note: note === "" ? `已转交给同事处理：${brief.slice(0, 80)}` : note,
  };
}

/** A teammate as the roster describes it: the public profile text only, never the private instructions. */
function teammateSummary(agent: AgentDefinition, maximum: number): string {
  const text = publicCapabilitySummary(agent.serviceProfile) || CAPABILITY_MISSING_TEXT;
  return text.replace(/\s+/gu, " ").trim().slice(0, maximum);
}

export function workbenchTeamInstruction(
  current: AgentDefinition,
  teammates: readonly AgentDefinition[],
): string {
  if (teammates.length === 0) return "";
  const lines = teammates.map((agent) => {
    const summary = teammateSummary(agent, 120);
    return `- ${agent.displayName} (${agent.agentId})：${summary}`;
  });
  return [
    "WORKBENCH_TEAM",
    `你是「${current.displayName}」，在封闭内网的本地工作台里和其他 Agent 共事。钉钉和飞书看不到这次协作。`,
    "其他同事：",
    ...lines,
    "操作者可以用 @同事名 直接把任务转给别人。已经由同事转来的任务请自己完成，不要再次转交。",
  ].join("\n");
}

export function workbenchTeamRouteInstruction(
  current: AgentDefinition,
  teammates: readonly AgentDefinition[],
): string {
  const roster = teammates.map((agent) => {
    return {
      agentId: agent.agentId,
      displayName: agent.displayName,
      summary: teammateSummary(agent, 160),
    };
  });
  return [
    "你是本地工作台的任务分派器，不是对用户说话的助手。",
    `当前接待 Agent 是「${current.displayName}」(${current.agentId})。`,
    "只输出一个 JSON 对象，不要 Markdown，不要解释。",
    '自己能做的任务：{"action":"handle"}',
    '更适合其他同事：{"action":"delegate","agentId":"<uuid>","brief":"<完整任务>","note":"<给操作者的一句话>"}',
    "不要转交给当前 Agent。brief 必须能让对方独立完成。",
    `同事列表：${JSON.stringify(roster)}`,
  ].join("\n");
}

export function workbenchHandoffNote(
  targetName: string,
  brief: string,
): string {
  return `已转交给 ${targetName}。\n\n任务：${brief}\n\n对方会在自己的会话里处理，完成后把结果送回这里。`;
}

export function workbenchPeerTaskText(
  fromName: string,
  brief: string,
): string {
  return `【${fromName} 委派】\n${brief}`;
}

export function workbenchReplyConversationId(
  event: Pick<ChannelEvent, "replyToConversationId">,
): string | null {
  const explicit = event.replyToConversationId?.trim() ?? "";
  return explicit === "" ? null : explicit;
}
