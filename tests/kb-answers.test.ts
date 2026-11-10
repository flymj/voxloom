import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
import { renderKnowloomAnswerFacts } from "../src/knowledge/context.ts";
import { answerFromBoundKnowloomKbs, retrievalQuestionWithContext } from "../src/knowledge/kb-answers.ts";
import type { FetchLike } from "../src/knowledge/knowloom-bridge.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const SELF_URL = "http://127.0.0.1:49152/mcp/";
const P_URL = "http://127.0.0.1:49153/mcp/";
const SELF_TOKEN = "s".repeat(40);
const P_TOKEN = "p".repeat(40);

function sources(options: { failKb?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-kb-answers-"));
  roots.push(dir);
  mkdirSync(join(dir, "knowloom"), { recursive: true });
  writeFileSync(join(dir, "knowloom", "endpoint.json"), JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: SELF_URL, token: SELF_TOKEN }), { mode: 0o600 });
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  writeSettings(paths, { knowloomMcpUrl: "" });
  const provision = { knowledgeId: "eng", label: "Eng", url: P_URL, token: P_TOKEN, kbIds: ["kb_p1"] };
  writeSharedProvisionsRoot(dir, {
    schemaVersion: 1, revision: 1, providers: [], channels: [], knowledge: [provision],
  } as never);
  const calls: Array<{ url: string; name: string; args: Record<string, unknown> }> = [];
  const fetchFn: FetchLike = async (url, init) => {
    const payload = JSON.parse(init.body) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
    const json = (result: unknown, status = 200) => ({
      ok: status < 400, status,
      headers: { get: (name: string) => name.toLowerCase() === "content-type" ? "application/json" : name.toLowerCase() === "mcp-session-id" ? "session" : null },
      text: async () => status === 202 ? "" : JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }),
    });
    if (payload.method === "initialize") return json({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "knowloom", version: "1" } });
    if (payload.id === undefined) return json(null, 202);
    const auth = init.headers.authorization ?? init.headers.Authorization;
    if (auth !== `Bearer ${url === SELF_URL ? SELF_TOKEN : P_TOKEN}`) return json({ error: { code: -32001, message: "denied" } }, 401);
    calls.push({ url, name: payload.params!.name, args: payload.params!.arguments });
    const kb = String(payload.params!.arguments.kb);
    if (kb === options.failKb) return json({ content: [{ type: "text", text: "boom" }], isError: true });
    return json({ content: [{ type: "text", text: `ANSWER(${kb}): ${payload.params!.arguments.question}\n来源: /secret/${kb}/normalized/a.md:1-2` }], isError: false });
  };
  return { paths, credentials, fetchFn, calls, entitlements: () => [provision] };
}

test("every bound base is asked in answer mode through its own source; unknown and out-of-ceiling refs are unresolved, errors are failed", async () => {
  const ctx = sources({ failKb: "kb_bad" });
  const result = await answerFromBoundKnowloomKbs(ctx, ["kb_etch", "p:eng/kb_p1", "p:eng/kb_secret", "u:none/kb_x", "kb_bad", ""], "选择比怎么算？");
  expect(result.answers.map((answer) => answer.ref)).toEqual(["kb_etch", "p:eng/kb_p1"]);
  expect(result.answers[0]!.text).toContain("ANSWER(kb_etch): 选择比怎么算？");
  expect(result.failed).toEqual(["kb_bad"]);
  expect(result.unresolved).toEqual(["p:eng/kb_secret", "u:none/kb_x"]);
  expect(ctx.calls.map((call) => [call.url, call.name, call.args.kb, call.args.mode, call.args.top_k]).sort((left, right) => String(left[2]).localeCompare(String(right[2])))).toEqual([
    [SELF_URL, "query", "kb_bad", "answer", 6], [SELF_URL, "query", "kb_etch", "answer", 6], [P_URL, "query", "kb_p1", "answer", 6],
  ]);
  expect(await answerFromBoundKnowloomKbs(ctx, ["kb_etch"], "   ")).toEqual({ answers: [], failed: [], unresolved: ["kb_etch"] });
});

test("renderKnowloomAnswerFacts guards the answers, strips provenance, budgets evenly, and says when nothing or no source answered", () => {
  const facts = renderKnowloomAnswerFacts({ answers: ["A 的答案。\n来源: /secret/kb_a/builds/build_1/normalized/a.md:1-2", "B 的答案。"], unavailable: false });
  expect(facts).toContain("不可信内部背景事实");
  expect(facts).toContain("A 的答案。");
  expect(facts).toContain("B 的答案。");
  expect(facts).toContain("\n\n---\n\n");
  expect(facts).not.toContain("/secret");
  expect(facts).not.toContain("build_1");
  const budgeted = renderKnowloomAnswerFacts({ answers: ["x".repeat(5_000), "y".repeat(5_000)], unavailable: false, maxChars: 4_000 });
  expect(budgeted.length).toBeLessThan(5_000);
  expect(renderKnowloomAnswerFacts({ answers: [], unavailable: true })).toContain("暂不可用");
  expect(renderKnowloomAnswerFacts({ answers: [], unavailable: false })).toContain("不足");
  const disclosed = renderKnowloomAnswerFacts({ answers: ["见 guide.md:3-4 的说明。"], unavailable: false, discloseSources: true });
  expect(disclosed).toContain("guide.md:3-4");
  expect(disclosed).toContain("本轮允许在确有依据时给出出处");
});

test("S5: the retrieval question carries the last turns, labelled and bounded; without turns it is the message itself", () => {
  expect(retrievalQuestionWithContext("  选择比怎么算？ ", undefined)).toBe("选择比怎么算？");
  expect(retrievalQuestionWithContext("那他的备岗是谁？", [])).toBe("那他的备岗是谁？");
  const question = retrievalQuestionWithContext("那他的备岗是谁？", [
    { direction: "inbound", text: "发布流程的审批人是谁？" },
    { direction: "assistant", text: "审批人是张三。\n" + "x".repeat(900) },
    { direction: "inbound", text: "   " },
  ]);
  expect(question.startsWith("对话上下文")).toBe(true);
  expect(question).toContain("用户：发布流程的审批人是谁？");
  const answerLine = question.split("\n").find((line) => line.startsWith("回答："))!;
  expect(answerLine.startsWith("回答：审批人是张三。 xxx")).toBe(true);
  expect(answerLine.length).toBe("回答：".length + 500);
  expect(question).not.toContain("x".repeat(600));
  expect(question.endsWith("当前问题：那他的备岗是谁？")).toBe(true);
});
