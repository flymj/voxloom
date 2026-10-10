/**
 * Builds the single general Runtime run of a personal task from the owner's pinned Agent definition.
 * Read-only capabilities (read+write only for an executor-verified dispatch), no host grant and no knowledge installation.
 * Personal tools and saved machine connections get their authority from the parent, never from this input.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tenantRegistryFile } from "../../chat/directory.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readSettings } from "../../config/settings.ts";
import type { AgentDefinition, AgentTeam } from "../../domain.ts";
import { DEFAULT_AGENT_CALL_LIMITS, effectiveCallLimits } from "./agent-call-limits.ts";
import type { GenericRunInput } from "../../runtime/runtime-host.ts";
import { Registry } from "../../storage/registry.ts";
import { readManagedProviderProvisions } from "../provision-connection.ts";
import { buildExecutorModelConfig } from "../../executor/link-server.ts";
import { readPrivateModelRoute, type PrivateModelRoute } from "../private-model-route.ts";
import type { PersonalRequestAgent, PersonalRequestSource } from "./model.ts";
import { resolveDefaultProviderSkillRootsForRoot } from "../../skills/default-provider-skills.ts";
import { selfContextSection, selfOperationStatuses, type SelfContextInput } from "./self-context.ts";

export const PERSONAL_TASK_HOST_NOTE =
  "This is the owner's private task. Personal account actions go through personal_tools; write actions wait for the owner's confirmation in the Console. For multi-step tasks, give concise user-facing progress updates before the next meaningful step and after important findings. State what you are doing, what you found, and what comes next; do not wait until the final answer to communicate. These updates are public task commentary, not hidden reasoning.";

export type ResultDeliveryHint = "selected" | "ambiguous" | "unknown" | "none";

/** Trusted routing metadata only; no addresses, credentials or model-controlled authority. */
export function taskDeliveryHint(source: PersonalRequestSource, destination: ResultDeliveryHint = "none"): string {
  const route = destination === "selected"
    ? "The host has selected an additional result destination and will attempt to copy your final result there, subject to privacy and current authorization."
    : destination === "ambiguous" ? "The additional result destination is ambiguous; ask the user to name it."
    : destination === "unknown" ? "The requested additional result destination was not found or is disabled; explain that limitation."
    : "No additional result destination is selected. Ask for a destination name if the user requests an extra copy; do not guess an endpoint.";
  if (source.provider === "a2a") return `Task return context: source=a2a. This task was started by an external A2A caller. The host returns your final answer, any question for the caller and the task status to the external A2A caller through the protocol, not to a conversation or web task page. Do not search machines, files or webhooks to reply. ${route} Distinguish successful actions, failed or pending actions, and answers awaiting clarification.`;
  if (source.provider === "agent") return `Task return context: source=agent. This task was started by another Agent's call. The host returns your final answer (or a question for the caller) to the calling Agent's task, not to a conversation or web task page. Do not search machines, files or webhooks to reply. ${route} Distinguish successful actions, failed or pending actions, and answers awaiting clarification.`;
  return `Task return context: source=${source.provider}. The host automatically returns public progress, questions and the final response to this task's originating conversation or web task page. The executor's local channel/provisions configuration does not describe this return route. Do not search machines, files or webhooks to reply to the current conversation. ${route} A generated answer is not proof of delivery; only a host delivery receipt proves an extra copy was sent. Distinguish successful actions, failed or pending actions, and answers awaiting clarification. For remote execution, call machines.list and use its exact targetId and configVersion; display names are not IDs. A target lookup failure is not evidence of SSH authentication or network failure.`;
}

/** Which side of a team this run is on; `names` maps `${ownerAccountId}/${agentId}` to a display name (absent: the id is shown). */
export interface PersonalTeamContext { role: "coordinator" | "member"; team: AgentTeam; memberRole?: string; names?: Readonly<Record<string, string>>;
  /** The administrator's global agent_call limits when the run starts; absent: the defaults. */ limits?: { maxChildrenPerTask: number; maxDepth: number } }

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

/**
 * The host-generated team section (design 2026-10-08 §2.2), appended to the instructions after the Agent's own text so the
 * model cannot edit it. Pure, so the Console previews exactly what a run receives.
 */
