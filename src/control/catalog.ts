import { publicAgentProfileOf } from "../accounts/agent-capability.ts";
import type { PersonalAgentView, PersonalTaskView } from "../accounts/personal-tools/http-contract.ts";
import type { AgentDefinition, AgentTeam } from "../domain.ts";
import type { McpEntryView } from "../accounts/personal-tools/mcp-entry-store.ts";
import { GET_SHARED_INSTRUCTIONS, SET_SHARED_INSTRUCTIONS, SHARED_INSTRUCTIONS_MAX, SHARED_INSTRUCTIONS_SCOPE } from "../accounts/personal-tools/shared-instructions.ts";
import { STANDING_TOOL_CLASSES } from "../accounts/personal-tools/standing-approvals.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { agentConfigurationProperties } from "./agent-configuration.ts";
import type { ControlPrincipal, McpPrincipal } from "./principal.ts";

export type { ControlPrincipal, McpPrincipal };

export const MCP_INBOUND_PROTOCOL_VERSION = "2024-11-05";
export const MCP_INBOUND_SERVER_NAME = "voxloom-inbound-mcp";
export const MCP_INBOUND_SERVER_VERSION = "1.0.0";
export const MCP_INBOUND_PATH = "/api/mcp/v1";
/** 4 MiB: room for submit_task.files (2 MiB decoded, base64-encoded) inside one JSON-RPC request. */
export const MCP_MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/** A tool call's business outcome. `isError` maps to MCP `isError`; credentials and paths never enter a payload. */
export interface ToolOutcome { isError: boolean; payload: unknown }

export const ok = (payload: unknown): ToolOutcome => ({ isError: false, payload });
export const toolError = (code: string, message: string, details?: Record<string, unknown>): ToolOutcome =>
  ({ isError: true, payload: { code, message, ...(details === undefined ? {} : { details }) } });

export class McpToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "McpToolError";
  }
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

const refProperty = { type: "string", description: "Stable Agent reference `<ownerAccountId>/<agentId>`." };
const taskIdProperty = { type: "string", minLength: 1, maxLength: 128 };
const receiptProperty = { type: "string", minLength: 1, maxLength: 128, description: "Task-scoped receipt from an anonymous submit_task response; authorizes only that task." };
const skillsProperty = { type: "array", maxItems: 64, items: { type: "object", properties: {
  name: { type: "string", minLength: 1, maxLength: 128 }, digest: { type: "string", pattern: "^[0-9a-f]{64}$" },
}, required: ["name", "digest"], additionalProperties: false } };

