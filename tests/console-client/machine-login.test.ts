import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const flags = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };

test("a machine can be added with only its host, login user and key", async () => {
  const h = await featureHarness("./features/execution-targets/index.ts", "createExecutionTargetsPage", async path => {
    if (path === "/ops/targets") return { ...flags, targets: [] };
    if (path === "/agents") return [];
    throw new Error("unexpected request");
  });
  try {
    await h.page.refresh();
    h.button("添加机器").click(); await flush();
    h.input("target-host", "lab.example.test");
    h.input("target-user", "developer");
    h.byId("target-private-key").dispatch("paste", { clipboardData: { getData: () => "SYNTHETIC_PRIVATE_KEY" } }); await flush();
    h.button("保存").click(); await flush();
    const write = h.calls.find(call => call.options?.method === "POST");
    expect(write?.options.body).toMatchObject({ host: "lab.example.test", user: "developer", privateKey: "SYNTHETIC_PRIVATE_KEY",
      displayName: "developer@lab.example.test", port: 22, enforcement: "supervised", pathScopes: [], hostKeyPolicy: "accept-new", confirmAcceptNew: true });
    expect(write?.options.body.targetId).toMatch(/^machine-[a-f0-9-]+$/);
  } finally { h.dispose(); }
});
