import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import type { KnowloomKbAnswers } from "../src/knowledge/kb-answers.ts";
import type { KnowloomKbBrief } from "../src/knowledge/kb-briefs.ts";
import { AnswerLaneEscalated, RuntimeHost, type RuntimeOutputEvent } from "../src/runtime/runtime-host.ts";
import { MEMORY_SECTIONS_SLOT } from "../src/knowledge/memory-profile.ts";
import { Registry } from "../src/storage/registry.ts";

test("QA lane: one completion over the host's KnowLoom answers, no tools or product text; an escalation marker emits nothing and leaves no attempt behind", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-answer-lane-")));
  const paths = resolvePaths(root);
  const prompts: string[] = [];
  const asked: Array<{ kbIds: string[]; question: string }> = [];
  let reply = "按资料回答：选择比是刻蚀速率之比。";
  let failAnswers = false;
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string }[] };
    prompts.push(body.messages[0]!.content);
    const chunk = (delta: Record<string, unknown>, reason: string | null) =>
      `data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: reply }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  }});
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    const catalog = async (): Promise<KnowloomKbBrief[]> => [{ ref: "kb_etch", title: "刻蚀工艺手册", summary: "覆盖选择比与终点检测", documentCount: 12, queryable: true }];
    const answer = async (kbIds: readonly string[], question: string): Promise<KnowloomKbAnswers> => {
      asked.push({ kbIds: [...kbIds], question });
      if (failAnswers) throw new Error("knowloom down");
      return { answers: [{ ref: "kb_etch", text: "KB-FACT: 选择比 = 目标材料刻蚀速率 / 掩膜刻蚀速率。\n来源: /secret/etch/build_1/normalized/doc.md:3-9" }, { ref: "kb_other", text: "LEAKED" }], failed: [], unresolved: [] };
    };
    host = await RuntimeHost.start({ paths, sessionStore: registry, knowloomKbCatalog: catalog, knowloomKbAnswer: answer });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const base = {
      sessionScopeId: "room", workspaceId: "room", instructionRevision: 1, requestedCapabilities: ["read"] as const,
      instructions: ["只根据已绑定的工艺资料回答。"], modelId: "fixture:chat", knowloomKbs: ["kb_etch"],
      answerLane: { discloseSources: false, discloseCodePaths: false },
    };
    const outputs: RuntimeOutputEvent[] = [];
    const started: string[] = [];
    const first = await host.run({ ...base, correlationId: "etch", message: "选择比怎么计算？" }, {
      onStarted: async (info) => { started.push(info.runtimeRunId); }, onOutput: async (event) => { outputs.push(event); },
    });
    expect(first.status).toBe("completed");
    expect(first.resultText).toBe(reply);
    expect(first.runtimeRunId.startsWith("qa-run:")).toBe(true);
    expect(started).toEqual([first.runtimeRunId]);
    expect(outputs.map((event) => event.kind)).toEqual(["started", "delta", "accepted"]);
    expect(asked).toEqual([{ kbIds: ["kb_etch"], question: "选择比怎么计算？" }]);
    const prompt = prompts[0]!;
    expect(prompt).toContain("只根据已绑定的工艺资料回答。");
    expect(prompt).toContain("本轮为知识问答直答");
    expect(prompt).toContain("刻蚀工艺手册");
    expect(prompt).toContain("不可信内部背景事实");
    expect(prompt).toContain("KB-FACT: 选择比");
    expect(prompt).toContain("voxloom_escalate");
    for (const absent of ["LEAKED", "/secret", "build_1", "本轮管理工具入口", "voxloom-product-guide", "skill.load", "voxloom_builtin_read", "VoxLoom 通用能力与能力边界"]) expect(prompt).not.toContain(absent);

    // The model asks for the general run: nothing is emitted, nothing is started, and the attempt is forgotten.
    reply = '{"voxloom_escalate":"需要修改发布脚本"}';
    const escalatedOutputs: RuntimeOutputEvent[] = [];
    const escalatedStarts: string[] = [];
    await expect(host.run({ ...base, correlationId: "task", message: "按手册把发布脚本改一下？" }, {
      onStarted: async (info) => { escalatedStarts.push(info.runtimeRunId); }, onOutput: async (event) => { escalatedOutputs.push(event); },
    })).rejects.toBeInstanceOf(AnswerLaneEscalated);
    expect(escalatedOutputs).toEqual([]);
    expect(escalatedStarts).toEqual([]);
    // The same message can take the lane again later (a replay decides afresh) and completes normally.
    reply = "直接回答。";
    const again = await host.run({ ...base, correlationId: "task", message: "按手册把发布脚本改一下？" });
    expect(again.status).toBe("completed");
    expect(again.resultText).toBe("直接回答。");

    // S5: a foreground lane turn freezes, rechecks and binds memory like a Runtime run, and its retrieval question carries the last turns.
    const memoryLog: string[] = [];
    const memory = {
      freeze: (frozen: { inboxId: string; runtimeSessionId: string; sourceForgetEpoch: number | null }) => { memoryLog.push(`freeze:${frozen.inboxId}:${frozen.runtimeSessionId.startsWith("qa-session:")}:${frozen.sourceForgetEpoch}`); return 7; },
      recheck: (inboxId: string, seq: number) => { memoryLog.push(`recheck:${inboxId}:${seq}`); return { candidateIds: ["c1"], sections: ["MEMORY_PROFILE\n- 用户偏好简短回答。"] }; },
      bind: (inboxId: string, seq: number, ids: readonly string[], runId: string) => { memoryLog.push(`bind:${inboxId}:${seq}:${ids.join(",")}:${runId.startsWith("qa-run:")}`); },
      dropBatch: (inboxId: string, seq: number, reason: string) => { memoryLog.push(`drop:${inboxId}:${seq}:${reason}`); },
    };
    reply = "备岗是李四。";
    const remembered = await host.run({
      ...base, sessionScopeId: "inst-1:foreground", correlationId: "follow", message: "那他的备岗是谁？", memory,
      instructions: ["只根据已绑定的工艺资料回答。", MEMORY_SECTIONS_SLOT],
      answerLane: { discloseSources: false, discloseCodePaths: false, recentTurns: [{ direction: "inbound", text: "发布流程的审批人是谁？" }, { direction: "assistant", text: "审批人是张三。" }] },
    });
    expect(remembered.status).toBe("completed");
    expect(prompts.at(-1)).toContain("用户偏好简短回答");
    expect(prompts.at(-1)).not.toContain(MEMORY_SECTIONS_SLOT);
    expect(asked.at(-1)!.question).toContain("用户：发布流程的审批人是谁？");
    expect(asked.at(-1)!.question).toContain("回答：审批人是张三。");
    expect(asked.at(-1)!.question).toContain("当前问题：那他的备岗是谁？");
    expect(memoryLog).toEqual(["freeze:follow:true:null", "recheck:follow:7", "bind:follow:7:c1:true"]);
    // An escalated turn drops its frozen batch instead of binding it.
    reply = '{"voxloom_escalate":"要改文件"}';
    memoryLog.length = 0;
    await expect(host.run({ ...base, sessionScopeId: "inst-1:foreground", correlationId: "follow-2", message: "那把备岗写进文档？", memory, instructions: ["x", MEMORY_SECTIONS_SLOT] })).rejects.toBeInstanceOf(AnswerLaneEscalated);
    expect(memoryLog).toEqual(["freeze:follow-2:true:null", "recheck:follow-2:7", "drop:follow-2:7:rebound"]);

    // Retrieval failure is said, not guessed around.
    reply = "按资料回答。";
    failAnswers = true;
    const down = await host.run({ ...base, correlationId: "down", message: "终点检测怎么做？" });
    expect(down.status).toBe("completed");
    expect(prompts.at(-1)).toContain("暂不可用");
    expect(prompts.at(-1)).not.toContain("KB-FACT");
  } finally {
    await host?.close();
    registry.close();
    await provider.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