const dingtalkLinks = { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1, maxLength: 2048 } };
const jobIdProperty = { type: "string", pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" };

const exportIdProperty = { type: "string", pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" };
const memoryAgentIdProperty = { type: "string", minLength: 1, maxLength: 128, description: "The Agent whose personal memory is addressed; required over MCP, defaults to the current Agent in chat." };
const memoryScopeProperty = { type: "string", enum: ["agent", "person"], description: "agent (default): this Agent's own memory. person: the account's cross-Agent layer (称呼、语言、时区、角色、团队 — non-sensitive preferences and identity facts about the owner); agentId is then not needed." };
const memoryIdProperty = { type: "string", minLength: 1, maxLength: 128 };

const operatorIdProperty = { type: "string", minLength: 1, maxLength: 128 };
const operatorConnectionProperty = { type: "string", minLength: 1, maxLength: 512 };

const TOOL_SPECS: McpToolSpec[] = [
  { name: "server_info", description: "VoxLoom capabilities, protocol version and the authenticated principal.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "list_agents", description: "Agents the principal may use (own and group-granted), with callable facts.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "get_agent", description: "One Agent by its stable reference.", inputSchema: { type: "object", properties: { ref: refProperty }, required: ["ref"], additionalProperties: false } },
  { name: "create_agent", description: "Create an Agent. Omitted model uses the platform default shared model. idempotencyKey is required; reuse it only with the same configuration.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 120 }, model: { type: "string", minLength: 1, maxLength: 200 },
    instructions: { type: "string", minLength: 1, maxLength: 64000 }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
    access: { type: "string", enum: ["off", "registered", "public"] }, a2aPublished: { type: "boolean" },
    placement: { type: "string", minLength: 1, maxLength: 80, description: "placement: only when explicitly deploying the Agent to reside on another Flybots-hosted engine listed by the application; omit to create on this engine (including Agents that access remote machines over SSH). Used by the owner's conversation proposal only." },
    dryRun: { type: "boolean", description: "Check every field without creating anything: the answer lists each field that would be refused, why, and what to do instead." },
    ...agentConfigurationProperties,
  }, required: ["name", "idempotencyKey"], additionalProperties: false } },
  { name: "update_agent", description: "Update an owned Agent's name/model/instructions/resources/workspaceDirectories/limits/continuousTask/a2aPublished with an expected revision. Preview with dryRun. Capability-widening keys wait for the owner's confirmation (or an interactive `voxloom my agent configure` CLI session). In a conversation, a change to instructions is proposed too and applied only after the owner approves the full text. Never retries a conflict.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1, maxLength: 120 },
    model: { type: "string", minLength: 1, maxLength: 200 }, instructions: { type: "string", minLength: 1, maxLength: 64000 },
    access: { type: "string", enum: ["off", "registered", "public"] }, a2aPublished: { type: "boolean" },
    enabled: { type: "boolean", description: "Enable or disable the Agent; send alone, not with other changes." },
    skills: skillsProperty, ...agentConfigurationProperties,
    dryRun: { type: "boolean", description: "Preview configuration changes without applying them; not applicable to enabled." },
  }, required: ["ref", "expectedRevision"], additionalProperties: false } },
  { name: "delete_agent", description: "Delete an Agent owned by the principal. expectedRevision is required. In a conversation the deletion waits for the owner's approval.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["ref", "expectedRevision"], additionalProperties: false } },
  { name: "list_library_skills", description: "The skills installed in the account's skill library that an Agent can be given: name, description and access level (read, write or high). Never paths or file contents.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "attach_agent_skills", description: "Attach skills from the account's skill library to an owned Agent (names from list_library_skills); skills already attached stay. Giving an Agent a skill widens what it can do, so the call is proposed only: it is applied after the owner approves the listed skills. expectedRevision is the Agent revision.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
    skills: { type: "array", minItems: 1, maxItems: 16, items: { type: "string", minLength: 1, maxLength: 128 }, description: "Library skill names to attach." },
  }, required: ["ref", "expectedRevision", "skills"], additionalProperties: false } },
  { name: "install_library_skill", description: "Add skills to the account's skill library, which every Agent of the account can use (and list_library_skills / attach_agent_skills read). source is a Git repository or tree/blob link (optional subdirectory, ref), an https .zip/.tar.gz archive or a raw SKILL.md link; or fromAgent { ref, skill } copies a skill already installed on an owned Agent; or localPath (personal host-env mode only) imports a local directory on the user's machine. Widens every Agent, so the call is proposed only: the owner approves the listed skills, access levels, and canonical path, and exactly those are installed. force replaces a library skill of the same name.", inputSchema: { type: "object", properties: {
    source: { type: "string", minLength: 1, maxLength: 2048 }, subdirectory: { type: "string", minLength: 1, maxLength: 1024 }, ref: { type: "string", minLength: 1, maxLength: 512 },
    fromAgent: { type: "object", properties: { ref: refProperty, skill: { type: "string", minLength: 1, maxLength: 128 } }, required: ["ref", "skill"], additionalProperties: false },
    localPath: { type: "string", minLength: 1, maxLength: 2048, description: "Personal host-env mode only: canonical local skill directory path." },
    force: { type: "boolean" },
  }, additionalProperties: false } },
  { name: "detach_agent_skills", description: "Remove one or more attached skills from an owned Agent without deleting them from the account's skill library. Narrowing is direct and undoable via agent_revision.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
    skills: { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 128 }, description: "Skill names to detach from this Agent." },
  }, required: ["ref", "expectedRevision", "skills"], additionalProperties: false } },
  { name: "inspect_library_skill", description: "Read-only inspection of one skill installed in the account's skill library: metadata, access level, relative file list and bounded SKILL.md content (never host paths).", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["name"], additionalProperties: false } },
  { name: "update_library_skill", description: "Update an existing skill in the account's skill library from source, fromAgent, localPath (personal host-env mode only), or its stored provenance when omitted. Always waits for owner approval with digest and level verification.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 128 },
    source: { type: "string", minLength: 1, maxLength: 2048 }, subdirectory: { type: "string", minLength: 1, maxLength: 1024 }, ref: { type: "string", minLength: 1, maxLength: 512 },
    fromAgent: { type: "object", properties: { ref: refProperty, skill: { type: "string", minLength: 1, maxLength: 128 } }, required: ["ref", "skill"], additionalProperties: false },
    localPath: { type: "string", minLength: 1, maxLength: 2048 },
  }, required: ["name"], additionalProperties: false } },
  { name: "remove_library_skill", description: "Remove one skill from the account's skill library (name from list_library_skills). Agents that were already given it keep their own copy. Cannot be undone, so it is proposed only and applied after the owner approves.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["name"], additionalProperties: false } },
  { name: "install_agent_skill", description: "Install one or more skills directly onto a specific owned local Agent (`ref`), optionally enabling them immediately (default enable=true). Give exactly one of: source (Git repo / tree / blob / archive / SKILL.md link, with optional gitRef and subdirectory), localPath (personal host-env mode only), fromAgent { ref, skill } (copy from another owned Agent), or librarySkill (pin a copy from the account library). Use install_library_skill instead when you want all Agents of the account to share the skill automatically. Always waits for the owner's approval with digest and level verification.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    source: { type: "string", minLength: 1, maxLength: 2048 },
    gitRef: { type: "string", minLength: 1, maxLength: 512, description: "Optional Git branch, tag, or commit hash for source." },
    subdirectory: { type: "string", minLength: 1, maxLength: 1024 },
    fromAgent: { type: "object", properties: { ref: refProperty, skill: { type: "string", minLength: 1, maxLength: 128 } }, required: ["ref", "skill"], additionalProperties: false },
    localPath: { type: "string", minLength: 1, maxLength: 2048, description: "Personal host-env mode only: local skill directory path." },
    librarySkill: { type: "string", minLength: 1, maxLength: 128, description: "Pin a copy of a skill already in the account library onto this Agent." },
    enable: { type: "boolean", description: "Enable the installed skill(s) on the target Agent immediately (default true)." },
    force: { type: "boolean", description: "Replace an existing private skill of the same name on the target Agent." },
  }, required: ["ref"], additionalProperties: false } },
  { name: "list_agent_skills", description: "List one owned local Agent's privately installed skills, enabled/pinned skills, and inherited account-library skills (noting any shadowed library skills). Never exposes host paths.", inputSchema: { type: "object", properties: {
    ref: refProperty,
  }, required: ["ref"], additionalProperties: false } },
  { name: "remove_agent_skill", description: "Remove a privately installed skill from an owned local Agent (detaching it first if enabled). If the same skill exists in the account library, the Agent resumes using the library version. Needs owner approval.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    name: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["ref", "name"], additionalProperties: false } },
  { name: "publish_agent", description: "Publish an owned Agent and the capabilities its owner explicitly shares with callers. expectedRevision is the Agent revision. A first entry may be granted, and narrowing or keeping the existing audience is allowed; widening to registered/public or enabling anonymous execution needs the owner's interactive confirmation.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
    audience: { type: "string", enum: ["granted", "registered", "public"] },
    anonymousExecution: { type: "boolean", description: "Allow real tasks without a personal token; default false." },
    knowledge: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 },
      description: "Owner-authorized KB refs to share; must exactly match the Agent's knowledge references." },
    plugins: { type: "array", maxItems: 64, items: { type: "object", properties: {
      pluginId: { type: "string", minLength: 1, maxLength: 128 }, level: { type: "string", enum: ["read", "write", "high"] },
    }, required: ["pluginId", "level"], additionalProperties: false } },
    mcp: { type: "array", maxItems: 32, items: { type: "object", properties: {
      serverId: { type: "string", minLength: 1, maxLength: 128 },
      tools: { type: "array", minItems: 1, maxItems: 200, items: { type: "object", properties: {
        name: { type: "string", minLength: 1, maxLength: 200 }, level: { type: "string", enum: ["read", "write", "high"] },
      }, required: ["name", "level"], additionalProperties: false } },
    }, required: ["serverId", "tools"], additionalProperties: false } },
  }, required: ["ref", "expectedRevision", "audience"], additionalProperties: false } },
  { name: "unpublish_agent", description: "Withdraw an owned Agent's published entry. expectedRevision is the entry revision.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["ref", "expectedRevision"], additionalProperties: false } },
  { name: "list_agent_entries", description: "Published Agent entries visible to this principal, with their audience and declared capabilities.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "submit_task", description: "Submit durable asynchronous work to an Agent. Returns immediately with a taskId; end the turn after reporting it and do not poll. idempotencyKey is required. Pass teamId and teamRevision together only when the Agent coordinates several teams.", inputSchema: { type: "object", properties: {
    agent: refProperty, input: { type: "string", minLength: 1, maxLength: 64000 }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
    teamId: { type: "string", minLength: 1, maxLength: 128, description: "Team selection from list_teams; requires teamRevision." },
    teamRevision: { type: "integer", minimum: 1, description: "The exact team revision to run under; requires teamId." },
    files: { type: "array", maxItems: 8, description: "Up to 8 files, 512 KiB each / 2 MiB total after decoding, authenticated principals only; they reach the Agent as task attachments.", items: { type: "object", properties: {
      name: { type: "string", minLength: 1, maxLength: 255, description: "File name without path separators." },
      mediaType: { type: "string", maxLength: 128, pattern: "^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$", description: "Media type such as text/plain." },
      contentBase64: { type: "string", description: "Standard base64 of the file bytes." },
    }, required: ["name", "mediaType", "contentBase64"], additionalProperties: false } },
  }, required: ["agent", "input", "idempotencyKey"], additionalProperties: false } },
  { name: "list_teams", description: "Teams coordinated by the principal, with the exact revision submit_task requires. Empty when the principal coordinates none.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "list_loops", description: "Continuous tasks whose source belongs to the principal, newest first.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "control_loop", description: "Pause, resume or stop one continuous task. expectedRevision comes from list_loops; a stale revision is refused.", inputSchema: { type: "object", properties: {
    loopId: { type: "string", minLength: 1, maxLength: 128 },
    expectedRevision: { type: "integer", minimum: 1 },
    action: { type: "string", enum: ["pause", "resume", "stop"] },
  }, required: ["loopId", "expectedRevision", "action"], additionalProperties: false } },
  { name: "get_task", description: "One task owned by the principal. waitSeconds long-polls up to 60 s until the task is terminal or its revision differs from afterRevision; the response has `waited` (ms) and `timedOut`.", inputSchema: { type: "object", properties: { taskId: taskIdProperty, receipt: receiptProperty, waitSeconds: { type: "integer", minimum: 0, maximum: 60 }, afterRevision: { type: "integer", minimum: 1 } }, required: ["taskId"], additionalProperties: false } },
  { name: "list_tasks", description: "The principal's tasks, newest first.", inputSchema: { type: "object", properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 }, filter: { type: "string", enum: ["all", "attention", "running", "done"] }, teamId: { type: "string", minLength: 1, maxLength: 128 },
  }, additionalProperties: false } },
  { name: "task_events", description: "Read a task's run events after a cursor. Use once on request or after a host notice; do not poll in a loop. waitSeconds long-polls up to 60 s until the task is terminal or new events arrive; the response has `waited` (ms) and `timedOut`.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty, receipt: receiptProperty, after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 500 }, waitSeconds: { type: "integer", minimum: 0, maximum: 60 },
  }, required: ["taskId"], additionalProperties: false } },
  { name: "list_task_artifacts", description: "Read-only artifact metadata for one task the principal owns or is assigned; no bytes are returned.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty, receipt: receiptProperty,
  }, required: ["taskId"], additionalProperties: false } },
  { name: "get_task_artifact", description: "Download one task artifact revision up to 1 MiB. Text and JSON are returned as utf8, other media types as base64.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty, receipt: receiptProperty,
    revisionId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["taskId", "revisionId"], additionalProperties: false } },
  { name: "reply_task", description: "Answer a task parked on a question. expectedRevision is required.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty, receipt: receiptProperty, expectedRevision: { type: "integer", minimum: 1 }, message: { type: "string", minLength: 1, maxLength: 4000 },
  }, required: ["taskId", "expectedRevision", "message"], additionalProperties: false } },
  { name: "cancel_task", description: "Cancel a task owned by the principal.", inputSchema: { type: "object", properties: { taskId: taskIdProperty, receipt: receiptProperty }, required: ["taskId"], additionalProperties: false } },
  { name: "revoke_task_receipt", description: "Revoke one anonymous task receipt. The guest session and other task receipts stay valid. Use the receipt itself as authorization.", inputSchema: { type: "object", properties: { receipt: receiptProperty }, required: ["receipt"], additionalProperties: false } },
  { name: "approve_task", description: "Approve or reject a pending approval. expectedRevision is required.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty, expectedRevision: { type: "integer", minimum: 1 }, approvalId: { type: "string", minLength: 1, maxLength: 200 },
    decision: { type: "string", enum: ["approve", "reject"] },
  }, required: ["taskId", "expectedRevision", "approvalId", "decision"], additionalProperties: false } },
  { name: "list_models", description: "Read-only model catalog available to the principal (ids, labels, capabilities, shared marker; never endpoints or keys).", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "test_mcp_server", description: "Read-only readiness check for one configured MCP server: reachability and the tool levels publish_agent can declare. Never returns URLs or credentials.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["serverId"], additionalProperties: false } },
  { name: "add_mcp_server", description: "Add one unauthenticated streamable-HTTP MCP server with a public http or https URL (loopback/private hosts need allowPrivate; write access and private hosts wait for the owner's approval) to the principal's scope. Servers with bearer tokens use add_mcp_server_with_token; secret headers use add_mcp_server_with_headers; OAuth servers use add_oauth_mcp_server; local stdio servers use add_stdio_mcp_server (all through search/invoke). Management preset only.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
    readOnly: { type: "boolean" }, allowPrivate: { type: "boolean" },
  }, required: ["serverId", "label", "url"], additionalProperties: false } },
  { name: "add_mcp_server_with_token", description: "Add one streamable-HTTP MCP server that needs a bearer token (an API key) to the principal's scope. The token is NOT an argument: never ask for it or put it in a message. The owner types it into the approval form in the app, and the server is added only after they approve (write access and a private address are listed there too). Then mount it on an Agent with update_agent mcpServers.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
    readOnly: { type: "boolean" }, allowPrivate: { type: "boolean" },
  }, required: ["serverId", "label", "url"], additionalProperties: false } },
  { name: "add_mcp_server_with_headers", description: "Add one streamable-HTTP MCP server with secret HTTP headers (and optional non-secret headers). Put secret header NAMES in secretHeaderNames only — never ask for or pass secret values as arguments; the owner fills them in the app approval form. Mount on an Agent with update_agent mcpServers afterwards.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
    headers: { type: "object", additionalProperties: { type: "string", maxLength: 2048 } },
    secretHeaderNames: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 64 } },
    readOnly: { type: "boolean" }, allowPrivate: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
  }, required: ["serverId", "label", "url", "secretHeaderNames"], additionalProperties: false } },
  { name: "add_stdio_mcp_server", description: "Personal host-env mode only. Add one local stdio MCP server (spawns command with args on the host). command may be a bare name (resolved on the host PATH); omit cwd (the host runs the server in its own per-server directory). NEVER ask the user for an absolute path, and never ask them to save a key or credential into a file: a secret value goes in secretEnvNames (the env variable NAMES) and a credential FILE (for example GOOGLE_APPLICATION_CREDENTIALS or any *_FILE / *_PATH variable) goes in secretFiles as { name, env }: name is a short file name you choose, env the variable the server reads. The owner types or pastes each secret into the app approval form, the host stores it and sets the variable itself, and you refer to a secret only by its name. Never pass secret values or secret file paths in env or args. Needs the owner's confirmation.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    command: { type: "string", minLength: 1, maxLength: 1024 },
    args: { type: "array", maxItems: 64, items: { type: "string", maxLength: 4096 } },
    cwd: { type: "string", minLength: 1, maxLength: 2048, description: "Optional. Omit it: the host picks the directory. A relative path is resolved inside that directory; an absolute path is used as given." },
    env: { type: "object", additionalProperties: { type: "string", maxLength: 4096 } },
    secretEnvNames: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 64 } },
    secretFiles: { type: "array", maxItems: 8, description: "Credential files the owner supplies in the approval form; the host stores each and sets env to its path when the server starts.", items: { type: "object", properties: {
      name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._-]{1,64}$", description: "A short file name you choose; how you refer to this secret." },
      env: { type: "string", minLength: 1, maxLength: 64, description: "The environment variable the server reads the file path from." },
    }, required: ["name", "env"], additionalProperties: false } },
    readOnly: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
  }, required: ["serverId", "label", "command"], additionalProperties: false } },
  { name: "add_oauth_mcp_server", description: "Add one streamable-HTTP OAuth MCP server. Needs the owner's confirmation. After approval, call start_mcp_oauth to open browser PKCE OAuth authorization, then mount on an Agent with update_agent mcpServers.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    url: { type: "string", minLength: 1, maxLength: 2048 },
    clientId: { type: "string", minLength: 1, maxLength: 256 },
    scopes: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 128 } },
    resource: { type: "string", minLength: 1, maxLength: 2048 },
    authorizationServer: { type: "string", minLength: 1, maxLength: 2048 },
    readOnly: { type: "boolean" }, allowPrivate: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
  }, required: ["serverId", "label", "url"], additionalProperties: false } },
  { name: "start_mcp_oauth", description: "Start a localhost PKCE OAuth browser authorization flow for an already-added OAuth MCP server and return the HTTPS authorizationUrl for the owner to open.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["serverId"], additionalProperties: false } },
  { name: "update_mcp_server", description: "Update an existing MCP server's label, timeoutMs, readOnly, trusted, allowPrivate, or tools policy (allow, deny, confirm, levels). trusted=true runs every allowed tool without per-call confirmation (requires readOnly=false). Widening permissions (readOnly=false, trusted=true, allowPrivate=true, widening tools) waits for the owner's confirmation; narrowing or renaming is direct and undoable.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
    label: { type: "string", minLength: 1, maxLength: 200 },
    readOnly: { type: "boolean" }, trusted: { type: "boolean" }, allowPrivate: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 300000 },
    tools: { type: ["object", "null"], properties: {
      allow: { type: ["array", "null"], maxItems: 128, items: { type: "string", minLength: 1, maxLength: 128 } },
      deny: { type: ["array", "null"], maxItems: 128, items: { type: "string", minLength: 1, maxLength: 128 } },
      confirm: { type: ["array", "null"], maxItems: 128, items: { type: "string", minLength: 1, maxLength: 128 } },
      levels: { type: ["object", "null"], additionalProperties: { type: "string", enum: ["read", "write", "high"] } },
    }, additionalProperties: false },
  }, required: ["serverId"], additionalProperties: false } },
  { name: "remove_mcp_server", description: "Remove one MCP server from the principal's scope. Narrowing is direct; management preset only.", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["serverId"], additionalProperties: false } },
  { name: "rotate_mcp_server_credentials", description: "Replace every credential of one MCP server (bearer token, secret headers, secret env variables, secret files). Nothing secret is an argument and you never ask for or handle a key or file path: the owner types or pastes each new value into the approval form in the app, and the server's credentials are replaced only after they approve. Not for OAuth servers (use start_mcp_oauth).", inputSchema: { type: "object", properties: {
    serverId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["serverId"], additionalProperties: false } },
  { name: "add_dingtalk_webhook_robot", description: "Set up a DingTalk push robot (钉钉 推送 机器人 群机器人 webhook 加签 sign secret notify): a group's custom robot that only posts messages to that one group. Call it straight away with a name the owner will recognise, usually the group's name; an input window then opens for the owner to paste the Webhook address and the signing secret. Never ask for either in the conversation, and never send the owner to a command line. After the owner confirms, a test message is posted to the group and the robot is saved only if it arrives. One robot serves one group: add one per group, each with its own name; using an existing name replaces its Webhook.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 40, description: "How the owner and you refer to this robot, such as the group's name." },
    keyword: { type: "string", minLength: 1, maxLength: 64, description: "Only when the robot's security setting is a custom keyword (自定义关键词): that keyword. Not a secret; it is added to every message." },
  }, required: ["name"], additionalProperties: false } },
  { name: "list_dingtalk_webhook_robots", description: "The DingTalk push robots (钉钉 推送 机器人 webhook) the account has set up, by name. Never returns an address or a secret.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "send_dingtalk_webhook_message", description: "Post one message to a DingTalk group through a push robot (钉钉 推送 机器人 发送 消息 群 webhook) that is set up, chosen by name. The owner sees the whole message and confirms it before it goes out. To reach several groups, call once per robot.", inputSchema: { type: "object", properties: {
    robot: { type: "string", minLength: 1, maxLength: 40, description: "The robot's name from list_dingtalk_webhook_robots." },
    title: { type: "string", minLength: 1, maxLength: 120, description: "Shown in the notification." },
    text: { type: "string", minLength: 1, maxLength: 18000, description: "Markdown body. Images and HTML are removed." },
    links: { type: "array", maxItems: 3, items: { type: "object", properties: {
      title: { type: "string", minLength: 1, maxLength: 40 }, url: { type: "string", minLength: 1, maxLength: 2000 },
    }, required: ["title", "url"], additionalProperties: false }, description: "Up to three public HTTPS links shown as buttons." },
  }, required: ["robot", "title", "text"], additionalProperties: false } },
  { name: "remove_dingtalk_webhook_robot", description: "Remove a DingTalk push robot (钉钉 推送 机器人 webhook) and delete its stored Webhook and secret. The robot in the DingTalk group itself stays until the owner deletes it there.", inputSchema: { type: "object", properties: {
    robot: { type: "string", minLength: 1, maxLength: 40 },
  }, required: ["robot"], additionalProperties: false } },
  { name: "add_dingtalk_chat_robot", description: "Set up a DingTalk conversation robot (钉钉 对话 聊天 问答 机器人 @ 群 应用 AppKey AppSecret Client ID Client Secret stream bot): the robot of an internal DingTalk app that answers when somebody @-mentions it, with one of the owner's own Agents and that Agent's model. Call it straight away with a name and the Agent; an input window then opens for the owner to paste the app's Client ID and Client Secret. Never ask for either in the conversation, and never send the owner to a command line. One robot serves any number of groups, and what is said in one group stays there. People in a group can only talk to it. Using an existing name replaces its keys and its Agent.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 40, description: "How the owner and you refer to this robot." },
    agent: { type: "string", minLength: 1, maxLength: 128, description: "Which of the owner's own Agents answers: its agentId or exact name. Use the one the owner named; ask when it is not clear." },
  }, required: ["name", "agent"], additionalProperties: false } },
  { name: "list_dingtalk_chat_robots", description: "The DingTalk conversation robots (钉钉 对话 机器人) of the account: which Agent answers, whether the robot is connected and why not, its groups, and why the newest message of a group got no answer. Never returns a key.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_dingtalk_chat_robot_agent", description: "Let another of the owner's own Agents answer for a DingTalk conversation robot (钉钉 对话 机器人 换 Agent 模型). Its groups start over with the new Agent; the earlier record stays readable.", inputSchema: { type: "object", properties: {
    robot: { type: "string", minLength: 1, maxLength: 40, description: "The robot's name from list_dingtalk_chat_robots." },
    agent: { type: "string", minLength: 1, maxLength: 128, description: "The Agent's agentId or exact name." },
  }, required: ["robot", "agent"], additionalProperties: false } },
  { name: "remove_dingtalk_chat_robot", description: "Remove a DingTalk conversation robot (钉钉 对话 机器人): it stops answering and its stored keys are deleted. The app in DingTalk itself stays until the owner deletes it there.", inputSchema: { type: "object", properties: {
    robot: { type: "string", minLength: 1, maxLength: 40 },
  }, required: ["robot"], additionalProperties: false } },
  { name: "add_friend", description: "Ask somebody to be the owner's friend (加好友 添加好友 好友申请 add friend contact), so that the two can write to each other and be in groups together. Call it straight away with the username; the owner approves it before it is sent, and the other person then accepts or declines.", inputSchema: { type: "object", properties: {
    friend: { type: "string", minLength: 1, maxLength: 320, description: "The person's exact username, or username@server-address (ann@192.168.1.20) when they are on another server than the owner. Never guessed." },
    note: { type: "string", minLength: 1, maxLength: 140, description: "A line for the other person to read with the request." },
  }, required: ["friend"], additionalProperties: false } },
  { name: "list_friends", description: "The owner's friends, the waiting friend requests in both directions (好友列表 好友申请), and the address others add the owner by (好友地址). Names and notes were written by other people.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "answer_friend_request", description: "Accept or decline (接受 同意 通过 拒绝) a friend request (好友申请) that somebody sent the owner.", inputSchema: { type: "object", properties: {
    request: { type: "string", minLength: 1, maxLength: 128, description: "The request's id from list_friends." },
    answer: { type: "string", enum: ["accept", "decline"] },
  }, required: ["request", "answer"], additionalProperties: false } },
  { name: "list_knowledge_bases", description: "Knowledge sources and bases currently visible to the principal, with their queryable refs.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "query_knowledge", description: "Query one already-visible knowledge base with the principal's authorized source.", inputSchema: { type: "object", properties: {
    ref: { type: "string", minLength: 1, maxLength: 512 }, question: { type: "string", minLength: 1, maxLength: 8000 },
  }, required: ["ref", "question"], additionalProperties: false } },
  { name: "list_mcp_servers", description: "Read-only MCP servers configured by the principal.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "preview_dingtalk_knowledge", description: "Read-only preview of DingTalk document links before creating a knowledge base: per root link, its title, type and counts of includable and skipped documents. Needs the account's DingTalk login.", inputSchema: { type: "object", properties: {
    links: dingtalkLinks,
  }, required: ["links"], additionalProperties: false } },
  { name: "create_knowledge_base", description: "Start a background job that builds a knowledge base from DingTalk documents (source.kind dingtalk) or from the files the person attached to the current DingTalk message (source.kind attachments; chat only, supported documents, source code and zip). Returns a job snapshot immediately (a replay of the same idempotencyKey returns that stored snapshot; use get_knowledge_job for progress, do not poll in a loop). One active job per account. idempotencyKey is required; reuse it only with the same request.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 100 },
    source: { type: "object", properties: {
      kind: { type: "string", enum: ["dingtalk", "attachments"], description: "dingtalk: DingTalk document links. attachments: the files the person attached to the current DingTalk message (chat only; Workbench has no file upload yet); links must then be omitted." }, links: dingtalkLinks,
      excludeNodeIds: { type: "array", maxItems: 5000, items: { type: "string", minLength: 1, maxLength: 256 } },
    }, required: ["kind"], additionalProperties: false },
    agentIds: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 128 } },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
  }, required: ["name", "source", "idempotencyKey"], additionalProperties: false } },
  { name: "get_knowledge_job", description: "Current state, percent and phases of one knowledge job of the principal. Use once on request, not in a loop.", inputSchema: { type: "object", properties: { jobId: jobIdProperty }, required: ["jobId"], additionalProperties: false } },
  { name: "list_knowledge_jobs", description: "The principal's recent knowledge jobs, newest first.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "cancel_knowledge_job", description: "Cancel a running knowledge job.", inputSchema: { type: "object", properties: { jobId: jobIdProperty }, required: ["jobId"], additionalProperties: false } },
  { name: "retry_knowledge_job", description: "Retry a failed knowledge job from where it stopped.", inputSchema: { type: "object", properties: { jobId: jobIdProperty }, required: ["jobId"], additionalProperties: false } },
  { name: "list_knowledge_shares", description: "The knowledge bases this account lends to the platform or to a group (read-only retrieval): receiver, KB ids and state. Never returns credentials.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "withdraw_knowledge_share", description: "Withdraw one of this account's knowledge shares. The receiver loses retrieval access immediately and its read token is deleted.", inputSchema: { type: "object", properties: { shareId: { type: "string", minLength: 1, maxLength: 64 } }, required: ["shareId"], additionalProperties: false } },
  { name: "export_agent_to_operator", description: "Hand a SNAPSHOT of one of this account's local Agents to the platform operator (instructions, service profile, model, thinking effort, limits, skills as archives, MCP server configuration). Credentials, tokens and private model routes are never included: the result lists what the operator will still have to supply in `missing`. Knowledge bases are NOT included unless named in knowledgeKbIds (each must be one of the account's own KBs; naming any needs the owner's confirmation and lends read-only retrieval to the platform). A later change to the Agent is not synced; export again.", inputSchema: { type: "object", properties: {
    agentId: { type: "string", minLength: 1, maxLength: 128 }, knowledgeKbIds: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 200 } },
    note: { type: "string", maxLength: 1000 },
  }, required: ["agentId"], additionalProperties: false } },
  { name: "list_agent_exports", description: "This account's Agent exports with their state (submitted, imported, withdrawn, rejected), the operator's platform Agent id once imported, and what is still missing. Never returns credentials.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "withdraw_agent_export", description: "Take back an Agent export the operator has not imported yet; its knowledge share is withdrawn with it.", inputSchema: { type: "object", properties: { exportId: exportIdProperty }, required: ["exportId"], additionalProperties: false } },
  { name: "preview_a2a_agent", description: "Read-only preview of an external A2A Agent Card URL before importing it: validates outbound address policy and optional TLS SHA-256 certificate pin (`certPin`) and returns the peer name, description, skills, streaming capability, auth mode and private-LAN flag. Never accepts a secret token.", inputSchema: { type: "object", properties: {
    cardUrl: { type: "string", minLength: 1, maxLength: 2048 },
    certPin: { type: "string", minLength: 64, maxLength: 96, description: "Optional 64-character SHA-256 hex certificate fingerprint for pinned HTTPS peers." },
    allowPrivate: { type: "boolean", description: "Set true only when intentionally reaching a trusted private/LAN address." },
  }, required: ["cardUrl"], additionalProperties: false } },
  { name: "import_a2a_agent", description: "Import an unauthenticated external A2A peer as a local `kind: \"a2a\"` Agent (`a2aAuth: \"none\"`). For peers requiring a bearer key, use `import_a2a_agent_with_key` (never put a key in arguments). Needs the owner's approval.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    cardUrl: { type: "string", minLength: 1, maxLength: 2048 },
    certPin: { type: "string", minLength: 64, maxLength: 96 },
    allowPrivate: { type: "boolean" },
    description: { type: "string", maxLength: 600 },
    skills: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 200 } },
  }, required: ["name", "cardUrl"], additionalProperties: false } },
  { name: "import_a2a_agent_with_key", description: "Import an external A2A peer requiring a Bearer key as a `kind: \"a2a\"` Agent (`a2aAuth: \"bearer\"`). The access key is NOT an argument: never ask for it or put it in a message. The owner enters it into the approval form in the app.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    cardUrl: { type: "string", minLength: 1, maxLength: 2048 },
    certPin: { type: "string", minLength: 64, maxLength: 96 },
    allowPrivate: { type: "boolean" },
    description: { type: "string", maxLength: 600 },
    skills: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 200 } },
  }, required: ["name", "cardUrl"], additionalProperties: false } },
  { name: "refresh_a2a_agent", description: "Refresh an owned `kind: \"a2a\"` Agent's description and advertised A2A skills from its configured Agent Card URL.", inputSchema: { type: "object", properties: {
    ref: refProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["ref"], additionalProperties: false } },
  { name: "list_a2a_invites", description: "List A2A sharing invites (scoped `a2a` keys) issued by this account with agent ref, expiry, lastUsedAt and revokedAt. Never returns plaintext keys.", inputSchema: { type: "object", properties: {
    agentRef: refProperty,
  }, additionalProperties: false } },
  { name: "revoke_a2a_invite", description: "Revoke one issued A2A sharing invite (`tokenId` from `list_a2a_invites`) so remote callers using it are immediately refused. Needs the owner's approval.", inputSchema: { type: "object", properties: {
    tokenId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["tokenId"], additionalProperties: false } },
  { name: "list_memories", description: "List the entries of this account's personal memory for one Agent (excerpts only); scope person lists the cross-Agent layer. status active (default), pending (awaiting confirmation) or all. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, status: { type: "string", enum: ["active", "pending", "all"] }, limit: { type: "integer", minimum: 1, maximum: 500 },
  }, additionalProperties: false } },
  { name: "memory_metrics", description: "Counts and recent usage of this account's personal memory for one Agent: entries by class, additions, injections and most-used entries of the last 7 days. Read-only. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty,
  }, additionalProperties: false } },
  { name: "get_memory", description: "Read one personal memory entry in full (up to 64k characters). In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, candidateId: memoryIdProperty,
  }, required: ["candidateId"], additionalProperties: false } },
  { name: "remember", description: "Remember one fact or preference in this account's personal memory for an Agent, as the owner (confirmed immediately); scope person stores a non-sensitive preference or identity fact about the owner (name, language, time zone, role, team) for every Agent, otherwise refused with person_scope_refused. A credential-like text is refused with secret_detected. Permission or credential statements are refused. The memory affects future runs only. idempotencyKey is required; a replay returns the same entry. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, text: { type: "string", minLength: 1, maxLength: 4000 }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200 },
  }, required: ["text", "idempotencyKey"], additionalProperties: false } },
  { name: "recall_memory", description: "Search this account's personal memory for one Agent (confirmed entries, observations and outcome records). Read-only.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, query: { type: "string", minLength: 1, maxLength: 2000 }, limit: { type: "integer", minimum: 1, maximum: 20 },
  }, required: ["query"], additionalProperties: false } },
  { name: "retire_memory", description: "Withdraw one personal memory entry so later runs stop using it; restore_memory brings it back. expectedRevision comes from list_memories/get_memory.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, candidateId: memoryIdProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["candidateId", "expectedRevision"], additionalProperties: false } },
  { name: "restore_memory", description: "Bring a retired personal memory entry back into use.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, candidateId: memoryIdProperty,
  }, required: ["candidateId"], additionalProperties: false } },
  { name: "forget_memory", description: "IRREVERSIBLE: permanently erase one personal memory entry's text (the forget epoch advances and running conversations are renewed). It cannot be restored; the fact must be remembered again. In chat, get the user's explicit confirmation first. expectedRevision comes from list_memories/get_memory.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, scope: memoryScopeProperty, candidateId: memoryIdProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["candidateId", "expectedRevision"], additionalProperties: false } },
  { name: "list_skill_candidates", description: "List the skill drafts Dream made from this Agent's recurring procedure memories (pending and adopted), with their SKILL.md text and source memory codes. Read-only. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty,
  }, additionalProperties: false } },
  { name: "promote_skill_candidate", description: "Adopt one pending skill draft: it is installed into the account's skill library (access level read) but NOT enabled on any Agent; attach it to an Agent afterwards with attach_agent_skills. Only after the user agrees. candidateId comes from list_skill_candidates. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, candidateId: memoryIdProperty,
  }, required: ["candidateId"], additionalProperties: false } },
  { name: "dismiss_skill_candidate", description: "Dismiss one pending skill draft the user does not want: it is not offered again and no longer appears in list_skill_candidates. Only after the user declines it. candidateId comes from list_skill_candidates. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, candidateId: memoryIdProperty,
  }, required: ["candidateId"], additionalProperties: false } },
  { name: "propose_skill_revision", description: "Propose a change to a skill in the user's OWN skill library after the user corrected how you carried it out and the correction is a lasting rule: skill is its name, reason is what the user said should change (max 300 chars), body is the complete revised SKILL.md body WITHOUT frontmatter (the host keeps the skill's name, description and access level; max 8000 chars). It only stores a draft the owner reviews and adopts; nothing is installed or overwritten, and a new proposal replaces the pending one for the same skill. Built-in, plugin, group-shared and other accounts' skills cannot be revised. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, skill: { type: "string", minLength: 1, maxLength: 128 }, reason: { type: "string", minLength: 1, maxLength: 300 }, body: { type: "string", minLength: 1, maxLength: 8000 },
  }, required: ["skill", "reason", "body"], additionalProperties: false } },
  { name: "revert_skill_revision", description: "Put back the previous SKILL.md of an adopted skill revision (candidateId from list_skill_candidates, state promoted, kind revision). Refused when the skill was changed after the revision was adopted. Only when the user asks to undo the revision. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, candidateId: memoryIdProperty,
  }, required: ["candidateId"], additionalProperties: false } },
  { name: "dream_report", description: "Last night's Dream of this Agent's personal memory: when it ran and whether it worked, what it learned, merged, replaced or withdrew, the memories waiting for the owner's review (a confirmed memory the owner later contradicted) and suggested for confirmation (cited often, never corrected), new skill drafts, the cited-rate trend of the last 14 nights, and whether a manual run is allowed now. Read-only. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty,
  }, additionalProperties: false } },
  { name: "dream_decide", description: "Decide on the group part of a Dream report (dream_report -> groups): approve = the Agent remembers that entry (it enters its memory as confirmed, with its origin group and provenance), reject = it stays in the group's notebook (an entry already on probation is withdrawn). reportId is dream_report groups.reportId; each decision names a candidateId of that report. groupPolicy never also stops this Agent from proposing anything from the group again (groupId, or the groups of the decisions). Only when the owner decides; a model never approves for them. Refused entries come back with an error code (group_stays_here, owner_never, group_unavailable, ...). In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, reportId: { type: "string", minLength: 1, maxLength: 128 },
    decisions: { type: "array", maxItems: 100, items: { type: "object", properties: { candidateId: { type: "string", minLength: 1, maxLength: 128 }, decision: { type: "string", enum: ["approve", "reject"] } }, required: ["candidateId", "decision"], additionalProperties: false } },
    groupPolicy: { type: "string", enum: ["never"] }, groupId: { type: "string", minLength: 1, maxLength: 64 },
  }, required: ["reportId", "decisions"], additionalProperties: false } },
  { name: "set_memory_shareable", description: "Say which group chats may read one of this Agent's own memory entries: shareable null (no group), \"groups\" (every group the Agent is in) or \"group:<groupId>\" (one group). Only the owner decides; a group run never reaches this. Sensitive entries cannot be shared. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, candidateId: memoryIdProperty, shareable: { type: ["string", "null"], maxLength: 80, description: "null, \"groups\" or \"group:<groupId>\"." },
  }, required: ["candidateId", "shareable"], additionalProperties: false } },
  { name: "set_group_memory", description: "This Agent's own settings for one group chat: promote (ask = the Dream proposes what it learnt there in the morning report, auto = low-risk kinds (skills, world facts) go into probation by themselves, never = nothing from this group is proposed) and onLeave (purge or archive_30d: what happens to the Agent's group notebook when the group ends for it). Without promote and onLeave it reads the current settings. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, groupId: { type: "string", minLength: 1, maxLength: 64 }, promote: { type: "string", enum: ["ask", "auto", "never"] }, onLeave: { type: "string", enum: ["purge", "archive_30d"] },
  }, required: ["groupId"], additionalProperties: false } },
  { name: "forget_group", description: "IRREVERSIBLE: forget what this Agent learnt in one group chat: its notebook for the group (and any archive of it) and the proposals that quote it are erased; with alsoPromoted true, also every entry of its long-term memory whose origin is exactly that group (the forget epoch advances). Entries of other groups and the owner's own are untouched. In chat, get the user's explicit confirmation first. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty, groupId: { type: "string", minLength: 1, maxLength: 64 }, alsoPromoted: { type: "boolean" },
  }, required: ["groupId", "alsoPromoted"], additionalProperties: false } },
  { name: "dream_now", description: "Start tidying this Agent's personal memory now (the nightly Dream, on request): it returns at once with state started, already_running or limit_reached (2 manual runs per day per Agent); read the outcome with dream_report a few minutes later. Does not replace tonight's scheduled run. Only when the owner asks. In chat agentId defaults to the current Agent.", inputSchema: { type: "object", properties: {
    agentId: memoryAgentIdProperty,
  }, additionalProperties: false } },
  { name: "get_attention_policy", description: "Read the pacing policy (通知节奏) of one of the account's Agents, or of one of its schedules: quiet hours (a proactive notify waits for the window's end), repeat suppression (the same text is not sent again within N hours) and the merge window (results ready together go out as one message), each resolved with the layer it came from (default, agent or schedule) and the layer's revision. Only recurring schedule notifications are paced; needs_decision, failed, uncertain and anything a person asked for always go out at once. Read-only.", inputSchema: { type: "object", properties: {
    ref: refProperty, agentId: { type: "string", minLength: 1, maxLength: 128, description: "The account's own Agent id, instead of ref." }, scheduleId: { type: "string", minLength: 1, maxLength: 128, description: "A schedule of this account; the answer then also shows the schedule's own layer." },
  }, additionalProperties: false } },
  { name: "set_attention_policy", description: "Change the pacing policy (通知节奏) of one of the account's Agents (ref or agentId) or of one schedule (scheduleId, an override of the Agent's). Name only the fields to change: quietHours {start,end,timezone?} in HH:MM (start inclusive, end exclusive; timezone defaults to the schedule's own; null turns quiet hours off), repeatSuppression {enabled,windowHours 1-168}, mergeWindow {enabled,windowMinutes 1-120}; inherit lists fields to return to the layer below. expectedRevision (from get_attention_policy; 0 = unset) refuses a setting that moved. It can be undone from the change receipt. Only when the owner asks to change how often or when they are notified.", inputSchema: { type: "object", properties: {
    ref: refProperty, agentId: { type: "string", minLength: 1, maxLength: 128 }, scheduleId: { type: "string", minLength: 1, maxLength: 128 }, expectedRevision: { type: "integer", minimum: 0 },
    quietHours: { type: ["object", "null"], properties: { start: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }, end: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }, timezone: { type: "string", minLength: 1, maxLength: 64 } }, required: ["start", "end"], additionalProperties: false },
    repeatSuppression: { type: "object", properties: { enabled: { type: "boolean" }, windowHours: { type: "integer", minimum: 1, maximum: 168 } }, required: ["enabled", "windowHours"], additionalProperties: false },
    mergeWindow: { type: "object", properties: { enabled: { type: "boolean" }, windowMinutes: { type: "integer", minimum: 1, maximum: 120 } }, required: ["enabled", "windowMinutes"], additionalProperties: false },
    inherit: { type: "array", maxItems: 3, items: { type: "string", enum: ["quietHours", "repeatSuppression", "mergeWindow"] } },
  }, additionalProperties: false } },
  { name: "list_conversations", description: "The account's OWN conversations: its Workbench threads (one thread per Agent, conversationId `agent:<agentId>`) and any other installation in the account's tenant, with state, task/reply mode and the revision the setters need. DingTalk groups and DMs are platform conversations managed by the operator and are not listed here.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "open_conversation", description: "Open (creating or re-activating) the Workbench thread of one of the account's Agents. This is how \"let Agent X answer here\" works in the Workbench: there is one thread per Agent. Returns the installationId and revision; tell the user to open that Agent's conversation in the Workbench. It does not bind a DingTalk group or DM (the operator does that).", inputSchema: { type: "object", properties: {
    agentId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["agentId"], additionalProperties: false } },
  { name: "set_conversation_state", description: "Pause, resume or unbind one of the account's own conversations (a Workbench thread or other tenant installation, never a DingTalk platform conversation). expectedRevision comes from list_conversations; a stale revision is refused and never retried.", inputSchema: { type: "object", properties: {
    installationId: { type: "string", minLength: 1, maxLength: 128, description: "From list_conversations. In a DingTalk-hosted chat of the same account it defaults to the current conversation." },
    expectedRevision: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["pause", "resume", "unbind"] },
  }, required: ["expectedRevision", "action"], additionalProperties: false } },
  { name: "set_conversation_mode", description: "Change how one of the account's own conversations behaves: taskMode (conversation, private_task, answer_only) and/or replyMode (mention_only, adaptive). expectedRevision comes from list_conversations; a stale revision is refused and never retried.", inputSchema: { type: "object", properties: {
    installationId: { type: "string", minLength: 1, maxLength: 128, description: "From list_conversations." },
    expectedRevision: { type: "integer", minimum: 1 },
    taskMode: { type: "string", enum: ["conversation", "private_task", "answer_only"] },
    replyMode: { type: "string", enum: ["mention_only", "adaptive"] },
  }, required: ["expectedRevision"], additionalProperties: false } },
  { name: "propose_channel_bind", description: "Propose binding one discovered channel conversation (a DingTalk group the account's robot has seen but not yet bound) to one of the owner's OWN Agents, so that Agent can answer there. Identifiers only: connectionId and conversationId name the discovered conversation, agentRef is `<ownerAccountId>/<agentId>` of the owner's Agent. This NEVER binds directly: it answers confirmation_required with a host-written proposal (group, robot and target Agent read from host state) and is applied only after the owner approves. Unknown conversation, a foreign Agent or an operator-only target is refused. Rebinding an already-bound conversation stays with the operator/Console.", inputSchema: { type: "object", properties: {
    connectionId: { type: "string", minLength: 1, maxLength: 512, description: "The account's own robot connection the conversation was discovered on." },
    conversationId: { type: "string", minLength: 1, maxLength: 512, description: "The discovered conversation id." },
    agentRef: { type: "string", minLength: 3, maxLength: 260, description: "The owner's own Agent as `<ownerAccountId>/<agentId>`." },
  }, required: ["connectionId", "conversationId", "agentRef"], additionalProperties: false } },
  { name: "connect_account", description: "Connect, check or revoke the user's own external account (dws = DingTalk workspace, a1, github). `begin` returns the step to relay VERBATIM to the user (verification URL and/or device code, expiry); after the user says it is done, call `check`. Never ask for or accept passwords or tokens in chat.", inputSchema: { type: "object", properties: {
    provider: { type: "string", enum: ["dws", "a1", "github"] }, action: { type: "string", enum: ["begin", "check", "revoke"] },
  }, required: ["provider", "action"], additionalProperties: false } },
  { name: GET_SHARED_INSTRUCTIONS, description: `Read the owner's shared standing instructions and revision. 账户共享指令、管理规程。Scope: ${SHARED_INSTRUCTIONS_SCOPE}。`, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: SET_SHARED_INSTRUCTIONS, description: `Propose one update to the owner's shared standing instructions or management procedure. 账户共享指令、管理规程。Scope: ${SHARED_INSTRUCTIONS_SCOPE}。Read get_shared_instructions first. Submit the complete updated text (empty to clear) only at the owner's request. One owner approval applies it to subsequent eligible runs. Keep credentials out of instructions.`, inputSchema: { type: "object", properties: {
    instructions: { type: "string", maxLength: SHARED_INSTRUCTIONS_MAX }, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["instructions", "expectedRevision"], additionalProperties: false } },
  // voxloom_operator: platform-scope tools. Only an operator account (settings.operatorAccounts) may call them; the root process executes them.
  { name: "list_users", description: "Operator only. All platform accounts: userId, username, displayName, enabled, origin and whether channel tasks are allowed.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_user_enabled", description: "Operator only. Enable or disable one platform account. Disabling revokes its model proxy token and detaches its knowledge, so it needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    userId: operatorIdProperty, enabled: { type: "boolean" },
  }, required: ["userId", "enabled"], additionalProperties: false } },
  { name: "set_channel_task_permission", description: "Operator only. Allow or forbid one account to start private tasks from chat channels.", inputSchema: { type: "object", properties: {
    userId: operatorIdProperty, allowed: { type: "boolean" },
  }, required: ["userId", "allowed"], additionalProperties: false } },
  { name: "list_submitted_agent_exports", description: "Operator only. Agent exports accounts handed to the platform (optionally one state), with model/credential/skill gaps (`missing`) and any knowledge refs. Never returns credentials.", inputSchema: { type: "object", properties: {
    state: { type: "string", enum: ["submitted", "imported", "withdrawn", "rejected"] },
  }, additionalProperties: false } },
  { name: "import_agent_export", description: "Operator only. Import a submitted Agent export as a platform Agent: creates the Agent, installs its skills (digest verified), creates missing platform MCP servers (without credentials: authenticate them on the MCP page) and binds the shared knowledge refs. When the source model is private (`model_missing`) pass a platform modelId. Needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    exportId: exportIdProperty, modelId: { type: "string", minLength: 1, maxLength: 200 }, displayName: { type: "string", minLength: 1, maxLength: 120 },
    backupModelId: { type: ["string", "null"], minLength: 1, maxLength: 200 },
  }, required: ["exportId"], additionalProperties: false } },
  { name: "reject_agent_export", description: "Operator only. Reject a submitted Agent export (its knowledge share is withdrawn). The reason is shown to the owner.", inputSchema: { type: "object", properties: {
    exportId: exportIdProperty, reason: { type: "string", maxLength: 1000 },
  }, required: ["exportId"], additionalProperties: false } },
  { name: "list_groups", description: "Operator only. Account groups with member counts.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "create_group", description: "Operator only. Create an empty account group.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 80 }, description: { type: "string", maxLength: 200 },
  }, required: ["name"], additionalProperties: false } },
  { name: "update_group", description: "Operator only. Change a group's name, description, members (replaces the list) and/or granted Agents (replaces the list; each `<ownerAccountId>/<agentId>` must exist).", inputSchema: { type: "object", properties: {
    groupId: operatorIdProperty, name: { type: "string", minLength: 1, maxLength: 80 }, description: { type: "string", maxLength: 200 },
    memberIds: { type: "array", maxItems: 1000, items: operatorIdProperty },
    agentRefs: { type: "array", maxItems: 64, items: { type: "string", minLength: 3, maxLength: 260 } },
  }, required: ["groupId"], additionalProperties: false } },
  { name: "delete_group", description: "Operator only. Delete an account group and its memberships and grants. Needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    groupId: operatorIdProperty,
  }, required: ["groupId"], additionalProperties: false } },
  { name: "list_channels", description: "Operator only. Platform channel connections (DingTalk robots etc.) with revision, enabled state and default Agent.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_channel_enabled", description: "Operator only. Enable or disable one channel connection. expectedRevision comes from list_channels; a stale revision is refused.", inputSchema: { type: "object", properties: {
    connectionId: operatorConnectionProperty, expectedRevision: { type: "integer", minimum: 1 }, enabled: { type: "boolean" },
  }, required: ["connectionId", "expectedRevision", "enabled"], additionalProperties: false } },
  { name: "set_channel_default_agent", description: "Operator only. Set (or clear with null) the platform Agent that answers new conversations of one channel connection.", inputSchema: { type: "object", properties: {
    connectionId: operatorConnectionProperty, expectedRevision: { type: "integer", minimum: 1 }, defaultAgentId: { type: ["string", "null"], minLength: 1, maxLength: 128 },
  }, required: ["connectionId", "expectedRevision", "defaultAgentId"], additionalProperties: false } },
  { name: "list_installations", description: "Operator only. Platform conversation installations (DingTalk groups and DMs bound to an Agent), optionally with discovered, not yet bound conversations.", inputSchema: { type: "object", properties: {
    includeDiscovered: { type: "boolean" },
  }, additionalProperties: false } },
  { name: "bind_installation", description: "Operator only. Bind a platform conversation to an Agent, or rebind an existing installation to another Agent. Pass installationId to rebind (with expectedRevision), or connectionId+conversationId (from list_installations discovered) to bind. Needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    connectionId: operatorConnectionProperty, conversationId: { type: "string", minLength: 1, maxLength: 512 }, installationId: operatorConnectionProperty,
    agentId: { type: "string", minLength: 1, maxLength: 128 }, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["agentId"], additionalProperties: false } },
  { name: "set_installation_state", description: "Operator only. Pause, resume or unbind one platform conversation installation. Unbinding needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    installationId: operatorConnectionProperty, expectedRevision: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["pause", "resume", "unbind"] },
  }, required: ["installationId", "expectedRevision", "action"], additionalProperties: false } },
  { name: "set_installation_mode", description: "Operator only. Change taskMode (conversation, private_task, answer_only) and/or replyMode (mention_only, adaptive) of one platform conversation installation.", inputSchema: { type: "object", properties: {
    installationId: operatorConnectionProperty, expectedRevision: { type: "integer", minimum: 1 },
    taskMode: { type: "string", enum: ["conversation", "private_task", "answer_only"] },
    replyMode: { type: "string", enum: ["mention_only", "adaptive"] },
  }, required: ["installationId", "expectedRevision"], additionalProperties: false } },
  { name: "get_platform_settings", description: "Operator only. Platform default model, enabled features, web access, operator accounts and DingTalk auto-provisioning. No secrets.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_default_model", description: "Operator only. Set the platform default model (providerId and model together; the provider must share that model), or clear it by omitting both. Needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128 }, model: { type: "string", minLength: 1, maxLength: 200 },
  }, additionalProperties: false } },
  { name: "set_operator_accounts", description: "Operator only. Replace the list of operator account ids. You cannot remove yourself. Needs the operator's confirmation.", inputSchema: { type: "object", properties: {
    accountIds: { type: "array", maxItems: 64, items: operatorIdProperty },
  }, required: ["accountIds"], additionalProperties: false } },
  { name: "add_model_provider", description: "Operator only. Add (or update) one model provider with its models and share the models with every account, so the platform default model can resolve; the default is set to the first model when the platform has none. The provider's API key is NOT an argument: never ask for it or put it in a message. The owner types it into the approval form in the app, and the call is applied only after they approve.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "Short id of the provider, for example `openai`." },
    label: { type: "string", minLength: 1, maxLength: 200 },
    baseUrl: { type: "string", minLength: 1, maxLength: 2000, description: "The provider's API base URL, http or https, without credentials." },
    apiFormat: { type: "string", enum: ["openai", "openai-responses", "anthropic"], description: "Wire format; default openai." },
    models: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Upstream model ids to register and share." },
    reasoning: { type: "object", maxProperties: 32, description: "Optional thinking control per model, keyed by upstream model id, so apps can offer it in GET /models and Agents can be saved with it. Default paramFormat openai_reasoning_effort (openai apiFormat only): `levels` are the efforts the model accepts as reasoning_effort. Example: {\"my-model\": {\"levels\": [\"none\",\"low\",\"high\"], \"default\": \"high\"}}. `none` is the off level; offAllowed false (no `none`) says the model cannot be switched off. Budget formats: paramFormat anthropic_thinking (anthropic apiFormat only) or bailian_thinking (openai apiFormat only) take `budget` {min,max} thinking tokens (required), integer `default` tokens, `effortLevels` (minimal, low, medium, high, xhigh, max, none: the levels an Agent may pick; none = off) and `offAllowed`. Example: {\"claude-x\": {\"paramFormat\": \"anthropic_thinking\", \"budget\": {\"min\": 1024, \"max\": 64000}, \"effortLevels\": [\"low\",\"high\",\"none\"], \"offAllowed\": true}}. paramFormat anthropic_thinking_required (anthropic only) declares only `budget`: the model always thinks and has no level control. Stored as the Runtime's user-declared reasoning profile; models without a declaration keep what the Runtime infers.", additionalProperties: { type: "object", properties: {
      paramFormat: { type: "string", enum: ["openai_reasoning_effort", "anthropic_thinking", "bailian_thinking", "anthropic_thinking_required"], description: "Default openai_reasoning_effort. anthropic_thinking needs apiFormat anthropic; bailian_thinking needs openai." },
      levels: { type: "array", minItems: 1, maxItems: 9, uniqueItems: true, items: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] }, description: "openai_reasoning_effort only (required there)." },
      default: { type: ["string", "integer"], description: "openai_reasoning_effort: one of levels. Budget formats: an integer token count within budget." },
      offAllowed: { type: "boolean", description: "false: the model cannot be switched off (no level none). openai_reasoning_effort true: levels must contain none." },
      budget: { type: "object", properties: { min: { type: "integer", minimum: 1 }, max: { type: "integer", minimum: 1 } }, required: ["min", "max"], additionalProperties: false, description: "Thinking-token bounds; required for the three budget formats." },
      effortLevels: { type: "array", maxItems: 7, uniqueItems: true, items: { type: "string", enum: ["minimal", "low", "medium", "high", "xhigh", "max", "none"] }, description: "Budget formats (anthropic_thinking, bailian_thinking): the levels an Agent may pick." },
    }, additionalProperties: false } },
    modelCapabilities: { type: "object", maxProperties: 128, description: "Optional per-model capability and context window overrides keyed by upstream model id ({ imageInput?: boolean, pdfInput?: boolean, contextWindow?: integer }). Omit a key for automatic detection.", additionalProperties: { type: "object", properties: {
      imageInput: { type: "boolean" },
      pdfInput: { type: "boolean" },
      contextWindow: { type: "integer", minimum: 4096, maximum: 10000000 },
    }, additionalProperties: false } },
  }, required: ["providerId", "label", "baseUrl", "models"], additionalProperties: false } },
  { name: "update_model_provider", description: "Operator only. Add a keyless model provider (such as local Ollama/LM Studio) or update a provider's non-secret fields (label, baseUrl, apiFormat, models, sharedModels, reasoning, modelCapabilities) without touching its API key; `reasoning` and `modelCapabilities` replace declarations ({} clears them). Supply revision from GET /providers for optimistic concurrency.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "Provider id to create (keyless) or update." },
    label: { type: "string", minLength: 1, maxLength: 200, description: "Display label." },
    baseUrl: { type: "string", minLength: 1, maxLength: 2000, description: "The provider's API base URL, http or https, without credentials." },
    apiFormat: { type: "string", enum: ["openai", "openai-responses", "anthropic"], description: "Wire format (default openai for new keyless providers)." },
    models: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Upstream model ids to register." },
    sharedModels: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Subset of models shared across accounts." },
    reasoning: { type: "object", maxProperties: 32, description: "Optional thinking control per model, keyed by upstream model id, so apps can offer it in GET /models and Agents can be saved with it. Default paramFormat openai_reasoning_effort (openai apiFormat only): `levels` are the efforts the model accepts as reasoning_effort. Example: {\"my-model\": {\"levels\": [\"none\",\"low\",\"high\"], \"default\": \"high\"}}. `none` is the off level; offAllowed false (no `none`) says the model cannot be switched off. Budget formats: paramFormat anthropic_thinking (anthropic apiFormat only) or bailian_thinking (openai apiFormat only) take `budget` {min,max} thinking tokens (required), integer `default` tokens, `effortLevels` (minimal, low, medium, high, xhigh, max, none: the levels an Agent may pick; none = off) and `offAllowed`. Example: {\"claude-x\": {\"paramFormat\": \"anthropic_thinking\", \"budget\": {\"min\": 1024, \"max\": 64000}, \"effortLevels\": [\"low\",\"high\",\"none\"], \"offAllowed\": true}}. paramFormat anthropic_thinking_required (anthropic only) declares only `budget`: the model always thinks and has no level control. Stored as the Runtime's user-declared reasoning profile; models without a declaration keep what the Runtime infers.", additionalProperties: { type: "object", properties: {
      paramFormat: { type: "string", enum: ["openai_reasoning_effort", "anthropic_thinking", "bailian_thinking", "anthropic_thinking_required"], description: "Default openai_reasoning_effort. anthropic_thinking needs apiFormat anthropic; bailian_thinking needs openai." },
      levels: { type: "array", minItems: 1, maxItems: 9, uniqueItems: true, items: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] }, description: "openai_reasoning_effort only (required there)." },
      default: { type: ["string", "integer"], description: "openai_reasoning_effort: one of levels. Budget formats: an integer token count within budget." },
      offAllowed: { type: "boolean", description: "false: the model cannot be switched off (no level none). openai_reasoning_effort true: levels must contain none." },
      budget: { type: "object", properties: { min: { type: "integer", minimum: 1 }, max: { type: "integer", minimum: 1 } }, required: ["min", "max"], additionalProperties: false, description: "Thinking-token bounds; required for the three budget formats." },
      effortLevels: { type: "array", maxItems: 7, uniqueItems: true, items: { type: "string", enum: ["minimal", "low", "medium", "high", "xhigh", "max", "none"] }, description: "Budget formats (anthropic_thinking, bailian_thinking): the levels an Agent may pick." },
    }, additionalProperties: false } },
    modelCapabilities: { type: "object", maxProperties: 128, description: "Optional per-model capability and context window overrides keyed by upstream model id ({ imageInput?: boolean, pdfInput?: boolean, contextWindow?: integer }). Pass {} to reset to automatic detection.", additionalProperties: { type: "object", properties: {
      imageInput: { type: "boolean" },
      pdfInput: { type: "boolean" },
      contextWindow: { type: "integer", minimum: 4096, maximum: 10000000 },
    }, additionalProperties: false } },
    revision: { type: "integer", minimum: 1, description: "Optional provisions revision for optimistic concurrency." },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "rotate_model_provider_key", description: "Operator only. Replace an existing model provider's API key. The API key is NOT an argument: never ask for it or put it in a message. The owner types it into the approval form in the app, and the key is updated only after they approve.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "Existing provider id whose API key will be rotated." },
    revision: { type: "integer", minimum: 1, description: "Optional provisions revision for optimistic concurrency." },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "remove_model_provider", description: "Operator only. Remove an existing model provider and its registered models from provisions. Clears defaultModel if it pointed at this provider. Needs owner confirmation.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: "Existing provider id to remove." },
    revision: { type: "integer", minimum: 1, description: "Optional provisions revision for optimistic concurrency." },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "add_imagegen_provider", description: "Operator only. Add (or update) an image generation provider (openai, bailian, gemini, or qwen-image-chat) with its models and defaults; sets the default imagegen provider when none is configured. The API key is NOT an argument: the owner enters it in the app's secure approval window.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    label: { type: "string", minLength: 1, maxLength: 200 },
    adapter: { type: "string", enum: ["openai", "bailian", "gemini", "qwen-image-chat"] },
    baseUrl: { type: "string", minLength: 1, maxLength: 2000 },
    models: { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 200 } },
    defaultModel: { type: "string", minLength: 1, maxLength: 200 },
    size: { type: "string", minLength: 1, maxLength: 32 },
    quality: { type: "string", enum: ["auto", "fast", "standard", "high"] },
    watermark: { type: "boolean" },
    setDefault: { type: "boolean" },
  }, required: ["providerId", "label", "adapter", "baseUrl", "models"], additionalProperties: false } },
  { name: "update_imagegen_provider", description: "Operator only. Update an image generation provider's non-secret fields (label, adapter, baseUrl, models, defaultModel, size, quality, watermark, setDefault) without touching its API key, or have it use the API key of a configured model provider on the same server (keyProviderId). With label, adapter, baseUrl, models and keyProviderId it also adds one, without asking for a key. Needs owner confirmation.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    label: { type: "string", minLength: 1, maxLength: 200 },
    adapter: { type: "string", enum: ["openai", "bailian", "gemini", "qwen-image-chat"] },
    baseUrl: { type: "string", minLength: 1, maxLength: 2000 },
    models: { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 200 } },
    defaultModel: { type: "string", minLength: 1, maxLength: 200 },
    size: { type: "string", minLength: 1, maxLength: 32 },
    quality: { type: "string", enum: ["auto", "fast", "standard", "high"] },
    watermark: { type: "boolean" },
    setDefault: { type: "boolean" },
    keyProviderId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    revision: { type: "integer", minimum: 1 },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "rotate_imagegen_provider_key", description: "Operator only. Replace an existing image generation provider's API key. The API key is NOT an argument: the owner enters it in the app's secure approval window.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    revision: { type: "integer", minimum: 1 },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "remove_imagegen_provider", description: "Operator only. Remove an existing image generation provider from provisions. Needs owner confirmation.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    revision: { type: "integer", minimum: 1 },
  }, required: ["providerId"], additionalProperties: false } },
  { name: "set_default_imagegen", description: "Operator only. Set the platform default image generation provider and model (or omit both to clear). Needs owner confirmation.", inputSchema: { type: "object", properties: {
    providerId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
    model: { type: "string", minLength: 1, maxLength: 200 },
  }, additionalProperties: false } },
  { name: "use_discovered_local_model", description: "Operator only. Set up the first default model from a supported loopback model service.", inputSchema: { type: "object", properties: {
    service: { type: "string", enum: ["ollama", "lm-studio"] },
    model: { type: "string", minLength: 1, maxLength: 200 },
  }, required: ["service", "model"], additionalProperties: false } },
  { name: "connect_t_one", description: "Operator only. Discover T-One models and set up the first default model after the owner enters a T-One API key.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  // Schedules (cross-Agent, chat-only discovery)
  { name: "list_schedules", description: "List personal schedules across all Agents for this account, optionally filtered by Agent ref or agentId.", inputSchema: { type: "object", properties: {
    ref: refProperty, agentId: { type: "string", minLength: 1, maxLength: 200 },
  }, additionalProperties: false } },
  { name: "create_schedule", description: "Create a personal schedule targeting an available Agent (`ref`) with a routine schedule object (`once`, `interval`, `daily`, `weekly`, `monthly`, or `cron`). Defaults destination to that Agent's `agent_thread`. Always requires owner confirmation.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    message: { type: "string", minLength: 1, maxLength: 8192 },
    schedule: { type: "object", description: "Normalized routine schedule (`once`, `interval`, `daily`, `weekly`, `monthly`, or `cron`)." },
    destination: { type: "string", enum: ["agent_thread", "task_page"], description: "Delivery target; defaults to target Agent's `agent_thread`." },
  }, required: ["ref", "message", "schedule"], additionalProperties: false } },
  { name: "update_schedule", description: "Update an existing schedule's message and/or schedule plan. Direct and undoable with expectedRevision.", inputSchema: { type: "object", properties: {
    scheduleId: jobIdProperty, expectedRevision: { type: "integer", minimum: 1 },
    message: { type: "string", minLength: 1, maxLength: 8192 },
    schedule: { type: "object" },
  }, required: ["scheduleId", "expectedRevision"], additionalProperties: false } },
  { name: "pause_schedule", description: "Pause an enabled schedule. Direct and undoable via resume_schedule.", inputSchema: { type: "object", properties: {
    scheduleId: jobIdProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["scheduleId", "expectedRevision"], additionalProperties: false } },
  { name: "resume_schedule", description: "Resume a paused schedule. Direct and undoable via pause_schedule.", inputSchema: { type: "object", properties: {
    scheduleId: jobIdProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["scheduleId", "expectedRevision"], additionalProperties: false } },
  { name: "delete_schedule", description: "Permanently delete a personal schedule. Requires owner confirmation.", inputSchema: { type: "object", properties: {
    scheduleId: jobIdProperty, expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["scheduleId", "expectedRevision"], additionalProperties: false } },
  { name: "run_schedule_now", description: "Trigger an enabled personal schedule immediately on demand. Requires owner confirmation.", inputSchema: { type: "object", properties: {
    scheduleId: jobIdProperty,
  }, required: ["scheduleId"], additionalProperties: false } },
  // Teams CRUD + preflight check
  { name: "create_team", description: "Create a new multi-Agent team with a coordinator local Agent, typed members, call policy, and instructionsAddendum.", inputSchema: { type: "object", properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    description: { type: "string", maxLength: 2000 },
    enabled: { type: "boolean" },
    coordinator: refProperty,
    members: { type: "array", maxItems: 12, items: { type: "object", properties: {
      ref: refProperty, role: { type: "string", minLength: 1, maxLength: 60 },
      whenToCall: { type: "string", maxLength: 1000 }, expectedOutputs: { type: "string", maxLength: 1000 },
      suggestedWaitSeconds: { type: ["integer", "null"], minimum: 1, maximum: 600 },
    }, required: ["ref", "role"], additionalProperties: false } },
    policy: { type: "object", properties: {
      restrictCalls: { type: "boolean" }, maxChildrenPerTask: { type: ["integer", "null"], minimum: 1 },
      maxDepth: { type: ["integer", "null"], minimum: 1 }, allowMemberToMember: { type: "boolean" },
    }, additionalProperties: false },
    instructionsAddendum: { type: "string", maxLength: 8000 },
  }, required: ["name", "coordinator"], additionalProperties: false } },
  { name: "update_team", description: "Update a multi-Agent team (name, description, enabled, coordinator, members, policy, instructionsAddendum). Widening policy requires owner confirmation.", inputSchema: { type: "object", properties: {
    teamId: { type: "string", minLength: 1, maxLength: 128 },
    expectedRevision: { type: "integer", minimum: 1 },
    name: { type: "string", minLength: 1, maxLength: 120 },
    description: { type: "string", maxLength: 2000 },
    enabled: { type: "boolean" },
    coordinator: refProperty,
    members: { type: "array", maxItems: 12, items: { type: "object", properties: {
      ref: refProperty, role: { type: "string", minLength: 1, maxLength: 60 },
      whenToCall: { type: "string", maxLength: 1000 }, expectedOutputs: { type: "string", maxLength: 1000 },
      suggestedWaitSeconds: { type: ["integer", "null"], minimum: 1, maximum: 600 },
    }, required: ["ref", "role"], additionalProperties: false } },
    policy: { type: "object", properties: {
      restrictCalls: { type: "boolean" }, maxChildrenPerTask: { type: ["integer", "null"], minimum: 1 },
      maxDepth: { type: ["integer", "null"], minimum: 1 }, allowMemberToMember: { type: "boolean" },
    }, additionalProperties: false },
    instructionsAddendum: { type: "string", maxLength: 8000 },
  }, required: ["teamId", "expectedRevision"], additionalProperties: false } },
  { name: "delete_team", description: "Permanently delete a team configuration (member Agents are kept). Requires owner confirmation.", inputSchema: { type: "object", properties: {
    teamId: { type: "string", minLength: 1, maxLength: 128 },
    expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["teamId", "expectedRevision"], additionalProperties: false } },
  { name: "check_team", description: "Run read-only preflight validation on a team (coordinator health, member availability, capability summaries, grant gaps, and limit alignment).", inputSchema: { type: "object", properties: {
    teamId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["teamId"], additionalProperties: false } },
  // Agent revisions
  { name: "list_agent_revisions", description: "List historical configuration revisions of an owned Agent, newest first, with changed keys and audit source.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    limit: { type: "integer", minimum: 1, maximum: 50 },
  }, required: ["ref"], additionalProperties: false } },
  { name: "restore_agent_revision", description: "Restore an owned Agent's configurable fields from a historical revision. Requires owner confirmation with diff preview.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    revision: { type: "integer", minimum: 1 },
    expectedRevision: { type: "integer", minimum: 1 },
  }, required: ["ref", "revision", "expectedRevision"], additionalProperties: false } },
  // Operator integrations & platform policies
  { name: "get_integrations", description: "Operator only. Read current integration configuration status (never returns secret keys) and platform web/git/sandbox policies.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_integration_key", description: "Operator only. Save a Brave, Exa, or QCA secret key (and optional QCA HTTPS endpoint). Never pass the secret key as an argument; the owner enters it in the app approval form.", inputSchema: { type: "object", properties: {
    provider: { type: "string", enum: ["brave", "exa", "qca"] },
    qcaEndpoint: { type: "string", maxLength: 2000 },
  }, required: ["provider"], additionalProperties: false } },
  { name: "set_web_access", description: "Operator only. Enable or disable built-in basic web search and page fetch across runs. Direct and undoable.", inputSchema: { type: "object", properties: {
    enabled: { type: "boolean" },
  }, required: ["enabled"], additionalProperties: false } },
  { name: "set_git_hosts", description: "Operator only. Replace the allowed git remote host whitelist (`gitHosts`) for Agent shell commands. Requires owner confirmation.", inputSchema: { type: "object", properties: {
    hosts: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 253 } },
  }, required: ["hosts"], additionalProperties: false } },
  { name: "set_skill_source_hosts", description: "Operator only. Replace the allowed skill source host whitelist (`skillSourceHosts`) for Git/archive/SKILL.md skill imports. Requires owner confirmation.", inputSchema: { type: "object", properties: {
    hosts: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 253 } },
  }, required: ["hosts"], additionalProperties: false } },
  { name: "set_workspace_write_without_sandbox", description: "Operator only. Allow or forbid Agent workspace writes when OS sandbox is inactive. High risk: requires owner confirmation.", inputSchema: { type: "object", properties: {
    enabled: { type: "boolean" },
  }, required: ["enabled"], additionalProperties: false } },
  // Bot design & quality verification
  { name: "list_agent_runs", description: "List recent task runs of the principal's own Agents for debugging and quality inspection.", inputSchema: { type: "object", properties: {
    agentId: { type: "string", minLength: 1, maxLength: 200 },
    limit: { type: "integer", minimum: 1, maximum: 50 },
    status: { type: "string", enum: ["all", "attention", "running", "done"] },
  }, additionalProperties: false } },
  { name: "get_run_summary", description: "Read one owned Agent run's sanitized summary: status, input preview, tool usage stats, child calls, outcome, and any dry-run blocked writes.", inputSchema: { type: "object", properties: {
    taskId: taskIdProperty,
  }, required: ["taskId"], additionalProperties: false } },
  { name: "test_agent", description: "Run an owned local Agent in safe read-only dry-run mode on test input, intercepting and reporting any attempted write/external-send operations in blocked_writes without mutating real state.", inputSchema: { type: "object", properties: {
    ref: refProperty,
    input: { type: "string", minLength: 1, maxLength: 16000 },
    waitSeconds: { type: "integer", minimum: 1, maximum: 60 },
  }, required: ["ref", "input"], additionalProperties: false } },
];

