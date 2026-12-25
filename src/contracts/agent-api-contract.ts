/**
 * Executable Agent API contract (design 2026-11-14-self-contained-agent-design.md D3).
 *
 * Pure builder from the constants the server uses; no reads of the file system, no writes, no network. The committed
 * JSON `docs/contracts/voxloom-agent-api.v1.json` must equal its output (tests/agent-api-contract.test.ts).
 */
import {
  AGENT_API_A2A_GRANTS, AGENT_API_A2A_INBOX, AGENT_API_ACCOUNT_EVENTS, AGENT_API_ACTIVITY, AGENT_API_BUNDLE, AGENT_API_CAPABILITIES, AGENT_API_CHANGES, AGENT_API_COMPUTERS, AGENT_API_CONTACTS, AGENT_API_FRIENDS, AGENT_API_TEAMS, AGENT_API_CONTEXT_KINDS, AGENT_API_DINGTALK_DUTIES, AGENT_API_DINGTALK_ROBOTS, AGENT_API_ERROR_BODY, AGENT_API_ERRORS, AGENT_API_GROUPS, AGENT_API_GROUP_FILES, AGENT_API_GROUP_LINKS, AGENT_API_GROUP_MEMORY, AGENT_API_GROUP_PEOPLE, AGENT_API_GROUP_TAKEOVER, AGENT_API_LIBRARY_SKILLS, AGENT_API_LIMITS, AGENT_API_MARKETPLACE, AGENT_API_META, AGENT_API_MODELS, AGENT_API_PATH, AGENT_API_PEER_REPLIES, AGENT_API_PROVIDERS, AGENT_API_ROUTES, AGENT_API_SCHEDULES, AGENT_API_SSE, AGENT_API_TWIN_DRAFTS, AGENT_API_VERSION, AGENT_API_WATCHES,
} from "../agents/api/contract.ts";
import { agentPayload } from "../control/catalog.ts";
import { SUBMIT_FILE_MAX_BYTES, SUBMIT_FILES_MAX, SUBMIT_FILES_MAX_TOTAL } from "../control/task-ops.ts";
import { STAGE_CODES, STATUS_CODES, TERMINAL_CODES, type UserRunEvent } from "../accounts/personal-tools/run-events/model.ts";
import { sortKeys, taskPayloadKeys } from "./aerie-bridge-contract.ts";

/** Exhaustive over the event union: adding a kind to run-events/model.ts fails the typecheck until it is listed here. */
const RUN_EVENT_KINDS: Record<UserRunEvent["kind"], true> = { status: true, stage: true, "body.start": true, "body.delta": true, "body.reset": true, "body.commit": true, question: true, terminal: true, "user.steer": true, "peer.reply": true };

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

function agentRowKeys(): string[] {
  const view = { ownerAccountId: "o", agentId: "a", revision: 1, name: "n", access: "private", serviceProfile: "general", kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: 1 };
  return sorted(Object.keys(agentPayload(view as never, "o")).filter(key => key !== "publicProfile"));
}