export function renderTeamInstruction(team: AgentTeam, role: "coordinator" | "member", memberRole?: string, names: Readonly<Record<string, string>> = {}, limits: { maxChildrenPerTask: number; maxDepth: number } = DEFAULT_AGENT_CALL_LIMITS): string {
  if (role === "member") {
    const me = team.members.find(member => member.role === memberRole);
    return [`你在团队「${team.name}」中担任「${memberRole ?? ""}」${me?.brief ? `：${oneLine(me.brief)}` : "。"}`,
      team.policy.allowMemberToMember ? "完成后把结果和产物交回调用你的协调者。" : "结果和产物交回协调者，不要自行调用其他成员。"].join("\n");
  }
  const { maxChildrenPerTask: children, maxDepth: depth } = effectiveCallLimits(limits, team.policy);
  const lines = [`## 团队工作流：${team.name}`, ...(team.description ? [oneLine(team.description)] : []), "",
    `你是这个团队的协调者，${team.policy.restrictCalls ? "只能" : "优先"}通过 agent_call 调用下列成员完成工作，由你拆分任务、汇总结果并对最终答案负责。`, "", "团队成员："];
  team.members.forEach((member, index) => {
    const name = names[`${member.ref.ownerAccountId}/${member.ref.agentId}`] ?? member.ref.agentId;
    lines.push(`${index + 1}. 角色「${member.role}」 Agent：${name}（agent_id=${member.ref.agentId}，owner_account_id=${member.ref.ownerAccountId}）`,
      `   职责：${oneLine(member.brief) || "（未填写）"}`, `   何时调用：${oneLine(member.whenToCall) || "（未填写）"}`, `   期望产出：${oneLine(member.expectedOutputs) || "（未填写）"}`,
      `   建议等待：${member.suggestedWaitSeconds === null ? "按 agent_call.list 给出的 max_task_runtime_seconds 自行设定" : `${member.suggestedWaitSeconds} 秒`}`);
  });
  lines.push("", "调用约定：",
    "- 先用 agent_call.list 确认可调用的成员；每次调用写清楚范围、完成标准和需要的产出。",
    "- 需要传递结构化信息用 data，需要把已有产物交给成员用 artifacts（只传 artifact 的 revision id）；成员产出的文件和结果在返回的 artifacts 中，用 agent_artifacts 读取。",
    "- 需要把某个成员的产物转交给另一个成员（handoff），把它的 revision id 放进下一次调用的 artifacts，并在 message 里说明用途。",
    "- 成员返回 input_required 时先用 agent_call.send_input 回答，答不了再问用户；不要把同一件事重复提交。",
    `- 本团队限额：每个任务最多 ${children} 次子调用，调用深度最多 ${depth} 层。`);
  if (team.instructionsAddendum.trim() !== "") lines.push("", "团队补充说明：", team.instructionsAddendum);
  return lines.join("\n");
}

export type PersonalAgentLoader = (paths: VoxLoomPaths, agent: PersonalRequestAgent) => AgentDefinition | null;

/** Reads the owner's current Agent definition read-only from the registry file TenantAgentDirectory resolves. */
export const loadTenantAgentDefinition: PersonalAgentLoader = (paths, agent) => {
  const file = tenantRegistryFile(paths, agent.ownerAccountId);
  if (file === null) return null;
  const registry = Registry.openReadOnly(file);
  if (registry === null) return null;
  try { return registry.getAgent(agent.agentId); } catch { return null; } finally { registry.close(); }
};

/** Trusted facts for the `关于你自己` section; absent for callers that do not give the run a self capability. */
export interface PersonalSelfOptions {
  /** The initiating user; ownership is `agent.ownerAccountId === userId`. Never rendered. */
  userId: string;
  ownerDisplayName?: string | null;
  machinesAvailable: boolean;
  /** Operations this deployment can perform; defaults to everything the code implements. */
  implementedOperations?: ReadonlySet<string>;
}

export interface PersonalAgentRun {
  /** The self-context inputs behind the injected section; `describe` re-derives ownership and source from the live request. */
  self?: SelfContextInput;
  input: GenericRunInput;
  maxWallSeconds: number;
  privateRoute?: PrivateModelRoute | null;
}

/**
 * Resolves an Agent's configured model to what the executor is dispatched with: shared catalog, then the owner's managed
 * provisions (translated alias), then the owner's private route. Throws the fixed `personal_model_unavailable`.
 */
export function resolveDispatchModel(paths: VoxLoomPaths, ownerAccountId: string, configuredModelId: string): { modelId: string; privateRoute: PrivateModelRoute | null } {
  const file = tenantRegistryFile(paths, ownerAccountId);
  const tenantRoot = file === null ? null : dirname(file);
  let modelId = configuredModelId;
  let foundShared = false;
  const catalog = buildExecutorModelConfig(paths.root).runtimeModels.catalog;
  if (Object.hasOwn(catalog, modelId)) {
    foundShared = true;
  } else {
    for (const managed of tenantRoot === null ? [] : readManagedProviderProvisions(tenantRoot)) {
      const upstream = Object.entries(managed.state.modelIds ?? {}).find(([, id]) => id === modelId)?.[0];
      if (upstream === undefined) continue;
      const target = Object.values(catalog).find(row => row.provider === managed.provision.providerId && row.model === upstream);
      if (!target) throw new Error("personal_model_unavailable");
      modelId = target.id;
      foundShared = true;
      break;
    }
  }
  if (foundShared) return { modelId, privateRoute: null };
  if (tenantRoot === null) throw new Error("personal_model_unavailable");
  const privateRoute = readPrivateModelRoute(tenantRoot, configuredModelId);
  if (privateRoute === null) throw new Error("personal_model_unavailable");
  return { modelId, privateRoute };
}