/** The two meta operations that make the rest of the catalog reachable in chat without one operation per tool (design D6). */
const DISCOVERY_SPECS: McpToolSpec[] = [
  { name: "search", description: "Find control-plane tools that are not listed as operations: pass a few words about what you want to do (and optionally an area). Returns up to 8 matching tools with their arguments, whether they need the owner's confirmation and whether they can be undone. Then call `invoke` with the tool name and its arguments.", inputSchema: { type: "object", properties: {
    query: { type: "string", maxLength: 200, description: "Words about the goal, such as `add a model provider`." },
    area: { type: "string", enum: ["agents", "skills", "models", "knowledge", "memory", "mcp", "schedules", "conversations", "account", "users", "groups", "channels", "installations", "platform", "exports"] },
  }, additionalProperties: false } },
  { name: "invoke", description: "Run one control-plane tool found with `search` (or any other catalog tool) by name. `args` are that tool's arguments exactly as `search` reported them (either an object or a JSON object string); the call goes through the same checks as calling the tool directly, including the owner's approval for changes that need it. Secrets are never arguments.", inputSchema: { type: "object", properties: {
    tool: { type: "string", minLength: 1, maxLength: 64 },
    args: { anyOf: [{ type: "object" }, { type: "string" }], description: "Target tool arguments as an object, or as a JSON object string (recommended under strict tool schemas)." },
  }, required: ["tool"], additionalProperties: false } },
];
TOOL_SPECS.push(...DISCOVERY_SPECS);

