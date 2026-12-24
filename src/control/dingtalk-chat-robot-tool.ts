/**
 * DingTalk conversation robots, set up from a conversation: a robot of the owner's internal DingTalk app answers when it is @-mentioned, with
 * one of the owner's own Agents. The service behind it is `src/channels/dingtalk-bots`; here are the arguments, what the owner approves, and
 * the outcomes. The two keys are never arguments: the owner types them into the approval form and they reach `add` once as `ownerFields`.
 */
import type { AgentDefinition } from "../domain.ts";
import { DingTalkBotError, type DingTalkBotService } from "../channels/dingtalk-bots/service.ts";
import { isAcpModelId } from "../personal/acp-models.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlContext, ControlProposal } from "./execute.ts";

export const ADD_DINGTALK_CHAT_ROBOT = "add_dingtalk_chat_robot";
export const LIST_DINGTALK_CHAT_ROBOTS = "list_dingtalk_chat_robots";
export const SET_DINGTALK_CHAT_ROBOT_AGENT = "set_dingtalk_chat_robot_agent";
export const REMOVE_DINGTALK_CHAT_ROBOT = "remove_dingtalk_chat_robot";

const NAME_MAX = 40;
const MAX_ROBOTS = 20;
/** Client ID and Client Secret (AppKey and AppSecret on older pages): printable, no spaces. */
const KEY = /^[\x21-\x7e]{8,128}$/u;

export interface ChatRobotContext { bots: DingTalkBotService; accountId: string; ownedAgents: () => readonly AgentDefinition[] }
export const CHAT_ROBOTS_UNAVAILABLE: ToolOutcome = toolError("unavailable", "This engine does not run DingTalk conversation robots for this account.");
export function chatRobotContext(context: ControlContext): ChatRobotContext | null {
  return context.dingtalkBots === undefined || context.ownedAgents === undefined ? null : { bots: context.dingtalkBots, accountId: context.principal.userId, ownedAgents: context.ownedAgents };
}
type Checked<T> = { ok: true; value: T } | { ok: false; error: ToolOutcome };

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const same = (a: string, b: string): boolean => a.normalize("NFKC").trim().toLowerCase() === b.normalize("NFKC").trim().toLowerCase();
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

function known(args: Record<string, unknown>, allowed: readonly string[], tool: string): { ok: false; error: ToolOutcome } | null {
  const key = Object.keys(args).find(item => !allowed.includes(item));
  return key === undefined ? null : bad(`${key.replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 40)} is not an argument of ${tool}.`);
}
function checkName(value: unknown, label: string): Checked<string> {
  const name = text(value);
  return name === "" || Array.from(name).length > NAME_MAX || /[\u0000-\u001f\u007f-\u009f]/u.test(name) ? bad(`${label} must be 1-${NAME_MAX} characters on one line.`) : { ok: true, value: name };
}
/** One of the owner's own local Agents, by id or by its exact name. An Agent on somebody else's server cannot answer for the owner. */
function checkAgent(value: unknown, context: ChatRobotContext): Checked<AgentDefinition> {
  const wanted = text(value);
  const agents = context.ownedAgents().filter(agent => agent.kind === "local" && agent.enabled !== false);
  const byId = agents.find(agent => agent.agentId === wanted);
  const byName = byId === undefined ? agents.filter(agent => same(agent.displayName, wanted)) : [byId];
  if (byName.length === 1) return isAcpModelId(byName[0]!.modelId)
    ? { ok: false, error: toolError("agent_model_unsupported", "That Agent runs on a local coding CLI, which brings its own file and command tools, so it is never run for other people. Pick an Agent with an ordinary model, or change its model first.") }
    : { ok: true, value: byName[0]! };
  if (byName.length > 1) return bad(`Several of the owner's Agents have that name; use an agentId: ${byName.map(agent => agent.agentId).join(", ")}.`);
  return { ok: false, error: toolError("agent_not_found", `agent must be one of the owner's own Agents: ${agents.slice(0, 30).map(agent => agent.displayName).join(", ") || "there is none yet"}.`) };
}
function namedRobot(value: unknown, context: ChatRobotContext): Checked<{ robotId: string; name: string; agentId: string }> {
  const name = checkName(value, "robot");
  if (!name.ok) return name;
  const robot = context.bots.find(context.accountId, name.value);
  if (robot !== null) return { ok: true, value: { robotId: robot.botId, name: robot.name, agentId: robot.agentId } };
  const names = context.bots.bots(context.accountId).map(item => item.name);
  return { ok: false, error: toolError("robot_not_found", names.length === 0 ? `No conversation robot is set up yet; add one with ${ADD_DINGTALK_CHAT_ROBOT}.` : `There is no conversation robot with that name. Set up: ${names.join(", ")}.`) };
}
const agentName = (context: ChatRobotContext, agentId: string): string => context.ownedAgents().find(agent => agent.agentId === agentId)?.displayName ?? "已经不在的 Agent";

