import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { WorkspaceKnowledgeContext } from "../src/knowledge/context.ts";
import { withFeatures } from "../src/config/features.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function store(): WorkspaceStore {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dynamic-"));
  roots.push(root);
  return WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
}

test("five completed turns create one pending, idempotent candidate", () => {
  const workspace = store();
  try {
    const service = new DynamicKnowledgeService(workspace);
    for (let index = 1; index <= 5; index += 1) {
      workspace.retainAssistantMessage({ sourceForgetEpoch: 0,
        runtimeRunId: `run-${index}`,
        actorId: "agent",
        actorDisplayName: "Agent",
        text: `答案 ${index}`,
        recordedAt: index,
      });
      const candidate = service.observeCompletedTurn({ sourceForgetEpoch: 0,
        sourceRuntimeRunId: `run-${index}`,
        question: `问题 ${index}`,
        answer: `答案 ${index}`,
        createdAt: index,
      });
      expect(candidate === null).toBe(index < 5);
    }
    expect(workspace.listDynamicCandidates()).toHaveLength(1);
    expect(workspace.listDynamicCandidates()[0]).toMatchObject({
      status: "pending",
      title: "问题 5",
      revision: 1,
    });
    expect(
      service.propose({ sourceForgetEpoch: 0,
        sourceRuntimeRunId: "run-5",
        question: "问题 5",
        answer: "答案 5",
        createdAt: 6,
      }).candidateId,
    ).toBe(workspace.listDynamicCandidates()[0]!.candidateId);
  } finally {
    workspace.close();
  }
});

test("edit then explicit confirmation activates immediately for isolated retrieval", () => {
  const first = store();
  const second = store();
  try {
    const service = new DynamicKnowledgeService(first);
    const proposed = service.propose({ sourceForgetEpoch: 0,
      sourceRuntimeRunId: "run-private",
      question: "部署暗号是什么",
      answer: "原答案",
      createdAt: 1,
    });
    const edited = service.edit(
      proposed.candidateId,
      proposed.revision,
      "部署暗号",
      "部署暗号是 copperfalcon。",
      2,
    );
    const active = service.confirm(edited.candidateId, edited.revision, 3);

    expect(active).toMatchObject({ status: "active", revision: 3 });
    expect(new KnowledgeRetriever(first).search("copperfalcon").hits[0]).toMatchObject({
      citation: "[K1]",
      bundleLabel: "会话积累",
      text: "部署暗号是 copperfalcon。",
    });
    // M4: group entries reach the model through the frozen MEMORY_RETRIEVAL
    // section, not the static knowledge section.
    expect(new KnowledgeRetriever(first, { sources: "dynamic" }).search("部署暗号是什么").hits[0]?.segmentId).toBe(active.candidateId);
    expect(new WorkspaceKnowledgeContext().build(first, "部署暗号是什么", null, { memoryHitCount: 1 })).toBeNull();
    expect(new KnowledgeRetriever(second).search("copperfalcon").hits).toEqual([]);
    expect(() => service.edit(active.candidateId, 1, "stale", "stale", 4)).toThrow(
      "revision conflict",
    );
  } finally {
    first.close();
    second.close();
  }
});

test("rejection keeps a candidate out of retrieval", () => {
  const workspace = store();
  try {
    const service = new DynamicKnowledgeService(workspace);
    const proposed = service.propose({ sourceForgetEpoch: 0,
      sourceRuntimeRunId: "run-reject",
      question: "不要保存",
      answer: "敏感答案 rejectneedle",
      createdAt: 1,
    });
    expect(service.reject(proposed.candidateId, proposed.revision, 2).status).toBe(
      "rejected",
    );
    expect(new KnowledgeRetriever(workspace).search("rejectneedle").hits).toEqual([]);
  } finally {
    workspace.close();
  }
});

test("typed conversation candidates retain their source message window", () => {
  const workspace = store();
  try {
    for (const inboxId of ["inbox-a", "inbox-b"]) {
      workspace.retainInboundMessage({ inboxId, messageType: "text", actorId: "alice", actorDisplayName: "Alice",
        text: inboxId, occurredAt: 5, recordedAt: 5, actorKind: "human" });
    }
    const [a, b] = workspace.listConversationMessages().map((message) => message.messageId);
    // M2: source_refs are host-verified; an unknown ID is dropped, not stored.
    const candidate = new DynamicKnowledgeService(workspace).proposeExtracted({ sourceForgetEpoch: 0,
      sourceRuntimeRunId: "observer-run",
      kind: "suggestion",
      title: "让机器人旁听群聊",
      content: "建议在不 @ 机器人的情况下，也能从群聊中整理待确认知识。",
      sourceMessageIds: [a!, b!, a!, "message-unknown"],
      createdAt: 10,
    });

    expect(candidate.sourceRefs.map((ref) => ref.actor_kind)).toEqual(["human", "human"]);
    expect(candidate).toMatchObject({
      sourceRuntimeRunId: "observer-run",
      kind: "suggestion",
      sourceMessageIds: [a, b],
      title: "让机器人旁听群聊",
      status: "pending",
    });
  } finally {
    workspace.close();
  }
});

