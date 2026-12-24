// Signing a computer in to an account: `/api/auth/v1/server` and `/api/auth/v1/devices*`. A sign-in is a personal `mcp` token
// bound to the public address, one per computer, and the computer's row in the account's list says which tokens are its own.
import { z } from "zod";
import { accountFailure, AccountHttpError, accountJson, readAccountJson } from "../accounts/http.ts";
import type { AccountStore, AccountUser } from "../accounts/store.ts";
import type { ComputerHubs } from "../personal/computers/hubs.ts";
import { computerDescriptionSchema } from "../personal/computers/protocol.ts";
import type { AccountServerConfig } from "./config.ts";
import { claimInvite } from "./invites.ts";
import type { Visitors } from "./visitors.ts";

const signInSchema = z.object({
  username: z.string().min(1).max(64), password: z.string().min(1).max(256), computer: computerDescriptionSchema,
  register: z.object({ displayName: z.string().trim().min(1).max(120).optional(), code: z.string().max(100).optional() }).strict().optional(),
}).strict();
const deviceSchema = z.object({ access: z.boolean() }).strict();
const WINDOW_MS = 15 * 60_000;
const MAX_KEYS = 10_000;
const MAX_CHECKING = 4;

/** Counts attempts per key in a window. When there are too many keys the oldest go, so that filling it locks nobody out. */
export class Attempts {
  readonly #seen = new Map<string, { count: number; until: number }>();
  take(limits: ReadonlyArray<readonly [key: string, most: number]>, now = Date.now()): boolean {
    const current = limits.map(([key, most]) => { const seen = this.#seen.get(key); return { key, most, count: seen === undefined || seen.until <= now ? 0 : seen.count, until: seen === undefined || seen.until <= now ? now + WINDOW_MS : seen.until }; });
    if (current.some(({ count, most }) => count >= most)) return false;
    for (const { key, count, until } of current) { this.#seen.delete(key); this.#seen.set(key, { count: count + 1, until }); }
    while (this.#seen.size > MAX_KEYS) this.#seen.delete(this.#seen.keys().next().value!);
    return true;
  }
  clear(key: string): void { this.#seen.delete(key); }
}

export interface DeviceAuthOptions {
  root: string;
  accounts: AccountStore;
  hubs: ComputerHubs;
  config: AccountServerConfig & { publicOrigin: string };
  /** Personal mode has one full account: every new one is a visitor. */
  onlyVisitors: boolean;
  visitors: Visitors;
  /** Teams on this server: a team code makes a visitor, already in that team. */
  teams?: { codeWorks(code: unknown): boolean; join(accountId: string, code: unknown): unknown };
  afterRegister?: (userId: string) => Promise<void> | void;
}

export class DeviceAuth {
  readonly #options: DeviceAuthOptions;
  readonly #attempts = new Attempts();
  #checking = 0;

  constructor(options: DeviceAuthOptions) { this.#options = options; }

  get #registration(): "closed" | "code" { return this.#options.config.registration; }

  /** The account and token of a request that came through the public address, or null. */
  bearer(request: Request): { tokenId: string; user: AccountUser; preset: "usage" | "management" } | null {
    const token = /^Bearer (vlu_[A-Za-z0-9_-]{43})$/u.exec(request.headers.get("authorization") ?? "")?.[1];
    return token === undefined ? null : this.#options.accounts.getMcpAccessPrincipal(token, this.#options.config.publicOrigin);
  }

  /** The computer behind a request, or null when its sign-in has ended. */
  computer(request: Request): { userId: string; tokenId: string; computerId: string } | null {
    const bearer = this.bearer(request);
    const computerId = bearer === null ? null : this.#options.hubs.of(bearer.user.userId)?.signedIn(bearer.tokenId) ?? null;
    return bearer === null || computerId === null ? null : { userId: bearer.user.userId, tokenId: bearer.tokenId, computerId };
  }

  /** Whether a sign-in still counts: not expired or revoked, and its account is enabled. */
  valid(userId: string, tokenId: string): boolean {
    const { accounts } = this.#options;
    return accounts.getUser(userId)?.enabled === true && accounts.listAccessTokens(userId).some((token) => token.tokenId === tokenId && !token.revoked && token.expiresAt > Date.now());
  }

  revoke(userId: string, tokens: readonly string[]): void {
    for (const token of tokens) { try { this.#options.accounts.revokeAccessToken(userId, token); } catch { /* its account is gone */ } }
  }

  /** Null for a path that is not ours. */
  async handle(request: Request, address: string): Promise<Response | null> {
    const { pathname } = new URL(request.url);
    const route = pathname === "/api/auth/v1/server" ? "server" : pathname === "/api/auth/v1/devices" ? "devices"
      : pathname === "/api/auth/v1/devices/renew" ? "renew" : pathname === "/api/auth/v1/devices/current" ? "current" : null;
    if (route === null) return null;
    try {
      const { config, hubs } = this.#options;
      const allow = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AccountHttpError(405, "method_not_allowed", `${methods.join(" or ")} is required.`); };
      if (route === "server") {
        allow("GET");
        return accountJson(200, { serverId: config.serverId, name: config.name, registration: this.#registration });
      }
      if (route === "devices") {
        allow("POST");
        return await this.#signIn(signInSchema.parse(await readAccountJson(request, 16 * 1024)), address);
      }
      allow(...(route === "renew" ? ["POST"] : ["PATCH", "DELETE"]));
      const body = request.method === "PATCH" ? deviceSchema.parse(await readAccountJson(request, 1024)) : null;
      const device = this.computer(request);
      if (device === null) throw new AccountHttpError(401, "unauthorized", "This computer is not signed in any more.");
      const { userId, tokenId, computerId } = device, hub = hubs.of(userId)!;
      if (route === "renew") {
        const issued = this.#issue(userId);
        this.revoke(userId, hub.renew(tokenId, issued.tokenId) ?? [issued.tokenId]);
        return accountJson(200, { token: issued.token, expiresAt: issued.expiresAt });
      }
      if (body !== null) { hub.setAccess(computerId, body.access); return accountJson(200, { computerId, access: body.access }); }
      this.revoke(userId, hub.signOut(computerId));
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (error) { return accountFailure(error); }
  }

  #issue(userId: string) { return this.#options.accounts.issueAccessToken(userId, this.#options.config.publicOrigin, Date.now(), { scope: "mcp", preset: "management" }); }

  async #signIn(input: z.output<typeof signInSchema>, address: string): Promise<Response> {
    const { accounts, hubs, root, visitors, onlyVisitors, teams } = this.#options;
    const name = input.username.toLowerCase(), pair = `pair:${address}:${name}`;
    // One address may not try many names, and one name may not be tried from many addresses.
    if (this.#checking >= MAX_CHECKING || !this.#attempts.take([[pair, 10], [`address:${address}`, 40], [`name:${name}`, 60]])) {
      return accountJson(429, { code: "rate_limited", message: "Too many attempts. Try again later." }, { "retry-after": "900" });
    }
    this.#checking += 1;
    try {
      let user: AccountUser;
      if (input.register === undefined) {
        const session = await accounts.login({ username: input.username, password: input.password });
        accounts.logout(session.sessionToken);
        user = session.user;
      } else {
        if (this.#registration === "closed") throw new AccountHttpError(403, "registration_closed", "This server does not take new accounts.");
        const { code = "" } = input.register;
        const byTeam = teams?.codeWorks(code) === true;
        const invite = byTeam ? { spent: () => undefined, giveBack: () => undefined } : claimInvite(root, code);
        if (invite === null) throw new AccountHttpError(403, "invite_invalid", "The invitation code is wrong, used or too old.");
        // A team's code never makes a full account: only whoever runs the server hands those out.
        const visitor = (onlyVisitors || byTeam) && accounts.userByUsername(name) === null && !visitors.has(name);
        try {
          if (visitor) visitors.add(name);
          const session = await accounts.register({ username: input.username, password: input.password, ...(input.register.displayName === undefined ? {} : { displayName: input.register.displayName }) });
          accounts.logout(session.sessionToken);
          user = session.user;
        } catch (error) { invite.giveBack(); if (visitor && accounts.userByUsername(name) === null) visitors.remove(name); throw error; }
        invite.spent();
        // The team may have filled up meanwhile: then the account is there and the code can be tried again.
        if (byTeam) { try { teams!.join(user.userId, code); } catch { /* the person sees no team yet */ } }
        if (!visitors.has(user.username)) try { void Promise.resolve(this.#options.afterRegister?.(user.userId)).catch(() => undefined); } catch { /* prepared again when it is used */ }
      }
      this.#attempts.clear(pair);
      const hub = hubs.of(user.userId);
      if (hub === null) throw new AccountHttpError(403, "account_unavailable", "This account cannot be used on this server.");
      const issued = this.#issue(user.userId);
      const before = hub.signIn(input.computer, issued.tokenId);
      this.revoke(user.userId, before ?? [issued.tokenId]);
      if (before === null) throw new AccountHttpError(409, "too_many_computers", "This account has too many computers. Remove one that is not used any more.");
      return accountJson(input.register === undefined ? 200 : 201, { user, token: issued.token, expiresAt: issued.expiresAt, computerId: input.computer.id, ...(visitors.has(user.username) ? { visitor: true } : {}) });
    } finally { this.#checking -= 1; }
  }
}
