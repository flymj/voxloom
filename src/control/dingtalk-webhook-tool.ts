/**
 * DingTalk push robots (a group's custom robot: Webhook address plus signing secret), set up and used from a conversation. A push robot
 * is only a way out: one Webhook posts to the one group it was created in, and nothing comes back. An account keeps several, each under a
 * name the Agent picks by.
 *
 * The Webhook address and the secret are never arguments: the owner types them into the approval form (Flybots' secure-input window, or the
 * Console) and they reach `add` once as `ownerFields`. A test message has to arrive before anything is stored, so a robot in the list is one
 * that works. They are kept only in the account's 0600 credential store and never appear in an outcome.
 */
import { randomUUID } from "node:crypto";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";
import {
  renderRobotPayload, RobotContentError, sendRobotMessage, validateRobotLink,
  type RobotCredential, type RobotLink, type RobotPayload, type RobotSendOutcome,
} from "../notify/dingtalk-robot.ts";
import { parseRobotCredential, parseRobotAccessToken, robotCredentialDocument } from "../notify/robot-credentials.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";

export const ADD_DINGTALK_WEBHOOK_ROBOT = "add_dingtalk_webhook_robot";
export const LIST_DINGTALK_WEBHOOK_ROBOTS = "list_dingtalk_webhook_robots";
export const SEND_DINGTALK_WEBHOOK_MESSAGE = "send_dingtalk_webhook_message";
export const REMOVE_DINGTALK_WEBHOOK_ROBOT = "remove_dingtalk_webhook_robot";

const MAX_ROBOTS = 50;
const NAME_MAX = 40;
const KEYWORD_MAX = 64;
const FOOTER = "由 AI 助手发送";
/** What an owner types when the robot has no signing secret (every declared field has to be filled in). */
const NO_SECRET = /^(?:无|没有|none|no|-)$/iu;

export interface DingTalkWebhookRobot { id: string; name: string; security: "sign" | "keyword" | "other"; keyword: string | null; credential: RobotCredential }

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const chars = (value: string): number => Array.from(value).length;
const plain = (value: string): boolean => !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const nameKey = (value: string): string => value.normalize("NFKC").trim().toLowerCase();
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });
type Checked<T> = { ok: true; value: T } | { ok: false; error: ToolOutcome };

function unknownArgument(args: Record<string, unknown>, allowed: readonly string[], tool: string): { ok: false; error: ToolOutcome } | null {
  const key = Object.keys(args).find(item => !allowed.includes(item));
  return key === undefined ? null : bad(`${key.replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 40)} is not an argument of ${tool}.`);
}

function checkName(value: unknown, label: string): Checked<string> {
  const name = text(value);
  return name === "" || chars(name) > NAME_MAX || !plain(name) ? bad(`${label} must be 1-${NAME_MAX} characters on one line.`) : { ok: true, value: name };
}

/** The robots of one account. A stored document that no longer reads is left out rather than failing the list. */
export function dingtalkWebhookRobots(paths: VoxLoomPaths): DingTalkWebhookRobot[] {
  const robots: DingTalkWebhookRobot[] = [];
  for (const [id, stored] of CredentialStore.open(paths.credentialsFile).listDingTalkWebhooks()) {
    try {
      const { name, ...document } = JSON.parse(stored) as Record<string, unknown>;
      if (typeof name !== "string") continue;
      const credential = parseRobotCredential(JSON.stringify(document));
      robots.push({
        id, name, credential, keyword: credential.keyword ?? null,
        security: credential.secret !== undefined ? "sign" : credential.keyword !== undefined ? "keyword" : "other",
      });
    } catch { /* not a robot document */ }
  }
  return robots.sort((a, b) => a.name.localeCompare(b.name));
}

const findRobot = (robots: readonly DingTalkWebhookRobot[], name: string): DingTalkWebhookRobot | null => robots.find(robot => nameKey(robot.name) === nameKey(name)) ?? null;

