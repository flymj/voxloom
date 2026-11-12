import type { WorkbenchWorkspaceView } from "../../src/channels/workbench/client/transport/types.ts";
import type { WorkbenchActivityCall, WorkbenchCardCompact, WorkbenchCardFull } from "../../src/channels/workbench/client/transport/types.ts";
import type { OpenedThread, SessionAgent, SessionResponse, SessionRoom, WorkbenchSessionTeam } from "../../src/channels/workbench/client/transport/types.ts";

export const WORKSPACE: WorkbenchWorkspaceView = { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] };
export const ALICE = { userId: "alice", username: "alice", displayName: "Alice", enabled: true };

export function lastMessage(text: string, occurredAt: number, direction = "assistant") {
  return { text, direction, occurredAt };
}

export function directAgent(id: string, name = id, occurredAt: number | null = null, extra: Record<string, unknown> = {}): SessionAgent {
  return {
    agentId: id, displayName: name, conversationId: `agent:${id}`, installationId: null, taskMode: "conversation", installationRevision: null,
    lastMessage: occurredAt === null ? null : lastMessage(`说了${name}`, occurredAt), workspace: WORKSPACE, ...extra,
  } as SessionAgent;
}

export function roomEntry(id: string, name: string, occurredAt: number | null, extra: Partial<SessionRoom> = {}): SessionRoom {
  return {
    agentId: id, roomId: id, isRoom: true, shared: true, displayName: name, title: name, ownerDisplayName: "产研组", groupId: "g",
    memberIds: [], agentRefs: [], members: [{ id: "u", kind: "human", handle: "u", displayName: "u" }, { id: "a", kind: "agent", handle: "bot", displayName: "bot" }],
    canManage: false, conversationId: id, installationId: "i", taskMode: "private_task", installationRevision: 1, capabilityPacks: [],
    lastMessage: occurredAt === null ? null : lastMessage(`摘要${name}`, occurredAt), workspace: WORKSPACE, ...extra,
  };
}

export function teamEntry(enabled = true, extra: Partial<WorkbenchSessionTeam> = {}): WorkbenchSessionTeam {
  return {
    teamId: "t1", name: "产品组", enabled, revision: 1, coordinatorAgentId: "lead", conversationId: "agent:lead", lastMessage: lastMessage("团队最后一句", 1, "outbound"),
    members: [
      { agentId: "lead", ownerAccountId: "o", role: "", displayName: "幕僚长", openable: true, isCoordinator: true },
      { agentId: "coder", ownerAccountId: "o", role: "研发", displayName: "研发助手", openable: true, isCoordinator: false },
      { agentId: "far", ownerAccountId: "o", role: "远端", displayName: "远端专家", openable: false, isCoordinator: false },
    ],
    ...extra,
  };
}

export const TEAM_AGENTS: SessionAgent[] = [directAgent("lead", "幕僚长", 1), directAgent("coder", "研发助手"), directAgent("solo", "独行侠")];

export function sessionOf(agents: SessionAgent[], over: Partial<SessionResponse> = {}): SessionResponse {
  return { connectionId: "c1", user: ALICE, operator: false, agents, teams: [], ...over };
}

export function threadOf(id: string, over: Partial<OpenedThread> = {}): OpenedThread {
  return { conversationId: `agent:${id}`, installationId: `inst-${id}`, messages: [], taskMode: "private_task", installationRevision: 3, busy: null, task: null, stream: null, workspace: WORKSPACE, ...over };
}

export const CARD: WorkbenchCardCompact = {
  specialty: "合同审阅", tagline: "逐条核对条款", strengths: ["风险条款", "违约责任", "保密协议", "采购合同"],
  whenToCall: "需要审阅合同文本时", notFor: "不出具法律意见", record: "近30天被委派 6 次，完成 5（83%），失败 1，中位 2 分钟",
};

export function cardOf(over: Partial<WorkbenchCardCompact> = {}): WorkbenchCardCompact {
  return { ...CARD, ...over };
}

export function fullCardOf(over: Partial<WorkbenchCardFull> = {}): WorkbenchCardFull {
  return {
    agentId: "a", name: "甲", ownerDisplayName: "Alice", isOwner: true, profileFilled: true, specialty: CARD.specialty, tagline: CARD.tagline, intro: "负责合同条款的初审。",
    strengths: [...CARD.strengths], whenToCall: CARD.whenToCall, notFor: CARD.notFor, examples: ["审阅一份采购合同"], skills: ["文档解析"], knowledge: ["法务知识库"], tools: ["飞书"],
    maxTaskRuntimeSeconds: null, recordLine: CARD.record!, ...over,
  };
}

export function callOf(callId: string, over: Partial<WorkbenchActivityCall> = {}): WorkbenchActivityCall {
  return { callId, taskId: "task-1", targetName: "研发助手", targetOwnerName: null, state: "completed", brief: "核对第三条", result: "第三条没有问题", detached: false, startedAt: 1_700_000_000_000, settledAt: 1_700_000_005_000, canCancel: false, ...over };
}
