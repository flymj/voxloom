import type { FormValues } from "../../ui/form-types.ts";
export interface Robot {
  robotId: string; displayName: string; aliases: string[]; enabled: boolean; revision: number;
  securityMode: "sign" | "keyword"; credentialStatus: string; credentialGeneration: number;
  ratePerMinute: number; sendsLastMinute: number; blockedUntil: number; health: string; bindingCount: number; lastError?: string;
}
export interface Binding { bindingId: string; robotId: string; agentId: string; enabled: boolean; revision: number; confirmMode: "always" | "intent"; requesterHourlyQuota: number; dailyCap: number }
export interface Agent { agentId: string; displayName: string; kind: string; enabled: boolean }
export interface Impact { agentId: string; conversationCount: number; autoBindingChannels: string[]; message: string }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("操作回执不完整；请重新读取核对。"); return value as Record<string, unknown>; }
const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const safeInteger = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
export interface RobotMutationExpectation { robotId?: string; revision?: number; generation?: number; fields?: Record<string, unknown> }
export function parseRobotMutation(value: unknown, expected: RobotMutationExpectation): Robot {
  const v = object(value);
  if (!text(v.robotId) || !text(v.displayName) || v.provider !== "dingtalk_robot" || !Array.isArray(v.aliases) || v.aliases.some(alias => !text(alias)) ||
    !["sign", "keyword"].includes(String(v.securityMode)) || !["ok", "missing", "generation_mismatch", "invalid"].includes(String(v.credentialStatus)) || !safeInteger(v.credentialGeneration, 1) ||
    !safeInteger(v.ratePerMinute, 1, 19) || !safeInteger(v.sendsLastMinute, 0) || !safeInteger(v.blockedUntil, 0) || !["unknown", "ready", "suspended"].includes(String(v.health)) ||
    typeof v.lastError !== "string" || typeof v.enabled !== "boolean" || !safeInteger(v.bindingCount, 0) || !safeInteger(v.revision, 1) || !safeInteger(v.createdAt, 0) || !safeInteger(v.updatedAt, 0) ||
    (expected.robotId !== undefined && v.robotId !== expected.robotId) || (expected.revision !== undefined && Number(v.revision) <= expected.revision) ||
    (expected.generation !== undefined && Number(v.credentialGeneration) <= expected.generation) || Object.entries(expected.fields ?? {}).some(([key, wanted]) => JSON.stringify(v[key]) !== JSON.stringify(wanted))) throw new Error("机器人操作回执不完整或不匹配；请重新读取核对。");
  return value as Robot;
}
export interface BindingMutationExpectation { bindingId?: string; agentId: string; robotId: string; revision?: number; created?: boolean; removed?: boolean; fields?: Record<string, unknown> }
export function parseBindingMutation(value: unknown, expected: BindingMutationExpectation): Binding {
  const envelope = object(value), v = expected.created ? object(envelope.binding) : envelope;
  if (!text(v.bindingId) || v.agentId !== expected.agentId || v.robotId !== expected.robotId || (expected.bindingId !== undefined && v.bindingId !== expected.bindingId) ||
    !safeInteger(v.revision, 1) || (expected.revision !== undefined && (expected.removed ? v.revision !== expected.revision : Number(v.revision) <= expected.revision)) ||
    typeof v.enabled !== "boolean" || !["always", "intent"].includes(String(v.confirmMode)) || !safeInteger(v.requesterHourlyQuota, 1, 1000) || !safeInteger(v.dailyCap, 1, 10000) ||
    !safeInteger(v.createdAt, 0) || !safeInteger(v.updatedAt, 0) || Object.entries(expected.fields ?? {}).some(([key, wanted]) => v[key] !== wanted)) throw new Error("Agent 绑定回执不完整或不匹配；请重新读取核对。");
  if (expected.created) impactText(envelope.impact, expected.agentId);
  return v as unknown as Binding;
}
export function parseRobotRemoval(value: unknown, robotId: string): { robotId: string; removed: true } {
  const v = object(value); if (v.robotId !== robotId || v.removed !== true) throw new Error("移除回执不完整或不匹配；请重新读取核对。");
  return { robotId, removed: true };
}
export function integer(v: FormValues, key: string, max: number): number {
  const number = Number(v[key]); if (!Number.isInteger(number) || number < 1 || number > max) throw new Error("请检查数值范围。"); return number;
}
export function robotMetadata(v: FormValues): Record<string, unknown> {
  const displayName = String(v.displayName ?? "").trim(), aliases = String(v.aliases ?? "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
  if (!displayName || displayName.length > 100 || aliases.length > 10 || aliases.some(a => a.length > 100)) throw new Error("请检查名称和别名长度。");
  return { displayName, aliases, ratePerMinute: integer(v, "ratePerMinute", 19) };
}
export function credential(v: FormValues, mode: string): Record<string, unknown> {
  if (mode !== "sign" && mode !== "keyword") throw new Error("请选择安全模式。");
  const key = mode === "sign" ? "secret" : "keyword", accessToken = String(v.accessToken ?? "").trim(), secret = String(v[key] ?? "").trim();
  if (!accessToken || accessToken.length > 2000 || !secret || secret.length > (mode === "sign" ? 500 : 100)) throw new Error("必须输入新的完整凭据，不可留空沿用。");
  return { securityMode: mode, accessToken, [key]: secret };
}
export function policy(v: FormValues): Record<string, unknown> {
  if (v.confirmMode !== "always" && v.confirmMode !== "intent") throw new Error("请选择确认策略。");
  return { confirmMode: v.confirmMode, requesterHourlyQuota: integer(v, "requesterHourlyQuota", 1000), dailyCap: integer(v, "dailyCap", 10000) };
}
export function eligible(robot: Robot) { return robot.enabled && robot.credentialStatus === "ok" && robot.health !== "suspended" && !(robot.blockedUntil > Date.now()); }
export function impactText(value: unknown, agentId: string): string {
  const impact = value as Impact;
  if (!impact || impact.agentId !== agentId || !Number.isInteger(impact.conversationCount) || impact.conversationCount < 0 || !Array.isArray(impact.autoBindingChannels) || impact.autoBindingChannels.some(c => typeof c !== "string") || typeof impact.message !== "string") throw new Error("Invalid impact");
  return `当前 ${impact.conversationCount} 个会话；今后自动绑定渠道：${impact.autoBindingChannels.join("、") || "无"}。所有能使用此 Agent 的会话成员均受此策略影响，不限当前会话；Chat 不提供推送工具。${impact.message}`;
}
export function delivery(outcome: unknown): { uncertain: boolean; message: string } {
  if (outcome === "delivered") return { uncertain: false, message: "测试消息已送达；钉钉已确认。" };
  const known: Record<string, string> = { transient: "暂时失败", throttled: "钉钉限流，进入冷却", rate_limited: "达到每分钟限额", blocked: "机器人仍在冷却", robot_rejected: "机器人被拒绝，请检查或轮换凭据", message_rejected: "消息被拒绝，请检查安全关键词" };
  if (typeof outcome === "string" && Object.hasOwn(known, outcome)) return { uncertain: false, message: "测试消息未送达：" + known[outcome] + "。不会自动重试。" };
  return { uncertain: true, message: "结果未知，可能已经送达。请先到群里核对；不会自动重试，避免重复发送。" };
}
