import { createConsoleApi, type ApiOptions, type ConsolePrincipal } from "./api.ts";
import { setEnabledFeatures } from "./features.ts";
import { ApiError, staleScope } from "./errors.ts";
import { createScope, type ScopeSnapshot } from "./scope.ts";
import { readSnapshot, readStored, savedLoginMatches, sessionKeys, storageMatches, tokenFingerprint, writeStored, type StoragePort, type StorageSnapshot } from "./session-storage.ts";

export type { StoragePort } from "./session-storage.ts";
export type AuthMode = "login" | "register" | "operator";
export interface SessionUser { userId: string; username: string; displayName?: string; enabled: boolean }
export interface SessionView {
  readonly status: "signed_out" | "restoring" | "authenticating" | "ready" | "logging_out";
  readonly mode: AuthMode;
  readonly user: Readonly<SessionUser> | null;
  readonly operator: boolean;
  readonly busy: boolean;
  readonly message: string;
  readonly warning: string;
  readonly canRetryLogout: boolean;
  readonly canUseSavedOperator: boolean;
}
export type LoginInput =
  | { mode: "login"; username: string; password: string }
  | { mode: "register"; username: string; password: string; displayName?: string }
  | { mode: "operator"; token?: string; useSavedToken?: boolean };
export interface SessionDependencies {
  fetch: (path: string, init: RequestInit) => Promise<Response>;
  storage: StoragePort;
  onReset: () => void;
  makeId?: () => string;
}

interface Authentication extends ScopeSnapshot {
  readonly generation: number;
  readonly expected: StorageSnapshot;
  principal: ConsolePrincipal;
  allowUnreadable: boolean;
}
interface Logout {
  readonly authentication: Authentication;
  readonly accountId: string | undefined;
  storageConfirmed: boolean;
  serverConfirmed: boolean;
  busy: boolean;
}
const READ_WARNING = "无法读取本机登录偏好；已停止登录，请检查浏览器存储。";
const STORAGE_WARNING = "无法确认本机保存的登录信息已清理；请手动清理浏览器站点数据。";
const SAVE_WARNING = "当前已登录，但无法确认本机登录方式已保存；下次打开请重新确认，必要时清理浏览器站点数据。";
const IDENTITY_WARNING = "登录身份发生变化，请重新选择登录方式。";
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function identity(payload: unknown, operator: boolean, expectedAccount?: string): SessionUser | null {
  const session = object(payload);
  if (!session || session.operator !== operator) throw new ApiError(502, "invalid_identity", IDENTITY_WARNING);
  if (operator) {
    if (session.user !== null) throw new ApiError(502, "invalid_identity", IDENTITY_WARNING);
    return null;
  }
  const user = object(session.user);
  if (!user || typeof user.userId !== "string" || !user.userId || typeof user.username !== "string" || !user.username
    || typeof user.enabled !== "boolean" || (user.displayName != null && typeof user.displayName !== "string")
    || (expectedAccount !== undefined && user.userId !== expectedAccount)) {
    throw new ApiError(502, "invalid_identity", IDENTITY_WARNING);
  }
  return { userId: user.userId, username: user.username, enabled: user.enabled,
    ...(typeof user.displayName === "string" ? { displayName: user.displayName } : {}) };
}
function returnedAccount(payload: unknown): string | undefined {
  const response = object(payload);
  let accountId: string | undefined;
  for (const id of [object(response?.user)?.userId, response?.userId]) {
    if (id === undefined) continue;
    if (typeof id !== "string" || !id || (accountId !== undefined && id !== accountId)) {
      throw new ApiError(502, "invalid_identity", IDENTITY_WARNING);
    }
    accountId = id;
  }
  return accountId;
}
function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `console:${Date.now()}:${Math.random().toString(16).slice(2)}`;
}

