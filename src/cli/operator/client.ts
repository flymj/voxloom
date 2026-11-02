// HTTP client for `voxloom operator`: Bearer operator token + exact Origin, never following redirects.
import type { OperatorSession } from "./session.ts";

export class OperatorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface OperatorRequestOptions {
  body?: unknown;
  query?: Record<string, string>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const OPERATOR_TOKEN_INVALID_TEXT = "operator token 已失效或无效，请重新 voxloom operator login";
export const OPERATOR_FORBIDDEN_TEXT = "权限不足：该操作需要 platform operator 权限";
export const OPERATOR_CONFLICT_TEXT = "操作冲突：服务端状态已改变，请刷新后重试";

/** Turns a non-2xx response into an OperatorError with the Chinese mapping for the common cases. */
export async function toOperatorError(response: Response, origin: string): Promise<OperatorError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.json() as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* non-JSON error body */ }
  const code = typeof body.code === "string" ? body.code : `http_${response.status}`;
  const serverMessage = typeof body.message === "string" ? body.message : `HTTP ${response.status}`;
  if (response.status === 401) return new OperatorError("operator_token_invalid", `${OPERATOR_TOKEN_INVALID_TEXT}（${serverMessage}）`, 401, body);
  if (response.status === 403) {
    return new OperatorError("operator_forbidden", code === "origin_rejected"
      ? `服务拒绝了请求来源：--server 必须与服务的 canonical origin 完全一致（当前使用 ${origin}）`
      : `${OPERATOR_FORBIDDEN_TEXT}（${serverMessage}）`, 403, body);
  }
  if (response.status === 409) {
    return new OperatorError(code === "http_409" ? "operator_conflict" : code, `${OPERATOR_CONFLICT_TEXT}（${serverMessage}）`, 409, body);
  }
  if (code === "origin_rejected") {
    return new OperatorError(code, `服务拒绝了请求来源：--server 必须与服务的 canonical origin 完全一致（当前使用 ${origin}）`, response.status, body);
  }
  return new OperatorError(code, serverMessage, response.status, body);
}

export class OperatorClient {
  constructor(
    private readonly session: OperatorSession,
    private readonly fetcher: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get origin(): string { return this.session.origin; }

  async request<T = unknown>(method: string, path: string, options: OperatorRequestOptions = {}): Promise<T> {
    const query = options.query === undefined ? "" : `?${new URLSearchParams(options.query).toString()}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.session.token}`,
      origin: this.session.origin,
      accept: "application/json",
    };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetcher(this.session.origin + path + query, {
        method, headers, redirect: "error", cache: "no-store",
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      } as unknown as RequestInit);
    } catch (error) {
      if (error instanceof Error && /redirect/i.test(error.message)) throw new OperatorError("redirect_refused", "服务返回了重定向，已拒绝", 0);
      throw error;
    }
    if (response.status >= 300 && response.status < 400) throw new OperatorError("redirect_refused", "服务返回了重定向，已拒绝", response.status);
    if (!response.ok) throw await toOperatorError(response, this.session.origin);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }
}
