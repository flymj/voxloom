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

test("interrupting a streaming answer preserves its public prefix and starts one new turn", async () => {
  const gate = Promise.withResolvers<void>();
  const f = await setup({ pauseDelivery: () => gate.promise, afterCancel: gate.resolve });
  const created = await f.run("PAUSE-FIRST-DELIVERY", { conversation: "interrupt" });
  const id = created.body.run.taskId;
  const response = await fetch(f.parent.origin + "/api/agent/v1/runs/" + id + "/events", { headers: { authorization: "Bearer " + f.token } });
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes("The part you already saw.")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Final delivery ended before its first delta");
      text += new TextDecoder().decode(value);
    }
    const input = { inputId: "interruption-1", message: "CHANGE-DIRECTION", continueDelivery: true };
    const path = `/runs/${id}/steer`;
    const receipt = await f.api(f.token, "POST", path, input);
    expect(receipt.body).toMatchObject({ status: "continued", previous: { taskId: id, status: "cancelled", result: { text: "The part you already saw." } } });
    const next = receipt.body.run.taskId;
    expect((await f.api(f.token, "POST", path, input)).body.run.taskId).toBe(next);
    const outcome = await f.finish(next);
    if (outcome.status !== "completed") console.error("Continuation events", (await f.sse(`/runs/${next}/events`)).messages);
    expect(outcome.status).toBe("completed");
    const history = (await f.api(f.token, "GET", "/conversations/interrupt/runs")).body.runs;
    expect(history.map((entry: any) => entry.input)).toEqual(["PAUSE-FIRST-DELIVERY", "CHANGE-DIRECTION"]);
    expect(history[0].run.result.text).toBe("The part you already saw.");
    expect(gatewayTexts.some(entry => entry.includes("CHANGE-DIRECTION") && entry.includes("The part you already saw."))).toBe(true);
  } finally { gate.resolve(); await reader.cancel(); }
}, 20_000);