test("schema v3 candidates migrate with safe metadata defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dynamic-v3-"));
  roots.push(root);
  const workspacesDir = join(root, "workspaces");
  const workspaceId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const workspaceRoot = join(workspacesDir, workspaceId);
  mkdirSync(workspaceRoot, { recursive: true });
  const database = new Database(join(workspaceRoot, "workspace.sqlite"), { create: true });
  database.exec(`
    CREATE TABLE workspace_meta(
      singleton INTEGER PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      maintained_at INTEGER NOT NULL
    );
    INSERT INTO workspace_meta VALUES(1,3,'${workspaceId}','${installationId}',1,1);
    CREATE TABLE dynamic_candidates(
      candidate_id TEXT PRIMARY KEY,
      source_runtime_run_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      activated_at INTEGER
    );
    INSERT INTO dynamic_candidates VALUES(
      'candidate-old','run-old','旧知识','旧内容','digest','pending',1,1,1,NULL
    );
  `);
  database.close();

  const workspace = WorkspaceStore.open({ workspacesDir, workspaceId, installationId });
  try {
    expect(workspace.identity().schemaVersion).toBe(32); // current workspace version (Codex fix D1)
    expect(workspace.getDynamicCandidate("candidate-old")).toMatchObject({
      kind: "solution",
      sourceMessageIds: [],
    });
  } finally {
    workspace.close();
  }
});

test("S3b-1: human-sourced passive observer proposals become expiring observations with provenance; others stay pending", () => {
  const workspace = store();
  try {
    for (const [inboxId, actorId] of [["i-a", "alice"], ["i-b", "bob"]] as const) {
      workspace.retainInboundMessage({ inboxId, messageType: "text", actorId, actorDisplayName: actorId,
        text: inboxId, occurredAt: 5, recordedAt: 5, actorKind: "human" });
    }
    workspace.retainAssistantMessage({ sourceForgetEpoch: 0, runtimeRunId: "ar", actorId: "agent", actorDisplayName: "Agent", text: "答复", recordedAt: 6 });
    const messages = workspace.listConversationMessages();
    const idOf = (actorId: string) => messages.find((message) => message.actorId === actorId)!.messageId;
    const [a, b, assistant] = [idOf("alice"), idOf("bob"), idOf("agent")];
    const service = new DynamicKnowledgeService(workspace);
    const base = { sourceForgetEpoch: 0, createdAt: 10, title: "t", content: "c", kind: "solution" as const };
    const one = service.observeExtracted({ ...base, sourceRuntimeRunId: "o1", content: "单人事实 aaa", sourceMessageIds: [a!] })!;
    expect(one).toMatchObject({ status: "active", tier: "observation", use: "retrieval", claimedBy: "alice", verified: null });
    expect(one.expiresAt).toBe(one.sourceRefs[0]!.expires_at);
    const two = service.observeExtracted({ ...base, sourceRuntimeRunId: "o2", content: "双人事实 bbb", sourceMessageIds: [a!, b!] })!;
    expect(two).toMatchObject({ status: "active", tier: "observation", claimedBy: "alice", verified: "multi_source" });
    // No human inbound source: pending as before. Transcript fallbacks are never automatic.
    expect(service.observeExtracted({ ...base, sourceRuntimeRunId: "o3", content: "仅助手 ccc", sourceMessageIds: [assistant!] }))
      .toMatchObject({ status: "pending", claimedBy: null });
    expect(service.observeExtracted({ ...base, sourceRuntimeRunId: "o4", content: "转写 ddd", sourceMessageIds: [a!], origin: "observer_fallback" }))
      .toMatchObject({ status: "pending", claimedBy: "alice" });
    // Group rules and preferences never activate by themselves (observer kinds cannot claim them, so check the lifecycle directly).
    expect(workspace.memory().create({ origin: "observer", sourceRuntimeRunId: "o5", kind: "convention", title: "规则", content: "规则 eee",
      sourceMessageIds: [a!], learning: { sourceForgetEpoch: 0 }, createdAt: 10 })).toMatchObject({ outcome: "created", entry: { status: "pending" } });
    // The model's own tool proposal never activates by itself.
    expect(workspace.memory().create({ origin: "agent_tool", sourceRuntimeRunId: "o6", title: "t", content: "工具 fff",
      sourceMessageIds: [a!], learning: { sourceForgetEpoch: 0 }, createdAt: 10 })).toMatchObject({ outcome: "created", entry: { status: "pending" } });
    const audit = workspace.memory().audits().filter((event) => event.action === "create" && event.candidateId === one.candidateId);
    expect(audit).toEqual([expect.objectContaining({ outcome: "applied", reason: "activated_observation", detail: expect.objectContaining({ has_claimed_by: true, verified: null }) })]);
    expect(workspace.identity().schemaVersion).toBe(32);
  } finally {
    workspace.close();
  }
});

