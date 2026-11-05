import { accountFailure, accountJson, AccountHttpError, readAccountJson } from "../accounts/http.ts";
import type { AccountUser } from "../accounts/store.ts";
import { KnowledgeShareError, type KnowledgeShareService } from "./knowledge-shares.ts";

import type { KnowledgeOfferService } from "./knowledge-offers.ts";

const PREFIX = "/api/auth/v1/knowledge-shares";

export interface KnowledgeSharesHttpOptions {
  auth: { user(request: Request): AccountUser | null };
  service: Pick<KnowledgeShareService, "list" | "create" | "withdraw">;
  origin: string;
  offers?: Pick<KnowledgeOfferService, "list" | "set">;
}

/** Owner API of KnowledgeShares (cookie session). Creation is reachable only for the export and group flows that
 * name the audience; the Console page itself lists and withdraws. Root only. */
export class KnowledgeSharesHttp {
  constructor(private readonly options: KnowledgeSharesHttpOptions) {}

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return null;
    try {
      const user = request.headers.has("authorization") ? null : this.options.auth.user(request);
      if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in to continue.");
      const expected = request.headers.get("x-voxloom-account-id");
      if (expected !== null && expected !== user.userId) {
        throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
      }
      if (request.method === "GET" && path === `${PREFIX}/offers` && this.options.offers) return accountJson(200, { kbs: await this.options.offers.list(user.userId) });
      if (request.method === "GET" && path === PREFIX) return accountJson(200, { shares: this.options.service.list(user.userId) });
      if (request.method === "POST") {
        if (request.headers.get("origin") !== this.options.origin) {
          throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
        }
        if (path === `${PREFIX}/offers` && this.options.offers) {
          const body = await readAccountJson(request) as { kbId?: unknown; discoverable?: unknown } | null;
          if (typeof body?.kbId !== "string" || typeof body?.discoverable !== "boolean") throw new AccountHttpError(400, "invalid_request", "kbId and discoverable are invalid.");
          return accountJson(200, { kb: await this.options.offers.set(user.userId, body.kbId, body.discoverable) });
        }
        if (path === PREFIX) {
          const body = await readAccountJson(request) as { kbIds?: unknown; audience?: unknown; label?: unknown } | null;
          const audience = body?.audience as { kind?: unknown; installationId?: unknown } | undefined;
          if (!Array.isArray(body?.kbIds) || body!.kbIds.some((id) => typeof id !== "string")
            || (body!.label !== undefined && typeof body!.label !== "string")
            || (audience?.kind !== "platform" && !(audience?.kind === "installation" && typeof audience.installationId === "string"))) {
            throw new AccountHttpError(400, "invalid_request", "kbIds, audience and label are invalid.");
          }
          const share = await this.options.service.create(user.userId, {
            kbIds: body!.kbIds as string[],
            audience: audience.kind === "platform" ? { kind: "platform" } : { kind: "installation", installationId: audience.installationId as string },
            ...(body!.label === undefined ? {} : { label: body!.label as string }),
          });
          return accountJson(201, { share });
        }
        const withdraw = /^\/api\/auth\/v1\/knowledge-shares\/([^/]+)\/withdraw$/u.exec(path);
        if (withdraw !== null) {
          const share = await this.options.service.withdraw(user.userId, decodeURIComponent(withdraw[1]!));
          if (share === null) throw new AccountHttpError(404, "not_found", "Not found.");
          return accountJson(200, { share });
        }
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      if (error instanceof KnowledgeShareError) return accountJson(error.status, { code: error.code, message: error.message });
      return accountFailure(error);
    }
  }
}