function checkAdd(args: Record<string, unknown>, context: ChatRobotContext): Checked<{ name: string; agent: AgentDefinition }> {
  const unknown = known(args, ["name", "agent"], ADD_DINGTALK_CHAT_ROBOT);
  if (unknown !== null) return unknown;
  const name = checkName(args.name, "name");
  if (!name.ok) return name;
  const agent = checkAgent(args.agent, context);
  if (!agent.ok) return agent;
  if (context.bots.find(context.accountId, name.value) === null && context.bots.bots(context.accountId).length >= MAX_ROBOTS) return { ok: false, error: toolError("limit_reached", `At most ${MAX_ROBOTS} conversation robots; remove one first.`) };
  return { ok: true, value: { name: name.value, agent: agent.value } };
}

export function addDingTalkChatRobotProposal(args: Record<string, unknown>, context: ChatRobotContext): ToolOutcome | ControlProposal {
  const checked = checkAdd(args, context);
  if (!checked.ok) return checked.error;
  const { name, agent } = checked.value;
  const existing = context.bots.find(context.accountId, name);
  return {
    tool: ADD_DINGTALK_CHAT_ROBOT, args: { name, agent: agent.agentId },
    summary: existing === null ? `接入钉钉对话机器人「${name}」` : `更换钉钉对话机器人「${existing.name}」的两个 key`,
    items: [
      { key: "agent", label: "由谁回答", before: existing === null ? "—" : agentName(context, existing.agentId), after: `${agent.displayName}（用它自己的模型）` },
      { key: "people", label: "群里的人", before: "—", after: "任何人 @ 它都能聊天，费用算你的；碰不到你的文件、账号和个人记忆" },
    ],
  };
}

export async function executeAddDingTalkChatRobot(args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>, context: ChatRobotContext): Promise<ToolOutcome> {
  const checked = checkAdd(args, context);
  if (!checked.ok) return checked.error;
  const clientId = text(ownerFields.clientId), clientSecret = text(ownerFields.clientSecret);
  if (clientId === "" || clientSecret === "") return toolError("fields_required", "clientId and clientSecret are required.");
  if (!KEY.test(clientId)) return toolError("client_id_invalid", "Client ID 不对，没有保存。请到应用的「凭证与基础信息」里完整复制。");
  if (!KEY.test(clientSecret)) return toolError("client_secret_invalid", "Client Secret 不对，没有保存。请到应用的「凭证与基础信息」里完整复制。");
  const { name, agent } = checked.value;
  try {
    const { replaced, connection } = await context.bots.add(context.accountId, { name, agentId: agent.agentId, clientId, clientSecret });
    return ok({
      robot: name, agent: agent.displayName, replaced, connection: connection.state, ...(connection.detail === null ? {} : { connectionDetail: connection.detail }),
      next: "The owner adds the robot to any DingTalk group and @-mentions it. Every group is kept apart; the owner reads each group's record in Flybots under this Agent.",
    });
  } catch (error) {
    if (!(error instanceof DingTalkBotError)) throw error;
    if (error.code === "credentials_rejected") return toolError("credentials_rejected", "钉钉不认这两个 key，没有保存。请检查 Client ID 和 Client Secret 是不是同一个应用的，有没有复制完整。");
    if (error.code === "dingtalk_unreachable") return toolError("robot_unreachable", "连不上钉钉，没有保存。请检查运行 Flybots 引擎的那台机器能不能访问 api.dingtalk.com。");
    if (error.code === "robot_in_use") return toolError("robot_in_use", error.message === "" ? "这个应用的机器人已经在这台引擎上接入了，没有重复保存。" : `这个应用的机器人已经接入了，名字是「${error.message}」。要换 key 就用这个名字再接入一次。`);
    throw error;
  }
}