/**
 * Standing approvals (design D5): the owner's "always allow this kind" grants. MCP-only and management-preset: a model in a conversation
 * never sees or calls these — a standing grant is created only by an owner decision on a concrete card, and managed only in the owner's
 * own Settings surface. They carry no arguments of the approved calls and no secrets.
 */
const STANDING_SPECS: McpToolSpec[] = [
  { name: "list_standing_approvals", description: "The principal's own standing approvals (always-allow grants for one Agent and one low-risk tool class), newest first, active and revoked. Returns {approvals: [{approvalId, ownerAccountId, agentId, toolClass, label, agentName, createdAt, expiresAt, revokedAt, sourceApprovalId}]}.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "set_standing_approval", description: "Create the principal's standing approval for one of their Agents and one eligible low-risk tool class, or refresh the TTL of the active one. Only reversible, non-widening classes are eligible; a grant never carries tool arguments or secrets. ttlSeconds omitted keeps the current expiry; null clears it. ownerAccountId, when given, must be the principal's own account.", inputSchema: { type: "object", properties: {
    ownerAccountId: { type: "string", minLength: 1, maxLength: 128 },
    agentId: { type: "string", minLength: 1, maxLength: 200 },
    toolClass: { type: "string", enum: [...STANDING_TOOL_CLASSES] },
    ttlSeconds: { type: ["integer", "null"], minimum: 1 },
  }, required: ["agentId", "toolClass"], additionalProperties: false } },
  { name: "revoke_standing_approval", description: "Revoke one of the principal's own standing approvals by its approvalId. Takes effect immediately for future calls; already-applied changes keep their receipts.", inputSchema: { type: "object", properties: {
    approvalId: { type: "string", minLength: 1, maxLength: 128 },
  }, required: ["approvalId"], additionalProperties: false } },
];
TOOL_SPECS.push(...STANDING_SPECS);

