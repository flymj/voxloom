import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
test("in-use models list their references without echoing unrelated server fields", () => {
  const error = responseError(409, {
    code: "platform_model_in_use",
    references: [{ kind: "agent", id: "agent-1", modelId: "Qwen3.8-Max" }],
    apiKey: "private-key",
    message: "secret-url",
  });
  expect(error.message).toContain("agent-1");
  expect(error.message).toContain("Qwen3.8-Max");
  expect(error.message).not.toMatch(/private-key|secret-url/);
  expect(error.extra?.references).toEqual([{kind:"agent",id:"agent-1",modelId:"Qwen3.8-Max"}]);
});
