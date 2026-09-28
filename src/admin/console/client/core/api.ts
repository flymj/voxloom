import { ApiError, responseError, staleScope } from "./errors.ts";
import type { ScopeSnapshot } from "./scope.ts";

export type ConsolePrincipal =
  | { kind: "anonymous" }
  | { kind: "account"; readonly userId: string }
  | { kind: "operator"; readonly token: string };

export interface ApiContext extends ScopeSnapshot {
  readonly principal: ConsolePrincipal;
}

export interface ApiOptions {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: unknown;
  readonly accountId?: string;
  readonly preserveSession?: boolean;
  readonly signal?: AbortSignal;
}

export interface ApiDependencies {
  readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
  readonly capture: () => ApiContext;
  readonly onRejected: (context: ApiContext, error: ApiError) => void;
}

function invalidRequest(): ApiError {
  return new ApiError(0, "invalid_request", "请求参数无效，请检查后重试。");
}

function requestTarget(path: string): { path: string; admin: boolean } {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\u0000-\u0020\u007f-\u009f#]/.test(path)) {
    throw invalidRequest();
  }
  const authPrefix = "/api/auth/v1/";
  const adminPrefix = "/api/admin/v1/";
  const auth = path.startsWith(authPrefix);
  if (!auth && path.startsWith("/api/")) throw invalidRequest();
  const target = new URL(auth ? path : "/api/admin/v1" + path, "https://console.invalid");
  if (!target.pathname.startsWith(auth ? authPrefix : adminPrefix)) throw invalidRequest();
  return { path: target.pathname + target.search, admin: !auth };
}

function snapshotContext({ assertCurrent, principal }: ApiContext): ApiContext {
  return Object.freeze({ assertCurrent, principal: Object.freeze({ ...principal }) });
}

export function createConsoleApi(deps: ApiDependencies) {
  return {
    async request(path: string, options: ApiOptions = {}): Promise<unknown> {
      const context = snapshotContext(deps.capture());
      const { signal, preserveSession } = options;
      const guard = () => {
        context.assertCurrent();
        if (signal?.aborted) throw staleScope();
      };
      guard();

      const target = requestTarget(path);
      const method = options.method ?? "GET";
      const headers = new Headers();
      let body: string | undefined;
      try {
        const accountId = options.accountId ?? (context.principal.kind === "account" ? context.principal.userId : undefined);
        if (accountId !== undefined) headers.set("x-voxloom-account-id", accountId);
        if (target.admin && context.principal.kind === "operator") {
          headers.set("Authorization", "Bearer " + context.principal.token);
        }
        if (options.body !== undefined) {
          body = JSON.stringify(options.body);
          if (body === undefined) throw invalidRequest();
          headers.set("Content-Type", "application/json");
        }
      } catch {
        guard();
        throw invalidRequest();
      }
      // The server's native RequestInit omits the browser cache option.
      const init: RequestInit & { cache: "no-store" } = {
        method, headers, credentials: "same-origin", cache: "no-store", redirect: "error",
        ...(body === undefined ? {} : { body }),
        ...(signal === undefined ? {} : { signal }),
      };

      let response: Response;
      try {
        guard();
        response = await deps.fetch(target.path, init);
      } catch (error) {
        guard();
        if (error instanceof Error && error.name === "AbortError") throw staleScope();
        throw new ApiError(0, "network_error", "无法连接控制台，请检查网络后重试。");
      }
      guard();

      if (response.status === 401) {
        // Never wait on an untrusted body before rejecting an expired session.
        try { void response.body?.cancel().catch(() => {}); } catch { /* Best effort. */ }
        const error = responseError(401, null);
        guard();
        if (!preserveSession) deps.onRejected(context, error);
        throw error;
      }
      if (response.ok && (response.status === 204 || method === "HEAD")) return {};

      let payload: unknown;
      try {
        guard();
        payload = await response.json();
      } catch {
        guard();
        if (response.ok) throw new ApiError(502, "invalid_response", "控制台响应格式异常，请重试。");
        payload = null;
      }
      guard();
      if (!response.ok) {
        const error = responseError(response.status, payload);
        if (response.status === 409 && error.code === "account_changed") {
          guard();
          if (!preserveSession) deps.onRejected(context, error);
        }
        throw error;
      }
      return payload;
    },
  };
}
