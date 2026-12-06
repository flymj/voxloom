import { AdminService, type RuntimeConfigDispatch } from "../admin/admin-service.ts";
import type { AccountWorkerPool } from "../accounts/worker-manager.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { Registry } from "../storage/registry.ts";
import { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { registryWorkbenchOpener } from "./installation-writes.ts";
import { LIBRARY_INSTALL_TIMEOUT_MS } from "./agent-writes.ts";
import { executeTenantTool } from "./tenant-tools.ts";
import { MCP_INBOUND_PATH, TENANT_INTERNAL_TOOLS, TENANT_TOOLS, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlPrincipal } from "./principal.ts";

export interface TenantToolClient {
  invoke(principal: ControlPrincipal, name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
}

export interface InternalTenantToolClient extends TenantToolClient {
  /** Root only: a tenant tool that is not an MCP tool (the portable-bundle import). Same routing as `invoke`. */
  invokeInternal(principal: ControlPrincipal, name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
}

export interface TenantToolClientOptions {
  /** Null in single-process mode: the tenant Registry is opened in this process. */
  workers: AccountWorkerPool | null;
  paths: VoxLoomPaths;
  runtimeConfig?: RuntimeConfigDispatch;
  /** Platform-level refusal (state the tenant cannot see); runs before any tenant access in both modes. */
  platformRefusal?: (name: string, args: Record<string, unknown>, principal: ControlPrincipal) => ToolOutcome | null;
  /** True only in personal host-env mode; allows localPath library skill installs/updates in direct mode. */
  allowLocalSkillPath?: () => boolean;
  /** Called after every tenant tool call that did not fail, whatever it did (account event stream: "an Agent may have changed"). Never throws into the call. */
  afterCall?: () => void;
}

const WORKER_TIMEOUT_MS = 30_000;
// install_library_skill resolves a link (a clone or a download) in the worker before it answers.
const WORKER_RESPONSE_LIMIT = 1_048_576;
const unavailable = () => toolError("account_service_unavailable", "Account service is unavailable.");

/**
 * Runs the Agent-definition tools against the caller's own account. With a worker pool the call is forwarded to the
 * account's worker as an MCP `tools/call` under the worker's private token plus the trusted principal header (the
 * user's credential never leaves the parent); without one it opens the tenant Registry in-process. Transport failures
 * collapse to one stable code so no path, port or token detail can leak.
 */
export function createTenantToolClient(options: TenantToolClientOptions): InternalTenantToolClient {
  const direct = async (principal: ControlPrincipal, name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    const tenant = prepareAccountTenant(options.paths, principal.userId);
    const registry = Registry.open(tenant.paths.registryDb);
    try {
      const admin = new AdminService({
        registry, workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
        credentials: CredentialStore.open(tenant.paths.credentialsFile), paths: tenant.paths,
        ownerAccountId: principal.userId, ...(options.runtimeConfig === undefined ? {} : { runtimeConfig: options.runtimeConfig }),
      });
      return await executeTenantTool(name, args, principal, {
        admin, accounts: registry.accounts(), ownerAccountId: principal.userId, provisionsRoot: tenant.paths.root,
        workbench: registryWorkbenchOpener(registry, { accountWorker: true }),
        ...(options.allowLocalSkillPath?.() === true ? { allowLocalSkillPath: true } : {}),
      });
    } finally {
      registry.close();
    }
  };

  const viaWorker = async (workers: AccountWorkerPool, principal: ControlPrincipal, name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), name === "install_library_skill" || name === "update_library_skill" || name === "install_agent_skill" ? LIBRARY_INSTALL_TIMEOUT_MS + 10_000 : WORKER_TIMEOUT_MS);
    timer.unref?.();
    try {
      const worker = await workers.ensure(principal.userId);
      const target = new URL(worker.origin);
      if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.port === "" ||
          target.username !== "" || target.password !== "" || target.pathname !== "/" || target.search !== "" || target.hash !== "") return unavailable();
      const response = await fetch(new URL(MCP_INBOUND_PATH, worker.origin), {
        method: "POST",
        headers: {
          authorization: `Bearer ${worker.token}`,
          "x-voxloom-mcp-principal": principal.userId,
          ...(principal.ownerConfirmed === true ? { "x-voxloom-owner-confirmed": "1" } : {}),
          ...(principal.channel === "chat" || principal.channel === "app" ? { "x-voxloom-channel": principal.channel } : {}),
          ...(options.allowLocalSkillPath?.() === true ? { "x-voxloom-allow-local-skill-path": "1" } : {}),
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        signal: abort.signal, redirect: "manual",
      });
      if (response.status !== 200) { await response.body?.cancel(); return unavailable(); }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (reader !== undefined) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > WORKER_RESPONSE_LIMIT) { await reader.cancel(); return unavailable(); }
        chunks.push(item.value);
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { result?: { isError?: unknown; content?: Array<{ text?: unknown }> } };
      const text = rpc.result?.content?.[0]?.text;
      if (typeof text !== "string") return unavailable();
      return { isError: rpc.result?.isError === true, payload: JSON.parse(text) };
    } catch {
      return unavailable();
    } finally {
      clearTimeout(timer);
    }
  };

  const settled = (outcome: ToolOutcome): ToolOutcome => {
    if (!outcome.isError) { try { options.afterCall?.(); } catch { /* a hint, never a failure of the call */ } }
    return outcome;
  };
  return {
    async invokeInternal(principal, name, args) {
      if (!TENANT_INTERNAL_TOOLS.has(name)) return toolError("unknown_tool", "Unknown tool.");
      return settled(options.workers === null ? await direct(principal, name, args) : await viaWorker(options.workers, principal, name, args));
    },
    async invoke(principal, name, args) {
      if (!TENANT_TOOLS.has(name)) return toolError("unknown_tool", "Unknown tool.");
      const refused = options.platformRefusal?.(name, args, principal) ?? null;
      if (refused !== null) return refused;
      return settled(options.workers === null ? await direct(principal, name, args) : await viaWorker(options.workers, principal, name, args));
    },
  };
}
