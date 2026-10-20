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

/**
 * PUT a server. A 409 confirmation_required (write switch, lowered tool levels) is turned into one confirm dialog and the
 * request is resent with the matching `acknowledged` entries. Cancelling rejects with code `cancelled`.
 */
export async function putServer(ctx: FeatureContext, serverId: string, body: Record<string, unknown>, acknowledged: string[] = []): Promise<unknown> {
  let ack = [...new Set(acknowledged)];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await ctx.request(serverPath(serverId), { method: "PUT", body: { ...body, ...(ack.length ? { acknowledged: ack } : {}) } });
    } catch (error) {
      const changes = changesOf(error)?.filter(item => !ack.includes(item));
      if (!changes || changes.length === 0) throw error;
      const tools = changes.filter(c => c.startsWith("tool_level:")).map(c => c.slice("tool_level:".length));
      const write = changes.includes("write");
      const message = [write ? WRITE_EXPLAIN_TEXT + "。" : "", tools.length ? LOWER_CONFIRM_TEXT + "：" + tools.join("、") + "。" : ""].filter(Boolean).join("\n");
      const yes = await ctx.dialogs.ask(write ? "允许写工具" : "降低工具级别", message || "请确认这次修改。", [["cancel", "取消"], ["yes", "确认并保存"]] as const, "cancel");
      if (yes !== "yes") throw new ApiError(0, "cancelled", "已取消，未保存。");
      ack = [...ack, ...changes];
    }
  }
  throw new ApiError(409, "confirmation_required", "这次修改需要你先确认");
}