export type ControlSurface = "mcp" | "chat";
export type ControlDomain = "agents" | "knowledge" | "mcp" | "loops" | "tasks" | "server" | "conversations" | "account" | "platform" | "discovery";
/** What a person would call the part of the product a tool belongs to; `search` filters by it. */
export const CONTROL_AREAS = ["agents", "skills", "models", "knowledge", "memory", "mcp", "schedules", "conversations", "account", "users", "groups", "channels", "installations", "platform", "exports"] as const;
export type ControlArea = (typeof CONTROL_AREAS)[number];
/** An input only the owner can supply, outside the model-visible arguments (design D4). The value never enters a record, view or log. */
export interface OwnerField { name: string; label: string; secret: true; /** `file`: the value is the content of a file (multi-line, up to the file limit), which the host stores itself. */ kind?: "file" }
export interface ControlToolSpec extends McpToolSpec {
  /** Which chat namespace (see {@link CHAT_NAMESPACES}) carries the tool when it is surfaced to chat. */
  domain: ControlDomain;
  /** Whose state the tool touches: the calling account, or the whole platform (operator accounts only). */
  scope: "account" | "operator";
  /** read: no state change. write: narrowing or ordinary mutation. widening: can grant capabilities (needs owner confirmation). */
  effect: "read" | "write" | "widening";
  surfaces: ReadonlySet<ControlSurface>;
  /**
   * Undoable or confirmed (design D3). Every tool that is not a read and is offered in chat or through `/changes` declares exactly
   * one way a change can be taken back or must be approved; {@link reversalViolations} is the guard. Reads carry none.
   */
  reversal?: Reversal;
  /** Product area, for `search`. Every tool offered in chat declares one. */
  area?: ControlArea;
  /**
   * Owner-supplied secret inputs, declared apart from `inputSchema` (the model never sees or sends them). A call to such a tool is always
   * a pending Change whose `fields` the owner fills in when approving; the values reach the executor once, as `ownerFields`.
   */
  fields?: readonly OwnerField[];
  /** Dynamic secret owner fields derived from arguments for tools like secret headers or stdio secret env vars. */
  dynamicFields?: ((args: Record<string, unknown>) => readonly OwnerField[]) | undefined;
  /** False: not one of the chat namespace's own operations; reachable in chat only through `search` and `invoke`. */
  firstClass?: false;
}

/**
 * - `inverse`: the host can undo the call by running `via` (a catalog tool called with the receipt's own arguments and result), or
 *   by restoring the Agent revision (`agent_revision`). `confirmFor` names the calls of this tool that are confirm tier anyway.
 * - `confirm`: the call answers `confirmation_required` with a host-written proposal and is applied only after the owner approves.
 * - `create`: the call only creates something and destroys nothing; allowed without undo (the one declared exception category).
 */
export type Reversal =
  | { kind: "inverse"; via: "agent_revision" | string; confirmFor?: string }
  | { kind: "confirm"; confirmFor?: string }
  | { kind: "create"; confirmFor?: string };
export const REVERSAL_KINDS = ["inverse", "confirm", "create"] as const;

