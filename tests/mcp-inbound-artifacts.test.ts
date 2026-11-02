import { expect, test } from "bun:test";
import { executeInboundTool, type InboundToolContext } from "../src/mcp/inbound/execute.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import type { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";

const taskId = "task-1", revisionId = "11111111-1111-4111-8111-111111111111";

function context(): InboundToolContext {
  const artifact = {
    artifactId: "artifact-1", revisionId, kind: "text" as const, name: "报告.md", description: "review report",
    mediaType: "text/markdown", sizeBytes: 7, sha256: "a".repeat(64), origin: "self" as const, state: "available" as const,
    createdAt: 100, supersedesRevisionId: null, derivedFromRevisionId: null, source: { private: true },
  };
  const service = {
    collaboration: async () => ({ calls: [], messages: [], artifacts: [artifact], evidence: [] }),
    artifactDownload: async (_userId: string, _taskId: string, revision: string) => {
      if (revision === "missing") throw new PersonalControlError("NOT_FOUND", "artifact missing");
      if (revision === "big") return { name: "big.bin", mediaType: "application/octet-stream", bytes: new Uint8Array(1_048_577) };
      if (revision === "pdf") return { name: "review.pdf", mediaType: "application/pdf", bytes: new Uint8Array([0, 255, 16]) };
      if (revision === "jsonld") return { name: "review.jsonld", mediaType: "application/ld+json", bytes: new TextEncoder().encode('{"ok":true}') };
      return { name: "报告.md", mediaType: "text/markdown", bytes: new TextEncoder().encode("# 报告") };
    },
  } as unknown as PersonalToolsService;
  return {
    principal: { userId: "user-1", displayName: "alice" }, service,
    agents: { list: () => [], get: () => null },
  };
}

test("artifact metadata exposes names and revisions but never digests or source internals", async () => {
  const result = await executeInboundTool("list_task_artifacts", { taskId }, context());
  expect(result.isError).toBe(false);
  const artifacts = (result.payload as { artifacts: Array<Record<string, unknown>> }).artifacts;
  expect(artifacts).toEqual([expect.objectContaining({ artifactId: "artifact-1", revisionId, name: "报告.md", mediaType: "text/markdown", state: "available" })]);
  expect(artifacts[0]).not.toHaveProperty("sha256");
  expect(artifacts[0]).not.toHaveProperty("source");
});

test("artifact download returns utf8 for text and base64 for binary, with a hard size cap", async () => {
  const text = await executeInboundTool("get_task_artifact", { taskId, revisionId }, context());
  expect(text.payload).toMatchObject({ name: "报告.md", mediaType: "text/markdown", encoding: "utf8", content: "# 报告" });

  const binary = await executeInboundTool("get_task_artifact", { taskId, revisionId: "pdf" }, context());
  expect(binary.payload).toMatchObject({ name: "review.pdf", mediaType: "application/pdf", encoding: "base64", content: "AP8Q" });
  const jsonld = await executeInboundTool("get_task_artifact", { taskId, revisionId: "jsonld" }, context());
  expect(jsonld.payload).toMatchObject({ mediaType: "application/ld+json", encoding: "utf8", content: '{"ok":true}' });

  const big = await executeInboundTool("get_task_artifact", { taskId, revisionId: "big" }, context());
  expect(big.isError).toBe(true);
  expect(big.payload).toMatchObject({ code: "payload_too_large" });

  const missing = await executeInboundTool("get_task_artifact", { taskId, revisionId: "missing" }, context());
  expect(missing.isError).toBe(true);
  expect(missing.payload).toMatchObject({ code: "not_found" });

  const invalid = await executeInboundTool("get_task_artifact", { taskId, revisionId: "" }, context());
  expect(invalid.isError).toBe(true);
  expect(invalid.payload).toMatchObject({ code: "invalid_arguments" });
});
