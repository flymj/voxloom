import { accountFailure, accountJson, AccountHttpError, readAccountJson } from "../accounts/http.ts";
import type { AccountUser } from "../accounts/store.ts";
import { KnowledgeShareError } from "../knowledge/knowledge-shares.ts";
import { AgentExportError, type AgentExportService } from "./agent-export.ts";
import { AGENT_EXPORT_STATES, type AgentExportState } from "./agent-export-store.ts";

const OWNER_PREFIX = "/api/auth/v1/agent-exports";
const ADMIN_PREFIX = "/api/admin/v1/agent-exports";
const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function failure(error: unknown): Response {
  if (error instanceof AgentExportError || error instanceof KnowledgeShareError) return accountJson(error.status, { code: error.code, message: error.message });
  return accountFailure(error);
}

export interface AgentExportsHttpOptions {
  auth: { user(request: Request): AccountUser | null };
  service: Pick<AgentExportService, "preview" | "create" | "list" | "withdraw">;
  origin: string;
}

/** Owner API of Agent exports (cookie session, parent only): preview the assembly, export, list own exports, withdraw. */
export class AgentExportsHttp {
  constructor(private readonly options: AgentExportsHttpOptions) {}

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== OWNER_PREFIX && !path.startsWith(`${OWNER_PREFIX}/`)) return null;
    try {
      const user = request.headers.has("authorization") ? null : this.options.auth.user(request);
      if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in to continue.");
      const expected = request.headers.get("x-voxloom-account-id");
      if (expected !== null && expected !== user.userId) {
        throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
      }
      if (request.method === "GET") {
        if (path === OWNER_PREFIX) return accountJson(200, { exports: this.options.service.list(user.userId) });
        const preview = /^\/api\/auth\/v1\/agent-exports\/preview\/([^/]{1,200})$/u.exec(path);
        if (preview !== null) return accountJson(200, { preview: await this.options.service.preview(user.userId, decodeURIComponent(preview[1]!)) });
      }
      if (request.method === "POST") {
        if (request.headers.get("origin") !== this.options.origin) throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
        if (path === OWNER_PREFIX) {
          const body = await readAccountJson(request) as { agentId?: unknown; knowledgeKbIds?: unknown; note?: unknown } | null;
          if (typeof body?.agentId !== "string" || body.agentId === ""
            || (body.knowledgeKbIds !== undefined && (!Array.isArray(body.knowledgeKbIds) || body.knowledgeKbIds.some((id) => typeof id !== "string")))
            || (body.note !== undefined && typeof body.note !== "string")) {
            throw new AccountHttpError(400, "invalid_request", "agentId, knowledgeKbIds and note are invalid.");
          }
          const view = await this.options.service.create(user.userId, {
            agentId: body.agentId, ...(body.knowledgeKbIds === undefined ? {} : { knowledgeKbIds: body.knowledgeKbIds as string[] }),
            ...(body.note === undefined ? {} : { note: body.note as string }),
          });
          return accountJson(201, { export: view });
        }
        const withdraw = new RegExp(`^${OWNER_PREFIX}/(${ID})/withdraw$`, "u").exec(path);
        if (withdraw !== null) {
          const view = await this.options.service.withdraw(user.userId, withdraw[1]!);
          if (view === null) throw new AccountHttpError(404, "not_found", "Not found.");
          return accountJson(200, { export: view });
        }
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return failure(error);
    }
  }
}

/** Operator API (`/api/admin/v1/agent-exports*`, root only): list, platform models, import, reject. */
export function createAgentExportAdminHandler(
  service: Pick<AgentExportService, "listSubmitted" | "get" | "platformModels" | "import" | "reject">,
): (request: Request) => Promise<Response | null> {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== ADMIN_PREFIX && !path.startsWith(`${ADMIN_PREFIX}/`)) return null;
    try {
      if (request.method === "GET" && path === ADMIN_PREFIX) {
        const state = url.searchParams.get("state");
        if (state !== null && !AGENT_EXPORT_STATES.includes(state as AgentExportState)) throw new AccountHttpError(400, "invalid_request", "state is invalid.");
        return accountJson(200, { exports: service.listSubmitted(state === null ? undefined : state as AgentExportState) });
      }
      if (request.method === "GET" && path === `${ADMIN_PREFIX}/models`) return accountJson(200, { models: service.platformModels() });
      const match = new RegExp(`^${ADMIN_PREFIX}/(${ID})(?:/(import|reject))?$`, "u").exec(path);
      if (match !== null) {
        const [, id, action] = match;
        if (action === undefined && request.method === "GET") {
          const view = service.get(id!);
          if (view === null) throw new AccountHttpError(404, "not_found", "Not found.");
          return accountJson(200, { export: view });
        }
        if (action === "import" && request.method === "POST") {
          const body = await readAccountJson(request) as { modelId?: unknown; backupModelId?: unknown; displayName?: unknown } | null;
          if (body?.backupModelId !== undefined && body.backupModelId !== null && typeof body.backupModelId !== "string") throw new AccountHttpError(400, "invalid_request", "backupModelId must be a model id or null.");
          if ((body?.modelId !== undefined && typeof body.modelId !== "string") || (body?.displayName !== undefined && typeof body.displayName !== "string")) {
            throw new AccountHttpError(400, "invalid_request", "modelId and displayName must be strings.");
          }
          return accountJson(200, service.import(id!, {
            ...(body?.modelId === undefined ? {} : { modelId: body.modelId as string }),
            ...(body?.backupModelId === undefined ? {} : { backupModelId: body.backupModelId as string | null }),
            ...(body?.displayName === undefined ? {} : { displayName: body.displayName as string }),
          }));
        }
        if (action === "reject" && request.method === "POST") {
          const body = await readAccountJson(request) as { reason?: unknown } | null;
          if (body?.reason !== undefined && typeof body.reason !== "string") throw new AccountHttpError(400, "invalid_request", "reason must be a string.");
          return accountJson(200, { export: await service.reject(id!, body?.reason as string | undefined) });
        }
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return failure(error);
    }
  };
}
