import { describe, expect, test } from "bun:test";
import { createStreamIpcPair } from "./helpers/stream-ipc-fixture.ts";
test("start/update round-trip carries only strict fields", async () => {
  const { root, worker } = createStreamIpcPair();
  await root.startStream({ target: worker.target, streamId: "s", templateId: "t", contentKey: "c", content: "hi", title: "T", feedbackEnabled: false });
  await root.updateStream({ connectionId: "c", streamId: "s", operationId: "op1", contentKey: "c", content: "hi2", full: true, final: false, error: false });
  expect(worker.adapter.ops).toEqual(["start", "update"]);
});
test("capability query merges isolatesStaleUpdates from verdict", async () => {
  const { root } = createStreamIpcPair({ isolatesStaleUpdates: true });
  expect((await root.capabilities("c")).isolatesStaleUpdates).toBe(true);
});
test("unknown error maps to generic code, never raw text", async () => {
  const { root, worker } = createStreamIpcPair({ failWith: new Error("provider exploded with token abc") });
  await expect(root.updateStream({ connectionId: "c", streamId: "s", operationId: "op", contentKey: "c", content: "x", full: true, final: false, error: false })).rejects.toMatchObject({ code: "send_failed" });
  expect(JSON.stringify(worker.lastResponse)).not.toContain("provider exploded");
});
