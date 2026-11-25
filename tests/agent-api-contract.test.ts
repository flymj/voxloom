import { expect, test } from "bun:test";
import { buildAgentApiContract } from "../src/contracts/agent-api-contract.ts";

const file = new URL("../docs/contracts/voxloom-agent-api.v1.json", import.meta.url);

test("the committed Agent API contract equals the builder output", async () => {
  const committed = JSON.parse(await Bun.file(file).text());
  expect(committed).toEqual(JSON.parse(JSON.stringify(buildAgentApiContract())));
});

test("the contract lists the closed error set and the owner-door routes", () => {
  const contract = buildAgentApiContract();
  expect(contract.errors.map(item => item.code)).toEqual([
    "confirmation_mismatch", "confirmation_required", "conversation_busy", "events_expired", "idempotency_conflict", "internal_error", "invalid_request", "method_not_allowed", "not_found",
    "not_granted", "payload_too_large", "placement_elsewhere", "revision_conflict", "scope_required", "unauthorized", "unavailable", "unsupported_media_type",
  ]);
  expect(contract.routes.filter(route => !route.auth).map(route => route.path)).toEqual(["/meta"]);
  expect(contract.runViewKeys).toContain("taskId");
  expect(contract.runViewKeys).toContain("conversation");
  expect(contract.revision).toBe(4);
  expect(contract.capabilities.management).toBe(true);
  // V2: Changes and owner-door host approvals ride on revision 4 with no new error code.
  expect(contract.capabilities).toMatchObject({ changes: true, hostApprovals: true });
  expect(contract.routes.filter(route => route.path.startsWith("/changes")).map(route => `${route.method} ${route.path}`)).toEqual([
    "GET /changes", "POST /changes", "GET /changes/:id", "POST /changes/:id", "POST /changes/:id/undo", "GET /changes/tools",
  ]);
  expect(contract.changes.decideFields).toContain("digest");
  expect(contract.runViewOptionalKeys).toEqual(["changes"]);
  expect(contract.runRequest.fields).toContain("management");
  expect(contract.routes.map(route => route.path)).toEqual(expect.arrayContaining(["/conversations", "/conversations/:id/runs", "/agents/:ownerAccountId/:agentId/bundle", "/bundles/preview", "/bundles/import"]));
});