export function buildAgentApiContract() {
  return sortKeys({
    version: 1,
    revision: AGENT_API_VERSION.revision,
    basePath: AGENT_API_PATH,
    capabilities: AGENT_API_CAPABILITIES,
    routes: AGENT_API_ROUTES.map(route => ({ method: route.method, path: route.path, auth: route.auth }))
      .sort((a, b) => a.path === b.path ? (a.method < b.method ? -1 : 1) : a.path < b.path ? -1 : 1),
    errorBody: { keys: [...AGENT_API_ERROR_BODY.keys], optionalKeys: [...AGENT_API_ERROR_BODY.optionalKeys], detailsKeys: [...AGENT_API_ERROR_BODY.detailsKeys] },
    errors: AGENT_API_ERRORS.map(item => ({ code: item.code, status: item.status })).sort((a, b) => a.code < b.code ? -1 : 1),
    sse: { eventNames: sorted([AGENT_API_SSE.runEvent, AGENT_API_SSE.errorEvent]), keepaliveMs: AGENT_API_SSE.keepaliveMs, resume: ["Last-Event-ID", "after"] },
    runEvents: {
      kinds: sorted(Object.keys(RUN_EVENT_KINDS)),
      statusCodes: sorted(STATUS_CODES),
      stageCodes: sorted(STAGE_CODES),
      terminalCodes: sorted(TERMINAL_CODES),
    },
    // POST /runs body. `management` (revision 4): management-preset credential only (else `scope_required`); an owned or
    // granted Agent only; the run may then use the in-conversation control plane (voxloom_admin) if every other rule holds.
    runRequest: { fields: ["agent", "context", "conversation", "fileRefs", "files", "idempotencyKey", "images", "input", "management"], management: { type: "boolean", requiresPreset: "management", refusalCode: "scope_required" } },
    runViewKeys: sorted([...taskPayloadKeys(), "conversation"]),
    // Present only when the run's model proposed a Change or produced artifacts (additive; `selfApprovals` stays as it was).
    runViewOptionalKeys: ["artifacts", "changes", "failure", "origin", "peerReplies", "wake"],
    peerReplies: JSON.parse(JSON.stringify(AGENT_API_PEER_REPLIES)),
    changes: Object.fromEntries(Object.entries(AGENT_API_CHANGES).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value])),
    accountEvents: JSON.parse(JSON.stringify(AGENT_API_ACCOUNT_EVENTS)),
    groups: JSON.parse(JSON.stringify(AGENT_API_GROUPS)),
    groupLinks: JSON.parse(JSON.stringify(AGENT_API_GROUP_LINKS)),
    groupMemory: JSON.parse(JSON.stringify(AGENT_API_GROUP_MEMORY)),
    groupPeople: JSON.parse(JSON.stringify(AGENT_API_GROUP_PEOPLE)),
    groupTakeover: JSON.parse(JSON.stringify(AGENT_API_GROUP_TAKEOVER)),
    groupFiles: JSON.parse(JSON.stringify(AGENT_API_GROUP_FILES)),
    contacts: JSON.parse(JSON.stringify(AGENT_API_CONTACTS)),
    friends: JSON.parse(JSON.stringify(AGENT_API_FRIENDS)),
    teams: JSON.parse(JSON.stringify(AGENT_API_TEAMS)),
    a2aGrants: JSON.parse(JSON.stringify(AGENT_API_A2A_GRANTS)),
    a2aInbox: JSON.parse(JSON.stringify(AGENT_API_A2A_INBOX)),
    runImages: JSON.parse(JSON.stringify(AGENT_API_LIMITS.images)),
    activity: Object.fromEntries(Object.entries(AGENT_API_ACTIVITY).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value])),
    models: { rowKeys: [...AGENT_API_MODELS.rowKeys], optionalRowKeys: [...AGENT_API_MODELS.optionalRowKeys], responseKeys: [...AGENT_API_MODELS.responseKeys], optionalResponseKeys: [...AGENT_API_MODELS.optionalResponseKeys], max: AGENT_API_MODELS.max },
    providers: { responseKeys: [...AGENT_API_PROVIDERS.responseKeys], rowKeys: [...AGENT_API_PROVIDERS.rowKeys], discoverStatuses: [...AGENT_API_PROVIDERS.discoverStatuses] },
    schedules: AGENT_API_SCHEDULES,
    watches: AGENT_API_WATCHES,
    marketplaceSkills: AGENT_API_MARKETPLACE,
    dingTalkDuties: AGENT_API_DINGTALK_DUTIES,
    dingTalkRobots: AGENT_API_DINGTALK_ROBOTS,
    twinDrafts: AGENT_API_TWIN_DRAFTS,
    computers: AGENT_API_COMPUTERS,
    librarySkills: { rowKeys: [...AGENT_API_LIBRARY_SKILLS.rowKeys], levels: [...AGENT_API_LIBRARY_SKILLS.levels] },
    agentRowKeys: agentRowKeys(),
    agentRowOptionalKeys: ["a2aSummary", "entry", "mcpServers", "modelId", "modelSource", "ownerLabel", "publicProfile", "skills", "thinkingEffort", "workspaceCount"],
    context: { kinds: [...AGENT_API_CONTEXT_KINDS].sort(), ...AGENT_API_LIMITS.context, renderedInputMaxBytes: AGENT_API_LIMITS.renderedInputMaxBytes },
    files: { maxFiles: SUBMIT_FILES_MAX, maxFileBytes: SUBMIT_FILE_MAX_BYTES, maxTotalBytes: SUBMIT_FILES_MAX_TOTAL },
    conversations: {
      idPattern: AGENT_API_LIMITS.conversationId.pattern,
      listRowKeys: ["agent", "busy", "createdAt", "id", "lastActivityAt", "runCount", "title"],
      historyRowKeys: ["input", "run"],
      /** `capabilities.conversationWake`: an entry may carry `origin` ("routine" for a scheduled run, "wake" for a turn the host started to wake the Agent) and, for a wake, `wake`. */
      historyRowOptionalKeys: ["origin", "progress", "steers", "wake"],
      historyOrigins: ["routine", "wake"],
      wakeKinds: ["background", "watch", "a2a"],
      wakeKeys: ["kind", "title"],
      titleMaxChars: AGENT_API_LIMITS.conversationTitleMaxChars,
      page: AGENT_API_LIMITS.conversationPage,
      scanRuns: AGENT_API_LIMITS.conversationScanRuns,
    },
    bundles: { ...AGENT_API_BUNDLE, memoryModes: [...AGENT_API_BUNDLE.memoryModes], knowledgeModes: [...AGENT_API_BUNDLE.knowledgeModes], exportHeaders: [...AGENT_API_BUNDLE.exportHeaders], importQuery: [...AGENT_API_BUNDLE.importQuery], requestMediaTypes: [...AGENT_API_BUNDLE.requestMediaTypes] },
    meta: {
      keys: [...AGENT_API_META.keys],
      optionalKeys: [...AGENT_API_META.optionalKeys],
      engineKeys: [...AGENT_API_META.engineKeys],
      engineOptionalKeys: [...AGENT_API_META.engineOptionalKeys],
      engineLinkKeys: [...AGENT_API_META.engineLinkKeys],
      engineLinkOptionalKeys: [...AGENT_API_META.engineLinkOptionalKeys],
      engineLinksEntryKeys: [...AGENT_API_META.engineLinksEntryKeys],
      engineLinksEntryOptionalKeys: [...AGENT_API_META.engineLinksEntryOptionalKeys],
      engineLinkKinds: [...AGENT_API_META.engineLinkKinds],
      hostEnvironmentKeys: [...AGENT_API_META.hostEnvironmentKeys],
      hostEnvironmentModes: [...AGENT_API_META.hostEnvironmentModes],
      detectedToolKeys: [...AGENT_API_META.detectedToolKeys],
    },
    limits: { input: AGENT_API_LIMITS.input.maxChars, idempotencyKey: AGENT_API_LIMITS.idempotencyKey.maxChars, reply: AGENT_API_LIMITS.reply.maxChars },
  });
}
