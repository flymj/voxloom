import { afterEach, expect, test } from "bun:test";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);

test("owner can steer the same live run, and repeating a receipt cannot add the message twice", async () => {
  const stage = "pause briefly for direct input";
  const boundary = Promise.withResolvers<void>();
  const f = await setup({ beforeModel: async text => { if (text.includes(stage)) await boundary.promise; } });
  const created = await f.run(stage, { conversation: "steer" });
  const id = created.body.run.taskId;
  const path = `/runs/${id}/steer`;
  const input = { inputId: "desktop-message-1", message: "STEER-NOW focus on fabric" };
  try {
    for (let i = 0; i < 100 && !gatewayTexts.some(text => text.includes(stage)); i++) await Bun.sleep(25);
    expect(gatewayTexts.some(text => text.includes(stage))).toBe(true);
    expect((await f.api(await f.mcpToken(f.bob), "POST", path, input)).status).toBe(404);
    expect((await f.api(f.token, "POST", path, input)).body).toEqual({ status: "accepted" });
    expect((await f.api(f.token, "POST", path, input)).body).toEqual({ status: "accepted" });
  } finally { boundary.resolve(); }
  const result = await f.finish(id);
  expect(result.status).toBe("completed");
  expect(gatewayTexts.some(text => text.includes(input.message))).toBe(true);
  const history = await f.api(f.token, "GET", "/conversations/steer/runs");
  expect(history.body.runs).toHaveLength(1);
  expect(history.body.runs[0].steers).toEqual([expect.objectContaining({ id: input.inputId, text: input.message })]);
}, 20_000);
