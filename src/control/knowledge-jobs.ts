import { createHash } from "node:crypto";
import type { AccountStore } from "../accounts/store.ts";
import type { DtNode, DtPreview } from "../knowledge/kb-create/orchestrator.ts";
import type { JobView } from "../knowledge/kb-create/progress.ts";
import { ApiError } from "../knowledge/kb-create/service.ts";
import { McpToolError, ok, requireString, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";

/** The slice of KbCreateService the control plane uses. Jobs are account-scoped by the principal's userId. */
export interface KnowledgeJobsPort {
  hasCollector(): boolean;
  create(accountId: string, body: unknown): JobView;
  get(accountId: string, jobId: string): JobView;
  list(accountId: string): { jobs: JobView[] };
  cancel(accountId: string, jobId: string): Promise<JobView>;
  retry(accountId: string, jobId: string): JobView;
  preview(accountId: string, body: unknown, signal: AbortSignal): Promise<DtPreview>;
}

export interface KnowledgeJobDeps {
  /** Null when the deployment has no knowledge-creation service. */
  port: KnowledgeJobsPort | null;
  /** The ROOT (platform) account store: the job store is root-level, so its receipts live beside it, keyed by principal.userId. */
  accounts: Pick<AccountStore, "mcpIdempotencyRecord" | "claimMcpIdempotency" | "completeMcpIdempotency" | "mcpIdempotencyTransaction">;
  signal?: AbortSignal;
}

export const KNOWLEDGE_JOB_TOOLS: ReadonlySet<string> = new Set([
  "preview_dingtalk_knowledge", "create_knowledge_base", "get_knowledge_job", "list_knowledge_jobs", "cancel_knowledge_job", "retry_knowledge_job",
]);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** Progress facts only: never the upload file list, per-file paths, or job context internals. Report entries are counted. */
export function knowledgeJobPayload(view: JobView): Record<string, unknown> {
  return {
    jobId: view.jobId, name: view.name, sourceKind: view.sourceKind, state: view.state, percent: view.percent,
    phases: view.phases.map(({ key, label, state, done, total, unit }) => ({ key, label, state, done, total, unit })),
    kbRef: view.kbRef,
    error: view.error === null ? null : { code: view.error.code, phase: view.error.phase },
    report: view.report === null ? null : { included: view.report.included, omitted: view.report.omitted.length, skipped: view.report.skipped.length },
    agentIds: [...view.agentIds], boundAgentIds: [...view.boundAgentIds],
    ...(view.stalled === true ? { stalled: true } : {}),
    createdAt: view.createdAt, updatedAt: view.updatedAt,
  };
}

function countNode(node: DtNode | undefined): { docs: number; skipped: number } {
  if (node === undefined) return { docs: 0, skipped: 0 };
  if (node.children !== undefined && node.children.length > 0) {
    return node.children.reduce((sum, child) => { const part = countNode(child); return { docs: sum.docs + part.docs, skipped: sum.skipped + part.skipped }; }, { docs: 0, skipped: 0 });
  }
  if (node.skipReason !== undefined) return { docs: 0, skipped: 1 };
  return node.includable ? { docs: 1, skipped: 0 } : { docs: 0, skipped: 0 };
}

function previewPayload(preview: DtPreview): Record<string, unknown> {
  return {
    roots: preview.roots.map(root => ({
      link: root.link, ok: root.ok,
      ...(root.error === undefined ? {} : { error: root.error }),
      ...(root.node === undefined ? {} : { title: root.node.title, type: root.node.type }),
      ...countNode(root.node),
    })),
    totals: { docs: preview.totals.docs, skipped: preview.totals.skipped },
  };
}

function mapApiError(error: ApiError): ToolOutcome {
  switch (error.code) {
    case "job_active": return toolError("knowledge_job_active", "A knowledge job is already running for this account; wait for it or cancel it.");
    case "dws_login_required": case "dws_auth_expired": return toolError("dingtalk_login_required", "The DingTalk login is missing or expired; the account owner must sign in to DingTalk again.");
    case "dingtalk_failed": case "dingtalk_unavailable": return toolError("dingtalk_unavailable", "DingTalk documents are unavailable right now.");
    case "invalid_state": case "upload_incomplete": return toolError("invalid_state", "The job is not in a state that allows this operation.");
    case "not_found": return toolError("not_found", "Knowledge job not found.");
    case "invalid_request": case "unsupported_type": return toolError("invalid_arguments", "The request was not accepted.");
    case "limit_exceeded": {
      const limits = (error.extra as { limits?: unknown }).limits;
      return toolError("invalid_arguments", "The request exceeds a size limit.", limits !== null && typeof limits === "object" ? { limits } : undefined);
    }
    case "insufficient_disk": return toolError("insufficient_disk", "There is not enough free disk space to start this job.");
    default: return toolError("internal_error", "The knowledge operation could not be completed.");
  }
}

function strings(value: unknown, name: string, min: number, max: number, itemMax: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max
    || value.some(item => typeof item !== "string" || item.length < 1 || item.length > itemMax)) {
    throw new McpToolError("invalid_arguments", `${name} must be an array of ${min}-${max} strings (each up to ${itemMax} characters).`);
  }
  return value as string[];
}
const links = (value: unknown): string[] => strings(value, "links", 1, 50, 2048);
function jobId(value: unknown): string {
  const id = requireString(value, "jobId", 36, 36);
  if (!UUID.test(id)) throw new McpToolError("invalid_arguments", "jobId must be a job UUID.");
  return id;
}

