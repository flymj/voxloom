import { z } from "zod";
import { AccountError, type AccountSession, type AccountStore, type AccountUser, type AgentGrantRef } from "./store.ts";
import type { PersonalAgentView } from "./personal-tools/http-contract.ts";
import { DingTalkBindingError } from "./dingtalk-bindings.ts";
import { join } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import { removeSeededTenant } from "./tenant-layout.ts";

const COOKIE_NAME = "voxloom_session";
const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
}).strict();
const registerSchema = loginSchema.extend({
  displayName: z.string().trim().min(1).max(120).optional(),
}).strict();

const linkExistingSchema = z.object({ linkId: z.string().uuid() }).strict();
const passwordSchema = z.object({ password: z.string().min(1).max(256) }).strict();

export class AccountHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function accountJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const result = new Headers(headers);
  result.set("cache-control", "no-store");
  result.set("x-content-type-options", "nosniff");
  result.set("referrer-policy", "no-referrer");
  return Response.json(body, { status, headers: result });
}

export function accountFailure(error: unknown): Response {
  if (error instanceof AccountError || error instanceof AccountHttpError || error instanceof DingTalkBindingError) {
    return accountJson(error.status, { code: error.code, message: error.message });
  }
  return accountJson(400, { code: "invalid_request", message: "One or more fields are invalid." });
}

