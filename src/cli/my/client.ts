// HTTP client for `voxloom my`: cookie session + account marker + exact Origin, never following redirects.
import type { CliSession } from "./session.ts";

export class MyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface MyRequestOptions {
  body?: unknown;
  query?: Record<string, string>;
  /** Multipart body (the skill library upload); the runtime sets the boundary content type. */
  form?: FormData;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const SESSION_EXPIRED_TEXT = "会话已过期或无效，请重新 voxloom my login";

/** Turns a non-2xx response into a MyError with the Chinese mapping for the common cases. */
export async function toMyError(response: Response, origin: string): Promise<MyError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.json() as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* non-JSON error body */ }
  const code = typeof body.code === "string" ? body.code : `http_${response.status}`;
  const serverMessage = typeof body.message === "string" ? body.message : `HTTP ${response.status}`;
  if (response.status === 401 && code !== "invalid_credentials" && code !== "rate_limited") {
    return new MyError("unauthorized", SESSION_EXPIRED_TEXT, 401, body);
  }
  if (code === "origin_rejected") {
    return new MyError(code, `服务拒绝了请求来源：--server 必须与服务的 canonical origin 完全一致（默认 http://127.0.0.1:47821，localhost 会被拒绝）。当前使用 ${origin}`, response.status, body);
  }
  return new MyError(code, serverMessage, response.status, body);
}

export class MyClient {
  constructor(
    private readonly session: CliSession,
    private readonly fetcher: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get origin(): string { return this.session.origin; }
  get accountId(): string { return this.session.accountId; }

  async request<T = unknown>(method: string, path: string, options: MyRequestOptions = {}): Promise<T> {
    const response = await this.#send(method, path, options);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  /** Raw artifact download; same auth/origin/redirect rules as {@link request}, but bytes never pass through JSON. */
  async download(path: string): Promise<{ bytes: Uint8Array; headers: Headers }> {
    const response = await this.#send("GET", path);
    return { bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
  }

  async #send(method: string, path: string, options: MyRequestOptions = {}): Promise<Response> {
    const query = options.query === undefined ? "" : `?${new URLSearchParams(options.query).toString()}`;
    const headers: Record<string, string> = {
      cookie: `voxloom_session=${this.session.secret}`,
      "x-voxloom-account-id": this.session.accountId,
      origin: this.session.origin,
    };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetcher(this.session.origin + path + query, {
        method, headers, redirect: "error", cache: "no-store",
        ...(options.form !== undefined ? { body: options.form } : options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      } as unknown as RequestInit);
    } catch (error) {
      if (error instanceof Error && /redirect/i.test(error.message)) throw new MyError("redirect_refused", "服务返回了重定向，已拒绝", 0);
      throw error;
    }
    if (response.status >= 300 && response.status < 400) throw new MyError("redirect_refused", "服务返回了重定向，已拒绝", response.status);
    if (!response.ok) throw await toMyError(response, this.session.origin);
    return response;
  }
}