export async function executeKnowledgeJobTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: KnowledgeJobDeps): Promise<ToolOutcome> {
  try {
    if (principal.anonymous === true || principal.guest === true || principal.userId === "") return toolError("auth_required", "An authenticated principal is required.");
    // Validate before availability so malformed calls are diagnosed the same everywhere.
    const input = parseInput(name, args);
    const port = deps.port;
    if (port === null) return toolError("unavailable", "Knowledge base creation is unavailable in this deployment.");
    const accountId = principal.userId;
    switch (input.tool) {
      case "preview_dingtalk_knowledge": {
        if (!port.hasCollector()) return toolError("dingtalk_unavailable", "DingTalk documents are unavailable right now.");
        return ok(previewPayload(await port.preview(accountId, { links: input.links }, deps.signal ?? new AbortController().signal)));
      }
      case "get_knowledge_job": return ok(knowledgeJobPayload(port.get(accountId, input.jobId)));
      case "list_knowledge_jobs": return ok({ jobs: port.list(accountId).jobs.map(knowledgeJobPayload) });
      case "cancel_knowledge_job": return ok(knowledgeJobPayload(await port.cancel(accountId, input.jobId)));
      case "retry_knowledge_job": return ok(knowledgeJobPayload(port.retry(accountId, input.jobId)));
      case "create_knowledge_base": return createKnowledgeBase(input, accountId, port, deps);
    }
  } catch (error) {
    if (error instanceof McpToolError) return toolError(error.code, error.message);
    if (error instanceof ApiError) return mapApiError(error);
    return toolError("internal_error", "The knowledge operation could not be completed.");
  }
}

type Input =
  | { tool: "preview_dingtalk_knowledge"; links: string[] }
  | { tool: "create_knowledge_base"; name: string; source: { kind: "dingtalk"; links: string[]; excludeNodeIds: string[] }; agentIds: string[]; idempotencyKey: string }
  | { tool: "get_knowledge_job" | "cancel_knowledge_job" | "retry_knowledge_job"; jobId: string }
  | { tool: "list_knowledge_jobs" };

function parseInput(name: string, args: Record<string, unknown>): Input {
  switch (name) {
    case "preview_dingtalk_knowledge": return { tool: name, links: links(args.links) };
    case "get_knowledge_job": case "cancel_knowledge_job": case "retry_knowledge_job": return { tool: name, jobId: jobId(args.jobId) };
    case "list_knowledge_jobs": return { tool: name };
    case "create_knowledge_base": {
      const source = args.source;
      if (source === null || typeof source !== "object" || Array.isArray(source)) throw new McpToolError("invalid_arguments", "source must be an object.");
      const record = source as Record<string, unknown>;
      if (record.kind !== "dingtalk") throw new McpToolError("invalid_arguments", "source.kind must be dingtalk.");
      return {
        tool: name, name: requireString(args.name, "name", 1, 100),
        source: { kind: "dingtalk", links: links(record.links), excludeNodeIds: record.excludeNodeIds === undefined ? [] : strings(record.excludeNodeIds, "excludeNodeIds", 0, 5000, 256) },
        agentIds: args.agentIds === undefined ? [] : strings(args.agentIds, "agentIds", 0, 50, 128),
        idempotencyKey: requireString(args.idempotencyKey, "idempotencyKey", 1, 200),
      };
    }
    default: throw new McpToolError("unknown_tool", `Unknown tool: ${name}`);
  }
}

function createKnowledgeBase(input: Extract<Input, { tool: "create_knowledge_base" }>, accountId: string, port: KnowledgeJobsPort, deps: KnowledgeJobDeps): ToolOutcome {
  const tool = "create_knowledge_base";
  const requestDigest = createHash("sha256").update(JSON.stringify({ version: 1, name: input.name, source: input.source, agentIds: input.agentIds })).digest("hex");
  const reconciliation = () => toolError("idempotency_reconciliation_required", "The prior outcome or request is unknown; reconcile this key (list_knowledge_jobs) before creating another knowledge base.");
  const replay = (): ToolOutcome | null => {
    const prior = deps.accounts.mcpIdempotencyRecord(accountId, tool, input.idempotencyKey);
    if (prior === null) return null;
    if (prior.requestDigest === null) return reconciliation();
    if (prior.requestDigest !== requestDigest) return toolError("idempotency_conflict", "The idempotencyKey was used with a different knowledge base request.");
    if (prior.response === null || typeof prior.response !== "object" || Array.isArray(prior.response) || Object.keys(prior.response).length === 0) return reconciliation();
    return ok(prior.response);
  };
  const early = replay();
  if (early !== null) return early;
  return deps.accounts.mcpIdempotencyTransaction(() => {
    const current = replay();
    if (current !== null) return current;
    if (!deps.accounts.claimMcpIdempotency(accountId, tool, input.idempotencyKey, Date.now(), requestDigest)) throw new Error("MCP idempotency claim was not persisted");
    // A refusal (for example job_active) escapes and rolls the claim back, so the key stays usable.
    const payload = knowledgeJobPayload(port.create(accountId, { name: input.name, source: input.source, agentIds: input.agentIds }));
    deps.accounts.completeMcpIdempotency(accountId, tool, input.idempotencyKey, payload);
    return ok(payload);
  });
}