export async function readAccountJson(request: Request, maximum = 128 * 1024): Promise<unknown> {
  if (!/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) {
    throw new AccountHttpError(415, "json_required", "JSON content type is required.");
  }
  const tooLarge = () => new AccountHttpError(413, "body_too_large", "Request body is too large.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maximum) throw tooLarge();
  if (request.body === null) throw new AccountHttpError(400, "invalid_request", "A JSON body is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

const tokenIssueBody = z.object({
  scope: z.enum(["chat", "a2a", "mcp"]).optional(),
  preset: z.enum(["usage", "management"]).optional(),
  agents: z.array(z.object({ ownerAccountId: z.string().min(1).max(128), agentId: z.string().min(1).max(128) }).strict()).max(32).optional(),
}).strict();

export class AccountHttp {
  readonly #attempts = new Map<string, { count: number; expiresAt: number }>();
  #active = 0;
  #windowStart = 0;
  #windowCount = 0;
  readonly #afterRegister: ((userId: string) => Promise<void> | void) | undefined;

  readonly #resolveAgent: ((userId: string, ref: AgentGrantRef) => PersonalAgentView | null) | undefined;

  constructor(
    private readonly store: AccountStore,
    private readonly origin: string,
    options: {
      afterRegister?: (userId: string) => Promise<void> | void;
      /** Resolves an Agent the user may use; required to mint a2a-scoped keys. */
      resolveAgent?: (userId: string, ref: AgentGrantRef) => PersonalAgentView | null;
      /**
       * Legacy empty-source cleanup hook. Production omits it and retains both accounts unconditionally, avoiding admission races.
       * True, absent or failed checks retain the source and link its history instead of deleting data.
       */
      accountHasData?: (userId: string) => Promise<boolean> | boolean;
      /** Platform paths: the merged auto account's seeded tenant directory is removed from here. */
      platformPaths?: VoxLoomPaths;
      /** Personal mode only: refuse `POST /api/auth/v1/register` with `registration_closed`. Absent keeps registration as it is. */
      registrationClosed?: boolean;
      /** Accounts that may not sign in to the console: visitors of somebody's own voxloom. */
      refuseLogin?: (username: string) => boolean;
      /** Display names of the enabled DingTalk robots, for the "no identity yet" instruction of 我的账号. */
      robotNames?: () => string[];
      /** DMs a staff identity (the coordinator's `notifyIdentity`). */
      notifyIdentity?: (identity: { clientId: string; corpId: string; subjectId: string }, dedupeKey: string, text: string) => boolean;
    } = {},
  ) {
    this.#afterRegister = options.afterRegister;
    this.#resolveAgent = options.resolveAgent;
    this.#accountHasData = options.accountHasData;
    this.#platformPaths = options.platformPaths;
    this.#registrationClosed = options.registrationClosed === true;
    this.#refuseLogin = options.refuseLogin;
    this.#robotNames = options.robotNames;
    this.#notifyIdentity = options.notifyIdentity;
  }

  readonly #platformPaths: VoxLoomPaths | undefined;
  readonly #registrationClosed: boolean;
  readonly #refuseLogin: ((username: string) => boolean) | undefined;
  readonly #robotNames: (() => string[]) | undefined;
  readonly #notifyIdentity: ((identity: { clientId: string; corpId: string; subjectId: string }, dedupeKey: string, text: string) => boolean) | undefined;

  readonly #accountHasData: ((userId: string) => Promise<boolean> | boolean) | undefined;

  /** The session cookie of a session created outside login (a one-time login link). Ends the browser's previous session, as login does. */
  adoptSession(request: Request, session: AccountSession): string {
    const previousToken = this.sessionToken(request);
    if (previousToken !== null && previousToken !== session.sessionToken) this.store.logout(previousToken);
    return this.#cookie(session.sessionToken, Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)));
  }

  sessionToken(request: Request): string | null {
    const matches = (request.headers.get("cookie") ?? "").split(";")
      .map((part) => part.trim()).filter((part) => part.startsWith(`${COOKIE_NAME}=`));
    if (matches.length !== 1) return null;
    const value = matches[0]!.slice(COOKIE_NAME.length + 1);
    return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : null;
  }

  user(request: Request): AccountUser | null {
    const token = this.sessionToken(request);
    return token === null ? null : this.store.getSession(token);
  }

  chatUser(request: Request): AccountUser | null {
    const authorization = request.headers.get("authorization");
    if (authorization === null) return this.user(request);
    // Never choose between two credentials or fall back after an invalid bearer.
    const hasSession = (request.headers.get("cookie") ?? "").split(";")
      .some((part) => part.trim().startsWith(`${COOKIE_NAME}=`));
    if (hasSession) return null;
    const bearer = /^Bearer (vlu_[A-Za-z0-9_-]{43})$/iu.exec(authorization);
    return bearer === null ? null : this.store.getAccessToken(bearer[1]!, this.origin);
  }

  /** How a chat request authenticated, with the credential's real expiry (ms epoch) when the store knows it. */
  chatCredential(request: Request): { kind: "user_token" | "cookie"; expiresAt: number | null } | null {
    const authorization = request.headers.get("authorization");
    if (authorization === null) {
      const token = this.sessionToken(request);
      return token === null ? null : { kind: "cookie", expiresAt: this.store.getSessionExpiry(token) };
    }
    const bearer = /^Bearer (vlu_[A-Za-z0-9_-]{43})$/iu.exec(authorization);
    return bearer === null ? null : { kind: "user_token", expiresAt: this.store.getAccessTokenExpiry(bearer[1]!, this.origin) };
  }

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/auth/v1/")) return null;
    try {
      if (path === "/api/auth/v1/dingtalk" || path.startsWith("/api/auth/v1/dingtalk/")) {
        return await this.#dingtalkBinding(request, path.slice("/api/auth/v1/dingtalk".length));
      }
      if (request.method === "GET" && path === "/api/auth/v1/me") {
        const user = this.chatUser(request);
        return user === null
          ? accountJson(401, { code: "unauthorized", message: "Sign in to continue." })
          : accountJson(200, { user });
      }
      if (path === "/api/auth/v1/tokens" && (request.method === "GET" || request.method === "POST")) {
        const body = request.method === "POST" ? tokenIssueBody.parse(await readAccountJson(request, 8 * 1024)) : null;
        // Authenticate after streaming the body, so reset/logout cannot race issuance.
        const user = this.#tokenManager(request);
        if (request.method === "GET") return accountJson(200, { tokens: this.store.listAccessTokens(user.userId) });
        if (body!.scope === "a2a") {
          const agents = body!.agents ?? [];
          if (agents.length < 1) throw new AccountHttpError(400, "invalid_agents", "Choose at least one published Agent for an A2A key.");
          for (const ref of agents) {
            const agent = this.#resolveAgent?.(user.userId, ref) ?? null;
            if (agent === null || agent.kind !== "local" || !agent.a2aPublished) {
              throw new AccountHttpError(400, "invalid_agents", "An A2A key can only call published local Agents you may use.");
            }
          }
          const issued = this.store.issueAccessToken(user.userId, this.origin, Date.now(), { scope: "a2a", agents });
          return accountJson(201, { token: issued.token, tokenId: issued.tokenId, expiresAt: issued.expiresAt, scope: issued.scope, agents: issued.agents });
        }
        if (body!.scope === "mcp") {
          if (body!.agents !== undefined && body!.agents.length > 0) throw new AccountHttpError(400, "invalid_agents", "Only an A2A key carries Agents.");
          const issued = this.store.issueAccessToken(user.userId, this.origin, Date.now(), { scope: "mcp", preset: body!.preset ?? "management" });
          return accountJson(201, { token: issued.token, tokenId: issued.tokenId, expiresAt: issued.expiresAt, scope: issued.scope, preset: issued.preset, agents: issued.agents });
        }
        if (body!.preset !== undefined) throw new AccountHttpError(400, "invalid_preset", "A preset applies only to an mcp key.");
        if (body!.agents !== undefined && body!.agents.length > 0) throw new AccountHttpError(400, "invalid_agents", "Only an A2A key carries Agents.");
        const { token, tokenId, expiresAt } = this.store.issueAccessToken(user.userId, this.origin, Date.now());
        return accountJson(201, { token, tokenId, expiresAt });
      }
      if (request.method === "POST" && path === "/api/auth/v1/password") {
        // R2: a password-less (DingTalk-provisioned) account may set its first password; accounts with one use the operator reset.
        const body = passwordSchema.parse(await readAccountJson(request, 8 * 1024));
        const user = this.#bindingManager(request);
        const key = `password:${user.userId}`;
        if (!this.#admit(key)) return accountJson(429, { code: "rate_limited", message: "Too many attempts. Try again later." }, { "retry-after": "900" });
        if (this.store.hasPassword(user.userId)) throw new AccountHttpError(409, "password_exists", "This account already has a password.");
        this.#active += 1;
        try { await this.store.setPassword(user.userId, body.password); } finally { this.#active -= 1; }
        return accountJson(200, { hasPassword: true });
      }
      const tokenPath = /^\/api\/auth\/v1\/tokens\/([^/]+)$/u.exec(path);
      if (tokenPath !== null && request.method === "DELETE") {
        const user = this.#tokenManager(request);
        this.store.revokeAccessToken(user.userId, decodeURIComponent(tokenPath[1]!));
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      if (request.method !== "POST" || !["/api/auth/v1/login", "/api/auth/v1/register", "/api/auth/v1/logout"].includes(path)) {
        return accountJson(404, { code: "not_found", message: "Not found." });
      }
      const body = await readAccountJson(request, 8 * 1024);
      if (path === "/api/auth/v1/logout") {
        z.object({}).strict().parse(body);
        const expectedAccount = request.headers.get("x-voxloom-account-id");
        const current = this.user(request);
        if (expectedAccount !== null && current !== null && expectedAccount !== current.userId) {
          throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
        }
        const token = this.sessionToken(request);
        if (token !== null) this.store.logout(token);
        return new Response(null, { status: 204, headers: { "cache-control": "no-store", "set-cookie": this.#cookie("", 0) } });
      }
      const registering = path === "/api/auth/v1/register";
      if (registering && this.#registrationClosed) throw new AccountHttpError(403, "registration_closed", "Registration is closed while VoxLoom runs in personal mode.");
      const parsed = registering ? registerSchema.parse(body) : loginSchema.parse(body);
      if (this.#refuseLogin?.(parsed.username) === true) throw new AccountHttpError(403, "visitor", "A visitor account cannot sign in here. Use Flybots.");
      const key = `${registering ? "register" : "login"}:${parsed.username.toLowerCase()}`;
      if (!this.#admit(key)) {
        return accountJson(429, { code: "rate_limited", message: "Too many attempts. Try again later." }, { "retry-after": "900" });
      }
      this.#active += 1;
      try {
        const registration = registering ? registerSchema.parse(parsed) : null;
        const session = registration !== null
          ? await this.store.register({
            username: registration.username,
            password: registration.password,
            ...(registration.displayName === undefined ? {} : { displayName: registration.displayName }),
          })
          : await this.store.login(parsed);
        const previousToken = this.sessionToken(request);
        if (previousToken !== null && previousToken !== session.sessionToken) this.store.logout(previousToken);
        this.#attempts.delete(key);
        if (registration !== null && this.#afterRegister !== undefined) {
          // Optional provisioning must not hold a successful account/session open.
          try { void Promise.resolve(this.#afterRegister(session.user.userId)).catch(() => {}); } catch {}
        }
        return accountJson(registering ? 201 : 200, { user: session.user }, {
          "set-cookie": this.#cookie(session.sessionToken, Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000))),
        });
      } finally {
        this.#active -= 1;
      }
    } catch (error) {
      return accountFailure(error);
    }
  }

  async #dingtalkBinding(request: Request, path: string): Promise<Response> {
    if (path === "/link-existing" && request.method === "GET") {
      const user = this.#bindingManager(request);
      const linkId = z.string().uuid().parse(new URL(request.url).searchParams.get("linkId"));
      const linked = this.store.completedAccountLink(user.userId, linkId);
      return accountJson(200, linked ? { linked: true, username: user.username } : { linked: false });
    }
    if (path === "/link-existing" && request.method === "POST") return await this.#linkExisting(request);
    const binding = /^\/bindings\/([^/]+)$/u.exec(path);
    const status = path === "" && request.method === "GET";
    const remove = binding !== null && request.method === "DELETE";
    if (!status && !remove) return accountJson(404, { code: "not_found", message: "Not found." });
    // Resolve the cookie again immediately before the synchronous transaction.
    const user = this.#bindingManager(request);
    const store = this.store.dingtalkBindings();
    if (status) return accountJson(200, { ...store.status(user.userId), robots: this.#robots(), accountOrigin: this.store.origin(user.userId) ?? "console", hasPassword: this.store.hasPassword(user.userId) });
    store.unbind(user.userId, z.string().uuid().parse(decodeURIComponent(binding![1]!)));
    return new Response(null, { status: 204, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  /**
   * Spec 5.6. The caller just logged in with a password (that login ended the auto account's browser session); the link id from
   * the landing page proves which auto account this browser was on. Moves its DingTalk binding to the caller's account.
   */
  async #linkExisting(request: Request): Promise<Response> {
    const body = linkExistingSchema.parse(await readAccountJson(request, 8 * 1024));
    const user = this.#bindingManager(request);
    if (this.store.completedAccountLink(user.userId, body.linkId)) {
      return accountJson(200, { linked: true, alreadyLinked: true, userId: user.userId, username: user.username });
    }
    if (!this.#admit(`link-existing:${user.userId}`)) return accountJson(429, { code: "rate_limited", message: "Too many attempts. Try again later." }, { "retry-after": "900" });
    const link = this.store.loginLink(body.linkId);
    if (link !== null && link.purpose !== "link_existing") throw new AccountError("LINK_INVALID");
    let hasData = true;
    try { hasData = link === null || this.#accountHasData === undefined ? true : await this.#accountHasData(link.userId); } catch { hasData = true; }
    // The caller may have changed during the data check; resolve the cookie again before the transaction.
    const again = this.#bindingManager(request);
    const moved = this.store.linkExistingAccount({ linkId: body.linkId, targetUserId: again.userId, hasData });
    // The merge is committed; neither the notice nor the directory cleanup may fail the request.
    this.#afterLinked(moved);
    return accountJson(200, { linked: true, userId: moved.toUserId });
  }

  #robots(): string[] {
    try { return (this.#robotNames?.() ?? []).slice(0, 10); } catch { return []; }
  }

  #afterLinked(moved: { fromUserId: string; username: string; identities: Array<{ clientId: string; corpId: string; subjectId: string }>; historyRetained?: true }): void {
    for (const identity of moved.identities) {
      try { this.#notifyIdentity?.(identity, `identity_linked:${moved.fromUserId}`, `你的钉钉身份已关联到帐号「${moved.username}」。如果不是你本人操作，请联系管理员。`); } catch { /* best effort */ }
    }
    if (moved.historyRetained || this.#platformPaths === undefined) return;
    try {
      const outcome = removeSeededTenant(this.#platformPaths, moved.fromUserId);
      if (outcome === "kept") console.warn(`link_existing_tenant_kept path=${join(this.#platformPaths.root, "users", moved.fromUserId)}`);
    } catch { console.warn(`link_existing_tenant_cleanup_failed path=${join(this.#platformPaths.root, "users", moved.fromUserId)}`); }
  }

  #bindingManager(request: Request): AccountUser {
    // A chat-scoped bearer (or an operator token) cannot link an external identity.
    const user = request.headers.has("authorization") ? null : this.user(request);
    if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in to manage your DingTalk identity.");
    const expectedAccount = request.headers.get("x-voxloom-account-id");
    if ((request.method !== "GET" || expectedAccount !== null) && expectedAccount !== user.userId) {
      throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
    }
    if (request.method !== "GET" && request.headers.get("origin") !== this.origin) {
      throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
    }
    return user;
  }

  #tokenManager(request: Request): AccountUser {
    // A chat credential never gains authority to mint, list or revoke credentials.
    const user = request.headers.has("authorization") ? null : this.user(request);
    if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in with your password to manage access tokens.");
    const expectedAccount = request.headers.get("x-voxloom-account-id");
    if (expectedAccount !== null && expectedAccount !== user.userId) {
      throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
    }
    const requestOrigin = request.headers.get("origin");
    if (request.method !== "GET" && requestOrigin !== null && requestOrigin !== this.origin) {
      throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
    }
    return user;
  }

  #cookie(value: string, maxAge: number): string {
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${this.origin.startsWith("https:") ? "; Secure" : ""}`;
  }

  #admit(key: string): boolean {
    const now = Date.now();
    if (now - this.#windowStart >= 60_000) {
      this.#windowStart = now;
      this.#windowCount = 0;
    }
    if (this.#active >= 4 || this.#windowCount >= 60) return false;
    for (const [entry, value] of this.#attempts) {
      if (value.expiresAt <= now) this.#attempts.delete(entry);
    }
    const previous = this.#attempts.get(key);
    if (previous !== undefined && previous.count >= 10) return false;
    if (previous === undefined && this.#attempts.size >= 512) return false;
    this.#attempts.set(key, { count: (previous?.count ?? 0) + 1, expiresAt: previous?.expiresAt ?? now + 15 * 60_000 });
    this.#windowCount += 1;
    return true;
  }
}
