export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export function staleScope(): DOMException {
  return new DOMException("请求已失效，请重试。", "AbortError");
}

const messages = Object.freeze({
  unauthorized: "登录已失效，请重新登录。",
  account_changed: "帐号已在其他窗口切换，请重新登录。",
  operator_required: "此操作仅供平台操作者使用。",
  revision_conflict: "内容已变化，请核对最新版本。",
  conflict: "内容已变化，请核对最新版本。",
  not_found: "请求的资源已不存在。",
  USERNAME_TAKEN: "用户名已被使用，请换一个。",
  INVALID_INVITATION: "邀请码无效、已到期或已用尽，请联系管理员。",
  INVALID_CREDENTIALS: "用户名或密码不正确，请重新登录。",
  INVALID_INPUT: "请检查输入内容。",
});

export function responseError(status: number, payload: unknown): ApiError {
  const raw = payload !== null && typeof payload === "object" ? (payload as { code?: unknown }).code : undefined;
  // An allowlisted server code wins over the 401 default: the auth endpoints
  // report wrong passwords and bad invitations at status 401, and telling the
  // user their login expired when the password was wrong misdirects them.
  const allowlisted = typeof raw === "string" && Object.hasOwn(messages, raw) ? raw : undefined;
  const code = allowlisted ?? (status === 401 ? "unauthorized" : raw);
  if (typeof code === "string" && Object.hasOwn(messages, code)) {
    return new ApiError(status, code, messages[code as keyof typeof messages]);
  }
  return new ApiError(status, "request_failed", "操作未完成，请稍后重试。");
}
