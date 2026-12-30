import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import type { PersonalAgentView, PersonalTaskView } from "../accounts/personal-tools/http-contract.ts";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import type { AgentDefinition } from "../domain.ts";
import type { RuntimeImageAttachment } from "../intake/intake-model.ts";
import { agentPayload, McpToolError, ownedAgentPayload, publishedAgentPayload, requireString, type McpPrincipal } from "./catalog.ts";

/**
 * The personal-task operations shared by the MCP tools (execute.ts) and the Agent API (src/agents/api). Both doors
 * project the same core: failures are thrown as McpToolError with the MCP code, and each door maps them to its wire.
 */
export interface TaskOpsAgents {
  list(userId: string): PersonalAgentView[];
  publicList?(userId: string): PersonalAgentView[];
  discoverPublic?(): PersonalAgentView[];
  get(userId: string, ref: { ownerAccountId: string; agentId: string }): PersonalAgentView | null;
  getPublic?(ref: { ownerAccountId: string; agentId: string }): PersonalAgentView | null;
}
export interface TaskCaller { userId: string; anonymous?: boolean; guest?: boolean; /** The credential's preset (McpPrincipal.preset); absent for a session or guest. */ preset?: "usage" | "management" }

export const SUBMIT_FILE_MAX_BYTES = 512 * 1024;
export const SUBMIT_FILES_MAX_TOTAL = 2 * 1024 * 1024;
export const SUBMIT_FILES_MAX = 8;
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/** Validates and decodes submit_task.files; shape errors are invalid_arguments, size violations payload_too_large. */
export function parseSubmitFiles(value: unknown): Array<{ filename: string; mime: string; bytes: Uint8Array }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SUBMIT_FILES_MAX) throw new McpToolError("invalid_arguments", `files must be an array of at most ${SUBMIT_FILES_MAX} items.`);
  let total = 0;
  return value.map((item, index) => {
    const entry = item as Record<string, unknown> | null;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || Object.keys(entry).some(key => !["name", "mediaType", "contentBase64"].includes(key))) {
      throw new McpToolError("invalid_arguments", `files[${index}] must be {name, mediaType, contentBase64}.`);
    }
    const name = requireString(entry.name, `files[${index}].name`, 1, 255);
    if (/[\/\\\u0000-\u001f\u007f]/u.test(name) || name === "." || name === "..") throw new McpToolError("invalid_arguments", `files[${index}].name must not contain path separators.`);
    const mime = requireString(entry.mediaType, `files[${index}].mediaType`, 1, 128);
    if (!MEDIA_TYPE.test(mime)) throw new McpToolError("invalid_arguments", `files[${index}].mediaType must be a type/subtype token.`);
    const encoded = requireString(entry.contentBase64, `files[${index}].contentBase64`, 0, Number.MAX_SAFE_INTEGER);
    if (!BASE64.test(encoded)) throw new McpToolError("invalid_arguments", `files[${index}].contentBase64 must be valid base64.`);
    const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
    if (bytes.byteLength > SUBMIT_FILE_MAX_BYTES) throw new McpToolError("payload_too_large", `files[${index}] exceeds 512 KiB.`);
    total += bytes.byteLength;
    if (total > SUBMIT_FILES_MAX_TOTAL) throw new McpToolError("payload_too_large", "files exceed 2 MiB in total.");
    return { filename: name, mime, bytes };
  });
}

export const RUN_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const RUN_IMAGES_MAX = 8;
export const RUN_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const RUN_IMAGES_MAX_TOTAL = 20 * 1024 * 1024;