/** Throws a fixed-code Error (never a path or definition text) when the admitted revision is not runnable. */
export function buildPersonalAgentRun(options: {
  paths: VoxLoomPaths;
  requestId: string;
  correlationId: string;
  agent: PersonalRequestAgent;
  message: string;
  source?: PersonalRequestSource;
  resultDelivery?: ResultDeliveryHint;
  load?: PersonalAgentLoader;
  /**
   * Create the admin-side workspace directory. False when the Agent runs in the executor: it owns the workspace and the
   * admin tree is not touched. The returned `workspaceRoot`/`workspaceId` are then never sent to the executor.
   */
  adminWorkspace?: boolean;
  /**
   * True only for a dispatch the service made through a live executor link whose boundary verification passed at
   * dispatch time. Then the run asks for `["read","write"]`: the executor (which ignores any path from here) grants it
   * only inside its own per-run workspace. Anything else, including in-process test mode, stays `["read"]`. A rehearsal
   * task (演练模式) needs no verified boundary to run, but it only gets `["read","write"]` when the executor is trusted (explicit local mode or a verified isolated boundary).
   */
  executorVerified?: boolean;
  self?: PersonalSelfOptions;
  /** Resolved by the service for this Agent; its section is appended to the instructions (host-side, model-immutable). */
  team?: PersonalTeamContext;
}): PersonalAgentRun {
  const definition = (options.load ?? loadTenantAgentDefinition)(options.paths, options.agent);
  if (definition === null || !definition.enabled || definition.kind !== "local"
    || !definition.capabilityPacks.includes("assistant") || definition.revision !== options.agent.revision) {
    throw new Error("personal_agent_unavailable");
  }
  const workspaceId = `personal-${options.requestId}`;
  const workspaceRoot = join(options.paths.resourceWorkspacesDir, "personal", options.requestId);
  if (options.adminWorkspace !== false) mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const maxWallSeconds = definition.limits.maxTaskRuntimeSeconds ?? 300;
  let modelId = definition.modelId;
  let privateRoute: PrivateModelRoute | null = null;
  if (options.adminWorkspace === false) ({ modelId, privateRoute } = resolveDispatchModel(options.paths, options.agent.ownerAccountId, definition.modelId));
  let self: SelfContextInput | undefined;
  if (options.self !== undefined) {
    const sourceProvider = options.source?.provider ?? "web";
    const owned = options.agent.ownerAccountId === options.self.userId;
    let defaultProviderSkills = false;
    try { defaultProviderSkills = resolveDefaultProviderSkillRootsForRoot(options.paths.root).length > 0; } catch { /* bundle not deployed */ }
    const scheduleId = sourceProvider === "routine" ? /^routine:([0-9a-f-]{36})$/u.exec(options.source?.connectionScope ?? "")?.[1] : undefined;
    self = {
      ...(scheduleId === undefined ? {} : { scheduleId }),
      displayName: definition.displayName, agentId: definition.agentId, revision: definition.revision, modelId,
      thinkingEffort: definition.thinkingEffort ?? null, skillNames: definition.skills.map(skill => skill.name),
      knowledgeBaseCount: definition.knowloomKbs.length, owned, ownerDisplayName: options.self.ownerDisplayName ?? null,
      sourceProvider, machinesAvailable: options.self.machinesAvailable, defaultProviderSkills,
      operations: selfOperationStatuses({ owned, sourceProvider, ...(options.self.implementedOperations === undefined ? {} : { implemented: options.self.implementedOperations }) }),
    };
  }
  return {
    maxWallSeconds,
    privateRoute,
    ...(self === undefined ? {} : { self }),
    input: {
      correlationId: options.correlationId,
      sessionScopeId: `personal:${options.requestId}`,
      workspaceId,
      workspaceRoot,
      instructionRevision: definition.revision,
      agentId: definition.agentId,
      telemetry: { source: "analysis" },
      skills: definition.skills,
      // The definition carries capability packs, not Runtime capabilities; the scheduler uses read-only too.
      requestedCapabilities: options.executorVerified === true ? ["read", "write"] : ["read"],
      instructions: [definition.instructions, PERSONAL_TASK_HOST_NOTE, ...(options.source ? [taskDeliveryHint(options.source, options.resultDelivery)] : []),
        ...(self === undefined ? [] : [selfContextSection(self)]),
        ...(options.team === undefined ? [] : [renderTeamInstruction(options.team.team, options.team.role, options.team.memberRole, options.team.names, options.team.limits)])],
      modelId,
      thinkingEffort: definition.thinkingEffort,
      knowloomKbs: definition.knowloomKbs,
      webAccessEnabled: readSettings(options.paths).webAccessEnabled,
      message: options.message,
      limits: { max_wall_seconds: maxWallSeconds },
      intentMode: "fast",
    },
  };
}
