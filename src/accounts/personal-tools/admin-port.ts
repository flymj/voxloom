/**
 * Parent-side `voxloom_admin` executor: the control-plane tools of S1/S2 run as the run's own account, inside a chat.
 * Eligibility is checked by the caller (`adminRefusal`); this port re-checks that the run is still usable, validates the
 * chat surface, routes Agent-definition tools to the tenant and the rest to the control executor, and turns a
 * capability-widening update into an owner approval. It never throws.
 */
import { agentConfiguration } from "../../control/agent-configuration.ts";
import { chatControlTools, chatOperatorTools, DISCOVERY_TOOLS, invocableTools, parseAgentRef, TENANT_AGENT_TOOLS, toolError, type ControlPrincipal, type ToolOutcome } from "../../control/catalog.ts";
import { searchTools } from "../../control/discovery.ts";
import { declaredFields, fieldsForToolArgs, SECRET_ARGUMENT_MESSAGE, secretInArguments } from "../../control/owner-fields.ts";
import { validateAgainstSchema } from "../../control/schema-validate.ts";
import { gateConfirmTier, GATED_TOOLS } from "../../control/confirm-tier.ts";
import { DEFINITION_FINGERPRINT_RE } from "../../control/agent-definition.ts";
import { executeControlTool, type ControlContext, type ControlProposal } from "../../control/execute.ts";
import { MEMORY_TOOLS } from "../../control/memory-tools.ts";
import type { TenantToolClient } from "../../control/tenant-client.ts";
import {
  ADMIN_RESULT_MAX_BYTES, CHAT_UPDATE_AGENT_KEYS, CHAT_UPDATE_AGENT_REFUSAL, CHAT_UPDATE_TO_AGENT_FIELD, type AdminExecutionPort, type AdminOutcome,
} from "./admin-protocol.ts";
import type { RuntimeFileAttachment } from "../../intake/intake-model.ts";
import { PRIOR_STATE_TOOLS, PRIOR_UNREADABLE_MESSAGE, readPriorState, type PriorState } from "../../control/prior-state.ts";
import { classifiedItems } from "./self-config.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";
import { CHANGE_DECIDED_MESSAGES, type ChangeDecidedStatus } from "./self-protocol.ts";

/** Host text when a standing approval auto-applies a change: the model is told it happened, not that it awaits a card. */
const STANDING_APPLIED_MESSAGE = "已按你设定的常批直接执行这类变更，并留下可撤销的记录；无需再确认。";

/**
 * What became of a Change this port proposed. The call that proposed it WAITS for this, so the model never carries on with work
 * that assumes the owner already agreed.
 */
export interface AdminConfirmation {
  /** A standing approval applied it at once: nothing was asked and nothing waited. */
  standingApplied?: boolean;
  /** The owner's decision, or the ending that replaced one (expiry, cancellation). */
  status: ChangeDecidedStatus;
  /** The refusing tool's own code when the confirmed call failed. */
  failureCode?: string;
  /** What came of the confirmed call, in the tool's own words. */
  report?: string;
}

