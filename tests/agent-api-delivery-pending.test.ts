// A completed task whose checked answer the Runtime cannot save: the personal task path says exactly that, and publishes no body.
import { afterEach, expect, spyOn, test } from "bun:test";
import { persistence } from "@aerie/agent-core";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);

test("a task whose answer the Runtime could not save ends with that reason, not a generic run failure or a draft", async () => {
  const original = persistence.RuntimeEventJournal.prototype.appendRunStreamEvent;
  const spy = spyOn(persistence.RuntimeEventJournal.prototype, "appendRunStreamEvent").mockImplementation(function (this: persistence.RuntimeEventJournal, options) {
    if (options.kind === "run.output.delta" && String(options.payload.output_id).endsWith(":final-delivery-v1")) throw new Error("injected write failure");
    return original.call(this, options);
  });
  try {
    const f = await setup();
    const created = await f.run("say something", { conversation: "owed" });
    const view = await f.finish(created.body.run.taskId);
    expect(view.status).toBe("failed");
    const events = (await f.sse(`/runs/${created.body.run.taskId}/events`)).text;
    expect(events).toContain("verbatim_delivery_pending");
    expect(events).not.toContain("Done.");
    expect(JSON.stringify(view)).not.toContain("Done.");
  } finally { spy.mockRestore(); }
}, 30_000);
