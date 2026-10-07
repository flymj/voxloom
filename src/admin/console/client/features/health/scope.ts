import type { FeatureContext } from "../types.ts";
import { ApiError } from "../../core/errors.ts";

export const READ_ONLY_NOTICE = "平台视图只读，请使用该账号操作";
/** The account chosen for the evidence views; kept for the session so a link from the exceptions list and a remount agree. */
export const platformScope: { accountId: string | null } = { accountId: null };

/**
 * A FeatureContext whose reads go to one account's read-only window (`/platform/accounts/<id>/...`). Anything that is not a
 * plain GET is refused here with the shell notice; the server refuses it again (405), so hiding controls is only courtesy.
 */
export function scopedContext(ctx: FeatureContext, accountId: string): FeatureContext {
  const prefix = "/platform/accounts/" + encodeURIComponent(accountId);
  return {
    ...ctx,
    request: async (path, options) => {
      const method = options?.method ?? "GET";
      if (method !== "GET") { ctx.notify(READ_ONLY_NOTICE); throw new ApiError(405, "read_only", READ_ONLY_NOTICE); }
      return await ctx.request(prefix + path, options);
    },
  };
}

const WRITE_LABEL = /创建|新建|新增|保存|删除|移除|暂停|恢复|立即运行|发送|确认|提交|取消|重试|启用|停用|发布|生成|预览|编辑|修改|撤销|开始/u;
/** Hides the controls that would write; they would be refused anyway, but a dead button is worse than none. */
export function hideWriteControls(node: HTMLElement): void {
  for (const control of node.querySelectorAll<HTMLButtonElement>("button")) {
    const label = control.textContent ?? "";
    if (WRITE_LABEL.test(label) && !/^重新读取|^刷新|^查看/u.test(label)) control.hidden = true;
  }
}
