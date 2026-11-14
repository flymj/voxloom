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
    "confirmation_required", "conversation_busy", "events_expired", "idempotency_conflict", "internal_error", "invalid_request", "method_not_allowed", "not_found",
    "not_granted", "payload_too_large", "revision_conflict", "unauthorized", "unavailable", "unsupported_media_type",
  ]);
  expect(contract.routes.filter(route => !route.auth).map(route => route.path)).toEqual(["/meta"]);
  expect(contract.runViewKeys).toContain("taskId");
  expect(contract.runViewKeys).toContain("conversation");
  expect(contract.revision).toBe(2);
  expect(contract.routes.map(route => route.path)).toEqual(expect.arrayContaining(["/conversations", "/conversations/:id/runs"]));
});
