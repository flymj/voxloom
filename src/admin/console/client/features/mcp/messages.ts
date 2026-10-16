import { describeError, type DescribedError } from "../../ui/index.ts";

/** MCP-specific user-facing texts (spec §4.4 failure table, §5.1 level sources). Chinese only, no server text. */
export const URL_FORMAT_TEXT = "地址须为 https（回环地址除外）";
export const REASON_TEXT: Record<string, string> = {
  unauthorized: "凭据被拒绝，请重新填写或重新授权",
  unreachable: "连不上服务，检查地址和网络",
  invalid_response: "对方不是 MCP 服务或协议不兼容",
  invalid: "对方不是 MCP 服务或协议不兼容",
  protocol_error: "对方不是 MCP 服务或协议不兼容",
  tool_error: "服务返回了错误，请稍后重试",
  not_authenticated: "尚未配置凭据，请先配置凭据",
  missing_credential: "尚未配置凭据，请先配置凭据",
  no_tools: "服务没有提供工具，仍可保存",
};
export const EMPTY_TOOLS_TEXT = "服务没有提供工具，仍可保存";
export const ID_TAKEN_TEXT = "标识已被使用";
export const OAUTH_DRAFT_TEXT = "OAuth 需先保存后授权";
export const LOWER_CONFIRM_TEXT = "我确认此工具不会修改数据或对外发送";
export const WRITE_EXPLAIN_TEXT = "写工具每次调用都要在钉钉确认；共享给群后由群内发起人确认";
export const SOURCE_TEXT: Record<string, string> = { annotation: "服务声明", undeclared: "未声明→写", override: "你的覆盖", legacy_confirm: "旧规则" };

const CODE_TEXT: Record<string, string> = {
  draft_oauth_unsupported: OAUTH_DRAFT_TEXT,
  status_probe_failed: "状态刷新失败，请稍后重试",
  invalid_request: "配置无效，请检查各字段后重试",
  not_found: "MCP 服务不存在，请刷新后重试",
  unknown_server: "MCP 服务不存在，请刷新后重试",
  source_invalid: "来源账号无效",
  not_authenticated: "尚未配置凭据，请先配置凭据",
  confirmation_required: "这次修改需要你先确认",
};
const STATUS_TEXT: Record<number, string> = {
  400: "配置无效，请检查各字段后重试", 404: "MCP 服务不存在，请刷新后重试",
  409: "服务暂时无法读取，请先配置凭据或重新授权", 422: "服务拒绝了这次操作，请检查后重试", 502: REASON_TEXT["unreachable"]!,
};
const GENERIC = "操作失败，请重试";

/** describeError plus MCP-specific codes and status fallbacks; never returns English or `request_failed`. */
export function describeMcpError(error: unknown): DescribedError {
  const row = (error !== null && typeof error === "object" ? error : {}) as { code?: unknown; status?: unknown };
  const code = typeof row.code === "string" ? row.code : null;
  const status = typeof row.status === "number" ? row.status : 0;
  if (code && Object.hasOwn(CODE_TEXT, code)) return { message: CODE_TEXT[code]!, code, detail: code };
  const base = describeError(error);
  if (base.message === GENERIC && Object.hasOwn(STATUS_TEXT, status)) return { message: STATUS_TEXT[status]!, code, detail: base.detail };
  return base;
}