const MCP_ONLY: ReadonlySet<ControlSurface> = new Set(["mcp"]);
const BOTH: ReadonlySet<ControlSurface> = new Set(["mcp", "chat"]);
const CHAT_ONLY: ReadonlySet<ControlSurface> = new Set(["chat"]);
const annotation = (effect: ControlToolSpec["effect"], surfaces: ReadonlySet<ControlSurface>) => ({ scope: "account" as const, effect, surfaces });
const DOMAINS: Record<string, ControlDomain> = {
  add_dingtalk_webhook_robot: "conversations", list_dingtalk_webhook_robots: "conversations", send_dingtalk_webhook_message: "conversations", remove_dingtalk_webhook_robot: "conversations",
  add_dingtalk_chat_robot: "conversations", list_dingtalk_chat_robots: "conversations", set_dingtalk_chat_robot_agent: "conversations", remove_dingtalk_chat_robot: "conversations",
  add_friend: "account", list_friends: "account", answer_friend_request: "account",
  server_info: "server",
  list_agents: "agents", get_agent: "agents", list_agent_entries: "agents", create_agent: "agents", update_agent: "agents",
  delete_agent: "agents", list_agent_revisions: "agents", restore_agent_revision: "agents",
  list_agent_runs: "agents", get_run_summary: "agents", test_agent: "agents",
  create_team: "agents", update_team: "agents", delete_team: "agents", check_team: "agents",
  publish_agent: "agents", unpublish_agent: "agents", list_models: "agents",
  list_library_skills: "agents", attach_agent_skills: "agents", detach_agent_skills: "agents", inspect_library_skill: "agents", install_library_skill: "agents", update_library_skill: "agents", remove_library_skill: "agents",
  install_agent_skill: "agents", list_agent_skills: "agents", remove_agent_skill: "agents",
  list_mcp_servers: "mcp", test_mcp_server: "mcp", add_mcp_server: "mcp", add_mcp_server_with_token: "mcp", add_mcp_server_with_headers: "mcp", add_stdio_mcp_server: "mcp", add_oauth_mcp_server: "mcp", start_mcp_oauth: "mcp", update_mcp_server: "mcp", remove_mcp_server: "mcp", rotate_mcp_server_credentials: "mcp",
  list_loops: "loops", control_loop: "loops", get_attention_policy: "loops", set_attention_policy: "loops",
  list_schedules: "loops", create_schedule: "loops", update_schedule: "loops", pause_schedule: "loops", resume_schedule: "loops", delete_schedule: "loops", run_schedule_now: "loops",
  list_knowledge_bases: "knowledge", query_knowledge: "knowledge", preview_dingtalk_knowledge: "knowledge",
  create_knowledge_base: "knowledge", get_knowledge_job: "knowledge", list_knowledge_jobs: "knowledge",
  cancel_knowledge_job: "knowledge", retry_knowledge_job: "knowledge",
  list_knowledge_shares: "knowledge", withdraw_knowledge_share: "knowledge",
  export_agent_to_operator: "agents", list_agent_exports: "agents", withdraw_agent_export: "agents",
  preview_a2a_agent: "agents", import_a2a_agent: "agents", import_a2a_agent_with_key: "agents",
  refresh_a2a_agent: "agents", list_a2a_invites: "agents", revoke_a2a_invite: "agents",
  list_memories: "knowledge", get_memory: "knowledge", remember: "knowledge", recall_memory: "knowledge", memory_metrics: "knowledge",
  retire_memory: "knowledge", restore_memory: "knowledge", forget_memory: "knowledge",
  list_skill_candidates: "knowledge", promote_skill_candidate: "knowledge", dismiss_skill_candidate: "knowledge", propose_skill_revision: "knowledge", revert_skill_revision: "knowledge", dream_report: "knowledge", dream_now: "knowledge", dream_decide: "knowledge", set_memory_shareable: "knowledge", set_group_memory: "knowledge", forget_group: "knowledge",
  submit_task: "tasks", list_teams: "agents", get_task: "tasks", list_tasks: "tasks", task_events: "tasks",
  list_task_artifacts: "tasks", get_task_artifact: "tasks", reply_task: "tasks", cancel_task: "tasks",
  approve_task: "tasks", revoke_task_receipt: "tasks",
  list_conversations: "conversations", open_conversation: "conversations", set_conversation_state: "conversations",
  set_conversation_mode: "conversations", propose_channel_bind: "conversations", connect_account: "account",
  list_standing_approvals: "account", set_standing_approval: "account", revoke_standing_approval: "account",
  [GET_SHARED_INSTRUCTIONS]: "account", [SET_SHARED_INSTRUCTIONS]: "account",
  search: "discovery", invoke: "discovery", add_model_provider: "platform", update_model_provider: "platform", rotate_model_provider_key: "platform", remove_model_provider: "platform", add_imagegen_provider: "platform", update_imagegen_provider: "platform", rotate_imagegen_provider_key: "platform", remove_imagegen_provider: "platform", set_default_imagegen: "platform", use_discovered_local_model: "platform", connect_t_one: "platform",
  get_integrations: "platform", set_integration_key: "platform", set_web_access: "platform", set_git_hosts: "platform", set_skill_source_hosts: "platform", set_workspace_write_without_sandbox: "platform",
  list_users: "platform", set_user_enabled: "platform", set_channel_task_permission: "platform", list_groups: "platform", create_group: "platform",
  update_group: "platform", delete_group: "platform", list_channels: "platform", set_channel_enabled: "platform", set_channel_default_agent: "platform",
  list_installations: "platform", bind_installation: "platform", set_installation_state: "platform", set_installation_mode: "platform",
  get_platform_settings: "platform",
  set_default_model: "platform", set_operator_accounts: "platform",
  list_submitted_agent_exports: "platform", import_agent_export: "platform", reject_agent_export: "platform",
};
const inverse = (via: string, confirmFor?: string): Reversal => ({ kind: "inverse", via, ...(confirmFor === undefined ? {} : { confirmFor }) });
const confirm = (confirmFor?: string): Reversal => ({ kind: "confirm", ...(confirmFor === undefined ? {} : { confirmFor }) });
const create = (confirmFor?: string): Reversal => ({ kind: "create", ...(confirmFor === undefined ? {} : { confirmFor }) });
/**
 * The D3 declaration of every write offered in chat or through `/changes`. Tools that are confirm tier for some calls only say which
 * (`confirmFor`); the tests prove each of them. MCP-only tools (submit_task, reply_task, ...) are not in scope of the rule.
 */
const REVERSALS: Record<string, Reversal> = {
  // Agents
  create_agent: create(),
  update_agent: inverse("agent_revision", "widening fields; instructions when a model proposes them; enable/disable is its own inverse"),
  delete_agent: confirm(),
  publish_agent: create("widening the audience, anonymous execution, or changing an existing entry"),
  unpublish_agent: confirm(),
  attach_agent_skills: confirm(),
  detach_agent_skills: inverse("agent_revision"),
  install_library_skill: confirm(),
  update_library_skill: confirm(),
  remove_library_skill: confirm(),
  install_agent_skill: confirm(),
  remove_agent_skill: confirm(),
  // Sharing and export
  export_agent_to_operator: create("lending knowledge bases to the platform"),
  withdraw_agent_export: confirm(),
  withdraw_knowledge_share: confirm(),
  // External A2A agents & invites
  import_a2a_agent: confirm(),
  import_a2a_agent_with_key: confirm(),
  refresh_a2a_agent: create(),
  revoke_a2a_invite: confirm(),
  // MCP servers and accounts
  add_mcp_server: create("write access or a private address"),
  add_mcp_server_with_token: confirm(), // every call waits for the owner, who supplies the token
  add_mcp_server_with_headers: confirm(),
  add_stdio_mcp_server: confirm(),
  add_oauth_mcp_server: confirm(),
  start_mcp_oauth: create(),
  update_mcp_server: inverse("update_mcp_server", "allowing write operations, private addresses, or widening tool permissions"),
  remove_mcp_server: confirm(),
  rotate_mcp_server_credentials: confirm(),
  connect_account: create("revoking a connection"),
  [SET_SHARED_INSTRUCTIONS]: confirm(),
  // Schedules & Teams & Agent revisions
  create_schedule: confirm(),
  update_schedule: inverse("update_schedule"),
  pause_schedule: inverse("resume_schedule"),
  resume_schedule: inverse("pause_schedule"),
  delete_schedule: confirm(),
  run_schedule_now: confirm(),
  create_team: create("widening team call policy"),
  update_team: confirm("widening team call policy (restrictCalls=false or allowMemberToMember=true)"),
  delete_team: confirm(),
  restore_agent_revision: confirm(),
  // Loops and conversations
  control_loop: inverse("control_loop", "stop"),
  set_attention_policy: inverse("set_attention_policy"),
  open_conversation: create(),
  set_conversation_state: inverse("set_conversation_state", "unbind"),
  set_conversation_mode: inverse("set_conversation_mode"),
  propose_channel_bind: confirm(),
  // DingTalk push robots: adding needs the owner's two values, and a message that went out cannot be taken back.
  add_dingtalk_webhook_robot: confirm(),
  send_dingtalk_webhook_message: confirm(),
  remove_dingtalk_webhook_robot: confirm(),
  // DingTalk conversation robots: who answers strangers in the owner's name, and with whose model, is the owner's call.
  add_dingtalk_chat_robot: confirm(),
  set_dingtalk_chat_robot_agent: confirm(),
  remove_dingtalk_chat_robot: confirm(),
  // Friends: whom the owner lets in, and what goes out in their name.
  add_friend: confirm(),
  answer_friend_request: confirm(),
  // Knowledge jobs and memory
  create_knowledge_base: create(),
  cancel_knowledge_job: inverse("retry_knowledge_job"),
  retry_knowledge_job: inverse("cancel_knowledge_job"),
  remember: inverse("retire_memory"),
  retire_memory: inverse("restore_memory"),
  restore_memory: inverse("retire_memory"),
  forget_memory: confirm(),
  promote_skill_candidate: inverse("revert_skill_revision"),
  dismiss_skill_candidate: confirm(),
  propose_skill_revision: create(),
  revert_skill_revision: confirm(),
  dream_now: confirm(),
  // Group chat G3: the owner's own decisions about what group learning may become memory; widening and erasing ones are confirm tier.
  dream_decide: create(),
  set_memory_shareable: confirm(),
  set_group_memory: confirm(),
  forget_group: confirm(),
  // Platform (operator accounts)
  set_user_enabled: inverse("set_user_enabled", "disabling an account"),
  set_channel_task_permission: inverse("set_channel_task_permission"),
  create_group: create(),
  update_group: confirm(), // name, description, members and grants are three separate writes with no revision to compare against and a member change reconciles knowledge: no atomic restore
  delete_group: confirm(),
  set_channel_enabled: inverse("set_channel_enabled"),
  set_channel_default_agent: inverse("set_channel_default_agent"),
  bind_installation: confirm(),
  set_installation_state: inverse("set_installation_state", "unbind"),
  set_installation_mode: inverse("set_installation_mode"),
  set_default_model: confirm(),
  set_operator_accounts: confirm(),
  add_model_provider: confirm(),
  update_model_provider: confirm(),
  rotate_model_provider_key: confirm(),
  remove_model_provider: confirm(),
  add_imagegen_provider: confirm(),
  update_imagegen_provider: confirm(),
  rotate_imagegen_provider_key: confirm(),
  remove_imagegen_provider: confirm(),
  set_default_imagegen: confirm(),
  use_discovered_local_model: confirm(),
  connect_t_one: confirm(),
  import_agent_export: confirm(),
  reject_agent_export: confirm(),
  set_integration_key: confirm(),
  set_web_access: inverse("set_web_access"),
  set_git_hosts: confirm(),
  set_skill_source_hosts: confirm(),
  set_workspace_write_without_sandbox: confirm(),
};

/** What the D3 guard finds wrong with a catalog: a write offered in chat or as a Change with no declaration, a malformed one, or one on a read. */
export function reversalViolations(tools: readonly ControlToolSpec[] = CONTROL_TOOLS): string[] {
  const names = new Set(tools.map(tool => tool.name));
  const out: string[] = [];
  for (const tool of tools) {
    const offered = tool.surfaces.has("chat");
    const declared = tool.reversal;
    if (tool.effect === "read") { if (declared !== undefined) out.push(`${tool.name}: a read declares no reversal`); continue; }
    if (!offered) continue;
    if (declared === undefined) { out.push(`${tool.name}: a write offered in chat must declare an inverse, the confirm tier or the create exception`); continue; }
    if (!(REVERSAL_KINDS as readonly string[]).includes(declared.kind)) { out.push(`${tool.name}: unknown reversal ${String((declared as { kind?: unknown }).kind)}`); continue; }
    if ((tool.fields !== undefined && tool.fields.length > 0) || tool.dynamicFields !== undefined) {
      // A call that needs a secret is the owner's own act: it can only be confirm tier, and it runs in the root process (the tenant bridge never carries one).
      if (declared.kind !== "confirm" || declared.confirmFor !== undefined) out.push(`${tool.name}: a tool with owner-supplied fields is confirm tier`);
      if ((tool.fields ?? []).some(field => field.secret !== true || field.label === "" || Object.hasOwn(tool.inputSchema.properties, field.name))) out.push(`${tool.name}: a secret field is declared apart from the model-visible arguments, with a label`);
      if (!offered || tool.surfaces.has("mcp")) out.push(`${tool.name}: a tool with owner-supplied fields is offered in chat and as a Change only`);
    }
    if (declared.kind === "inverse") {
      if (typeof declared.via !== "string" || declared.via === "") out.push(`${tool.name}: an inverse names how it is undone`);
      else if (declared.via !== "agent_revision" && !names.has(declared.via)) out.push(`${tool.name}: inverse ${declared.via} is not a catalog tool`);
      else if (declared.via !== "agent_revision" && tools.find(tool_ => tool_.name === declared.via)?.effect === "read") out.push(`${tool.name}: inverse ${declared.via} is a read`);
    }
  }
  return out;
}

/** Tools that edit the Agent definition: an applied one is undone by restoring the revision it started from. */
export const AGENT_REVISION_TOOLS: ReadonlySet<string> = new Set(["update_agent", "attach_agent_skills", "detach_agent_skills"]);

