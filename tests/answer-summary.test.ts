import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampSummary, createAnswerSummaryPort, SUMMARY_MAX_CHARS } from "../src/dispatch/answer-summary.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import {
  writeProvisionsRoot,
  writeProvisionsStateRoot,
  writeSharedProvisionsRoot,
} from "../src/config/provisions.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "answer-summary-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A platform root plus one tenant whose applied default maps to shared.gpt-a, exactly like a real dispatch. */
function modelFixture() {
  const dir = root();
  const paths = resolvePaths(dir);
  const tenantRoot = join(dir, "users", OWNER);
  mkdirSync(tenantRoot, { recursive: true });
  // tenantRegistryFile only resolves a tenant whose registry database actually exists.
  Registry.open(join(tenantRoot, "registry.sqlite")).close();
  const selection = { providerId: "shared", model: "gpt-a" };
  writeProvisionsRoot(dir, {
    schemaVersion: 1, revision: 1, channels: [], defaultModel: selection,
    providers: [{
      providerId: "shared", label: "Shared", baseUrl: "https://example.invalid/v1", apiKey: "",
      apiFormat: "openai" as const, models: ["gpt-a", "gpt-b"], sharedModels: ["gpt-a", "gpt-b"],
    }],
  });
  writeSharedProvisionsRoot(tenantRoot, {
    schemaVersion: 1, revision: 1, channels: [], knowledge: [], defaultModel: selection,
    providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai" as const, models: ["gpt-a", "gpt-b"] }],
  });
  writeProvisionsStateRoot(tenantRoot, {
    digest: "fixture", appliedAt: new Date().toISOString(), errors: [], channels: {},
    providers: { shared: {
      digest: "fixture", models: ["gpt-a", "gpt-b"], runtimeProviderId: "shared",
      modelIds: { "gpt-a": "shared.gpt-a", "gpt-b": "shared.gpt-b" },
    } },
  });
  return paths;
}

const ledger = {
  streamRecord: () => ({ intakeId: "intake-1" }),
  getIntake: () => ({ userId: OWNER, agentId: "agent-1" }),
};

test("clampSummary strips markdown, emoji and boilerplate down to plain spoken points", () => {
  expect(clampSummary("**服务**已恢复。")).toBe("服务已恢复。");
  expect(clampSummary("结论：服务正常。")).toBe("服务正常。");
  expect(clampSummary("# 标题\n正文要点")).toBe("标题 正文要点");
  expect(clampSummary("前\n```\ncode\n```\n后")).toBe("前 后");
  expect(clampSummary("用 `bun test` 跑")).toBe("用 bun test 跑");
  expect(clampSummary("见[文档](https://x.example)")).toBe("见文档");
  expect(clampSummary("![图](https://x.example/a.png)要点")).toBe("要点");
  expect(clampSummary("- 第一点\n- 第二点")).toBe("第一点 第二点");
  expect(clampSummary("完成 ✅🎉")).toBe("完成");
  expect(clampSummary("中国 🇨🇳 赢了")).toBe("中国 赢了");
  expect(clampSummary("好的，服务正常。")).toBe("服务正常。");
  expect(clampSummary("以下是总结：服务正常。")).toBe("服务正常。");
  expect(clampSummary("好的，以下是总结：服务正常。")).toBe("服务正常。");
});

test("clampSummary clamps to 200 code points, backing off to a sentence boundary within the last 40", () => {
  expect(Array.from(clampSummary("字".repeat(250))!).length).toBe(SUMMARY_MAX_CHARS);
  // A sentence end at index 180 sits inside the last-40 window, so the cut keeps the whole sentence.
  const nearBoundary = clampSummary("字".repeat(180) + "。" + "尾".repeat(30))!;
  expect(nearBoundary).toBe("字".repeat(180) + "。");
  expect(Array.from(nearBoundary).length).toBe(181);
  // A boundary at index 150 is outside the window: hard clamp at exactly 200.
  const farBoundary = clampSummary("字".repeat(150) + "。" + "尾".repeat(60))!;
  expect(Array.from(farBoundary).length).toBe(SUMMARY_MAX_CHARS);
  expect(farBoundary.endsWith("。")).toBe(false);
});

test("clampSummary returns null for empty, whitespace, emoji-only and boilerplate-only input", () => {
  expect(clampSummary("")).toBeNull();
  expect(clampSummary("   \n  ")).toBeNull();
  expect(clampSummary("🎉🎉")).toBeNull();
  expect(clampSummary("好的，")).toBeNull();
});

test("the port resolves the owner's current default model and clamps the completion", async () => {
  const paths = modelFixture();
  const captured: Array<Record<string, unknown>> = [];
  const runtime = {
    completePrompt: async (input: Record<string, unknown>) => {
      captured.push(input);
      return "**好的，**服务已恢复。✅";
    },
  };
  const port = createAnswerSummaryPort({ runtime: runtime as never, paths, ledger });
  const body = "长".repeat(5000);
  const result = await port({ streamId: "stream-1", taskId: "task-1", body });
  expect(result).toBe("服务已恢复。");
  expect(captured).toHaveLength(1);
  expect(captured[0]!.modelId).toBe("shared.gpt-a");
  expect(captured[0]!.message).toBe(body);
  expect(String(captured[0]!.requestId).startsWith("answer-summary:")).toBe(true);
  expect(captured[0]!.telemetry).toEqual({ source: "unknown", correlationId: "answer-summary" });
  expect(captured[0]!.signal).toBeInstanceOf(AbortSignal);
  expect((captured[0]!.signal as AbortSignal).aborted).toBe(false);
});

test("the port truncates the body to 20000 chars before calling the model", async () => {
  const paths = modelFixture();
  let message = "";
  const runtime = { completePrompt: async (input: { message: string }) => { message = input.message; return "要点。"; } };
  const port = createAnswerSummaryPort({ runtime: runtime as never, paths, ledger });
  await port({ streamId: "stream-1", taskId: "task-1", body: "长".repeat(25_000) });
  expect(message).toBe("长".repeat(20_000));
});

test("a model failure resolves to null so the card falls back to a mechanical head", async () => {
  const paths = modelFixture();
  const runtime = { completePrompt: async () => { throw new Error("model offline"); } };
  const port = createAnswerSummaryPort({ runtime: runtime as never, paths, ledger });
  expect(await port({ streamId: "stream-1", taskId: "task-1", body: "长".repeat(2000) })).toBeNull();
});

test("without a usable default the port never calls the model and resolves to null", async () => {
  const paths = resolvePaths(root());
  let called = false;
  const runtime = { completePrompt: async () => { called = true; return "x"; } };
  const port = createAnswerSummaryPort({ runtime: runtime as never, paths, ledger });
  expect(await port({ streamId: "stream-1", taskId: "task-1", body: "长".repeat(2000) })).toBeNull();
  expect(called).toBe(false);
});
