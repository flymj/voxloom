import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleMemoryCommand } from "../src/knowledge/memory-commands.ts";
import { MemoryLifecycleError } from "../src/knowledge/memory-lifecycle.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const SECRET = "sk-abcdefghijklmnopqrstuvwx1234";
const OPERATOR = { actorId: null, role: "operator", via: "cli" } as const;

function personal() {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-"));
  dirs.push(dir);
  const manager = new PersonalMemoryManager(dir);
  managers.push(manager);
  return manager.open({ accountId: "acct-1", agentId: "agent-1" });
}

test("create refuses a credential-shaped body with secret_detected and audits rule names only", () => {
  const store = personal();
  const result = store.memory().create({ origin: "operator", sourceRuntimeRunId: "r1", title: "密钥", content: `用 ${SECRET} 调接口`, learning: null, createdAt: 1 });
  expect(result).toEqual({ outcome: "suppressed", reason: "secret_detected" });
  expect(store.memory().list()).toHaveLength(0);
  const audits = store.memory().audits().filter(a => a.reason === "secret_detected");
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ action: "create", outcome: "rejected", detail: { origin: "operator", rules: ["api_key_sk"] } });
  expect(JSON.stringify(store.memory().audits())).not.toContain(SECRET);
});

test("记住 with a credential replies that nothing was saved", () => {
  const store = personal();
  const reply = handleMemoryCommand(store, { text: `记住：我的接口 key 是 ${SECRET}`, senderId: "acct-1", now: 2, role: "steward", governance: "personal" });
  expect(reply.handled).toBe(true);
  expect(reply.message).toBe("内容像是密钥或令牌，未保存。");
  expect(store.memory().list()).toHaveLength(0);
});

test("edit and supersede of an active entry refuse a credential", () => {
  const store = personal();
  const made = store.memory().create({ origin: "operator", sourceRuntimeRunId: "r2", title: "偏好", content: "喜欢简短回复", learning: null,
    activate: { tier: "confirmed", actor: OPERATOR, use: "retrieval" }, createdAt: 1 });
  if (made.outcome !== "created") throw new Error(made.outcome);
  const entry = made.entry;
  expect(() => store.memory().editActive(entry.candidateId, entry.revision, "偏好", `key ${SECRET}`, OPERATOR)).toThrow(MemoryLifecycleError);
  expect(() => store.memory().supersede(entry.candidateId, { title: "偏好", content: `key ${SECRET}` }, OPERATOR)).toThrow("secret_detected");
  expect(store.memory().get(entry.candidateId)).toMatchObject({ status: "active", content: "喜欢简短回复" });
  expect(store.memory().audits().filter(a => a.reason === "secret_detected").map(a => a.action).sort()).toEqual(["edit", "supersede"]);
  expect(JSON.stringify(store.memory().audits())).not.toContain(SECRET);
});

test("extracted facts that contain a credential are dropped, clean ones are written", () => {
  const store = personal();
  const result = recordExtractedFacts(store.memory(), [
    { type: "fact", statement: `用户的 token=${SECRET}`, confidence: 0.9 },
    { type: "preference", statement: "用户喜欢简短回复", confidence: 0.9 },
  ], { sourceRuntimeRunId: "run-1", sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: "agent-1", now: 5 });
  expect(result).toMatchObject({ facts: 2, created: 1, suppressed: 1 });
  expect(store.memory().list().map(e => e.content)).toEqual(["用户喜欢简短回复"]);
});

test("the same statement again renews instead of duplicating; a group store refuses origin extractor", () => {
  const store = personal();
  const ctx = { sourceRuntimeRunId: "run-a", sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: "agent-1", now: 10 };
  const fact = [{ type: "fact" as const, statement: "用户在杭州工作", confidence: 0.8, evidence: { source: "user_message" as const, quote: "我在杭州工作" } }];
  recordExtractedFacts(store.memory(), fact, ctx);
  const again = recordExtractedFacts(store.memory(), fact, { ...ctx, sourceRuntimeRunId: "run-b", now: 20 });
  expect(again).toMatchObject({ created: 0, renewed: 1 });
  expect(store.memory().list()).toHaveLength(1);
});

test("a group store refuses origin extractor", () => {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-group-"));
  dirs.push(dir);
  const group = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  try {
    const result = recordExtractedFacts(group.memory(), [{ type: "fact", statement: "用户在杭州工作", confidence: 0.8 }],
      { sourceRuntimeRunId: "run-g", sourceForgetEpoch: group.memory().forgetEpoch(), createdByAgentId: null, now: 5 });
    expect(result).toMatchObject({ created: 0, suppressed: 1 });
    expect(group.memory().list()).toHaveLength(0);
  } finally { group.close(); }
});
