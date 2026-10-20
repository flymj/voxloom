import { z } from "zod";
import { accountFailure, accountJson, AccountHttpError, readAccountJson } from "../accounts/http.ts";
import type { AccountUser } from "../accounts/store.ts";
import type { Registry } from "../storage/registry.ts";
import {
  GRANT_PLATFORM_HOST_ID, GrantFamilySchema,
  type CapabilityGrant, type SkillGrantLevels, type GrantActor, type GrantAudience, type GrantDraft, type GrantFamily, type GrantPatch, type GrantPrincipal, type GrantStatus,
} from "./model.ts";
import { join } from "node:path";
import { SkillLibrary } from "../skills/skill-library.ts";
import { maxSkillLevel } from "../skills/skill-access.ts";
import { GrantConfirmationRequired, GrantError, type GrantAuditRow, type GrantListFilter, type GrantStore } from "./store.ts";

const ADMIN_PREFIX = "/api/admin/v1/grants";
const AUTH_PREFIX = "/api/auth/v1/grants";
const OPERATOR: GrantActor = { kind: "operator" };

/** Phase 1: only the skill family is created through the interface; mcp and plugin stay on the installation's group sharing. */
const ENFORCED_FAMILIES: readonly GrantFamily[] = ["skill"];

/** A request-level failure that is not a store error (bad audience, unenforced family, unknown principal). */
export class GrantRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) { super(message); this.name = "GrantRequestError"; }
}

export type GrantRegistry = Pick<Registry, "getInstallation" | "getDiscovered" | "latestConversationInbox" | "accounts">;

export interface GrantInput {
  family: unknown; principal: unknown; audience: unknown; items: unknown; policy?: unknown; acknowledged?: readonly string[] | undefined;
}

/**
 * Skill levels read from the principals' libraries under the platform data root (platform: the root itself, an
 * account: `users/<id>`). An unreadable or missing library counts as empty.
 */
export function skillGrantLevelsAt(platformRoot: string): SkillGrantLevels {
  const rootOf = (principal: GrantPrincipal): string => principal.kind === "platform" ? platformRoot : join(platformRoot, "users", principal.accountId);
  const entries = (principal: GrantPrincipal) => { try { return SkillLibrary.open(rootOf(principal)).list(); } catch { return []; } };
  return {
    levelOf: (principal, name) => entries(principal).find((entry) => entry.name === name)?.level ?? null,
    library: (principal) => {
      const list = entries(principal);
      const count = (level: string) => list.filter((entry) => entry.level === level).length;
      return { read: count("read"), write: count("write"), high: count("high"), max: maxSkillLevel(...list.map((entry) => entry.level)) };
    },
  };
}

/** Operator-side grant operations shared by the HTTP routes and the CLI. */
export class GrantAdminService {
  constructor(readonly store: GrantStore, private readonly registry: GrantRegistry, private readonly skillLevels?: SkillGrantLevels) {}

  list(filter: { family?: string | undefined; audience?: string | undefined; principal?: string | undefined; status?: string | undefined }): CapabilityGrant[] {
    const f: GrantListFilter = {};
    if (filter.family !== undefined) f.family = parseFamily(filter.family);
    if (filter.status !== undefined) {
      if (!["active", "suspended", "revoked"].includes(filter.status)) throw new GrantRequestError(400, "grant_invalid", "status must be active, suspended or revoked");
      f.status = filter.status as GrantStatus;
    }
    if (filter.audience !== undefined) {
      const id = /^installation:(.+)$/u.exec(filter.audience)?.[1];
      if (id === undefined) throw new GrantRequestError(400, "grant_audience_invalid", "audience must be installation:<id>");
      f.audience = { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref: id };
    }
    if (filter.principal !== undefined) f.principal = parsePrincipal(filter.principal, false);
    return this.store.list(f);
  }

  get(id: string): { grant: CapabilityGrant; audit: GrantAuditRow[] } {
    const grant = this.store.get(id);
    if (grant === null) throw new GrantError("grant_not_found", 404);
    return { grant, audit: this.store.audit(id) };
  }

  create(input: GrantInput): CapabilityGrant {
    const family = parseFamily(input.family);
    assertEnforced(family);
    const principal = parsePrincipal(input.principal, true);
    this.#assertPrincipal(principal);
    const audience = this.#resolveAudience(input.audience);
    const draft = { family, principal, audience, items: input.items } as GrantDraft;
    if (input.policy !== undefined) draft.policy = input.policy as NonNullable<GrantDraft["policy"]>;
    return this.store.create(OPERATOR, draft, { acknowledged: input.acknowledged ?? [], skillLevels: this.skillLevels });
  }