/** The tool a write is undone with, or null (a confirm or create tool, or a read). */
export function inverseOf(name: string): string | null {
  const reversal = REVERSALS[name];
  return reversal?.kind === "inverse" ? reversal.via : null;
}
const ANNOTATIONS: Record<string, Pick<ControlToolSpec, "scope" | "effect" | "surfaces" | "fields" | "dynamicFields" | "firstClass">> = {
  [GET_SHARED_INSTRUCTIONS]: { ...annotation("read", CHAT_ONLY), firstClass: false },
  [SET_SHARED_INSTRUCTIONS]: { ...annotation("write", CHAT_ONLY), firstClass: false },
  server_info: annotation("read", MCP_ONLY),
  list_agents: annotation("read", BOTH), get_agent: annotation("read", BOTH), list_agent_entries: annotation("read", BOTH),
  list_models: annotation("read", BOTH), list_mcp_servers: annotation("read", BOTH), test_mcp_server: annotation("read", BOTH),
  list_knowledge_bases: annotation("read", BOTH), query_knowledge: annotation("read", BOTH), list_loops: annotation("read", BOTH),
  create_agent: annotation("write", BOTH), delete_agent: annotation("write", BOTH), unpublish_agent: annotation("write", BOTH),
  add_mcp_server: annotation("write", BOTH), remove_mcp_server: annotation("write", BOTH), control_loop: annotation("write", BOTH),
  update_agent: annotation("widening", BOTH), publish_agent: annotation("widening", BOTH),
  list_library_skills: annotation("read", BOTH), attach_agent_skills: annotation("widening", BOTH),
  detach_agent_skills: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  inspect_library_skill: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  install_library_skill: annotation("widening", BOTH),
  update_library_skill: { scope: "account" as const, effect: "widening" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  remove_library_skill: annotation("write", BOTH),
  install_agent_skill: annotation("widening", CHAT_ONLY),
  list_agent_skills: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  remove_agent_skill: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  submit_task: annotation("write", MCP_ONLY),
  list_teams: { scope: "account" as const, effect: "read" as const, surfaces: BOTH, firstClass: false as const },
  create_team: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  update_team: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  delete_team: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  check_team: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  list_agent_revisions: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  restore_agent_revision: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  list_agent_runs: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  get_run_summary: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  test_agent: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  list_schedules: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  create_schedule: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  update_schedule: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  pause_schedule: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  resume_schedule: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  delete_schedule: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  run_schedule_now: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  get_task: annotation("read", MCP_ONLY),
  list_tasks: annotation("read", MCP_ONLY), task_events: annotation("read", MCP_ONLY), list_task_artifacts: annotation("read", MCP_ONLY),
  get_task_artifact: annotation("read", MCP_ONLY), reply_task: annotation("write", MCP_ONLY), cancel_task: annotation("write", MCP_ONLY),
  approve_task: annotation("write", MCP_ONLY), revoke_task_receipt: annotation("write", MCP_ONLY),
  preview_dingtalk_knowledge: annotation("read", BOTH), create_knowledge_base: annotation("write", BOTH), get_knowledge_job: annotation("read", BOTH),
  list_knowledge_jobs: annotation("read", BOTH), cancel_knowledge_job: annotation("write", BOTH), retry_knowledge_job: annotation("write", BOTH),
  list_knowledge_shares: annotation("read", BOTH), withdraw_knowledge_share: annotation("write", BOTH),
  export_agent_to_operator: annotation("write", BOTH), list_agent_exports: annotation("read", BOTH), withdraw_agent_export: annotation("write", BOTH),
  list_memories: annotation("read", BOTH), get_memory: annotation("read", BOTH), recall_memory: annotation("read", BOTH), memory_metrics: annotation("read", BOTH),
  remember: annotation("write", BOTH), retire_memory: annotation("write", BOTH), restore_memory: annotation("write", BOTH),
  forget_memory: annotation("write", BOTH),
  list_skill_candidates: annotation("read", BOTH), promote_skill_candidate: annotation("write", BOTH), dismiss_skill_candidate: annotation("write", BOTH), propose_skill_revision: annotation("write", BOTH), revert_skill_revision: annotation("write", BOTH),
  dream_report: annotation("read", BOTH), dream_now: annotation("write", BOTH), dream_decide: annotation("write", BOTH), set_memory_shareable: annotation("write", BOTH), set_group_memory: annotation("write", BOTH), forget_group: annotation("write", BOTH),
  get_attention_policy: annotation("read", BOTH), set_attention_policy: annotation("write", BOTH),
  list_conversations: annotation("read", BOTH), open_conversation: annotation("write", BOTH),
  set_conversation_state: annotation("write", BOTH), set_conversation_mode: annotation("write", BOTH),
  propose_channel_bind: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  connect_account: annotation("write", BOTH),
  // Standing approvals (D5): owner Settings only, never a conversation surface; management preset only.
  list_standing_approvals: annotation("read", MCP_ONLY),
  set_standing_approval: annotation("write", MCP_ONLY),
  revoke_standing_approval: annotation("write", MCP_ONLY),
  search: annotation("read", CHAT_ONLY), invoke: annotation("read", CHAT_ONLY),
  // Every call is a Change (the owner types the token); reached in chat through search/invoke: voxloom_admin is at the Runtime's limit.
  add_mcp_server_with_token: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const,
    fields: [{ name: "bearerToken", label: "访问令牌（Bearer）", secret: true as const }] as readonly OwnerField[] },
  add_dingtalk_webhook_robot: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [
      { name: "webhook", label: "Webhook 地址", secret: true as const },
      { name: "secret", label: "加签密钥（SEC 开头；没有加签就填“无”）", secret: true as const },
    ] as readonly OwnerField[] },
  list_dingtalk_webhook_robots: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  send_dingtalk_webhook_message: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  remove_dingtalk_webhook_robot: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  add_dingtalk_chat_robot: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [
      { name: "clientId", label: "Client ID（旧版叫 AppKey）", secret: true as const },
      { name: "clientSecret", label: "Client Secret（旧版叫 AppSecret）", secret: true as const },
    ] as readonly OwnerField[] },
  list_dingtalk_chat_robots: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_dingtalk_chat_robot_agent: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  remove_dingtalk_chat_robot: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  add_friend: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  list_friends: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  answer_friend_request: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  add_mcp_server_with_headers: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const,
    dynamicFields: (args: Record<string, unknown>) => {
      const raw = args.secretHeaderNames;
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      const out: OwnerField[] = [];
      for (const item of raw) {
        if (typeof item !== "string") continue;
        const t = item.trim();
        if (t === "" || seen.has(t.toLowerCase())) continue;
        seen.add(t.toLowerCase());
        out.push({ name: `header:${t}`, label: `请求头 ${t}`, secret: true as const });
        if (out.length >= 8) break;
      }
      return out;
    } },
  add_stdio_mcp_server: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const,
    dynamicFields: (args: Record<string, unknown>) => {
      const out: OwnerField[] = [];
      const seen = new Set<string>();
      if (Array.isArray(args.secretEnvNames)) {
        for (const item of args.secretEnvNames) {
          if (typeof item !== "string") continue;
          const t = item.trim();
          if (t === "" || seen.has(t)) continue;
          seen.add(t);
          out.push({ name: `env:${t}`, label: `环境变量 ${t}`, secret: true as const });
          if (out.length >= 8) break;
        }
      }
      if (Array.isArray(args.secretFiles)) {
        const names = new Set<string>();
        for (const item of args.secretFiles) {
          const name = typeof item === "object" && item !== null ? (item as { name?: unknown }).name : undefined;
          if (typeof name !== "string" || names.has(name) || out.length >= 8) continue;
          names.add(name);
          out.push({ name: `file:${name}`, label: `密钥文件 ${name}`, secret: true as const, kind: "file" as const });
        }
      }
      return out;
    } },
  rotate_mcp_server_credentials: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const,
    // The host puts the server's secret slots into the frozen arguments (`parts`) when it builds the proposal; the fields are those slots.
    dynamicFields: (args: Record<string, unknown>) => {
      const parts = args.parts;
      if (!Array.isArray(parts)) return [];
      const out: OwnerField[] = [];
      for (const part of parts) {
        if (typeof part !== "object" || part === null) continue;
        const { name, label, kind } = part as { name?: unknown; label?: unknown; kind?: unknown };
        if (typeof name !== "string" || typeof label !== "string" || out.length >= 8) continue;
        out.push({ name, label, secret: true as const, ...(kind === "file" ? { kind: "file" as const } : {}) });
      }
      return out;
    } },
  add_oauth_mcp_server: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const },
  start_mcp_oauth: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const },
  update_mcp_server: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "mcp" as const },
  preview_a2a_agent: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const },
  import_a2a_agent: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const },
  import_a2a_agent_with_key: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const,
    fields: [{ name: "bearerToken", label: "A2A 访问密钥", secret: true as const }] as readonly OwnerField[] },
  refresh_a2a_agent: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const },
  list_a2a_invites: { scope: "account" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const },
  revoke_a2a_invite: { scope: "account" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const, area: "agents" as const },
  add_model_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "API 密钥", secret: true as const }] as readonly OwnerField[] },
  update_model_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  rotate_model_provider_key: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "API 密钥", secret: true as const }] as readonly OwnerField[] },
  remove_model_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  add_imagegen_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "API 密钥", secret: true as const }] as readonly OwnerField[] },
  update_imagegen_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  rotate_imagegen_provider_key: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "API 密钥", secret: true as const }] as readonly OwnerField[] },
  remove_imagegen_provider: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_default_imagegen: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  use_discovered_local_model: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  connect_t_one: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "T-One API Key", secret: true as const }] as readonly OwnerField[] },
  get_integrations: { scope: "operator" as const, effect: "read" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_integration_key: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const,
    fields: [{ name: "apiKey", label: "API 密钥", secret: true as const }] as readonly OwnerField[] },
  set_web_access: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_git_hosts: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_skill_source_hosts: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  set_workspace_write_without_sandbox: { scope: "operator" as const, effect: "write" as const, surfaces: CHAT_ONLY, firstClass: false as const },
  ...Object.fromEntries([
    ["list_users", "read"], ["set_user_enabled", "write"], ["set_channel_task_permission", "write"], ["list_groups", "read"], ["create_group", "write"],
    ["update_group", "write"], ["delete_group", "write"], ["list_channels", "read"], ["set_channel_enabled", "write"], ["set_channel_default_agent", "write"],
    ["list_installations", "read"], ["bind_installation", "write"], ["set_installation_state", "write"], ["set_installation_mode", "write"],
    ["get_platform_settings", "read"], ["set_default_model", "write"], ["set_operator_accounts", "write"],
    ["list_submitted_agent_exports", "read"], ["import_agent_export", "write"], ["reject_agent_export", "write"],
  ].map(([name, effect]) => [name, { scope: "operator" as const, effect: effect as ControlToolSpec["effect"], surfaces: BOTH }])),
};


const AREA_OF: Record<string, ControlArea> = {
  add_dingtalk_webhook_robot: "channels", list_dingtalk_webhook_robots: "channels", send_dingtalk_webhook_message: "channels", remove_dingtalk_webhook_robot: "channels",
  add_dingtalk_chat_robot: "channels", list_dingtalk_chat_robots: "channels", set_dingtalk_chat_robot_agent: "channels", remove_dingtalk_chat_robot: "channels",
  add_friend: "account", list_friends: "account", answer_friend_request: "account",
  list_agents: "agents", get_agent: "agents", list_agent_entries: "agents", create_agent: "agents", update_agent: "agents", delete_agent: "agents", publish_agent: "agents", unpublish_agent: "agents",
  list_agent_revisions: "agents", restore_agent_revision: "agents",
  list_agent_runs: "agents", get_run_summary: "agents", test_agent: "agents",
  list_teams: "agents", create_team: "agents", update_team: "agents", delete_team: "agents", check_team: "agents",
  list_library_skills: "skills", attach_agent_skills: "skills", detach_agent_skills: "skills", inspect_library_skill: "skills", install_library_skill: "skills", update_library_skill: "skills", remove_library_skill: "skills", install_agent_skill: "skills", list_agent_skills: "skills", remove_agent_skill: "skills", list_skill_candidates: "skills", promote_skill_candidate: "skills", dismiss_skill_candidate: "skills", propose_skill_revision: "skills", revert_skill_revision: "skills",
  list_models: "models", set_default_model: "models", add_model_provider: "models", update_model_provider: "models", rotate_model_provider_key: "models", remove_model_provider: "models", add_imagegen_provider: "models", update_imagegen_provider: "models", rotate_imagegen_provider_key: "models", remove_imagegen_provider: "models", set_default_imagegen: "models", use_discovered_local_model: "models", connect_t_one: "models",
  list_knowledge_bases: "knowledge", query_knowledge: "knowledge", preview_dingtalk_knowledge: "knowledge", create_knowledge_base: "knowledge", get_knowledge_job: "knowledge", list_knowledge_jobs: "knowledge",
  cancel_knowledge_job: "knowledge", retry_knowledge_job: "knowledge", list_knowledge_shares: "knowledge", withdraw_knowledge_share: "knowledge",
  list_memories: "memory", get_memory: "memory", remember: "memory", recall_memory: "memory", memory_metrics: "memory", retire_memory: "memory", restore_memory: "memory", forget_memory: "memory", dream_report: "memory", dream_now: "memory", dream_decide: "memory", set_memory_shareable: "memory", set_group_memory: "memory", forget_group: "memory",
  list_mcp_servers: "mcp", test_mcp_server: "mcp", add_mcp_server: "mcp", add_mcp_server_with_token: "mcp", add_mcp_server_with_headers: "mcp", add_stdio_mcp_server: "mcp", add_oauth_mcp_server: "mcp", start_mcp_oauth: "mcp", update_mcp_server: "mcp", remove_mcp_server: "mcp", rotate_mcp_server_credentials: "mcp",
  list_loops: "schedules", control_loop: "schedules", get_attention_policy: "schedules", set_attention_policy: "schedules",
  list_schedules: "schedules", create_schedule: "schedules", update_schedule: "schedules", pause_schedule: "schedules", resume_schedule: "schedules", delete_schedule: "schedules", run_schedule_now: "schedules",
  list_conversations: "conversations", open_conversation: "conversations", set_conversation_state: "conversations", set_conversation_mode: "conversations", propose_channel_bind: "conversations",
  connect_account: "account", [GET_SHARED_INSTRUCTIONS]: "account", [SET_SHARED_INSTRUCTIONS]: "account",
  list_users: "users", set_user_enabled: "users", set_channel_task_permission: "users", set_operator_accounts: "users",
  list_groups: "groups", create_group: "groups", update_group: "groups", delete_group: "groups",
  list_channels: "channels", set_channel_enabled: "channels", set_channel_default_agent: "channels",
  list_installations: "installations", bind_installation: "installations", set_installation_state: "installations", set_installation_mode: "installations",
  get_platform_settings: "platform",
  get_integrations: "platform", set_integration_key: "platform", set_web_access: "platform", set_git_hosts: "platform", set_skill_source_hosts: "platform", set_workspace_write_without_sandbox: "platform",
  export_agent_to_operator: "exports", list_agent_exports: "exports", withdraw_agent_export: "exports", list_submitted_agent_exports: "exports", import_agent_export: "exports", reject_agent_export: "exports",
  preview_a2a_agent: "agents", import_a2a_agent: "agents", import_a2a_agent_with_key: "agents",
  refresh_a2a_agent: "agents", list_a2a_invites: "agents", revoke_a2a_invite: "agents",
};

/** The full control-plane catalog. A tool without an annotation is a load-time error, never a silently exposed surface. */
export const CONTROL_TOOLS: ControlToolSpec[] = TOOL_SPECS.map((spec) => {
  const note = ANNOTATIONS[spec.name];
  if (note === undefined) throw new Error(`control tool ${spec.name} has no annotation`);
  const domain = DOMAINS[spec.name];
  if (domain === undefined) throw new Error(`control tool ${spec.name} has no domain`);
  const reversal = REVERSALS[spec.name];
  const area = AREA_OF[spec.name];
  if (note.surfaces.has("chat") && spec.name !== "search" && spec.name !== "invoke" && area === undefined) throw new Error(`control tool ${spec.name} is offered in chat without an area`);
  return { ...spec, ...note, domain, ...(area === undefined ? {} : { area }), ...(reversal === undefined ? {} : { reversal }) };
});
const violations = reversalViolations(CONTROL_TOOLS);
if (violations.length > 0) throw new Error(`control catalog: ${violations.join("; ")}`);

/** The MCP-visible tool list: the annotations are control-plane metadata and never appear on the wire. */
export const MCP_TOOLS: McpToolSpec[] = CONTROL_TOOLS.filter(spec => spec.surfaces.has("mcp"))
  .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

/** Operations an in-chat caller has of its own: account-scoped, surfaced to chat, and first-class (not reached only through `search` / `invoke`). */
export const chatControlTools = (): ControlToolSpec[] => CONTROL_TOOLS.filter(spec => spec.scope === "account" && spec.surfaces.has("chat") && spec.firstClass !== false);
/** Platform-scope operations surfaced to chat; only a run of an operator account is granted them. */
export const chatOperatorTools = (): ControlToolSpec[] => CONTROL_TOOLS.filter(spec => spec.scope === "operator" && spec.surfaces.has("chat") && spec.firstClass !== false);
/** The two meta operations of the discovery domain: they are never a catalog tool a model can search for or invoke. */
export const DISCOVERY_TOOLS: ReadonlySet<string> = new Set(["search", "invoke"]);
/** Every tool a chat run may call, first-class or only through `invoke`, both scopes (the caller still needs the operator check for operator tools). */
export const invocableTools = (): ControlToolSpec[] => CONTROL_TOOLS.filter(spec => spec.surfaces.has("chat") && !DISCOVERY_TOOLS.has(spec.name));
/** Every operator-scope tool name (chat and MCP). */
export const OPERATOR_TOOLS: ReadonlySet<string> = new Set(CONTROL_TOOLS.filter(spec => spec.scope === "operator").map(spec => spec.name));

/**
 * The chat surface is split into namespaces because the Runtime caps one host-capability provider at
 * `MAX_HOST_CAPABILITY_OPERATIONS` (32) operations and one binding at `MAX_HOST_CAPABILITY_GRANTS` (12) grants
 * (both raised from 16 / 8 on 2026-11-04 for the control-plane namespaces).
 */
export const CHAT_NAMESPACES = [
  { namespace: "voxloom_admin", providerId: "voxloom.admin", domains: ["agents", "mcp", "loops", "conversations", "account", "discovery"] },
  { namespace: "voxloom_knowledge", providerId: "voxloom.knowledge", domains: ["knowledge"] },
  { namespace: "voxloom_operator", providerId: "voxloom.operator", domains: ["platform"] },
] as const;

/** Mirrors flyclaw-runtime agent-core `MAX_HOST_CAPABILITY_OPERATIONS` / `RESERVED_HOST_CAPABILITY_NAMESPACES` (not exported from its public entry; tests pin them to the Runtime's values). */
export const CHAT_NAMESPACE_MAX_OPERATIONS = 32;
export const CHAT_MAX_GRANTS = 12;
export const CHAT_RESERVED_NAMESPACES: readonly string[] = [
  "host_skills", "control", "skill", "memory", "agent_task", "lsp", "catalog", "resource", "transcript", "mcp",
  "workspace", "file", "fs", "process", "shell", "web", "preview", "patch", "git",
];