/** Validates `POST /runs` `images` (`[{name, mediaType, contentBase64}]`) into the Runtime's image attachments: the Runtime's own limits (8, 8 MiB each, 20 MiB in all), png/jpeg/webp/gif, a plain file name. */
export function parseRunImages(value: unknown): RuntimeImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > RUN_IMAGES_MAX) throw new McpToolError("invalid_arguments", `images must be an array of at most ${RUN_IMAGES_MAX} items.`);
  let total = 0;
  return value.map((item, index) => {
    const entry = item as Record<string, unknown> | null;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || Object.keys(entry).some(key => !["name", "mediaType", "contentBase64"].includes(key))) {
      throw new McpToolError("invalid_arguments", `images[${index}] must be {name, mediaType, contentBase64}.`);
    }
    const name = requireString(entry.name, `images[${index}].name`, 1, 255);
    if (/[\/\\\u0000-\u001f\u007f]/u.test(name) || name === "." || name === ".." || Buffer.byteLength(name, "utf8") > 255) throw new McpToolError("invalid_arguments", `images[${index}].name must not contain path separators.`);
    const mime = requireString(entry.mediaType, `images[${index}].mediaType`, 1, 128);
    if (!(RUN_IMAGE_TYPES as readonly string[]).includes(mime)) throw new McpToolError("invalid_arguments", `images[${index}].mediaType must be one of ${RUN_IMAGE_TYPES.join(", ")}.`);
    const encoded = requireString(entry.contentBase64, `images[${index}].contentBase64`, 1, Number.MAX_SAFE_INTEGER);
    // A flat pattern: the grouped one used for small files can exceed the regex engine's depth on a multi-megabyte string.
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) throw new McpToolError("invalid_arguments", `images[${index}].contentBase64 must be valid base64.`);
    const size = Buffer.from(encoded, "base64").byteLength;
    if (size > RUN_IMAGE_MAX_BYTES) throw new McpToolError("payload_too_large", `images[${index}] exceeds 8 MiB.`);
    total += size;
    if (total > RUN_IMAGES_MAX_TOTAL) throw new McpToolError("payload_too_large", "images exceed 20 MiB in total.");
    return { mime, filename: name, dataBase64: encoded };
  });
}

export interface SubmitTaskInput {
  ref: { ownerAccountId: string; agentId: string };
  input: string;
  idempotencyKey: string;
  team?: { teamId: string; revision: number };
  /** Agent API conversation id (already validated); only for an Agent the caller owns or was granted. */
  conversation?: string;
  /**
   * Set only by the Agent API door (never by `submit_task`): the caller asked for the in-conversation control plane.
   * Honoured only for an owned or granted Agent and a management-preset credential; anything else is refused, not dropped.
   */
  management?: boolean;
  /** Set only by the group chat (src/groups): the turn is group-sourced. Requires `conversation`; never together with `management`. */
  groupChat?: { groupId: string; grantSeq?: number; ownerOnly?: true };
  uploads: Array<{ filename: string; mime: string; bytes: Uint8Array }>;
  /** Vision input for the run (the Agent API's `images`, a group turn's images); the caller has checked the Agent's model takes images. Only for an Agent the caller owns or was granted. */
  images?: readonly RuntimeImageAttachment[];
}