export function listDingTalkChatRobots(context: ChatRobotContext): ToolOutcome {
  return ok({ robots: context.bots.view(context.accountId).map(robot => ({
    name: robot.name, agent: robot.agent.name ?? null, agentMissing: robot.agent.name === null, connection: robot.connection.state, ...(robot.connection.detail === null ? {} : { connectionDetail: robot.connection.detail }),
    chats: robot.chats.filter(chat => chat.current).slice(0, 50).map(chat => ({ kind: chat.kind, title: chat.title, messages: chat.messageCount, ...(chat.problem === null ? {} : { lastProblem: chat.problem }) })),
  })) });
}

export function setDingTalkChatRobotAgentProposal(args: Record<string, unknown>, context: ChatRobotContext): ToolOutcome | ControlProposal {
  const unknown = known(args, ["robot", "agent"], SET_DINGTALK_CHAT_ROBOT_AGENT);
  if (unknown !== null) return unknown.error;
  const robot = namedRobot(args.robot, context);
  if (!robot.ok) return robot.error;
  const agent = checkAgent(args.agent, context);
  if (!agent.ok) return agent.error;
  return {
    tool: SET_DINGTALK_CHAT_ROBOT_AGENT, args: { robot: robot.value.name, agent: agent.value.agentId }, summary: `钉钉对话机器人「${robot.value.name}」换一个 Agent 回答`,
    items: [{ key: "agent", label: "由谁回答", before: agentName(context, robot.value.agentId), after: `${agent.value.displayName}（用它自己的模型，各个群重新开始对话）` }],
  };
}
export function executeSetDingTalkChatRobotAgent(args: Record<string, unknown>, context: ChatRobotContext): ToolOutcome {
  const robot = namedRobot(args.robot, context);
  if (!robot.ok) return robot.error;
  const agent = checkAgent(args.agent, context);
  if (!agent.ok) return agent.error;
  context.bots.setAgent(context.accountId, robot.value.robotId, agent.value.agentId);
  return ok({ robot: robot.value.name, agent: agent.value.displayName });
}

export function removeDingTalkChatRobotProposal(args: Record<string, unknown>, context: ChatRobotContext): ToolOutcome | ControlProposal {
  const unknown = known(args, ["robot"], REMOVE_DINGTALK_CHAT_ROBOT);
  if (unknown !== null) return unknown.error;
  const robot = namedRobot(args.robot, context);
  if (!robot.ok) return robot.error;
  return {
    tool: REMOVE_DINGTALK_CHAT_ROBOT, args: { robot: robot.value.name }, summary: `移除钉钉对话机器人「${robot.value.name}」`,
    items: [{ key: "robot", label: `对话机器人 ${robot.value.name}`, before: "已接入", after: "移除（不再回答，保存的 key 一起删掉；聊天记录还能看，钉钉里的应用要到钉钉里删）" }],
  };
}
export async function executeRemoveDingTalkChatRobot(args: Record<string, unknown>, context: ChatRobotContext): Promise<ToolOutcome> {
  const robot = namedRobot(args.robot, context);
  if (!robot.ok) return robot.error;
  await context.bots.remove(context.accountId, robot.value.robotId);
  return ok({ robot: robot.value.name, removed: true });
}