export function createSessionController(deps: SessionDependencies) {
  const { storage } = deps;
  const scope = createScope();
  const listeners = new Set<(view: SessionView) => void>();
  let generation = 0, publication = 0, disposed = false;
  let active: Authentication | null = null;
  let pendingLogout: Logout | null = null;
  let logoutStarted = false;
  let observed = readSnapshot(storage);
  const savedOperatorAvailable = () => Boolean(readStored(storage, sessionKeys.token));
  const snapshot = (value: SessionView): SessionView => Object.freeze({ ...value, user: value.user ? Object.freeze({ ...value.user }) : null });
  let state = snapshot({ status: "signed_out", mode: "login", user: null, operator: false, busy: false, message: "", warning: "", canRetryLogout: false, canUseSavedOperator: savedOperatorAvailable() });

  function publish(patch: Partial<SessionView> = {}) {
    if (disposed) return;
    state = snapshot({ ...state, ...patch });
    const current = state, revision = ++publication;
    for (const listener of [...listeners]) {
      // Reentrant transitions/unsubscriptions cannot deliver an obsolete snapshot.
      if (disposed || revision !== publication) break;
      if (listeners.has(listener)) { try { listener(current); } catch { /* A view callback cannot interrupt authentication cleanup. */ } }
    }
  }
  function reset(mode: AuthMode, message = "", status: SessionView["status"] = "signed_out"): number {
    scope.invalidate();
    const current = ++generation;
    active = null; pendingLogout = null; logoutStarted = false;
    state = snapshot({ status, mode, user: null, operator: false, busy: status === "restoring" || status === "authenticating" || status === "logging_out", message, warning: "", canRetryLogout: false, canUseSavedOperator: savedOperatorAvailable() });
    observed = readSnapshot(storage);
    // Domain data must be purged before any UI notification, including on failure.
    try { deps.onReset(); } catch {
      // If the host cannot clear private domain state, never admit a new identity.
      disposed = true; listeners.clear();
    }
    return current;
  }
  function current(context: Authentication): boolean {
    return !disposed && context.generation === generation && active === context;
  }
  function expire(context: Authentication, matches: boolean | null) {
    if (!current(context)) return;
    const epoch = readStored(storage, sessionKeys.epoch);
    // The epoch re-read can itself fail; never label the cause logout when the
    // trigger is unknown.
    reset("login", matches === null || epoch === null ? READ_WARNING : epoch !== context.expected.epoch
      ? "其他窗口已退出登录，请重新选择登录方式。" : "其他窗口已切换登录方式，请重新选择登录方式。");
    publish();
  }
  function capture(allowUnreadableMode: boolean, allowUnreadable = false, expected = readSnapshot(storage)): Authentication | null {
    observed = { ...expected };
    if (!allowUnreadable && (expected.epoch === null || expected.record === null || (expected.mode === null && !allowUnreadableMode))) {
      publish({ status: "signed_out", busy: false, message: READ_WARNING });
      return null;
    }
    // Only the explicit fragment keeps A0's trackMode exception. Logout still
    // requires readable mode for retry, even if its initial cleanup read failed.
    if (allowUnreadable) Object.assign(expected, { trackMode: true });
    const context: Authentication = {
      generation, expected, principal: { kind: "anonymous" }, allowUnreadable,
      ...scope.capture(() => {
        if (disposed || active !== context) throw staleScope();
        const matches = storageMatches(storage, expected);
        if (matches === true || (matches === null && context.allowUnreadable)) return;
        expire(context, matches);
        throw staleScope();
      }),
    };
    active = context;
    return context;
  }
  function begin(mode: AuthMode, status: "restoring" | "authenticating", allowUnreadableMode = false) {
    const version = reset(mode, "", status);
    if (disposed || generation !== version) return null;
    const context = capture(allowUnreadableMode);
    if (context) publish();
    return context;
  }
  // Every transport, including bootstrap and logout, uses A2's captured request
  // boundary. The raw API stays private; UI requests are gated on ready below.
  const raw = createConsoleApi({
    fetch: deps.fetch,
    capture() {
      if (disposed || !active) throw staleScope();
      return { assertCurrent: active.assertCurrent, principal: active.principal };
    },
    onRejected(context, error) {
      context.assertCurrent();
      writeStored(storage, sessionKeys.token, null);
      context.assertCurrent();
      reset(state.mode, error.message);
      publish();
    },
  });
  function write(context: Authentication, key: string, value: string | null): boolean {
    context.assertCurrent();
    const stored = writeStored(storage, key, value);
    // Adopt ONLY this write, never a fresh snapshot of another tab's record.
    if (stored) {
      if (key === sessionKeys.epoch) context.expected.epoch = value ?? "";
      if (key === sessionKeys.record) context.expected.record = value ?? "";
      if (key === sessionKeys.mode) context.expected.mode = value as StorageSnapshot["mode"];
    }
    context.assertCurrent();
    return stored;
  }
  function remember(context: Authentication, mode: "account" | "operator", candidate: string): string {
    context.assertCurrent();
    let record: string;
    try {
      record = JSON.stringify({ epoch: context.expected.epoch, mode, tokenHash: tokenFingerprint(mode === "operator" ? candidate : ""), id: (deps.makeId ?? newId)() });
    } catch { context.assertCurrent(); return SAVE_WARNING; }
    context.assertCurrent();
    const disarmed = write(context, sessionKeys.mode, "signed_out");
    const recorded = disarmed && write(context, sessionKeys.record, record);
    const tokenStored = recorded && write(context, sessionKeys.token, mode === "operator" ? candidate : null);
    const armed = tokenStored && write(context, sessionKeys.mode, mode);
    if (!armed) write(context, sessionKeys.token, null);
    context.assertCurrent();
    observed = { ...context.expected };
    return armed ? "" : SAVE_WARNING;
  }
  async function bootstrap(context: Authentication, candidate: string, operator: boolean, persist: boolean, accountId?: string) {
    context.assertCurrent();
    context.principal = operator ? { kind: "operator", token: candidate } : accountId ? { kind: "account", userId: accountId } : { kind: "anonymous" };
    const payload = await raw.request("/session", { preserveSession: true });
    context.assertCurrent();
    const user = identity(payload, operator, accountId);
    setEnabledFeatures((payload as { features?: unknown } | null)?.features);
    context.assertCurrent();
    const warning = persist ? remember(context, operator ? "operator" : "account", candidate) : "";
    context.assertCurrent();
    context.principal = user ? { kind: "account", userId: user.userId } : { kind: "operator", token: candidate };
    publish({ status: "ready", user, operator, busy: false, message: "", warning, canUseSavedOperator: savedOperatorAvailable() });
  }
  function failed(context: Authentication, error: unknown, legacy = false) {
    if (!current(context)) return;
    try { context.assertCurrent(); } catch { return; }
    // `legacy` means the browser had no saved login mode at all: a genuinely
    // fresh visitor, or a cookie-only personal session. Neither has a login that
    // could have expired and neither typed a password, so a 401 here must not
    // reuse the server's "session expired" / "incorrect credentials" copy. It
    // offers the saved operator token when one exists and says nothing otherwise.
    // Explicit login attempts (legacy === false) keep the server copy verbatim.
    const message = legacy && error instanceof ApiError && error.status === 401
      ? savedOperatorAvailable() ? "本机有保存的操作者令牌；如需恢复，请显式选择操作者登录，无需重新粘贴。" : ""
      : error instanceof ApiError ? error.message : error instanceof Error && error.name === "AbortError"
        ? "登录请求已取消，请重试。" : "无法进入控制台，请稍后重试。";
    reset(state.mode, message);
    publish();
  }
  async function restore(fragmentToken?: string): Promise<void> {
    if (disposed) return;
    const fragment = fragmentToken?.trim() ?? "";
    const context = begin(fragment ? "operator" : "login", "restoring", Boolean(fragment));
    if (!context) return;
    try {
      context.assertCurrent();
      const mode = context.expected.mode;
      if (!fragment && mode === "signed_out") { publish({ status: "signed_out", busy: false }); return; }
      let candidate = fragment;
      if (!fragment && mode === "operator") {
        // Publish the saved mode before the read, not after: when the stored
        // token turns out to be unreadable or missing, the operator token field
        // must already be open so the visitor can re-provide it directly.
        publish({ mode: "operator" });
        const saved = readStored(storage, sessionKeys.token);
        context.assertCurrent();
        if (saved === null) throw new ApiError(0, "storage_unreadable", READ_WARNING);
        if (!saved) throw new ApiError(0, "token_missing", "本机未能读取保存的操作者令牌，请重新提供。");
        candidate = saved;
      }
      const operator = Boolean(candidate);
      publish({ mode: operator || mode === "operator" ? "operator" : "login" });
      context.assertCurrent();
      if (!fragment && !savedLoginMatches(context.expected, candidate)) {
        throw new ApiError(0, "saved_login_changed", "保存的登录已被注销或发生变化，请显式选择登录方式。");
      }
      context.assertCurrent();
      await bootstrap(context, candidate, operator, Boolean(fragment) || mode === "");
    } catch (error) { failed(context, error, !fragment && context.expected.mode === ""); }
  }
  async function login(input: LoginInput): Promise<void> {
    if (disposed) return;
    // Capture primitive form values before callbacks or any await can change them.
    input = { ...input };
    const context = begin(input.mode, "authenticating");
    if (!context) return;
    try {
      context.assertCurrent();
      let candidate = "", accountId: string | undefined;
      if (input.mode === "operator") {
        const value = input.token !== undefined ? input.token : input.useSavedToken ? readStored(storage, sessionKeys.token) : "";
        context.assertCurrent();
        if (value === null) throw new ApiError(0, "storage_unreadable", READ_WARNING);
        candidate = value.trim();
        if (!candidate) throw new ApiError(0, "token_missing", "请提供操作者令牌，或显式选择已保存的令牌。");
      } else {
        const body = { username: input.username.trim(), password: input.password,
          ...(input.mode === "register" && input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}) };
        if (!body.username || !body.password || (input.mode === "register" && body.password.length < 10)) {
          throw new ApiError(0, "INVALID_INPUT", "请检查用户名、密码及其他输入；注册密码至少需要 10 个字符。");
        }
        const response = await raw.request(`/api/auth/v1/${input.mode}`, { method: "POST", body, preserveSession: true });
        context.assertCurrent();
        accountId = returnedAccount(response);
      }
      await bootstrap(context, candidate, input.mode === "operator", true, accountId);
    } catch (error) { failed(context, error); }
  }
  function logoutCurrent(context: Logout): boolean {
    return pendingLogout === context && current(context.authentication);
  }
  async function completeLogout(context: Logout, retry: boolean): Promise<void> {
    if (!logoutCurrent(context) || context.busy) return;
    const auth = context.authentication;
    if (retry) {
      if (!context.accountId || context.serverConfirmed) return;
      const matches = storageMatches(storage, auth.expected);
      if (matches !== true) {
        expire(auth, matches);
        return;
      }
      auth.allowUnreadable = false;
    }
    context.busy = true;
    publish({ status: "logging_out", busy: true, canRetryLogout: false });
    try {
      auth.assertCurrent();
      await raw.request("/api/auth/v1/logout", { method: "POST", body: {}, preserveSession: true,
        ...(context.accountId === undefined ? {} : { accountId: context.accountId }) });
      auth.assertCurrent();
      if (!logoutCurrent(context)) return;
      const matches = storageMatches(storage, auth.expected);
      if (matches === false) { expire(auth, false); return; }
      context.serverConfirmed = true;
      pendingLogout = null;
      publish({ status: "signed_out", busy: false, canRetryLogout: false, message: matches === null
        ? "退出请求已完成，但无法读取本机注销状态；" + STORAGE_WARNING
        : context.storageConfirmed ? "已退出登录。" : "退出请求已完成，但" + STORAGE_WARNING });
    } catch (error) {
      if (!logoutCurrent(context)) return;
      const matches = storageMatches(storage, auth.expected);
      if (matches === false) { expire(auth, false); return; }
      const warning = context.storageConfirmed ? "" : STORAGE_WARNING;
      let message: string, canRetry = false;
      if (error instanceof ApiError && (error.status === 401 || error.code === "account_changed")) {
        message = "帐号已变化或原会话已失效；旧退出重试已停止，不会退出其他帐号。" + warning;
      } else if (!context.accountId) {
        message = "服务器退出未确认；未知原帐号，无法安全重试。请手动清理本站浏览数据。" + warning;
      } else if (matches === null) {
        message = "退出请求未确认，且无法读取本机注销状态；" + STORAGE_WARNING;
      } else {
        message = "退出请求未确认，请检查网络后再次退出。" + warning;
        canRetry = true;
      }
      if (!canRetry) pendingLogout = null;
      publish({ status: "signed_out", busy: false, canRetryLogout: canRetry, message });
    } finally { context.busy = false; }
  }
  async function logout(): Promise<void> {
    if (disposed) return;
    if (pendingLogout) { await completeLogout(pendingLogout, true); return; }
    if (logoutStarted) return;
    // Do not let an obsolete tab's logout delete a newer tab's saved identity.
    try { active?.assertCurrent(); } catch { return; }
    const accountId = state.user?.userId;
    // onReset can synchronously expose another tab's login. Carry the original
    // storage fence into the new local generation; never adopt a post-reset one.
    const expected = { ...(active?.expected ?? readSnapshot(storage)), trackMode: true };
    const version = reset("login", "", "logging_out");
    if (disposed || version !== generation) return;
    const auth = capture(false, false, expected);
    if (!auth) return;
    const context: Logout = { authentication: auth, accountId, storageConfirmed: false, serverConfirmed: false, busy: false };
    pendingLogout = context;
    logoutStarted = true;
    try {
      auth.assertCurrent();
      const epoch = (deps.makeId ?? newId)();
      const epochStored = write(auth, sessionKeys.epoch, epoch);
      const modeStored = write(auth, sessionKeys.mode, "signed_out");
      const tokenCleared = write(auth, sessionKeys.token, null);
      const recordCleared = write(auth, sessionKeys.record, null);
      context.storageConfirmed = epochStored && modeStored && tokenCleared && recordCleared && storageMatches(storage, auth.expected) === true;
      observed = { ...auth.expected };
      await completeLogout(context, false);
    } catch (error) {
      if (logoutCurrent(context)) {
        pendingLogout = null;
        publish({ status: "signed_out", busy: false, message: STORAGE_WARNING });
      }
    }
  }
  return {
    view: (): SessionView => state,
    subscribe(listener: (view: SessionView) => void): () => void {
      if (disposed) return () => {};
      // A wrapper makes separate subscriptions of the same function independent.
      const callback = (value: SessionView) => listener(value);
      listeners.add(callback);
      try { callback(state); } catch { /* Same isolation as publish. */ }
      return () => { listeners.delete(callback); };
    },
    setMode(mode: AuthMode): void {
      if (disposed) return;
      reset(mode);
      publish();
    },
    restore, login, logout,
    retryLogout: async (): Promise<void> => { if (pendingLogout) await completeLogout(pendingLogout, true); },
    handleStorageChange(key: string | null): void {
      if (disposed || (key !== null && !Object.values(sessionKeys).some(value => value === key))) return;
      if (active) {
        const matches = storageMatches(storage, active.expected);
        if (matches !== true) { expire(active, matches); return; }
      } else {
        const next = readSnapshot(storage);
        if (next.epoch !== observed.epoch || next.record !== observed.record || next.mode !== observed.mode) {
          reset("login", next.epoch === null || next.record === null || next.mode === null ? READ_WARNING : "其他窗口已切换登录状态，请重新选择登录方式。");
          publish();
          return;
        }
      }
      const available = savedOperatorAvailable();
      if (available !== state.canUseSavedOperator) publish({ canUseSavedOperator: available });
    },
    async request(path: string, options?: ApiOptions): Promise<unknown> {
      if (disposed || state.status !== "ready") throw new ApiError(0, "session_not_ready", "请先完成登录。");
      return raw.request(path, options);
    },
    async switchToPersonal(): Promise<string> {
      const token = readStored(storage, sessionKeys.token) || undefined;
      const response = await fetch("/api/admin/v1/personal-login-link", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
        body: "{}",
      });
      const data = await response.json().catch(() => ({})) as { url?: unknown; message?: unknown };
      if (!response.ok || typeof data.url !== "string") {
        throw new ApiError(response.status, "personal_login_unavailable", typeof data.message === "string" ? data.message : "当前环境不支持一键切换个人账号。");
      }
      return data.url;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      reset("login");
    },
  };
}