/** Admits a task for an authenticated or guest principal exactly as `submit_task` does: published entry or owned/granted Agent. */
export async function submitTask(
  service: PersonalToolsService, agents: TaskOpsAgents, principal: TaskCaller, args: SubmitTaskInput,
): Promise<PersonalTaskView> {
  const { ref, input, idempotencyKey, team, uploads, conversation, management, groupChat, images } = args;
  if (management === true && (principal.preset !== "management" || principal.anonymous === true || principal.guest === true)) {
    throw new McpToolError("scope_required", "management requires a management-preset credential.");
  }
  const entry = service.mcpEntry(ref.ownerAccountId, ref.agentId);
  // An owner calling their own Agent uses the current owned definition, not a possibly stale published entry.
  const ownerCall = principal.userId === ref.ownerAccountId && principal.anonymous !== true && principal.guest !== true;
  if (entry !== null && !ownerCall) {
    if (conversation !== undefined) throw new McpToolError("invalid_arguments", "conversation is not supported when calling a published entry; call an Agent you own or were granted.");
    if (management === true) throw new McpToolError("invalid_arguments", "management is not supported when calling a published entry; call an Agent you own or were granted.");
    if (uploads.length > 0) throw new McpToolError("invalid_arguments", "files are not supported when calling a published entry; call an Agent you own or were granted.");
    if ((images?.length ?? 0) > 0) throw new McpToolError("invalid_arguments", "images are not supported when calling a published entry; call an Agent you own or were granted.");
    if (principal.guest === true && (entry.audience !== "public" || !entry.anonymousExecution)) {
      throw new McpToolError("anonymous_execution_required", "This entry does not enable anonymous execution. Sign in with a personal mcp-scoped token.");
    }
    const usable = service.mcpEntryUsable(entry, principal.userId, principal.anonymous === true);
    if (!usable.ok) {
      throw usable.reason === "not_granted" ? new McpToolError("not_granted", "This entry is not open to your account. Ask the publisher for a grant.")
        : usable.reason === "anonymous_execution_required" ? new McpToolError("auth_required", "This entry requires a personal token or does not enable anonymous execution.")
        : new McpToolError("not_found", "Published entry not found.");
    }
    try {
      return await service.createMcpEntryTask(principal.userId, entry, {
        agent: { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, revision: entry.agentRevision }, input, idempotencyKey,
        ...(team === undefined ? {} : { team }),
      });
    } catch (error) {
      if (error instanceof PersonalControlError && error.code === "CONFLICT") throw new McpToolError("revision_conflict", "The published entry or Agent changed; reload before submitting.");
      throw error;
    }
  }
  const view = agents.get(principal.userId, ref);
  if (view !== null && view.kind === "a2a" && (images?.length ?? 0) > 0) throw new McpToolError("invalid_arguments", "images are not supported for remote A2A Agents.");
  if (view !== null && view.kind === "a2a") {
    if (team !== undefined) throw new McpToolError("team_unavailable", "Remote A2A Agents do not support teams.");
    if (!view.a2aCardUrl) throw new McpToolError("not_found", "Remote A2A Agent has no card URL configured.");
    try {
      const files = uploads.length === 0 ? [] : service.storeTaskFiles(principal.userId, idempotencyKey, uploads);
      return await service.createA2aDirectTask(principal.userId, {
        agent: { ...ref, revision: view.revision },
        input,
        idempotencyKey,
        target: {
          cardUrl: view.a2aCardUrl,
          auth: view.a2aAuth,
          ...(view.a2aCertPin ? { certPin: view.a2aCertPin } : {}),
          ...(view.a2aAllowPrivate ? { allowPrivate: true } : {}),
          ...(view.a2aPeerPublicKey ? { peerPublicKey: view.a2aPeerPublicKey } : {}),
          ...(view.a2aRelayUrl ? { relayUrl: view.a2aRelayUrl } : {}),
          ...(view.a2aRelayCertPin ? { relayCertPin: view.a2aRelayCertPin } : {}),
        },
        ...(uploads.length === 0 ? {} : { uploads }),
        ...(files.length === 0 ? {} : { files }),
        ...(conversation === undefined ? {} : { conversation }),
      });
    } catch (error) {
      if (error instanceof PersonalControlError && error.code === "CONFLICT") {
        throw new McpToolError("idempotency_conflict", "This idempotencyKey was already used for a different request.");
      }
      throw error;
    }
  }
  if (view === null || view.kind !== "local") {
    const published = agents.getPublic?.(ref) ?? null;
    if (published !== null) {
      throw new McpToolError("not_granted", "This public Agent is discoverable but not granted to you. Ask its owner to grant it to your account or group.");
    }
    throw new McpToolError("not_found", "Agent not found or not callable by this principal.");
  }
  try {
    const files = uploads.length === 0 ? [] : service.storeTaskFiles(principal.userId, idempotencyKey, uploads);
    const created = { agent: { ...ref, revision: view.revision }, input, idempotencyKey, ...(team === undefined ? {} : { team }), ...(files.length === 0 ? {} : { files }) };
    const options = { ...(conversation === undefined ? {} : { conversation }), ...(management === true ? { agentApi: { management: true as const } } : {}), ...(groupChat === undefined ? {} : { groupChat }), ...(images === undefined || images.length === 0 ? {} : { images }) };
    return await (Object.keys(options).length === 0 ? service.createTask(principal.userId, created, "mcp") : service.createTask(principal.userId, created, "mcp", options));
  } catch (error) {
    if (error instanceof PersonalControlError && error.code === "CONFLICT") {
      throw new McpToolError("idempotency_conflict", "This idempotencyKey was already used for a different request.");
    }
    throw error;
  }
}