  update(id: string, patch: { items?: unknown; policy?: unknown }, expectedRevision: number, acknowledged: readonly string[] = []): CapabilityGrant {
    const current = this.store.get(id);
    if (current === null) throw new GrantError("grant_not_found", 404);
    assertEnforced(current.family);
    const next: GrantPatch = {};
    if (patch.items !== undefined) next.items = patch.items as NonNullable<GrantPatch["items"]>;
    if (patch.policy !== undefined) next.policy = patch.policy as NonNullable<GrantPatch["policy"]>;
    return this.store.update(OPERATOR, id, next, expectedRevision, { acknowledged, skillLevels: this.skillLevels });
  }

  suspend(id: string, expectedRevision: number): CapabilityGrant { return this.store.suspend(OPERATOR, id, expectedRevision); }
  resume(id: string, expectedRevision: number): CapabilityGrant { return this.store.resume(OPERATOR, id, expectedRevision); }
  revoke(id: string, expectedRevision: number): CapabilityGrant { return this.store.revoke(OPERATOR, id, expectedRevision); }

  #assertPrincipal(principal: GrantPrincipal): void {
    if (principal.kind === "platform") return;
    if (this.registry.accounts().getUser(principal.accountId)?.enabled !== true) {
      throw new GrantRequestError(400, "grant_principal_invalid", "The principal must be an enabled account.", { accountId: principal.accountId });
    }
  }

  /** Installation audiences only: the host is the platform, the epoch the installation's current one, and it must be a DingTalk group. */
  #resolveAudience(raw: unknown): GrantAudience {
    let installationId: string | undefined;
    if (typeof raw === "string") installationId = /^installation:(.+)$/u.exec(raw)?.[1];
    else if (raw !== null && typeof raw === "object") {
      const a = raw as { kind?: unknown; installationId?: unknown };
      if (a.kind === "installation_members" && typeof a.installationId === "string" && a.installationId !== "") installationId = a.installationId;
    }
    if (installationId === undefined) throw new GrantRequestError(400, "grant_audience_invalid", "audience must be {kind:\"installation_members\", installationId}.");
    const installation = this.registry.getInstallation(installationId);
    if (installation === null) throw new GrantRequestError(400, "grant_audience_invalid", "The installation does not exist.", { installationId });
    if (installation.provider !== "dingtalk") throw new GrantRequestError(400, "grant_audience_invalid", "Grants are only available in DingTalk group conversations.", { installationId });
    if (installation.state === "unbound_retained") throw new GrantRequestError(400, "grant_audience_invalid", "The installation is unbound.", { installationId });
    const kind = this.registry.getDiscovered(installation.connectionId, installation.conversationId)?.conversationKind
      ?? this.registry.latestConversationInbox(installation.connectionId, installation.conversationId)?.event.conversationKind;
    if (kind === "direct") throw new GrantRequestError(400, "grant_audience_invalid", "Grants cannot target a direct conversation.", { installationId });
    return { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref: installation.installationId, bindingEpoch: installation.bindingEpoch };
  }
}

function parseFamily(value: unknown): GrantFamily {
  const r = GrantFamilySchema.safeParse(value);
  if (!r.success) throw new GrantRequestError(400, "grant_invalid", "family must be mcp, plugin or skill.");
  return r.data;
}

function assertEnforced(family: GrantFamily): void {
  if (!ENFORCED_FAMILIES.includes(family)) {
    throw new GrantRequestError(400, "grant_family_not_enforced", `Grants of family ${family} are not enforced yet; use the installation's group sharing instead.`, { family });
  }
}

/** `account:<id>`, `platform`, or the object form. `allowObject` also accepts {kind,...}. */
export function parsePrincipal(raw: unknown, allowObject: boolean): GrantPrincipal {
  if (typeof raw === "string") {
    if (raw === "platform") return { kind: "platform" };
    const id = /^account:(.+)$/u.exec(raw)?.[1];
    if (id !== undefined) return { kind: "account", accountId: id };
  } else if (allowObject && raw !== null && typeof raw === "object") {
    const p = raw as { kind?: unknown; accountId?: unknown };
    if (p.kind === "platform") return { kind: "platform" };
    if (p.kind === "account" && typeof p.accountId === "string" && p.accountId !== "") return { kind: "account", accountId: p.accountId };
  }
  throw new GrantRequestError(400, "grant_invalid", "principal must be account:<id> or platform.");
}

/** Stable JSON failure: {code, message, details}. */
export function grantFailure(error: unknown): Response {
  if (error instanceof GrantConfirmationRequired) return accountJson(409, { code: error.code, message: error.message, details: error.details });
  if (error instanceof GrantError) return accountJson(error.status, { code: error.code, message: error.message, details: error.extra });
  if (error instanceof GrantRequestError) return accountJson(error.status, { code: error.code, message: error.message, details: error.details });
  if (error instanceof z.ZodError || error instanceof SyntaxError) return accountJson(400, { code: "invalid_request", message: "One or more fields are invalid.", details: {} });
  return accountFailure(error);
}