function namedRobot(paths: VoxLoomPaths | undefined, value: unknown): Checked<DingTalkWebhookRobot> {
  if (paths === undefined) return { ok: false, error: toolError("auth_required", "DingTalk push robots need a personal account.") };
  const name = checkName(value, "robot");
  if (!name.ok) return name;
  const robots = dingtalkWebhookRobots(paths);
  const robot = findRobot(robots, name.value);
  if (robot !== null) return { ok: true, value: robot };
  return { ok: false, error: toolError("robot_not_found", robots.length === 0
    ? `No push robot is set up yet; add one with ${ADD_DINGTALK_WEBHOOK_ROBOT}.`
    : `There is no push robot with that name. Set up: ${robots.map(item => item.name).join(", ")}.`) };
}

// ── Adding ──────────────────────────────────────────────────────────────────

interface AddArgs { name: string; keyword?: string }

function checkAddArgs(args: Record<string, unknown>): Checked<AddArgs> {
  const unknown = unknownArgument(args, ["name", "keyword"], ADD_DINGTALK_WEBHOOK_ROBOT);
  if (unknown !== null) return unknown;
  const name = checkName(args.name, "name");
  if (!name.ok) return name;
  if (args.keyword === undefined) return { ok: true, value: { name: name.value } };
  const keyword = text(args.keyword);
  if (keyword === "" || chars(keyword) > KEYWORD_MAX || !plain(keyword)) return bad(`keyword must be 1-${KEYWORD_MAX} characters on one line.`);
  return { ok: true, value: { name: name.value, keyword } };
}

/** What the owner approves before typing the two values: written by the host, and it says a test message will be posted. */
export function addDingTalkWebhookProposal(args: Record<string, unknown>, paths: VoxLoomPaths | undefined): ToolOutcome | ControlProposal {
  const checked = checkAddArgs(args);
  if (!checked.ok) return checked.error;
  if (paths === undefined) return toolError("auth_required", "DingTalk push robots need a personal account.");
  const { name, keyword } = checked.value;
  const robots = dingtalkWebhookRobots(paths);
  const existing = findRobot(robots, name);
  if (existing === null && robots.length >= MAX_ROBOTS) return toolError("limit_reached", `At most ${MAX_ROBOTS} push robots; remove one first.`);
  return {
    tool: ADD_DINGTALK_WEBHOOK_ROBOT, args: { ...checked.value },
    summary: existing === null ? `接入钉钉推送机器人「${name}」` : `更换钉钉推送机器人「${existing.name}」的 Webhook`,
    items: [
      { key: "robot", label: "推送机器人", before: existing === null ? "无" : `${existing.name}（已接入）`, after: existing === null ? name : `${name}（换成新填的 Webhook）` },
      ...(keyword === undefined ? [] : [{ key: "keyword", label: "自定义关键词", before: "—", after: keyword }]),
      { key: "test", label: "测试消息", before: "—", after: "确认后会往这个群发一条测试消息，发送成功才会保存" },
    ],
  };
}

