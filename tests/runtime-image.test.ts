import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";

test.each(["conversation", "coding"] as const)("%s delivers original image bytes through the embedded runtime to the model", async (kind) => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-image-"));
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const delegate = new llmGateway.ScriptedCorpusGateway([[
    { kind: "model.request.started", payload: { request_id: "image-answer" } },
    { kind: "model.content.delta", payload: { delta: "已检查图片。" } },
    { kind: "model.stop", payload: { reason: "stop" } },
  ]]);
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) { requests.push(request); yield* delegate.astream(request); } };
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const input = { correlationId: "image", sessionScopeId: "image-scope", workspaceId: "image-workspace", instructionRevision: 1, instructions: ["检查图片"], modelId: "fixture:model", message: "看看这张图", attachments: [{ mime: "image/png", filename: "pixel.png", dataBase64: pixels }] };
  try {
    const result = kind === "coding"
      ? await host.runCodingTask({ ...input, taskId: "image-task", repositoryRoot: root, limits: {}, requiresWrite: false })
      : await host.run({ ...input, requestedCapabilities: ["read"] });
    expect(result.status).toBe("completed");
    expect(JSON.stringify(requests[0])).toContain(`data:image/png;base64,${pixels}`);
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
