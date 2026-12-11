import { expect, test } from "bun:test";
import { buildAgentApiContract } from "../src/contracts/agent-api-contract.ts";

const file = new URL("../docs/contracts/voxloom-agent-api.v1.json", import.meta.url);

test("the committed Agent API contract equals the builder output", async () => {
  const committed = JSON.parse(await Bun.file(file).text());
  expect(committed).toEqual(JSON.parse(JSON.stringify(buildAgentApiContract())));
});

test("the contract describes group chat and its reasons carried in details.toolCode", () => {
  const contract = buildAgentApiContract();
  expect(contract.capabilities.groups).toBe(true);
  expect(contract.groups.eventTypes).toEqual(expect.arrayContaining(["turn.granted", "turn.ended", "message.posted", "member.joined"]));
  expect(contract.groups.reasons).toContain("not_owner");
  expect(contract.accountEvents.eventTypes).toEqual(expect.arrayContaining(["group.changed", "group.activity"]));
  expect(contract.accountEvents.managementOnly).toEqual(expect.arrayContaining(["group.changed", "group.activity"]));
  expect(contract.accountEvents.keys).toMatchObject({ "group.changed": ["groupId"], "group.activity": ["groupId", "groupSeq"] });
  expect(contract.groups.eventTypes).toContain("turn.waiting");
  expect(contract.groups.agentKinds).toEqual(["local", "qca", "a2a"]);
  expect(contract.capabilities.groupA2aMembers).toBe(true);
  expect(contract.groups.reasons).toEqual(expect.arrayContaining(["a2a_unsupported", "a2a_card_missing"]));
  expect(contract.groups.memberOptionalKeys).toEqual(["agentKind"]);
  expect(contract.groups.turnEndedOptionalKeys).toEqual(["detail", "messageSeq", "reason"]);
  expect(contract.groups.turnDetailMaxChars).toBe(300);
  expect(contract.groups.turnReasons).toEqual(expect.arrayContaining(["qca_offline", "qca_failed", "qca_needs_input"]));
  expect(contract.groups.waitKinds).toEqual(["approval", "draft", "input"]);
  expect(contract.groups.settingsKeys).toContain("waiting");
  expect(contract.groups.ownerTimeoutSeconds).toEqual({ min: 60, max: 86_400, default: 1_800 });
  expect(contract.groups.viewKeys).toContain("waiting");
  expect(contract.groups.waitingKeys).toEqual(["agent", "grantSeq", "kind", "runId", "sinceSeq"]);
  expect(contract.groups.turnReasons).toContain("owner_timeout");
  expect(contract.groups.reasons).toContain("invalid_waiting");
  expect(contract.groups.conversationPattern).toBe("^group\\.[A-Za-z0-9_-]{26}\\.[0-9a-f]{8}$");
});

test("the revision 5 contract lists the closed error set and owner routes", () => {
  const contract = buildAgentApiContract();
  expect(contract.errors.map(item => item.code)).toEqual([
    "confirmation_mismatch", "confirmation_required", "conversation_busy", "events_expired", "idempotency_conflict", "internal_error", "invalid_request", "method_not_allowed", "not_found",
    "not_granted", "payload_too_large", "placement_elsewhere", "revision_conflict", "scope_required", "unauthorized", "unavailable", "unsupported_media_type",
  ]);
  expect(contract.routes.filter(route => !route.auth).map(route => route.path)).toEqual(["/meta"]);
  expect(contract.runViewKeys).toContain("taskId");
  expect(contract.runViewKeys).toContain("conversation");
  expect(contract.revision).toBe(5);
  // Revision 5: an inbound A2A task parked for approval is announced to the owner as a management-only event.
  expect(contract.accountEvents.eventTypes).toContain("a2a.approval");
  expect(contract.accountEvents.managementOnly).toContain("a2a.approval");
  expect(contract.accountEvents.keys["a2a.approval"]).toEqual(["approvals", "ownerAccountId", "taskId"]);
  expect(contract.capabilities.management).toBe(true);
  // V2: Changes and owner-door host approvals ride on revision 4 with no new error code.
  expect(contract.capabilities).toMatchObject({ changes: true, hostApprovals: true });
  expect(contract.routes.filter(route => route.path.startsWith("/changes")).map(route => `${route.method} ${route.path}`)).toEqual([
    "GET /changes", "POST /changes", "GET /changes/:id", "POST /changes/:id", "POST /changes/:id/undo", "GET /changes/tools",
  ]);
  expect(contract.changes.decideFields).toContain("digest");
  expect(contract.runViewOptionalKeys).toEqual(["artifacts", "changes", "failure", "origin", "peerReplies", "wake"]);
  expect(contract.runRequest.fields).toContain("management");
  expect(contract.routes.map(route => route.path)).toEqual(expect.arrayContaining(["/conversations", "/conversations/:id/runs", "/agents/:ownerAccountId/:agentId/bundle", "/bundles/preview", "/bundles/import"]));
});

test("the contract describes the conversation wake: capability, account event and history entry keys", () => {
  const contract = buildAgentApiContract();
  expect(contract.capabilities.conversationWake).toBe(true);
  expect(contract.capabilities.peerReplies).toBe(true);
  expect(contract.runEvents.kinds).toContain("peer.reply");
  expect(contract.peerReplies.eventKeys).toEqual(["agent", "at", "callId", "kind", "remote", "text"]);
  expect(contract.runViewOptionalKeys).toContain("peerReplies");
  expect(contract.accountEvents.eventTypes).toContain("conversation.run_started");
  expect(contract.accountEvents.managementOnly).toContain("conversation.run_started");
  expect(contract.accountEvents.keys).toMatchObject({ "conversation.run_started": ["agentId", "conversationId", "origin", "ownerAccountId", "runId"] });
  expect(contract.conversations.historyOrigins).toEqual(["routine", "wake"]);
  expect(contract.conversations.wakeKinds).toEqual(["background", "watch", "a2a"]);
  expect(contract.capabilities.a2aInbox).toBe(true);
  expect(contract.accountEvents.eventTypes).toContain("a2a.inbound");
  expect(contract.accountEvents.managementOnly).toContain("a2a.inbound");
  expect(contract.accountEvents.keys).toMatchObject({ "a2a.inbound": ["agentId", "ownerAccountId", "state", "taskId"] });
});
