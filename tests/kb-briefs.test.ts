import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
import {
  briefsForBoundRefs,
  describeBoundKnowloomKbs,
  parseKnowloomCatalog,
  renderKnowloomKbBriefs,
  type KnowloomKbBrief,
} from "../src/knowledge/kb-briefs.ts";
import type { FetchLike } from "../src/knowledge/knowloom-bridge.ts";
import { isVoxloomProductTurn } from "../src/runtime/product-turn.ts";
import { RuntimeHost, type RuntimeOutputEvent } from "../src/runtime/runtime-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("ordinary knowledge questions are not VoxLoom product turns", () => {
  for (const message of [
    "蚀刻工艺的选择比怎么计算？",
    "介绍一下薄膜沉积的原理",
    "这个知识库里关于光刻胶的厚度要求是什么？",
    "如何配置 Jenkins 的插件？",
    "定时器电路的原理是什么",
    "",
  ]) expect(isVoxloomProductTurn(message)).toBe(false);
});

test("explicit VoxLoom usage, schedules, skills, accounts and plugins activate the product path", () => {
  for (const message of [
    "VoxLoom 怎么配置？",
    "帮我设一个每天早上的定时任务",
    "如何绑定钉钉账号",
    "怎么安装插件",
    "技能怎么启用",
    "你有什么能力",
    "Manage skills.",
  ]) expect(isVoxloomProductTurn(message)).toBe(true);
});

test("catalog prose is kept and unbound rows, paths and secrets are not", () => {
  const rows = parseKnowloomCatalog(JSON.stringify({
    schema: "knowloom.kb-list.v1",
    status: "completed",
    knowledge_bases: [
      { kb_id: "kb_etch", name: "刻蚀工艺手册", document_count: 12, state: "ready", queryable: true, reason_codes: [], active_job_id: null, summary: "覆盖选择比与终点检测", path: "/secret/etch" },
      { kb_id: "kb_other", name: "其他库", document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null, description: "不该注入" },
    ],
  }));
  expect(rows.map((row) => row.summary)).toEqual(["覆盖选择比与终点检测", "不该注入"]);
  const briefs = briefsForBoundRefs(["kb_etch"], rows);
  const text = renderKnowloomKbBriefs(briefs);
  expect(text).toContain("刻蚀工艺手册");
  expect(text).toContain("覆盖选择比与终点检测");
  expect(text).toContain("12 篇");
  expect(text).not.toContain("其他库");
  expect(text).not.toContain("kb_etch");
  expect(text).not.toContain("/secret");
  expect(renderKnowloomKbBriefs([])).toBeNull();
});

test("markdown catalogs still supply titles when KnowLoom has no summary field", () => {
  const rows = parseKnowloomCatalog([
    "| Name | KB ID | State | Queryable | Docs | Recipe | Path |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| 设备手册 | kb_tool | ready | yes | 4 | default | /secret/tool |",
  ].join("\n"));
  expect(rows).toEqual([{ kbId: "kb_tool", name: "设备手册", summary: null, queryable: true, docs: 4 }]);
  expect(renderKnowloomKbBriefs(briefsForBoundRefs(["kb_tool"], rows))).toContain("设备手册（4 篇）");
});

const SELF_URL = "http://127.0.0.1:49152/mcp/";
const P_URL = "http://127.0.0.1:49153/mcp/";
const SELF_TOKEN = "s".repeat(40);
const P_TOKEN = "p".repeat(40);

function catalog(rows: unknown[]): string {
  return JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: rows });
}
const row = (kb_id: string, name: string, summary: string) => ({
  kb_id, name, document_count: 3, state: "ready", queryable: true, reason_codes: [], active_job_id: null, summary, path: `/secret/${kb_id}`,
});