/**
 * Decides a task's operation approval. An MCP host or app may decide an operation approval, but never the Agent's own
 * configuration proposal or a write-tier MCP confirmation: those require the person's own host/Console decision. The one
 * exception is the Agent API's owner door with a management-preset key (`ownerDoor`): there the person is the app's user.
 * Remote MCP `approve_task` never passes it.
 */
export async function decideTaskApproval(
  service: PersonalToolsService, userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject",
  options: { ownerDoor?: boolean } = {},
): Promise<PersonalTaskView> {
  const task = await service.task(userId, taskId);
  const hostOnly = [...(task.selfApprovals ?? []), ...(task.mcpApprovals ?? [])].some(item => item.approvalId === approvalId);
  if (hostOnly && options.ownerDoor !== true) {
    throw new McpToolError("confirmation_required", "This approval must be decided by the person in the host; an Agent cannot approve its own configuration or a write-tier MCP call.");
  }
  return await service.decideApproval(userId, taskId, approvalId, expectedRevision, decision);
}

export async function cancelTaskView(service: PersonalToolsService, actor: string, taskId: string): Promise<PersonalTaskView> {
  await service.cancelTask(actor, taskId);
  return await service.task(actor, taskId);
}

export function isTerminalTask(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface AgentListContext {
  service: PersonalToolsService;
  agents: TaskOpsAgents;
  ownedAgents?: () => AgentDefinition[];
  ownerLabel?: (ownerAccountId: string) => string | null;
}

/** The `list_agents` rows for a principal: owned, granted, published entries and discoverable-but-not-granted Agents. */
export function listAgentPayloads(context: AgentListContext, principal: McpPrincipal): Array<Record<string, unknown>> {
  const entries = context.service.mcpEntriesVisibleTo(principal.userId, principal.anonymous === true)
    .flatMap(entry => { const agent = context.service.mcpEntryAgent(entry); return agent === null ? [] : [{ entry, agent }]; });
  if (principal.anonymous === true) {
    const published = context.agents.discoverPublic?.() ?? [];
    const entryRefs = new Set(entries.map(item => `${item.entry.ownerAccountId}\u0000${item.entry.agentId}`));
    return [
      ...entries.map(item => publishedAgentPayload(item.entry, item.agent, "", context.ownerLabel?.(item.entry.ownerAccountId), true)),
      ...published.filter(view => !entryRefs.has(`${view.ownerAccountId}\u0000${view.agentId}`))
        .map(view => agentPayload(view, "", { submitTask: false, reason: "anonymous_execution_required" })),
    ];
  }
  const owned = context.ownedAgents?.();
  const usable = context.agents.list(principal.userId);
  const publicOnly = context.agents.publicList?.(principal.userId) ?? [];
  const entryRefs = new Set(entries.map(item => `${item.entry.ownerAccountId}\u0000${item.entry.agentId}`));
  return [
    ...(owned?.filter(agent => !entryRefs.has(`${principal.userId}\u0000${agent.agentId}`))
      .map(agent => ownedAgentPayload(principal.userId, agent, false, context.ownerLabel?.(principal.userId))) ?? []),
    ...usable.filter(view => !entryRefs.has(`${view.ownerAccountId}\u0000${view.agentId}`))
      .filter(view => owned === undefined || view.ownerAccountId !== principal.userId)
      .map(view => agentPayload(view, principal.userId, undefined, context.ownerLabel?.(view.ownerAccountId))),
    ...entries.map(item => publishedAgentPayload(item.entry, item.agent, principal.userId, context.ownerLabel?.(item.entry.ownerAccountId), principal.guest === true)),
    // Discovery of a public Agent is not an invocation grant; say why it cannot be called yet.
    ...publicOnly.filter(view => !entryRefs.has(`${view.ownerAccountId}\u0000${view.agentId}`))
      .map(view => agentPayload(view, principal.userId, { submitTask: false, reason: "not_granted" }, context.ownerLabel?.(view.ownerAccountId))),
  ];
}