/** A direct write that was applied: what the host records as a Change receipt (the model learns nothing of it). */
export interface AdminAppliedFacts { tool: string; args: Record<string, unknown>; result: Record<string, unknown>; agentId?: string; /** What the host read just before a simple setter wrote (host-held; never shown to the model). */ prior?: PriorState | null }
export interface AdminReceiptFacts { tool: string; outcome: "applied" | "refused" | "awaiting_approval"; code?: string; agentId?: string; jobId?: string }
export interface AdminPortDeps {
  principal: ControlPrincipal;
  context: () => ControlContext | null;
  tenant: TenantToolClient | null;
  currentAgent: { ownerAccountId: string; agentId: string };
  /** Exact host-authorized current Agent in a private run; omitted for group/public contexts. Never grants access to the publisher's memory. */
  currentMemoryAgent?: ControlContext["currentMemoryAgent"];
  /** The run's own installation when it belongs to the principal's account; null otherwise (Workbench threads are not addressed this way). */
  currentInstallation?: { installationId: string } | null;
  /** The files the person attached to the message that started this run (host snapshots); empty when none. */
  currentFiles?: () => readonly RuntimeFileAttachment[];
  usable: () => Promise<boolean>;
  /** Records an owner approval for `agentId` and resolves when the owner has decided it (or it ended). */
  confirm: (agentId: string, change: FrozenSelfChange) => Promise<AdminConfirmation>;
  /** Records an owner approval for a refused control-plane call; same result as {@link confirm}. */
  proposeControl?: (proposal: ControlProposal, expectedRevision: number) => Promise<AdminConfirmation>;
  /** The run is the owner's own Agent API conversation: config writes go direct (owner present), lifecycle still proposes. */
  ownerInteractive?: boolean;
  receipt: (facts: AdminReceiptFacts) => void;
  /** Records a direct write the model made as an applied Change of this run (origin `model`). Must not throw; the port ignores a failure. */
  record?: (facts: AdminAppliedFacts) => void;
  /** Optional set of control-plane tool names hidden from discovery and invocation in this run (e.g. `connect_account` in host-env mode). */
  excludeTools?: ReadonlySet<string>;
}

const fail = (code: string, message: string, details?: Record<string, unknown>): AdminOutcome => ({ ok: false, code, message, ...(details === undefined ? {} : { details }) });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Re-validates a proposal the executor returned (it is host-built, but the port is the boundary the approval trusts). */
export function proposalOf(value: unknown, tool: string): ControlProposal | null {
  if (!isRecord(value) || value.tool !== tool || !isRecord(value.args) || typeof value.summary !== "string" || !Array.isArray(value.items) || value.items.length === 0) return null;
  const items: ControlProposal["items"] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.key !== "string" || typeof item.label !== "string" || typeof item.before !== "string" || typeof item.after !== "string") return null;
    items.push({ key: item.key, label: item.label, before: item.before, after: item.after });
  }
  // The field declarations come from the catalog, not from whoever built the proposal: a proposal that names others is not accepted.
  const spec = invocableTools().find(item => item.name === tool);
  const rawFields = spec === undefined ? [] : fieldsForToolArgs(spec, value.args);
  const declared = rawFields.length === 0 ? [] : rawFields.map(field => ({ name: field.name, label: field.label, secret: true as const, ...(field.kind === "file" ? { kind: "file" as const } : {}) }));
  if (JSON.stringify(Array.isArray(value.fields) ? value.fields : []) !== JSON.stringify(declared)) return null;
  const definitionFingerprint = typeof value.definitionFingerprint === "string" && DEFINITION_FINGERPRINT_RE.test(value.definitionFingerprint) ? value.definitionFingerprint : undefined;
  return { tool, args: value.args, summary: value.summary, items, ...(declared.length === 0 ? {} : { fields: declared }), ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}), ...(definitionFingerprint === undefined ? {} : { definitionFingerprint }) };
}