function sources(): { paths: ReturnType<typeof resolvePaths>; credentials: CredentialStore; fetchFn: FetchLike } {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-kb-briefs-"));
  roots.push(dir);
  mkdirSync(join(dir, "knowloom"), { recursive: true });
  writeFileSync(join(dir, "knowloom", "endpoint.json"), JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: SELF_URL, token: SELF_TOKEN }), { mode: 0o600 });
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  writeSettings(paths, { knowloomMcpUrl: "" });
  writeSharedProvisionsRoot(dir, {
    schemaVersion: 1, revision: 1, providers: [], channels: [],
    knowledge: [{ knowledgeId: "eng", label: "Eng", url: P_URL, token: P_TOKEN, kbIds: ["kb_p1"] }],
  } as never);
  const fetchFn: FetchLike = async (url, init) => {
    const payload = JSON.parse(init.body) as { id?: number; method: string };
    const json = (result: unknown, status = 200) => ({
      ok: status < 400, status,
      headers: { get: (name: string) => name.toLowerCase() === "content-type" ? "application/json" : name.toLowerCase() === "mcp-session-id" ? "session" : null },
      text: async () => status === 202 ? "" : JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }),
    });
    if (payload.method === "initialize") return json({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "knowloom", version: "1" } });
    if (payload.id === undefined) return json(null, 202);
    const auth = init.headers.authorization ?? init.headers.Authorization;
    const expected = url === SELF_URL ? SELF_TOKEN : P_TOKEN;
    if (auth !== `Bearer ${expected}`) return json({ error: { code: -32001, message: "denied" } }, 401);
    const text = url === SELF_URL
      ? catalog([row("kb_etch", "刻蚀工艺手册", "覆盖选择比与终点检测"), row("kb_other", "其他库", "不该注入")])
      : catalog([row("kb_p1", "设备手册", "设备维护步骤"), row("kb_secret", "SECRET-NAME", "SECRET-SUMMARY")]);
    return json({ content: [{ type: "text", text }], isError: false });
  };
  return { paths, credentials, fetchFn };
}

test("bound refs are described from KnowLoom and every other catalog row stays out", async () => {
  const ctx = sources();
  const briefs = await describeBoundKnowloomKbs(ctx, ["kb_etch", "p:eng/kb_p1", "p:eng/kb_secret", "kb_missing"]);
  expect(briefs.map((brief) => brief.ref)).toEqual(["kb_etch", "p:eng/kb_p1"]);
  expect(briefs[0]).toMatchObject({ title: "刻蚀工艺手册", summary: "覆盖选择比与终点检测", documentCount: 3, queryable: true });
  expect(briefs[1]?.title).toBe("设备手册");
  const rendered = JSON.stringify(briefs);
  for (const secret of ["其他库", "不该注入", "SECRET", "/secret", SELF_TOKEN, P_TOKEN]) expect(rendered).not.toContain(secret);
});

test("isolated chat shows bound KB briefs and withholds product skills until the user asks about VoxLoom", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kb-brief-chat-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const asked: string[][] = [];
  const prompts: string[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string }[] };
    prompts.push(body.messages[0]!.content);
    const chunk = (delta: Record<string, unknown>, reason: string | null) =>
      `data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: "按资料回答。" }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  }});
  const registry = Registry.open(paths.registryDb);
  let host: RuntimeHost | undefined;
  try {
    const catalog = async (kbIds: readonly string[]): Promise<KnowloomKbBrief[]> => {
      asked.push([...kbIds]);
      return [
        { ref: "kb_etch", title: "刻蚀工艺手册", summary: "覆盖选择比与终点检测", documentCount: 12, queryable: true },
        { ref: "kb_other", title: "不该出现的库", summary: "机密目录", documentCount: 1, queryable: true },
      ];
    };
    host = await RuntimeHost.start({ paths, sessionStore: registry, knowloomKbCatalog: catalog });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const base = {
      sessionScopeId: "room", workspaceId: "room", instructionRevision: 1, requestedCapabilities: ["read"] as const,
      instructions: ["只根据已绑定的工艺资料回答。"], modelId: "fixture:chat", knowloomKbs: ["kb_etch"], chatIsolation: true,
    };
    const outputs: RuntimeOutputEvent[] = [];
    const ordinary = await host.run({ ...base, correlationId: "etch", message: "选择比怎么计算？" }, { onOutput: async (event) => { outputs.push(event); } });
    expect(ordinary.status).toBe("completed");
    expect(prompts[0]).toContain("刻蚀工艺手册");
    expect(prompts[0]).toContain("覆盖选择比与终点检测");
    expect(prompts[0]).not.toContain("不该出现的库");
    expect(prompts[0]).not.toContain("kb_etch");
    expect(prompts[0]).not.toContain("voxloom-product-guide");
    expect(prompts[0]).not.toContain("VoxLoom 通用能力与能力边界");
    expect(prompts[0]).not.toContain("voxloom_builtin_read");
    const product = await host.run({ ...base, correlationId: "product", sessionScopeId: "room-product", message: "VoxLoom 怎么配置定时任务？" });
    expect(product.status).toBe("completed");
    expect(prompts[1]).toContain("刻蚀工艺手册");
    expect(prompts[1]).toContain("voxloom-product-guide");
    expect(prompts[1]).toContain("VoxLoom 通用能力与能力边界");
    expect(prompts[1]).toContain("voxloom_builtin_read");
    expect(asked).toEqual([["kb_etch"], ["kb_etch"]]);
    expect(outputs.map((event) => event.kind)).toEqual(["started", "delta", "accepted"]);
  } finally {
    await host?.close();
    registry.close();
    await provider.stop(true);
  }
}, 15_000);
