import type { FeatureContext } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { LOWER_CONFIRM_TEXT, WRITE_EXPLAIN_TEXT } from "./messages.ts";

export const serverPath = (id: string): string => "/mcp/servers/" + encodeURIComponent(id);
export const isCancelled = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "cancelled";

function changesOf(error: unknown): string[] | null {
  const e = error as { status?: unknown; code?: unknown; extra?: { changes?: unknown } } | null;
  if (!e || e.status !== 409 || e.code !== "confirmation_required") return null;
  return Array.isArray(e.extra?.changes) ? e.extra!.changes.filter((x): x is string => typeof x === "string") : [];
}

const PRIVATE_ENDPOINT_TEXT = "该地址位于内网或本机，可能访问内网服务。仅在你信任该地址时继续。";

/** Turn one 409 confirmation into a human decision, then return the keys to resend. */
async function askChanges(ctx: FeatureContext, changes: readonly string[], message: string): Promise<void> {
  const tools = changes.filter(c => c.startsWith("tool_level:")).map(c => c.slice("tool_level:".length));
  const write = changes.includes("write");
  const privateEndpoint = changes.includes("private");
  const text = [
    privateEndpoint ? PRIVATE_ENDPOINT_TEXT : "",
    write ? WRITE_EXPLAIN_TEXT + "。" : "",
    tools.length ? LOWER_CONFIRM_TEXT + "：" + tools.join("、") + "。" : "",
  ].filter(Boolean).join("\n");
  const title = privateEndpoint ? "允许私有端点" : write ? "允许写工具" : "降低工具级别";
  const yes = await ctx.dialogs.ask(title, text || message || "请确认这次修改。", [["cancel", "取消"], ["yes", "确认并保存"]] as const, "cancel");
  if (yes !== "yes") throw new ApiError(0, "cancelled", "已取消，未保存。");
}

/**
 * PUT a server. A 409 confirmation_required (private endpoint, write switch, lowered tool levels) is turned into one
 * confirm dialog and the request is resent with the matching `acknowledged` entries.
 */
export async function putServer(ctx: FeatureContext, serverId: string, body: Record<string, unknown>, acknowledged: string[] = []): Promise<unknown> {
  let ack = [...new Set(acknowledged)];
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await ctx.request(serverPath(serverId), { method: "PUT", body: { ...body, ...(ack.length ? { acknowledged: ack } : {}) } });
    } catch (error) {
      const changes = changesOf(error)?.filter(item => !ack.includes(item));
      if (!changes || changes.length === 0) throw error;
      await askChanges(ctx, changes, "请确认这次修改。");
      ack = [...ack, ...changes];
    }
  }
  throw new ApiError(409, "confirmation_required", "这次修改需要你先确认");
}

/** The draft probe follows the same private-endpoint decision; it never stores the draft. */
export async function draftServer(ctx: FeatureContext, body: Record<string, unknown>): Promise<unknown> {
  let ack: string[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await ctx.request("/mcp/test-draft", { method: "POST", body: { ...body, ...(ack.length ? { acknowledged: ack } : {}) } });
    } catch (error) {
      const changes = changesOf(error)?.filter(item => !ack.includes(item));
      if (!changes || changes.length === 0) throw error;
      await askChanges(ctx, changes, "请确认这次连接。");
      ack = [...ack, ...changes];
    }
  }
  throw new ApiError(409, "confirmation_required", "这次连接需要你先确认");
}