/** Every namespace with its chat tools; each tool's `scope` tells account tools from operator tools so callers can filter. */
export function chatControlNamespaces(): Array<{ namespace: string; providerId: string; tools: ControlToolSpec[] }> {
  const chat = [...chatControlTools(), ...chatOperatorTools()];
  return CHAT_NAMESPACES.map(({ namespace, providerId, domains }) => ({
    namespace, providerId, tools: chat.filter(tool => (domains as readonly ControlDomain[]).includes(tool.domain)),
  }));
}

/** The chat namespace a tool belongs to, or null when the tool is not surfaced to chat. A search-only tool belongs to the namespace of its domain although it has no operation there. */
export function chatNamespaceOf(toolName: string): string | null {
  const spec = CONTROL_TOOLS.find(tool => tool.name === toolName && tool.surfaces.has("chat"));
  return spec === undefined ? null : CHAT_NAMESPACES.find(group => (group.domains as readonly ControlDomain[]).includes(spec.domain))?.namespace ?? null;
}

/** Load-time guard: a chat tool outside every namespace, or a namespace the Runtime would refuse, is a startup error. */
(() => {
  const seen = new Set<string>();
  for (const group of chatControlNamespaces()) {
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(group.namespace) || CHAT_RESERVED_NAMESPACES.includes(group.namespace)) {
      throw new Error(`chat namespace ${group.namespace} is not a valid Runtime namespace`);
    }
    if (group.tools.length < 1 || group.tools.length > CHAT_NAMESPACE_MAX_OPERATIONS) {
      throw new Error(`chat namespace ${group.namespace} has ${group.tools.length} operations (limit ${CHAT_NAMESPACE_MAX_OPERATIONS})`);
    }
    for (const tool of group.tools) {
      if (seen.has(tool.name)) throw new Error(`chat tool ${tool.name} is in more than one namespace`);
      seen.add(tool.name);
    }
  }
  for (const tool of [...chatControlTools(), ...chatOperatorTools()]) if (!seen.has(tool.name)) throw new Error(`chat tool ${tool.name} belongs to no chat namespace`);
})();

/** The tools whose state lives in an account's own Registry and therefore run in that account's worker. */
export const TENANT_AGENT_WRITE_TOOLS: ReadonlySet<string> = new Set(["create_agent", "update_agent", "delete_agent", "list_agent_revisions", "restore_agent_revision"]);
/** The account's skill library and attaching/installing skills on an Agent: all live in the account's tenant. */
export const TENANT_SKILL_TOOLS: ReadonlySet<string> = new Set(["list_library_skills", "attach_agent_skills", "detach_agent_skills", "inspect_library_skill", "install_library_skill", "update_library_skill", "remove_library_skill", "install_agent_skill", "list_agent_skills", "remove_agent_skill"]);
/** Team definitions live inside the owner's tenant Registry. */
export const TENANT_TEAM_TOOLS: ReadonlySet<string> = new Set(["create_team", "update_team", "delete_team"]);
/** Conversation (installation) tools of the account's own tenant Registry. */
export const TENANT_CONVERSATION_TOOLS: ReadonlySet<string> = new Set(["list_conversations", "open_conversation", "set_conversation_state", "set_conversation_mode"]);
export const TENANT_TOOLS: ReadonlySet<string> = new Set([...TENANT_AGENT_WRITE_TOOLS, ...TENANT_SKILL_TOOLS, ...TENANT_TEAM_TOOLS, ...TENANT_CONVERSATION_TOOLS]);
/** Tenant-executed tools only the root process invokes (never listed, never reachable from an MCP client): the portable-bundle & A2A imports. */
export const TENANT_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  "import_agent_bundle",
  "import_a2a_agent_record",
  "enable_a2a_agent_record",
  "refresh_a2a_agent_record",
]);
/** Compatibility alias: every call site that routes "tenant tools" now means agent writes plus conversation tools. */
export const TENANT_AGENT_TOOLS: ReadonlySet<string> = TENANT_TOOLS;

/** A usage preset may execute and manage its own tasks, but never alter persistent definitions or publications. */
export const MANAGEMENT_MCP_TOOLS: ReadonlySet<string> = new Set([
  "create_agent", "update_agent", "delete_agent", "restore_agent_revision", "create_team", "update_team", "delete_team", "publish_agent", "unpublish_agent", "attach_agent_skills", "detach_agent_skills", "list_library_skills", "install_library_skill", "update_library_skill", "remove_library_skill", "install_agent_skill", "list_agent_skills", "remove_agent_skill",
  "add_mcp_server", "add_mcp_server_with_token", "add_mcp_server_with_headers", "add_stdio_mcp_server", "add_oauth_mcp_server", "start_mcp_oauth", "update_mcp_server", "remove_mcp_server", "rotate_mcp_server_credentials",
  "add_dingtalk_webhook_robot", "list_dingtalk_webhook_robots", "send_dingtalk_webhook_message", "remove_dingtalk_webhook_robot",
  "add_dingtalk_chat_robot", "list_dingtalk_chat_robots", "set_dingtalk_chat_robot_agent", "remove_dingtalk_chat_robot",
  "add_friend", "list_friends", "answer_friend_request",
  "create_schedule", "update_schedule", "pause_schedule", "resume_schedule", "delete_schedule", "run_schedule_now",
  "create_knowledge_base", "cancel_knowledge_job", "retry_knowledge_job", "withdraw_knowledge_share",
  "export_agent_to_operator", "withdraw_agent_export",
  "import_a2a_agent", "import_a2a_agent_with_key", "refresh_a2a_agent", "revoke_a2a_invite",
  "remember", "retire_memory", "restore_memory", "forget_memory", "promote_skill_candidate", "dismiss_skill_candidate", "propose_skill_revision", "revert_skill_revision", "dream_now", "dream_decide", "set_memory_shareable", "set_group_memory", "forget_group",
  "open_conversation", "set_conversation_state", "set_conversation_mode", "connect_account", "set_attention_policy",
  "list_standing_approvals", "set_standing_approval", "revoke_standing_approval",
  ...OPERATOR_TOOLS,
]);

/** Parses `<owner>/<agent>` (the stable ref) or an explicit `{ownerAccountId, agentId}` selection. */
export function parseAgentRef(value: unknown): { ownerAccountId: string; agentId: string } | null {
  if (typeof value === "string") {
    const slash = value.indexOf("/");
    if (slash <= 0 || slash === value.length - 1) return null;
    const ownerAccountId = value.slice(0, slash);
    const agentId = value.slice(slash + 1);
    return ownerAccountId.length > 128 || agentId.length > 128 ? null : { ownerAccountId, agentId };
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const ownerAccountId = record.ownerAccountId;
    const agentId = record.agentId;
    if (typeof ownerAccountId === "string" && typeof agentId === "string"
      && ownerAccountId.length > 0 && agentId.length > 0 && ownerAccountId.length <= 128 && agentId.length <= 128) {
      return { ownerAccountId, agentId };
    }
  }
  return null;
}

export const agentRef = (view: Pick<PersonalAgentView, "ownerAccountId" | "agentId">): string => `${view.ownerAccountId}/${view.agentId}`;

function hostOfCardUrl(raw: string | null | undefined, relayUrl?: string | null): string {
  if (raw?.startsWith("vxp2p://")) {
    if (relayUrl) {
      try { return new URL(relayUrl).host; } catch { /* fallback */ }
    }
    return "P2P";
  }
  if (!raw) return "";
  try { return new URL(raw).host; } catch { return ""; }
}

function buildA2aSummary(input: {
  cardUrl: string | null | undefined;
  auth: "none" | "bearer";
  certPin?: string | undefined;
  allowPrivate?: boolean | undefined;
  relayUrl?: string | undefined;
  skills?: readonly string[] | undefined;
}): {
  host: string;
  auth: "none" | "bearer";
  pinned: boolean;
  allowPrivate: boolean;
  p2p?: boolean;
  relayUrl?: string;
  skills: Array<{ id: string; name: string; description: string }>;
} {
  const isP2p = typeof input.cardUrl === "string" && input.cardUrl.startsWith("vxp2p://");
  return {
    host: hostOfCardUrl(input.cardUrl, input.relayUrl),
    auth: input.auth,
    pinned: typeof input.certPin === "string" && input.certPin !== "",
    allowPrivate: input.allowPrivate === true,
    ...(isP2p ? { p2p: true } : {}),
    ...(isP2p && input.relayUrl ? { relayUrl: input.relayUrl } : {}),
    skills: (input.skills ?? []).map(skill => ({ id: skill, name: skill, description: "" })),
  };
}

/** Public Agent view plus what this principal may do with it. Never instructions, model, skills or paths. */
export function agentPayload(
  view: PersonalAgentView,
  principalId: string,
  callable: { submitTask: boolean; reason?: string } = { submitTask: view.kind === "local" || (view.kind === "a2a" && Boolean(view.a2aCardUrl)) },
  ownerLabel?: string | null,
): Record<string, unknown> {
  return {
    ref: agentRef(view), ownerAccountId: view.ownerAccountId, agentId: view.agentId, revision: view.revision, name: view.name,
    ...(ownerLabel === undefined || ownerLabel === null ? {} : { ownerLabel }),
    access: view.access, serviceProfile: view.serviceProfile, kind: view.kind, enabled: true,
    ...(view.kind === "local" ? { publicProfile: publicAgentProfileOf(view.name, view.serviceProfile) } : {}),
    ...(view.kind === "a2a" ? {
      a2aSummary: buildA2aSummary({ cardUrl: view.a2aCardUrl, auth: view.a2aAuth, certPin: view.a2aCertPin, allowPrivate: view.a2aAllowPrivate, relayUrl: view.a2aRelayUrl, skills: view.a2aSkills }),
    } : {}),
    callable: {
      submitTask: callable.submitTask,
      getTask: true,
      update: view.ownerAccountId === principalId,
      ...(callable.reason === undefined ? {} : { reason: callable.reason }),
    },
  };
}

/** Public/publisher view of an entry: capabilities are declarations, never credentials or task data. */
export function entryPayload(entry: McpEntryView, ownerLabel?: string | null): Record<string, unknown> {
  return {
    entryId: entry.entryId, ref: agentRef(entry), ownerAccountId: entry.ownerAccountId, agentId: entry.agentId,
    ...(ownerLabel === undefined || ownerLabel === null ? {} : { ownerLabel }),
    agentRevision: entry.agentRevision, audience: entry.audience, anonymousExecution: entry.anonymousExecution,
    capabilities: entry.capabilities, knowledge: entry.knowledge, revision: entry.revision, enabled: entry.enabled,
  };
}

/** A published Agent summary for callers who do not hold a personal grant; never instructions or resources. */
export function publishedAgentPayload(entry: McpEntryView, agent: AgentDefinition, principalId: string, ownerLabel?: string | null, anonymous = false): Record<string, unknown> {
  const view: PersonalAgentView = {
    ownerAccountId: entry.ownerAccountId, agentId: entry.agentId, revision: entry.agentRevision, name: agent.displayName,
    access: agent.pzoneAccess, serviceProfile: agent.serviceProfile, kind: "local", a2aCardUrl: null, a2aAuth: "none",
    a2aPublished: agent.a2aPublished, readOnly: agent.readOnly, maxTaskRuntimeSeconds: agent.limits.maxTaskRuntimeSeconds,
  };
  const callable = entry.enabled && agent.enabled && principalId !== "" && (!anonymous || entry.anonymousExecution);
  return { ...agentPayload(view, principalId, {
    submitTask: callable,
    ...(callable ? {} : { reason: entry.anonymousExecution
      ? principalId === "" ? "anonymous_execution_pending" : "anonymous_session_required"
      : "anonymous_execution_required" }),
  }, ownerLabel), entry: entryPayload(entry, ownerLabel) };
}

/** Management facts are returned only to the authenticated definition owner, including disabled Agents. */
export function ownedAgentPayload(ownerAccountId: string, agent: AgentDefinition, detail = true, ownerLabel?: string | null): Record<string, unknown> {
  return {
    ref: agentRef({ ownerAccountId, agentId: agent.agentId }), ownerAccountId, agentId: agent.agentId,
    ...(ownerLabel === undefined || ownerLabel === null ? {} : { ownerLabel }),
    revision: agent.revision, name: agent.displayName, access: agent.pzoneAccess, serviceProfile: agent.serviceProfile,
    kind: agent.kind, enabled: agent.enabled,
    modelSource: agent.modelId === PLATFORM_DEFAULT_MODEL_ID ? "platform_default" : "explicit",
    // The pinned model's catalog id (what GET /models lists), for the owner only; an Agent that follows the default has none.
    ...(agent.kind === "local" && agent.modelId !== PLATFORM_DEFAULT_MODEL_ID ? { modelId: agent.modelId } : {}),
    // The owner's thinking-effort override (null = the model's default), so an app can show and change it without the full definition.
    thinkingEffort: agent.thinkingEffort,
    ...(agent.kind === "local" ? {
      publicProfile: publicAgentProfileOf(agent.displayName, agent.serviceProfile),
      skills: agent.skills.map(skill => skill.name),
      mcpServers: [...agent.mcpServers],
      workspaceCount: agent.workspaceDirectories.length,
    } : {}),
    ...(agent.kind === "a2a" ? {
      a2aSummary: buildA2aSummary({ cardUrl: agent.a2aCardUrl, auth: agent.a2aAuth, certPin: agent.a2aCertPin, allowPrivate: agent.a2aAllowPrivate, relayUrl: agent.a2aRelayUrl, skills: agent.a2aSkills }),
    } : {}),
    callable: { submitTask: agent.enabled && (agent.kind === "local" || (agent.kind === "a2a" && agent.a2aCardUrl !== "")), getTask: true, update: true,
      ...(!agent.enabled ? { reason: "agent_disabled" } : {}) },
    ...(detail ? { definition: {
      instructions: agent.instructions, modelId: agent.modelId, serviceProfile: agent.serviceProfile,
      skills: agent.skills, knowloomKbs: agent.knowloomKbs, mcpServers: agent.mcpServers,
      workspaceDirectories: agent.workspaceDirectories, limits: agent.limits, continuousTask: agent.continuousTask,
      discloseKnowledgeSources: agent.discloseKnowledgeSources, discloseCodePaths: agent.discloseCodePaths,
      thinkingEffort: agent.thinkingEffort, memoryModelId: agent.memoryModelId, backupModelId: agent.backupModelId,
      a2aPublished: agent.a2aPublished,
    } } : {}),
  };
}

/** Owner-facing team summary: the exact revision plus member refs/roles, never policy internals or credentials. */
export function teamPayload(team: AgentTeam): Record<string, unknown> {
  return {
    teamId: team.teamId, revision: team.revision, name: team.name, description: team.description,
    enabled: team.enabled,
    coordinator: { ownerAccountId: team.coordinator.ownerAccountId, agentId: team.coordinator.agentId },
    members: team.members.map(member => ({ ownerAccountId: member.ref.ownerAccountId, agentId: member.ref.agentId, role: member.role })),
  };
}

/** Owner-facing task summary: durable request facts and the visible result, never policy or internal digests. */
export function taskPayload(view: PersonalTaskView): Record<string, unknown> {
  return {
    taskId: view.request.requestId, status: view.status, revision: view.request.revision, title: view.title, input: view.input,
    agent: { ref: agentRef(view.request.agent), ownerAccountId: view.request.agent.ownerAccountId, agentId: view.request.agent.agentId, revision: view.request.agent.revision },
    createdAt: view.request.createdAt, revokedAt: view.request.revokedAt, question: view.question, result: view.result, attention: view.attention,
    team: view.request.team ?? null,
    ...(view.files?.length ? { files: view.files.map(file => ({ name: file.filename, mediaType: file.mime, sizeBytes: file.sizeBytes })) } : {}),
    approvals: view.approvals, selfApprovals: view.selfApprovals ?? [], mcpApprovals: view.mcpApprovals ?? [],
    attentionSource: view.attentionSource ?? null, collaboration: view.collaboration ?? null,
    ...(view.outcomeKind === undefined ? {} : { outcomeKind: view.outcomeKind }),
    cancellationRequested: view.request.revokedAt !== null && !["completed", "failed", "cancelled"].includes(view.status),
    ...(typeof (view as unknown as { guestReceipt?: unknown }).guestReceipt === "string"
      ? { receipt: (view as unknown as { guestReceipt: string }).guestReceipt } : {}),
  };
}

export function requireString(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== "string" || value.length < min || value.length > max) throw new McpToolError("invalid_arguments", `${name} must be a string of ${min}-${max} characters.`);
  return value;
}

export function optionalString(value: unknown, name: string, min: number, max: number): string | undefined {
  return value === undefined ? undefined : requireString(value, name, min, max);
}

export function requireRevision(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new McpToolError("invalid_arguments", `${name} must be a positive integer.`);
  return value as number;
}

export function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new McpToolError("invalid_arguments", `${name} must be a boolean.`);
  return value;
}

export function optionalInteger(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new McpToolError("invalid_arguments", `${name} must be an integer between ${min} and ${max}.`);
  }
  return value as number;
}