export function createAdminPort(deps: AdminPortDeps): AdminExecutionPort {
  // Every tool a chat run may call: its own operations, and the ones reachable only through `invoke`.
  const specs = new Map(invocableTools().map(spec => [spec.name, spec] as const));

  /** The chat port is the chat door: the confirm tier applies to every call that goes through it.
   * Only `update_agent` (non-instructions, non-dryRun) writes directly in an owner-interactive Agent API run;
   * two-phase digest-pinned tools (`install_library_skill`, `attach_agent_skills`, etc.) always propose first. */
  const chatPrincipal: ControlPrincipal = { ...deps.principal, channel: "chat" };

  /**
   * What the model is told once a Change it proposed has ended. A standing approval that applied it directly says so; anything
   * else is the owner's own decision (or the expiry / cancellation that replaced one), never a card the model has to wait on.
   */
  const confirmationOutcome = (confirmed: AdminConfirmation, tool: string, needsApproval: string[], agentId?: string): AdminOutcome => {
    if (confirmed.standingApplied === true) {
      return { ok: true, payload: { status: "applied", effective: "future_run", message: STANDING_APPLIED_MESSAGE } };
    }
    deps.receipt({ tool, outcome: confirmed.status === "applied" ? "applied" : "refused", ...(confirmed.status === "applied" ? {} : { code: confirmed.status }), ...(agentId === undefined ? {} : { agentId }) });
    return { ok: true, payload: {
      status: confirmed.status, effective: "future_run", message: CHANGE_DECIDED_MESSAGES[confirmed.status], needsApproval,
      ...(confirmed.failureCode === undefined ? {} : { failureCode: confirmed.failureCode }),
      ...(confirmed.report === undefined ? {} : { result: confirmed.report }),
    } };
  };

  const run = async (name: string, rawArgs: Record<string, unknown>, signal: AbortSignal, viaInvoke = false): Promise<AdminOutcome> => {
    if (name === "search") return await search(rawArgs);
    if (name === "invoke") return await invoke(rawArgs, signal);
    const spec = specs.get(name);
    if (spec === undefined || deps.excludeTools?.has(name)) return fail("unknown_tool", "未知的账号管理工具。");
    // Platform tools exist only for an operator account's run; the executor repeats the check against a fresh read of the setting.
    if (spec.scope === "operator" && deps.principal.operator !== true) return fail("operator_required", "本账号不是平台 operator，不能使用平台管理。");
    // A tool with owner-supplied fields never takes the secret from a model: a property named like it, or a credential-looking value, is refused.
    if (((spec.fields !== undefined && spec.fields.length > 0) || spec.dynamicFields !== undefined) && secretInArguments(spec, rawArgs, true) !== null) {
      return fail("secret_detected", SECRET_ARGUMENT_MESSAGE);
    }
    if (viaInvoke || spec.firstClass === false) {
      const problem = validateAgainstSchema(rawArgs, spec.inputSchema);
      if (problem !== null) return fail("invalid_arguments", problem);
    }
    // Personal memory addresses the Agent that is answering unless the model names another one of the account's Agents.
    let args = MEMORY_TOOLS.has(name) && rawArgs.agentId === undefined ? { ...rawArgs, agentId: deps.currentAgent.agentId } : rawArgs;
    if ((name === "set_conversation_state" || name === "set_conversation_mode") && rawArgs.installationId === undefined && deps.currentInstallation != null) {
      args = { ...rawArgs, installationId: deps.currentInstallation.installationId };
    }
    if (name === "create_knowledge_base" && isRecord(args.source)) {
      // `upload_from_host` is host-only: the model can never name a path. Only `attachments` is rewritten, from the run's own files.
      if (args.source.kind === "upload_from_host") return fail("invalid_arguments", "source.kind 必须是 dingtalk 或 attachments。");
      if (args.source.kind === "attachments") {
        const files = deps.currentFiles?.() ?? [];
        if (files.length === 0) return fail("invalid_arguments", "no attachments in this message：这条钉钉消息没有附带文件。请让用户把文件和需求放在同一条钉钉消息里发送（工作台暂不支持上传文件）。");
        const taken = new Set<string>();
        const unique = (filename: string): string => {
          const dot = filename.lastIndexOf(".");
          const [stem, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
          let candidate = filename;
          for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${stem} (${n})${ext}`;
          taken.add(candidate.toLowerCase());
          return candidate;
        };
        args = { ...args, source: { kind: "upload_from_host", files: files.map(file => ({ relPath: unique(file.filename), size: file.sizeBytes, sha256: file.sha256, path: file.path })) } };
      }
    }
    if (name === "update_agent") {
      if (Object.keys(args).some(key => !CHAT_UPDATE_AGENT_KEYS.has(key))) return fail("invalid_arguments", CHAT_UPDATE_AGENT_REFUSAL);
    }
    if (name === "delete_agent" || name === "create_agent") {
      // Lifecycle is proposal-only on every chat door: the owner approves create/delete. An owner-interactive run
      // gets the proposal recorded here (same shape as agent_self.propose_*); other doors are refused outright.
      if (deps.ownerInteractive !== true) {
        return fail("admin_lifecycle_proposal_required", "创建/销毁 Agent 不能直写：用 agent_self.propose_create_agent / propose_delete_agent 提案，经所有者批准后执行。");
      }
      const ref = parseAgentRef(args.ref);
      if (name === "delete_agent") {
        if (ref === null || !Number.isSafeInteger(args.expectedRevision)) return fail("invalid_arguments", "delete_agent needs ref and expectedRevision.");
        if (ref.agentId === deps.currentAgent.agentId && ref.ownerAccountId === deps.currentAgent.ownerAccountId) {
          return fail("agent_in_use", "不能删除正在回答的这个 Agent；先停用它，换一个 Agent 再删除。");
        }
        const change: FrozenSelfChange = { kind: "agent_delete", expectedRevision: args.expectedRevision as number,
          patch: { ref: args.ref, reason: typeof args.reason === "string" ? args.reason : "proposed by the Agent in conversation" },
          items: [{ key: "delete", field: "delete", tier: "confirm", before: null, after: null }] };
        const confirmed = await deps.confirm(ref.agentId, change);
        return confirmationOutcome(confirmed, name, ["delete"], ref.agentId);
      }
      if (typeof args.name !== "string" || args.name.trim() === "") return fail("invalid_arguments", "create_agent needs a name.");
      if (args.access !== undefined && args.access !== "off") {
        return fail("invalid_arguments", "access must be off when creating an Agent in conversation; widen access in the app or CLI after creation.");
      }
      const placement = args.placement === undefined ? undefined : typeof args.placement === "string" ? args.placement.trim() : null;
      if (placement === null || (placement !== undefined && (placement === "" || placement.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(placement)))) return fail("invalid_arguments", "placement must be 1-80 characters without control characters.");
      const createConfig = agentConfiguration(args, { preserveNested: true });
      const createItems: FrozenSelfChange["items"] = [{ key: "displayName", field: "displayName", tier: "confirm", before: null, after: args.name }];
      if (typeof args.model === "string") createItems.push({ key: "modelId", field: "modelId", tier: "confirm", before: null, after: args.model });
      if (typeof createConfig.thinkingEffort === "string") createItems.push({ key: "thinkingEffort", field: "thinkingEffort", tier: "confirm", before: null, after: createConfig.thinkingEffort });
      if (Array.isArray(createConfig.knowloomKbs) && createConfig.knowloomKbs.length > 0) createItems.push({ key: "knowloomKbs", field: "knowloomKbs", tier: "confirm", before: [], after: createConfig.knowloomKbs });
      if (Array.isArray(createConfig.mcpServers) && createConfig.mcpServers.length > 0) createItems.push({ key: "mcpServers", field: "mcpServers", tier: "confirm", before: [], after: createConfig.mcpServers });
      if (Array.isArray(createConfig.workspaceDirectories) && createConfig.workspaceDirectories.length > 0) createItems.push({ key: "workspaceDirectories", field: "workspaceDirectories", tier: "confirm", before: [], after: createConfig.workspaceDirectories });
      if (typeof createConfig.memoryModelId === "string") createItems.push({ key: "memoryModelId", field: "memoryModelId", tier: "confirm", before: null, after: createConfig.memoryModelId });
      if (typeof createConfig.backupModelId === "string") createItems.push({ key: "backupModelId", field: "backupModelId", tier: "confirm", before: null, after: createConfig.backupModelId });
      const change: FrozenSelfChange = { kind: "agent_create", expectedRevision: 0, ...(placement === undefined ? {} : { placement }),
        patch: {
          name: args.name,
          ...(typeof args.model === "string" ? { model: args.model } : {}),
          ...(typeof args.instructions === "string" ? { instructions: args.instructions } : {}),
          ...(typeof args.a2aPublished === "boolean" ? { a2aPublished: args.a2aPublished } : {}),
          ...createConfig,
        },
        items: createItems };
      // Check the request the way the create will, before the owner is asked: a field that would be refused comes back to the Agent
      // now, with the reason and the next step, instead of failing after the owner approved it. An Agent created elsewhere (placement)
      // is checked by that engine. `dryRun` asks for the check alone.
      if (placement === undefined && deps.tenant !== null) {
        const { placement: _placement, ...frozen } = change.patch;
        const checked = await deps.tenant.invoke(deps.principal, "create_agent", {
          name: frozen.name, ...(frozen.model === undefined ? {} : { model: frozen.model }), ...(frozen.instructions === undefined ? {} : { instructions: frozen.instructions }),
          ...(frozen.a2aPublished === undefined ? {} : { a2aPublished: frozen.a2aPublished }),
          ...(args.skills === undefined ? {} : { skills: args.skills }),
          configuration: createConfig, idempotencyKey: "dry-run", dryRun: true,
        });
        const body = isRecord(checked.payload) ? checked.payload : {};
        if (checked.isError) {
          const code = typeof body.code === "string" ? body.code : "invalid_arguments";
          if (args.dryRun !== true) deps.receipt({ tool: name, outcome: "refused", code });
          return fail(code, `${typeof body.message === "string" ? body.message : "The Agent cannot be created as requested."}\nNothing was proposed to the owner.`, isRecord(body.details) ? body.details : undefined);
        }
        if (args.dryRun === true) return { ok: true, payload: { dryRun: true, valid: true } };
      }
      if (args.dryRun === true) return fail("unavailable", "The request cannot be checked here; propose it without dryRun.");
      const confirmed = await deps.confirm("", change);
      return confirmationOutcome(confirmed, name, createItems.map(item => item.field));
    }
    // A change to an Agent's instructions that a model proposes is the owner's call on every chat door (D3): standing instructions
    // that injected text rewrote would keep working until someone noticed. Other items keep the classifier's own tier.
    // A standing approval means the host applies the change itself (same receipt/undo as a manual approval); the model must be
    // told "applied", not "awaiting". The apply path records the receipt, so the applied branch adds no duplicate trace note.
    const ownerTier = (items: ReturnType<typeof classifiedItems>) => items === null ? null : items.map(item => item.field === "instructions" ? { ...item, tier: "confirm" as const } : item);
    const proposeAgentChange = async (rawItems: ReturnType<typeof classifiedItems>): Promise<AdminOutcome | null> => {
      const items = ownerTier(rawItems);
      const ref = parseAgentRef(args.ref);
      if (items === null || !items.some(item => item.tier === "confirm") || ref === null || !Number.isSafeInteger(args.expectedRevision)) return null;
      const patch: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(CHAT_UPDATE_TO_AGENT_FIELD)) if (Object.hasOwn(args, key)) patch[field] = args[key];
      const needsApproval = [...new Set(items.filter(item => item.tier === "confirm").map(item => item.field))].slice(0, 16);
      const confirmed = await deps.confirm(ref.agentId, { kind: "agent_config", expectedRevision: args.expectedRevision as number, patch, items });
      return confirmationOutcome(confirmed, name, needsApproval, ref.agentId);
    };
    if (name === "update_agent" && typeof args.instructions === "string" && args.dryRun !== true && args.enabled === undefined && deps.tenant !== null) {
      const preview = await deps.tenant.invoke(chatPrincipal, name, { ...args, dryRun: true });
      if (!preview.isError && isRecord(preview.payload)) {
        const items = classifiedItems(preview.payload.items);
        if (items !== null && items.some(item => item.field === "instructions")) {
          const proposed = await proposeAgentChange(items);
          if (proposed !== null) return proposed;
        }
      }
    }
    // A simple setter is direct because it is undone by writing the previous value back: read it now, immediately before the write. A setting
    // that cannot be read is not written (no way back would break "undoable or confirmed").
    let prior: PriorState | null = null;
    if (PRIOR_STATE_TOOLS.has(name)) {
      const read = await readPriorState(name, args, {
        platform: deps.context()?.platform,
        listConversations: deps.tenant === null ? undefined : () => deps.tenant!.invoke(chatPrincipal, "list_conversations", {}),
        readMcpServer: (serverId) => deps.context()?.service.getMcpServer?.(deps.principal.userId, serverId) ?? null,
        readSchedule: (scheduleId) => deps.context()?.service.schedules().get(deps.principal.userId, scheduleId) ?? null,
      });
      if (read.kind === "unreadable") return fail("unavailable", PRIOR_UNREADABLE_MESSAGE);
      prior = read.prior;
    }
    let outcome: ToolOutcome;
    if (TENANT_AGENT_TOOLS.has(name)) {
      if (deps.tenant === null) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
      const gateContext = deps.context();
      if ((name === "install_library_skill" || name === "update_library_skill" || name === "install_agent_skill") && args.localPath !== undefined && gateContext?.allowLocalSkillPath !== true) {
        return fail("unavailable", "Installing or updating skills from localPath is only available in personal host-env mode.");
      }
      // Tenant tools never reach the control executor, so the confirm tier is decided here, with the root's read of the account.
      let held: ToolOutcome | null = null;
      if (GATED_TOOLS.has(name)) {
        if (gateContext === null) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
        held = gateConfirmTier(name, args, { ...gateContext, principal: chatPrincipal });
      }
      const tenantPrincipal: ControlPrincipal = name === "update_agent" && deps.ownerInteractive === true && args.dryRun !== true && args.instructions === undefined
        ? { ...chatPrincipal, ownerConfirmed: true as const }
        : chatPrincipal;
      outcome = held ?? await deps.tenant.invoke(tenantPrincipal, name, args);
    } else {
      const base = deps.context();
      if (base === null) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
      const binding = deps.currentMemoryAgent;
      const currentMemoryAgent = MEMORY_TOOLS.has(name) && binding !== undefined
        && binding.accountId === deps.principal.userId && binding.accountId === base.principal.userId
        && binding.ownerAccountId === deps.currentAgent.ownerAccountId && binding.agentId === deps.currentAgent.agentId ? binding : undefined;
      // Replace any ambient binding: this call-local authority comes only from this run's host wiring.
      const { currentMemoryAgent: _ambientMemoryAgent, ...baseContext } = base;
      const context: ControlContext = {
        ...baseContext,
        principal: { ...baseContext.principal, channel: "chat" },
        ...(currentMemoryAgent === undefined ? {} : { currentMemoryAgent }),
        ...(base.knowledgeJobs === undefined ? {} : { knowledgeJobs: { ...base.knowledgeJobs, signal, hostFiles: true } }),
      };
      outcome = await executeControlTool(name, args, context);
    }
    const payload = outcome.payload;
    const code = outcome.isError && isRecord(payload) && typeof payload.code === "string" ? payload.code : undefined;
    const write = spec.effect !== "read";
    const idFacts = (): Pick<AdminReceiptFacts, "agentId" | "jobId"> => {
      const ref = parseAgentRef(args.ref);
      const agentId = ref?.agentId ?? (MEMORY_TOOLS.has(name) && typeof args.agentId === "string" ? args.agentId : undefined) ?? (!outcome.isError && isRecord(payload) && typeof payload.agentId === "string" ? payload.agentId
        : !outcome.isError && isRecord(payload) && isRecord(payload.agent) && typeof payload.agent.agentId === "string" ? payload.agent.agentId : undefined);
      const jobId = typeof args.jobId === "string" ? args.jobId : !outcome.isError && isRecord(payload) && typeof payload.jobId === "string" ? payload.jobId : undefined;
      return { ...(agentId === undefined ? {} : { agentId }), ...(jobId === undefined ? {} : { jobId }) };
    };
    // A widening update becomes an owner approval; the model gets fixed host text, never an approval id.
    if (code === "confirmation_required" && name === "update_agent" && isRecord(payload)) {
      const details = isRecord(payload.details) ? payload.details : {};
      const proposed = await proposeAgentChange(classifiedItems(details.items));
      if (proposed !== null) return proposed;
    }
    // Any tool may answer with a structured proposal; the host turns it into an approval that re-runs the call once the owner agrees.
    if (code === "confirmation_required" && isRecord(payload) && deps.proposeControl !== undefined) {
      const proposal = proposalOf(isRecord(payload.details) ? payload.details.proposal : undefined, name);
      if (proposal !== null) {
        const confirmed = await deps.proposeControl(proposal, Number.isSafeInteger(args.expectedRevision) ? args.expectedRevision as number : 0);
        return confirmationOutcome(confirmed, name, proposal.items.map(item => item.label).slice(0, 16), proposal.agentId);
      }
    }
    if (outcome.isError) {
      const known = isRecord(payload) && code !== undefined;
      const message = known && typeof payload.message === "string" ? payload.message : "操作未能完成。";
      const details = known && isRecord(payload.details) ? payload.details : undefined;
      // A refusal for a secret records no argument-derived fact at all (ids included): nothing of the arguments is written.
      if (write) deps.receipt({ tool: name, outcome: "refused", code: code ?? "internal_error", ...(code === "secret_detected" ? {} : idFacts()) });
      return fail(code ?? "internal_error", message, details);
    }
    const result: Record<string, unknown> = isRecord(payload) ? payload : { result: payload };
    if (write) {
      deps.receipt({ tool: name, outcome: "applied", ...idFacts() });
      // The owner's receipt of this direct write; a failure to record never changes what the model is told.
      try { deps.record?.({ tool: name, args, result, ...idFacts(), ...(prior === null ? {} : { prior }) }); } catch { /* the write already happened */ }
    }
    return { ok: true, payload: result };
  };

  /** `search`: the catalog tools this run may call, by a few words and/or an area. Reads nothing of the account. */
  const search = async (rawArgs: Record<string, unknown>): Promise<AdminOutcome> => {
    const found = searchTools(rawArgs, deps.principal.operator === true, deps.excludeTools);
    return found.ok ? { ok: true, payload: found.payload } : fail("invalid_arguments", found.message);
  };

  /**
   * `invoke {tool, args}`: the named catalog tool through exactly the path a first-class call takes (eligibility, operator check, secret
   * rule, confirm tier, receipts), after the arguments are checked against the tool's own catalog schema.
   */
  const invoke = async (rawArgs: Record<string, unknown>, signal: AbortSignal): Promise<AdminOutcome> => {
    const extra = Object.keys(rawArgs).find(key => key !== "tool" && key !== "args");
    if (extra !== undefined) return fail("invalid_arguments", "invoke takes tool and args only.");
    const { tool, args } = rawArgs;
    if (typeof tool !== "string" || tool === "" || tool.length > 64) return fail("invalid_arguments", "tool must be a tool name from search.");
    let parsedArgs: Record<string, unknown> = {};
    if (typeof args === "string") {
      const trimmed = args.trim();
      if (trimmed !== "") {
        let decoded: unknown;
        try { decoded = JSON.parse(trimmed); } catch { return fail("invalid_arguments", "args string must be valid JSON."); }
        if (!isRecord(decoded)) return fail("invalid_arguments", "args must be a JSON object.");
        parsedArgs = decoded;
      }
    } else if (args !== undefined) {
      if (!isRecord(args)) return fail("invalid_arguments", "args must be an object.");
      parsedArgs = args;
    }
    if (DISCOVERY_TOOLS.has(tool) || !specs.has(tool)) return fail("unknown_tool", "未知的账号管理工具；先用 search 查找。");
    return await run(tool, parsedArgs, signal, true);
  };

  return {
    async invoke(name, args, context) {
      try {
        if (!(await deps.usable())) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
        if (context.signal.aborted) return fail("admin_cancelled", "账号管理操作已取消。");
        const result = await run(name, args, context.signal);
        // Oversize results are refused here so the link never carries them.
        if (result.ok && Buffer.byteLength(JSON.stringify(result.payload), "utf8") > ADMIN_RESULT_MAX_BYTES) {
          return fail("result_too_large", "结果过大，请缩小范围（例如按 ref 或 jobId 查询单项）后重试。");
        }
        return result;
      } catch {
        return fail("internal_error", "操作未能完成。");
      }
    },
  };
}