const ack = z.array(z.string().max(200)).max(50).optional();
const createSchema = z.object({
  family: z.unknown(), principal: z.unknown(), audience: z.unknown(), items: z.unknown(), policy: z.unknown().optional(), acknowledged: ack,
}).strict();
const updateSchema = z.object({
  items: z.unknown().optional(), policy: z.unknown().optional(), expectedRevision: z.number().int().min(1), acknowledged: ack,
}).strict();
const revisionSchema = z.object({ expectedRevision: z.number().int().min(1) }).strict();

/** `/api/admin/v1/grants*` for the operator on the root console. Returns null for any other path. */
export function createGrantAdminHandler(service: GrantAdminService): (request: Request) => Promise<Response | null> {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== ADMIN_PREFIX && !path.startsWith(`${ADMIN_PREFIX}/`)) return null;
    try {
      const m = /^\/api\/admin\/v1\/grants(?:\/([^/]+)(?:\/(suspend|resume))?)?$/u.exec(path);
      if (m === null) throw new GrantRequestError(404, "not_found", "Not found.");
      const id = m[1] === undefined ? undefined : decodeURIComponent(m[1]);
      const action = m[2];
      const q = url.searchParams;
      const opt = (name: string) => q.get(name) ?? undefined;
      if (id === undefined) {
        if (request.method === "GET") {
          return accountJson(200, { grants: service.list({ family: opt("family"), audience: opt("audience"), principal: opt("principal"), status: opt("status") }) });
        }
        if (request.method === "POST") {
          const body = createSchema.parse(await readAccountJson(request));
          return accountJson(201, { grant: service.create(body as GrantInput) });
        }
      } else if (action === undefined) {
        if (request.method === "GET") return accountJson(200, service.get(id));
        if (request.method === "PUT") {
          const body = updateSchema.parse(await readAccountJson(request));
          return accountJson(200, { grant: service.update(id, body, body.expectedRevision, body.acknowledged ?? []) });
        }
        if (request.method === "DELETE") {
          const raw = q.get("expectedRevision");
          if (raw === null || !/^\d+$/u.test(raw)) throw new GrantRequestError(400, "invalid_request", "expectedRevision is required.");
          return accountJson(200, { grant: service.revoke(id, Number(raw)) });
        }
      } else if (request.method === "POST") {
        const body = revisionSchema.parse(await readAccountJson(request));
        return accountJson(200, { grant: action === "suspend" ? service.suspend(id, body.expectedRevision) : service.resume(id, body.expectedRevision) });
      }
      throw new GrantRequestError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return grantFailure(error);
    }
  };
}

export interface GrantAccountHttpOptions {
  auth: { user(request: Request): AccountUser | null };
  store: GrantStore;
  registry: Pick<Registry, "getInstallation" | "getDiscovered">;
  origin: string;
}

const withdrawSchema = z.object({ expectedRevision: z.number().int().min(1).optional() }).strict();

/** `/api/auth/v1/grants*` for a signed-in account: the grants it lends (it is the principal) and the withdraw action. Root only. */
export class GrantAccountHttp {
  constructor(private readonly options: GrantAccountHttpOptions) {}

  list(accountId: string): Array<CapabilityGrant & { audienceName: string | null }> {
    return this.options.store.list({ principal: { kind: "account", accountId } }).filter((g) => g.status !== "revoked").map((g) => ({ ...g, audienceName: this.#audienceName(g) }));
  }

  #audienceName(grant: CapabilityGrant): string | null {
    if (grant.audience.kind !== "installation_members" || grant.audience.hostAccountId !== GRANT_PLATFORM_HOST_ID) return null;
    try {
      const installation = this.options.registry.getInstallation(grant.audience.ref);
      if (installation === null) return null;
      return this.options.registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId;
    } catch { return null; }
  }

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== AUTH_PREFIX && !path.startsWith(`${AUTH_PREFIX}/`)) return null;
    try {
      const user = request.headers.has("authorization") ? null : this.options.auth.user(request);
      if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in to continue.");
      const expected = request.headers.get("x-voxloom-account-id");
      if (expected !== null && expected !== user.userId) throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
      if (request.method === "GET" && path === AUTH_PREFIX) return accountJson(200, { grants: this.list(user.userId) });
      const withdraw = /^\/api\/auth\/v1\/grants\/([^/]+)\/withdraw$/u.exec(path);
      if (request.method === "POST" && withdraw !== null) {
        if (request.headers.get("origin") !== this.options.origin) throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
        const id = decodeURIComponent(withdraw[1]!);
        const grant = this.options.store.get(id);
        if (grant === null || grant.status === "revoked" || grant.principal.kind !== "account" || grant.principal.accountId !== user.userId) {
          throw new AccountHttpError(404, "not_found", "Not found.");
        }
        const text = (await request.text()).trim();
        const body = withdrawSchema.parse(text === "" ? {} : JSON.parse(text));
        this.options.store.revoke({ kind: "account", accountId: user.userId }, id, body.expectedRevision ?? grant.revision, "withdrawn");
        return new Response(null, { status: 204, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return grantFailure(error);
    }
  }
}