/** The reason a robot refused a message, as a code the Agent can act on and a sentence the owner reads. */
function refusal(outcome: Exclude<RobotSendOutcome, { kind: "delivered" }>, adding: boolean): ToolOutcome {
  const tail = adding ? "没有保存。" : "消息没有发出。";
  if (outcome.kind === "outcome_unknown") {
    return toolError("robot_outcome_unknown", adding
      ? "钉钉没有返回明确结果，没有保存。请看一下群里有没有收到测试消息，然后重新添加。"
      : "钉钉没有返回明确结果，消息可能已经发出。请先到群里看一下，不要直接重发。");
  }
  if (outcome.kind === "transient") return toolError("robot_unreachable", `连不上钉钉，${tail}请检查运行 Flybots 引擎的那台机器能不能访问 oapi.dingtalk.com。`);
  if (outcome.kind === "throttled") return toolError("robot_throttled", `这个机器人发得太频繁，被钉钉暂时限流，${tail}请过十分钟再试。`);
  if (outcome.kind === "robot_rejected") {
    if (/sign|timestamp/iu.test(outcome.message)) return toolError("robot_sign_mismatch", `加签密钥不对，${tail}请到机器人的安全设置里复制以 SEC 开头的那一串。`);
    if (/keyword/iu.test(outcome.message)) return toolError("robot_keyword_missing", `机器人设置了自定义关键词，${tail}请告诉 Agent 关键词是什么，再重新添加。`);
    if (/\bip\b|whitelist/iu.test(outcome.message)) return toolError("robot_ip_not_allowed", `机器人限制了 IP 地址，${tail}请把运行引擎的机器的出口 IP 加进去，或改用加签。`);
    return toolError("robot_token_invalid", `Webhook 地址无效或机器人已停用，${tail}请到群里重新复制 Webhook 地址。`);
  }
  return toolError("robot_message_rejected", `钉钉拒绝了这条消息（错误码 ${outcome.errcode}），${tail}`);
}

export async function executeAddDingTalkWebhookRobot(
  args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>, paths: VoxLoomPaths, transport?: DingTalkFetch,
): Promise<ToolOutcome> {
  const checked = checkAddArgs(args);
  if (!checked.ok) return checked.error;
  const { name, keyword } = checked.value;
  const webhook = text(ownerFields.webhook);
  const typedSecret = text(ownerFields.secret);
  if (webhook === "" || typedSecret === "") return toolError("fields_required", "webhook and secret are required.");
  let accessToken: string;
  try { accessToken = parseRobotAccessToken(webhook); } catch {
    return toolError("webhook_invalid", "Webhook 地址不对，没有保存。它应该以 https://oapi.dingtalk.com/robot/send?access_token= 开头，请从机器人的设置里完整复制。");
  }
  const secret = NO_SECRET.test(typedSecret) ? undefined : typedSecret;
  let credential: RobotCredential = { accessToken, ...(keyword === undefined ? {} : { keyword }) };
  if (secret !== undefined) {
    try { credential = parseRobotCredential(robotCredentialDocument({ mode: "sign", accessToken, secret, ...(keyword === undefined ? {} : { keyword }) })); } catch {
      return toolError("secret_invalid", "加签密钥不对，没有保存。它应该以 SEC 开头；如果机器人没有开启加签，请填“无”。");
    }
  }
  const robots = dingtalkWebhookRobots(paths);
  const existing = findRobot(robots, name);
  if (existing === null && robots.length >= MAX_ROBOTS) return toolError("limit_reached", `At most ${MAX_ROBOTS} push robots; remove one first.`);
  const payload = renderRobotPayload({ title: "推送机器人已接入", text: "这是一条测试消息，收到就说明推送机器人已经接好了。", links: [], footer: FOOTER, ...(keyword === undefined ? {} : { keyword }) });
  const outcome = await sendRobotMessage({ credential, payload, ...(transport === undefined ? {} : { transport }) });
  if (outcome.kind !== "delivered") return refusal(outcome, true);
  const id = existing?.id ?? randomUUID();
  CredentialStore.open(paths.credentialsFile).putDingTalkWebhook(id, JSON.stringify({ schemaVersion: 1, name, ...credential }));
  return ok({ robot: name, replaced: existing !== null, testMessage: "delivered", next: `Send with ${SEND_DINGTALK_WEBHOOK_MESSAGE}; each message is shown to the owner first.` });
}

// ── Listing, sending, removing ──────────────────────────────────────────────

export function listDingTalkWebhookRobots(paths: VoxLoomPaths | undefined): ToolOutcome {
  if (paths === undefined) return toolError("auth_required", "DingTalk push robots need a personal account.");
  return ok({ robots: dingtalkWebhookRobots(paths).map(({ name, security, keyword }) => ({ name, security, ...(keyword === null ? {} : { keyword }) })) });
}

