import { t, type LocaleKey } from "@/lib/i18n";
import type { AuthMode, ErrorPayload } from "./types.ts";

export const WORKBENCH_API_BASE = "/api/workbench/v1";

export class WorkbenchApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = "WorkbenchApiError";
  }
}

/** Raised when a response arrives after the session it belongs to was cleared. */
export function staleSessionError(): DOMException {
  return new DOMException(t("wb.err.sessionChanged"), "AbortError");
}

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/** What the transport needs to know about the signed-in party; the store implements it. */
export interface ApiHost {
  mode(): AuthMode;
  token(): string;
  accountId(): string | null;
  /** Bumped whenever the session is cleared; a request started under an older value is dropped. */
  generation(): number;
  unauthorized(mode: AuthMode, message: string): void;
  accountChanged(message: string): void;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Whether this response may still affect the owning session. */
  isCurrent?: () => boolean;
  /** Account to bind the request to when the store no longer shows one (logout after clearing). */
  accountId?: string;
}

export interface ApiOptions {
  /** Prepended to every path; empty in the browser. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** The shape voxloomWorkbenchIme.start(api) takes: the parsed body, or the Response itself for `{stream: true}`. */
export type ImeApi = (path: string, options?: RequestOptions & { stream?: boolean }) => Promise<unknown>;

export interface WorkbenchApi {
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  stream(path: string, options?: RequestOptions): Promise<Response>;
  call: ImeApi;
}

const CODE_TEXT: Readonly<Record<string, LocaleKey>> = {
  USERNAME_TAKEN: "wb.err.usernameTaken",
  INVALID_CREDENTIALS: "wb.err.invalidCredentials",
  INVALID_INPUT: "wb.err.invalidInput",
  rate_limited: "wb.err.rateLimited",
  revision_conflict: "wb.err.conflict",
  invalid_transition: "wb.err.conflict",
  loop_unavailable: "wb.err.loopUnavailable",
  loop_disabled: "wb.err.loopDisabled",
  loop_exists: "wb.err.loopExists",
};

function failureMessage(payload: ErrorPayload): string {
  const key = payload.code === undefined ? undefined : CODE_TEXT[payload.code];
  return (key === undefined ? undefined : t(key)) || payload.message || t("wb.err.request");
}

export function createWorkbenchApi(host: ApiHost, options: ApiOptions = {}): WorkbenchApi {
  const base = options.baseUrl ?? "";
  async function send(path: string, init: RequestOptions, wantStream: boolean): Promise<Response | unknown> {
    const generation = host.generation();
    const guard = (): void => {
      if (generation !== host.generation() || init.isCurrent?.() === false) throw staleSessionError();
    };
    const operator = host.mode() === "operator";
    const headers: Record<string, string> = {};
    const expectedAccount = init.accountId || host.accountId();
    if (!operator && expectedAccount) headers["x-voxloom-account-id"] = expectedAccount;
    if (operator && host.token()) headers["Authorization"] = `Bearer ${host.token()}`;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    let response: Response;
    try {
      response = await doFetch(base + (path.startsWith("/api/") ? path : WORKBENCH_API_BASE + path), {
        method: init.method ?? "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
    } catch (error) {
      guard();
      throw error;
    }
    guard();
    if (response.status === 401) {
      const mode = host.mode();
      const message = mode === "operator" ? t("wb.err.tokenInvalid") : t("wb.err.sessionExpired");
      host.unauthorized(mode, message);
      throw new WorkbenchApiError(401, message);
    }
    if (wantStream && response.ok) return response;
    const payload = (await response.json().catch(() => ({}))) as ErrorPayload & Record<string, unknown>;
    guard();
    if (response.status === 409 && payload.code === "account_changed") {
      const message = t("wb.err.accountChanged");
      host.accountChanged(message);
      throw new WorkbenchApiError(409, message, payload.code);
    }
    if (!response.ok) throw new WorkbenchApiError(response.status, failureMessage(payload), payload.code);
    return payload;
  }

  return {
    request: async <T,>(path: string, init: RequestOptions = {}) => (await send(path, init, false)) as T,
    stream: async (path, init = {}) => {
      const result = await send(path, init, true);
      if (result instanceof Response) return result;
      throw new WorkbenchApiError(0, t("wb.err.request"));
    },
    call: (path, init = {}) => send(path, init, init.stream === true),
  };
}