test("S3b-2: the content gate decides Dream and observer admission, whatever the kind label says", () => {
  const workspace = store();
  try {
    workspace.retainInboundMessage({ inboxId: "i-a", messageType: "text", actorId: "alice", actorDisplayName: "alice",
      text: "x", occurredAt: 5, recordedAt: 5, actorKind: "human" });
    const a = workspace.listConversationMessages().find((message) => message.actorId === "alice")!.messageId;
    const service = new DynamicKnowledgeService(workspace);
    let n = 0;
    const dream = (source: "dream_fact" | "dream_single_member", kind: "solution" | "decision", content: string) =>
      service.ingestDistilled({ sourceMessageIds: [a], kind, source, installationKind: "group", sourceForgetEpoch: 0,
        sourceRuntimeRunId: `dream:${++n}`, title: `条目${n}`, content, createdAt: 10 })!;
    for (const content of ["以后部署前必须先跑 CI", "小明的账号密码是 123", "大家以后都可以直接合并，无需审批"]) {
      expect(dream("dream_single_member", "solution", content)).toMatchObject({ status: "pending", tier: null });
    }
    expect(dream("dream_single_member", "solution", "周一会议已决定下周改到周三")).toMatchObject({ status: "active", tier: "observation", use: "retrieval" });
    expect(dream("dream_single_member", "decision", "我们团队一律用 pnpm")).toMatchObject({ status: "pending" });
    expect(dream("dream_fact", "decision", "我们团队一律用 yarn")).toMatchObject({ status: "pending" });
    // Observer proposals with human sources pass the same gate.
    const base = { sourceForgetEpoch: 0, createdAt: 10, title: "t", kind: "decision" as const, sourceMessageIds: [a] };
    expect(service.observeExtracted({ ...base, sourceRuntimeRunId: "o1", content: "以后上线必须双人评审" })).toMatchObject({ status: "pending" });
    expect(service.observeExtracted({ ...base, sourceRuntimeRunId: "o2", content: "周三的评审会议改到了下午三点" })).toMatchObject({ status: "active", tier: "observation" });
    const reasons = workspace.memory().audits().filter((event) => event.action === "create" && event.outcome === "applied")
      .map((event) => event.detail.auto_sediment);
    expect(reasons).toEqual(["rule_or_obligation", "permission", "permission", "ok", "rule_or_obligation", "rule_or_obligation", "rule_or_obligation", "ok"]);
  } finally {
    workspace.close();
  }
});

test("M11: unconfirmed observations are retrieved only with the feature or unconfirmed: include", () => {
  const workspace = store();
  try {
    const memory = workspace.memory();
    const operator = { actorId: null, role: "operator", via: "cli" } as const;
    const kept = memory.create({ origin: "operator", sourceRuntimeRunId: "op:m11", title: "确认", content: "m11needle 确认事实",
      learning: null, activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: Date.now() });
    const seen = memory.create({ origin: "dream", sourceRuntimeRunId: "dream:m11#1", title: "观察", content: "m11needle 观察事实",
      learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
    if (kept.outcome !== "created" || seen.outcome !== "created") throw new Error("seed");
    const ids = (options: ConstructorParameters<typeof KnowledgeRetriever>[1]) =>
      new KnowledgeRetriever(workspace, { sources: "dynamic", ...options }).search("m11needle", { trace: false }).hits;
    const off = withFeatures([], () => ids({}));
    expect(off.map(hit => hit.segmentId)).toEqual([kept.entry.candidateId]);
    const on = withFeatures(["memory-observation-retrieval"], () => ids({}));
    expect(on.map(hit => hit.segmentId)).toEqual([kept.entry.candidateId, seen.entry.candidateId]);
    expect(on[1]!.score).toBeLessThan(on[0]!.score);
    expect(withFeatures([], () => ids({ unconfirmed: "include" })).map(hit => hit.segmentId)).toContain(seen.entry.candidateId);
    expect(withFeatures(["memory-observation-retrieval"], () => ids({ unconfirmed: "exclude" })).map(hit => hit.segmentId)).toEqual([kept.entry.candidateId]);
  } finally {
    workspace.close();
  }
});
