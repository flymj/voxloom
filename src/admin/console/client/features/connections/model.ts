import type { FormField, FormValues } from "../../ui/form-types.ts";
export type Provider = "dingtalk" | "feishu" | "workbench" | "pzone";
export interface Connection {
  connectionId: string; provider: Provider; displayName: string; clientId: string; robotCode: string;
  enabled: boolean; revision: number; secretGeneration: number; healthState: string; healthStale?: boolean;
  healthCheckedAt?: number; defaultAgentId: string | null; streamingCardTemplateId: string | null;
  codingCardTemplateId: string | null; streamingCardContentKey: string; reactionEmoji: string | null;
}
export interface Agent { agentId: string; displayName: string; kind: string; enabled: boolean }
export interface Conversation { provider?: string; connectionId: string; conversationId: string; displayName: string; conversationKind: string; lastSeenAt?: number }
export interface Installation { provider?: string; connectionId: string; conversationId: string; state: string }
export interface ConnectionMutationExpectation { connectionId?: string; provider: Provider; revision?: number; fields?: Record<string, unknown> }
export function parseConnectionMutation(value: unknown, expected: ConnectionMutationExpectation): Connection {
  const v = value as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const nullable = (value: unknown) => value === null || text(value);
  const integer = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
  if (!v || typeof v !== "object" || Array.isArray(v) || !["connectionId", "displayName", "clientId", "robotCode", "streamingCardContentKey"].every(key => text(v[key])) ||
    v.provider !== expected.provider || (expected.connectionId !== undefined && v.connectionId !== expected.connectionId) ||
    !integer(v.revision, 1) || (expected.revision !== undefined && Number(v.revision) <= expected.revision) || !integer(v.secretGeneration, 1) ||
    typeof v.enabled !== "boolean" || typeof v.healthStale !== "boolean" || !integer(v.healthCheckedAt, 0) || !["stopped", "connecting", "ready", "degraded"].includes(String(v.healthState)) ||
    !["defaultAgentId", "streamingCardTemplateId", "codingCardTemplateId", "reactionEmoji"].every(key => nullable(v[key])) ||
    Object.entries(expected.fields ?? {}).some(([key, wanted]) => v[key] !== wanted)) throw new Error("连接操作回执不完整或不匹配；请重新读取核对。");
  return value as Connection;
}
export const providers: Array<[Provider, string]> = [["dingtalk", "钉钉"], ["feishu", "飞书"], ["workbench", "本地工作台"], ["pzone", "PZone"]];
export function connectionFields(provider: Provider, editing: boolean): FormField[] {
  const fields: FormField[] = [{ key: "displayName", label: "连接名称", required: true }];
  if (provider !== "workbench" || editing) {
    fields.push({ key: "clientId", label: provider === "pzone" ? "PZone 网关地址" : provider === "feishu" ? "飞书 App ID" : provider === "workbench" ? "工作台连接标识" : "钉钉 Client ID / AppKey", kind: provider === "pzone" ? "url" : "text", required: true });
    if (provider === "dingtalk" || provider === "pzone") fields.push({ key: "robotCode", label: provider === "pzone" ? "Bot Handle" : "钉钉 Robot Code", required: true });
    fields.push({ key: "clientSecret", label: provider === "pzone" ? "Bot Token" : provider === "feishu" ? "飞书 App Secret" : provider === "workbench" ? "工作台访问令牌" : "钉钉 Client Secret", kind: "password", required: !editing, hint: editing ? "留空保持现有凭据；不会回显。" : "只写入，不回显。" });
  }
  if (editing && provider !== "pzone") fields.push(
    { key: "streamingCardTemplateId", label: "问答卡片模板 ID" }, { key: "codingCardTemplateId", label: "代码卡片模板 ID" },
    { key: "streamingCardContentKey", label: "卡片内容字段", required: true }, { key: "reactionEmoji", label: "收到消息时的表情" });
  return fields;
}
export function validateConnection(provider: Provider, values: FormValues): string | null {
  if (provider !== "pzone") return null;
  const address = String(values.clientId).trim();
  // URL normalization drops empty userinfo and trailing empty query/fragment.
  // Check the raw authority only: an @ within the path remains legitimate.
  if (/^https?:\/\/[^/?#]*@/i.test(address) || address.includes("?") || address.includes("#")) return "网关必须是无账号、查询参数和 token 的 HTTP(S) 地址。";
  try { const url = new URL(address); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "网关必须是无账号、查询参数和 token 的 HTTP(S) 地址。"; }
  catch { return "请填写完整的 PZone 网关地址。"; }
  return /^[a-z0-9_]{2,20}$/.test(String(values.robotCode).trim()) ? null : "Bot Handle 必须是 2–20 位小写字母、数字或下划线。";
}
export function connectionBody(provider: Provider, v: FormValues, current?: Connection): Record<string, unknown> {
  const text = (key: string) => String(v[key] ?? "").trim();
  const body: Record<string, unknown> = { displayName: text("displayName") };
  if (!current) body.provider = provider;
  if (provider !== "workbench" || current) body.clientId = text("clientId");
  if (provider === "dingtalk" || provider === "pzone") body.robotCode = text("robotCode");
  if (text("clientSecret")) body.clientSecret = text("clientSecret");
  if (current) {
    body.expectedRevision = current.revision;
    for (const key of ["streamingCardTemplateId", "codingCardTemplateId", "streamingCardContentKey", "reactionEmoji"] as const) body[key] = provider === "pzone" ? current[key] : text(key) || null;
  }
  return body;
}