interface PreparedMessage { robot: DingTalkWebhookRobot; title: string; body: string; links: RobotLink[]; payload: RobotPayload }

function prepareMessage(args: Record<string, unknown>, paths: VoxLoomPaths | undefined): Checked<PreparedMessage> {
  const unknown = unknownArgument(args, ["robot", "title", "text", "links"], SEND_DINGTALK_WEBHOOK_MESSAGE);
  if (unknown !== null) return unknown;
  const robot = namedRobot(paths, args.robot);
  if (!robot.ok) return robot;
  if (args.links !== undefined && !Array.isArray(args.links)) return bad("links must be a list of {title, url}.");
  try {
    const title = text(args.title);
    const body = text(args.text);
    const links = ((args.links ?? []) as unknown[]).map(link => validateRobotLink(typeof link === "object" && link !== null ? link : {}));
    const payload = renderRobotPayload({ title, text: body, links, footer: FOOTER, ...(robot.value.keyword === null ? {} : { keyword: robot.value.keyword }) });
    return { ok: true, value: { robot: robot.value, title, body, links, payload } };
  } catch (error) {
    if (error instanceof RobotContentError) return { ok: false, error: toolError(error.code, error.message) };
    throw error;
  }
}

/** The message as the group will see it: the owner reads the whole of it before it goes out. */
export function sendDingTalkWebhookProposal(args: Record<string, unknown>, paths: VoxLoomPaths | undefined): ToolOutcome | ControlProposal {
  const prepared = prepareMessage(args, paths);
  if (!prepared.ok) return prepared.error;
  const { robot, title, body, links } = prepared.value;
  return {
    tool: SEND_DINGTALK_WEBHOOK_MESSAGE, args: { ...args }, summary: `用推送机器人「${robot.name}」往钉钉群发一条消息`,
    items: [
      { key: "robot", label: "推送机器人", before: "—", after: robot.name },
      { key: "title", label: "标题", before: "—", after: title },
      { key: "text", label: "正文", before: "—", after: body },
      ...links.map((link, index) => ({ key: `link_${index}`, label: "链接按钮", before: "—", after: `${link.title}：${link.url}` })),
    ],
  };
}

export async function executeSendDingTalkWebhookMessage(args: Record<string, unknown>, paths: VoxLoomPaths | undefined, transport?: DingTalkFetch): Promise<ToolOutcome> {
  const prepared = prepareMessage(args, paths);
  if (!prepared.ok) return prepared.error;
  const { robot, payload } = prepared.value;
  const outcome = await sendRobotMessage({ credential: robot.credential, payload, ...(transport === undefined ? {} : { transport }) });
  return outcome.kind === "delivered" ? ok({ robot: robot.name, delivered: true }) : refusal(outcome, false);
}

export function removeDingTalkWebhookProposal(args: Record<string, unknown>, paths: VoxLoomPaths | undefined): ToolOutcome | ControlProposal {
  const unknown = unknownArgument(args, ["robot"], REMOVE_DINGTALK_WEBHOOK_ROBOT);
  if (unknown !== null) return unknown.error;
  const robot = namedRobot(paths, args.robot);
  if (!robot.ok) return robot.error;
  return {
    tool: REMOVE_DINGTALK_WEBHOOK_ROBOT, args: { robot: robot.value.name }, summary: `移除钉钉推送机器人「${robot.value.name}」`,
    items: [{ key: "robot", label: `推送机器人 ${robot.value.name}`, before: "已接入", after: "移除（保存的 Webhook 和密钥一起删掉；群里的机器人要到钉钉里删）" }],
  };
}

export function executeRemoveDingTalkWebhookRobot(args: Record<string, unknown>, paths: VoxLoomPaths | undefined): ToolOutcome {
  const robot = namedRobot(paths, args.robot);
  if (!robot.ok) return robot.error;
  CredentialStore.open(paths!.credentialsFile).deleteDingTalkWebhook(robot.value.id);
  return ok({ robot: robot.value.name, removed: true });
}
