/**
 * Why a run on a local ACP CLI (`acp:<preset>`) failed: one stable reason code, and one content-free line for the failure card.
 * The CLI's own words stay in the owner's trace. Only the code, an HTTP status and a bare identifier leave this module, because a
 * failure line also reaches channels and groups.
 */
export class AcpRpcError extends Error {
  constructor(message: string, readonly rpcCode?: number) { super(message); }
}

export interface AcpFailure {
  readonly code: string;
  readonly httpStatus?: number;
  readonly identifier?: string;
  /** The same request can succeed a moment later without anybody changing anything. Says nothing about whether repeating it is safe. */
  readonly transient: boolean;
}

const LIFECYCLE_CODE = /^(acp_(?:spawn_failed|process_exited|rpc_timeout|stdin_error|session_missing_id))\b/u;
const NO_MODEL = /\bno usable model\b|\bno model (?:is )?configured\b/iu;
const LOGIN = /\bnot (?:logged|signed) in\b|\b(?:login|sign-?in|authentication) (?:is )?required\b|\bplease (?:log|sign) in\b/iu;
const BUSY = /\bstarting or draining\b|\bis draining\b/iu;
const HTTP_STATUS = /\b(?:HTTP|status(?:[ _]code)?)[ =:]{0,2}([1-5]\d{2})\b/iu;
const NETWORK = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+)\b|\bfetch failed\b|\bsocket hang up\b|\boverloaded\b/iu;

/** `stderr` explains a CLI that died before it could answer; it is never read for anything looser than a known setup problem. */
export function classifyAcpFailure(error: unknown, stderr = ""): AcpFailure {
  const message = error instanceof Error ? error.message : String(error);
  const rpcCode = error instanceof AcpRpcError ? error.rpcCode : undefined;
  const lifecycle = LIFECYCLE_CODE.exec(message)?.[1];
  const setup = lifecycle === undefined ? message : `${message}\n${stderr}`;
  if (NO_MODEL.test(setup)) return { code: "acp_model_not_configured", transient: false };
  if (LOGIN.test(setup) || (rpcCode === -32000 && /\bauth/iu.test(message))) return { code: "acp_login_required", transient: false };
  if (BUSY.test(setup)) return { code: "acp_agent_busy", transient: true };
  if (lifecycle !== undefined) return { code: lifecycle, transient: lifecycle === "acp_process_exited" || lifecycle === "acp_stdin_error" };
  if (/\bRun is waiting for\b|\bapproval request was not answered\b/iu.test(message)) return { code: "acp_waiting_for_person", transient: false };
  // An Aerie that still reports a Run that stopped short as an error.
  if (/\bended with status (?:partial|blocked)\b/iu.test(message)) return { code: "acp_run_incomplete", transient: false };
  const parsed = HTTP_STATUS.exec(message)?.[1];
  const httpStatus = parsed === undefined ? undefined : Number(parsed);
  const status = httpStatus === undefined ? {} : { httpStatus };
  if (httpStatus === 401 || httpStatus === 403) return { code: "acp_model_auth", ...status, transient: false };
  if (httpStatus === 429 || /\brate[ -]?limit(?:ed)?\b/iu.test(message)) return { code: "acp_model_rate_limited", ...status, transient: true };
  if ((httpStatus !== undefined && httpStatus >= 500) || NETWORK.test(message)) return { code: "acp_model_unreachable", ...status, transient: true };
  if (httpStatus !== undefined && httpStatus >= 400) return { code: "acp_model_rejected", ...status, transient: false };
  const identifier = /^(?:Internal error: )?([a-z][a-z0-9]*(?:_[a-z0-9]+){1,7})$/u.exec(message.trim())?.[1];
  return { code: "acp_failed", ...(identifier === undefined || identifier.length > 64 ? {} : { identifier }), transient: false };
}

const SENTENCES: Readonly<Record<string, string>> = {
  acp_model_not_configured: "没有可用的模型，需要在运行它的电脑上配置",
  acp_login_required: "没有登录，需要在运行它的电脑上登录",
  acp_agent_busy: "正在启动或收尾，暂时不能接受新任务",
  acp_spawn_failed: "无法启动",
  acp_process_exited: "进程意外退出",
  acp_stdin_error: "进程意外退出",
  acp_rpc_timeout: "没有在时限内响应",
  acp_session_missing_id: "没有返回会话，可能与当前版本不兼容",
  acp_waiting_for_person: "停在了一个这里无法处理的确认上",
  acp_run_incomplete: "只完成了部分工作就停止了",
  acp_model_auth: "使用的模型服务拒绝了认证",
  acp_model_rate_limited: "使用的模型服务触发了限流",
  acp_model_unreachable: "使用的模型服务暂时不可用",
  acp_model_rejected: "使用的模型服务拒绝了请求",
  acp_failed: "报告了错误，原文见执行轨迹",
};

/** The line for the persisted detail of a `run.failed` step; null when the step is not an ACP failure. */
export function acpFailureLine(detail: unknown): string | null {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return null;
  const { code, agent, http_status: status, identifier, retried } = detail as Record<string, unknown>;
  if (typeof code !== "string" || !Object.hasOwn(SENTENCES, code)) return null;
  const facts = [
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? [`HTTP ${status}`] : []),
    ...(typeof identifier === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(identifier) ? [identifier] : []),
    ...(retried === true ? ["已自动重试 1 次"] : []),
  ];
  const name = typeof agent === "string" && /^[A-Za-z][A-Za-z ]{0,31}$/u.test(agent) ? `${agent} ` : "";
  return `${name}${SENTENCES[code]}${facts.length === 0 ? "" : `（${facts.join("；")}）`}`;
}
