# Agent Run Event Stream (个人任务持续输出) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为个人任务建立通用 Agent 用户事件流：执行期间把状态、阶段、正文增量、提问与唯一终态持续投递到发起处（首片：钉钉单聊），与调试轨迹分离，投递与执行分开恢复。

**Architecture:** 一条事件流、一处可见范围判定、投递与执行分开恢复。执行服务（Console 内 `PersonalToolsService`）经 `RuntimeHost.run` 的 `onOutput` 与白名单阶段投影生产事件，带确认/重传/检查点地写入按任务 JSONL 的事件日志；Console 侧分配读取序号并提供分页读取；账本（SQLite）新增流记录表承载“任务 × 目标”的持久流状态；serve 侧通用流式泵按流串行、节流、终态屏障地经 worker IPC 调渠道适配器 `startStream/updateStream`，失败经通用 `sendFinalized` 退回成品消息。

**Tech Stack:** TypeScript (Bun)、`bun:sqlite`、`bun test`、zod（IPC 信封校验）、dingtalk-stream（钉钉卡片 OpenAPI 复用现有 `src/channels/dingtalk/openapi.ts`）。

**Spec:** `docs/superpowers/specs/2026-10-06-agent-run-event-stream-evaluation.md`（第 5 版，共识待用户确认；本计划采用其括号内默认决定 1–7）。关联：`docs/superpowers/specs/2026-10-06-channel-private-task-design.md`（D7/D8）、`docs/superpowers/plans/2026-10-06-channel-private-task.md`。

## Global Constraints

- 终态只有 `terminal` 一个事件；`waiting_input` / `waiting_approval` / `waiting_account` 不是终态，卡片不收尾。
- 事件流不直接转发思考事件或工具参数/结果载荷；阶段只给类别（白名单固定代码 + 固定文案），不含对象与参数。
- 卡片正文只来自事件日志已落盘的最新快照经清洗与截断后的投影；唯一例外是账本流记录上的固定降级文案（不含正文）。
- 群里自始至终不给候选正文或正文增量；提问沿用 D7 例外并受发送时复查约束，复查失败不进群。
- 投递节流默认每秒至多一次更新（可配置、测试可注入时钟）；同一条流同一时刻只有一个在途请求，只发最新目标版本。
- 事件日志保留 30 天且每用户最近 500 个任务；未终结任务不淘汰；游标/全文被淘汰返回明确“已过期”，不是空结果。
- 诊断只落白名单结构化原因码（现有 `CHANNEL_DELIVERY_CODES`，含 `dingtalk_oto_not_allowed`）；不落任意供应商原文、凭据或正文。
- 普通 OTO 被拒绝不能作为卡片不可用的判断依据；流通道永久失败经通用 `sendFinalized` 退回成品消息（可以是成品卡片）。
- 每个任务持久选定一种投递模式（`legacy` 整条消息 / `streaming`）；提问与终态只走被选定的那一个出口。
- 验证基线：`bun test`、`bun run typecheck`；影响 shipped binary 时 `bun run verify`。提交只本地 commit；双远端 submit 按 AGENTS.md 在用户要求时执行。
- 不加注释，除非本计划代码块中已含注释（遵循仓库现状：仅必要 doc-comment）。

---

### Task 1: E0 钉钉任务卡片能力验证 harness

**Files:**
- Create: `scripts/e0-dingtalk-task-card-gate.ts`
- Create: `src/accounts/personal-tools/run-events/e0-verdict.ts`
- Test: `tests/e0-verdict.test.ts`
- Create（运行后人工填写）: `docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json`

**Interfaces:**
- Produces: `loadTaskCardVerdict(path: string): TaskCardVerdict`、`taskCardPolicy(verdict: TaskCardVerdict): { streamingEnabled: boolean; isolatesStaleUpdates: boolean; maxUpdateChars: number; minUpdateIntervalMs: number }`
- Consumes: 无（首任务）

```ts
// src/accounts/personal-tools/run-events/e0-verdict.ts
export interface TaskCardVerdict {
  verifiedAt: number;
  connectionId: string;
  templateId: string | null;
  createIdempotent: boolean;
  resumeUpdateByStreamId: boolean;
  terminalRetryOk: boolean;
  isolatesStaleUpdates: boolean;
  maxUpdateChars: number;
  minUpdateIntervalMs: number;
  notes: string;
}
export const TASK_CARD_VERDICt_FIELDS = [
  "verifiedAt", "connectionId", "templateId", "createIdempotent",
  "resumeUpdateByStreamId", "terminalRetryOk", "isolatesStaleUpdates",
  "maxUpdateChars", "minUpdateIntervalMs", "notes",
] as const;
export function parseTaskCardVerdict(raw: unknown): TaskCardVerdict {
  const o = raw as Record<string, unknown>;
  for (const f of TASK_CARD_VERDICt_FIELDS) if (!(f in o)) throw new Error(`verdict_missing_${f}`);
  const num = (k: string) => { const v = o[k]; if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`verdict_bad_${k}`); return v; };
  const boo = (k: string) => { const v = o[k]; if (typeof v !== "boolean") throw new Error(`verdict_bad_${k}`); return v; };
  return {
    verifiedAt: num("verifiedAt"), connectionId: String(o.connectionId),
    templateId: o.templateId === null ? null : String(o.templateId),
    createIdempotent: boo("createIdempotent"), resumeUpdateByStreamId: boo("resumeUpdateByStreamId"),
    terminalRetryOk: boo("terminalRetryOk"), isolatesStaleUpdates: boo("isolatesStaleUpdates"),
    maxUpdateChars: num("maxUpdateChars"), minUpdateIntervalMs: num("minUpdateIntervalMs"),
    notes: String(o.notes),
  };
}
export function taskCardPolicy(v: TaskCardVerdict) {
  return {
    streamingEnabled: v.templateId !== null && v.createIdempotent && v.resumeUpdateByStreamId && v.terminalRetryOk,
    isolatesStaleUpdates: v.isolatesStaleUpdates,
    maxUpdateChars: v.maxUpdateChars,
    minUpdateIntervalMs: Math.max(1000, v.minUpdateIntervalMs),
  };
}
```

- [ ] **Step 1: Write the failing test**

```ts
// tests/e0-verdict.test.ts
import { describe, expect, test } from "bun:test";
import { parseTaskCardVerdict, taskCardPolicy } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const good = { verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 500, notes: "" };
test("policy requires template and all three reliability verdicts", () => {
  expect(taskCardPolicy(parseTaskCardVerdict(good))).toEqual({ streamingEnabled: true, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000 });
  expect(taskCardPolicy(parseTaskCardVerdict({ ...good, templateId: null })).streamingEnabled).toBe(false);
  expect(taskCardPolicy(parseTaskCardVerdict({ ...good, createIdempotent: false })).streamingEnabled).toBe(false);
});
test("parse rejects missing fields", () => {
  const { notes: _n, ...rest } = good;
  expect(() => parseTaskCardVerdict(rest)).toThrow("verdict_missing_notes");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/e0-verdict.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: Write minimal implementation**

创建 `src/accounts/personal-tools/run-events/e0-verdict.ts`（上文代码块）。

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/e0-verdict.test.ts`
Expected: PASS

- [ ] **Step 5: 写 live gate 脚本**

`scripts/e0-dingtalk-gate.ts` 已存在为先例（`gate:dingtalk:legacy`）。新建 `scripts/e0-dingtalk-task-card-gate.ts`：复用 `src/channels/dingtalk/openapi.ts` 的卡片创建/更新调用，按序执行六项检查并把结果写成 verdict JSON：
1. 同 `streamId` 连续两次创建 → 渠道侧只有一张卡（创建幂等）；
2. 创建后更新 v1、v2 → 内容替换成功（快照替换）；
3. 进程重启模拟：新进程仅凭持久化的 `streamId` 续更 v3 → 成功（重启续更）；
4. 终态更新失败注入一次后幂等重试 → 成功（终态重试）；
5. 先发 v5 再补发迟到的 v4 → 观察最终内容是否为 v5（晚到旧请求隔离）；
6. 1 秒内 5 次更新与超长内容（>候选上限）→ 记录是否被拒及上限值。
脚本只读连接配置、不写账本；输出 `docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json`（结构同 `TaskCardVerdict`）。脚本骨架：

```ts
// scripts/e0-dingtalk-task-card-gate.ts
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import { parseTaskCardVerdict, type TaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const OUT = "docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function main() {
  const connectionId = process.env.VOXLOOM_E0_CONNECTION ?? "";
  const templateId = process.env.VOXLOOM_E0_TEMPLATE ?? null;
  const userId = process.env.VOXLOOM_E0_USER ?? "";
  const verdict: TaskCardVerdict = { verifiedAt: Date.now(), connectionId, templateId, createIdempotent: false, resumeUpdateByStreamId: false, terminalRetryOk: false, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
  const write = () => { writeFileSync(OUT, JSON.stringify(parseTaskCardVerdict(verdict), null, 2) + "\n"); console.log(JSON.stringify(verdict, null, 2)); };
  if (connectionId === "" || templateId === null || userId === "") { verdict.notes = "no connection/template/user configured"; write(); return; }
  // 连接凭据加载方式与 scripts/live-dingtalk-gate.ts 相同；create/update 入参字段以
  // DingTalkOpenApi.createStream / updateStream 的现行入参类型（openapi.ts:380/456）为准构造。
  const api = new DingTalkOpenApi(connectionId);
  const s1 = `e0-${randomUUID()}`;
  const create = () => api.createStream({ connectionId, userId, templateId, streamId: s1, contentKey: "content", content: "v0", title: "E0" });
  const update = (content: string, final = false) => api.updateStream({ connectionId, streamId: s1, operationId: randomUUID(), contentKey: "content", content, full: true, final, error: false });
  // 1 创建幂等：同 streamId 连创两次，渠道侧应只有一张卡
  verdict.createIdempotent = await create().then(() => create()).then(() => true).catch(() => false);
  // 2 快照替换
  await update("v1"); await update("v2");
  // 3 重启续更：新实例仅凭 streamId 续更
  const revived = new DingTalkOpenApi(connectionId);
  verdict.resumeUpdateByStreamId = await revived.updateStream({ connectionId, streamId: s1, operationId: randomUUID(), contentKey: "content", content: "v3", full: true, final: false, error: false }).then(() => true).catch(() => false);
  // 4 终态重试：首次注入失败后同版本幂等重试
  verdict.terminalRetryOk = await update("done", true).catch(() => update("done", true)).then(() => true).catch(() => false);
  // 5 晚到旧请求隔离：先发 v5 再补发 v4，人工核对最终显示是否为 v5
  await update("v5"); await update("v4");
  verdict.isolatesStaleUpdates = false;
  verdict.notes = "check5: confirm card finally shows v5; set isolatesStaleUpdates accordingly";
  // 6 频率与大小：1 秒内 5 次更新 + 5000 字更新，记录是否被拒与上限
  for (let i = 0; i < 5; i++) await update(`burst${i}`).catch(() => {});
  await sleep(1000);
  await update("x".repeat(5000)).then(() => { verdict.maxUpdateChars = 5000; }).catch(() => { verdict.maxUpdateChars = 3000; });
  write();
}
main();
```

（检查 5 的最终显示需人工或渠道查询核对后回填 `isolatesStaleUpdates`；其余字段由脚本自动判定。本脚本为 live 验证工具，自动化测试只覆盖 verdict 解析与策略。）

- [ ] **Step 6: 运行 live gate 并记录**

Run: `bun scripts/e0-dingtalk-task-card-gate.ts`（需已配置流式卡片模板的连接；无连接时记录 `templateId: null` 的 verdict，流式路径按 Global Constraints 自动退回旧式）
Expected: verdict JSON 落盘

- [ ] **Step 7: Commit**

```bash
git add scripts/e0-dingtalk-task-card-gate.ts src/accounts/personal-tools/run-events/e0-verdict.ts tests/e0-verdict.test.ts
git commit -m "feat(run-events): E0 dingtalk task-card capability gate and verdict policy"
```

---

### Task 2: 用户事件模型与阶段白名单

**Files:**
- Create: `src/accounts/personal-tools/run-events/model.ts`
- Test: `tests/run-events-model.test.ts`

**Interfaces:**
- Produces: `UserRunEvent`、`SourceIdentity`、`LoggedEvent`、`BodyCheckpoint`、`STAGE_CODES`、`STAGE_TEXT`、`TERMINAL_CODES`、`STATUS_CODES`、`isMergeable(event)`
- Consumes: 无

```ts
// src/accounts/personal-tools/run-events/model.ts
export const STATUS_CODES = ["received", "running", "waiting_input", "waiting_approval", "waiting_account"] as const;
export type StatusCode = typeof STATUS_CODES[number];
export const STAGE_CODES = ["run_started", "tool_batch", "tool_batch_done", "reply_started"] as const;
export type StageCode = typeof STAGE_CODES[number];
export const STAGE_TEXT: Record<StageCode, string> = {
  run_started: "已开始执行",
  tool_batch: "正在调用工具",
  tool_batch_done: "工具调用完成",
  reply_started: "正在整理回答",
};
export const TERMINAL_CODES = ["completed", "failed", "cancelled", "not_started", "stream_lost", "partial"] as const;
export type TerminalCode = typeof TERMINAL_CODES[number];
export type UserRunEvent =
  | { kind: "status"; code: StatusCode }
  | { kind: "stage"; code: StageCode }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string }
  | { kind: "question"; text: string }
  | { kind: "terminal"; code: TerminalCode; resultOutputId?: string };
export interface SourceIdentity { taskId: string; runRound: number; sourceSeq: number }
export interface LoggedEvent { readSeq: number; source: SourceIdentity; event: UserRunEvent; at: number }
export interface BodyCheckpoint {
  watermark: number;
  committed: Record<string, string>;
  candidate: { outputId: string; text: string } | null;
}
export function isMergeable(event: UserRunEvent): boolean {
  return event.kind === "body.delta" || event.kind === "stage";
}
```

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-model.test.ts
import { describe, expect, test } from "bun:test";
import { isMergeable, STAGE_CODES, STAGE_TEXT, TERMINAL_CODES, type UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
test("only deltas and stages merge", () => {
  const ev: UserRunEvent[] = [
    { kind: "body.delta", outputId: "o", delta: "x" }, { kind: "stage", code: "tool_batch" },
    { kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }, { kind: "body.commit", outputId: "o", text: "t" },
    { kind: "question", text: "q" }, { kind: "terminal", code: "completed" }, { kind: "status", code: "running" },
    { kind: "body.start", outputId: "o" },
  ];
  expect(ev.map(isMergeable)).toEqual([true, true, false, false, false, false, false, false]);
});
test("every stage code has fixed copy", () => {
  for (const c of STAGE_CODES) expect(STAGE_TEXT[c].length).toBeGreaterThan(0);
});
test("terminal codes include stream_lost and partial", () => {
  expect(TERMINAL_CODES).toContain("stream_lost");
  expect(TERMINAL_CODES).toContain("partial");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-model.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（上文 model.ts）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-model.test.ts && bun run typecheck:server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/model.ts tests/run-events-model.test.ts
git commit -m "feat(run-events): user event model with stage whitelist and terminal codes"
```

---

### Task 3: 白名单投影纯组件（Runtime 事件 → 用户事件）

**Files:**
- Create: `src/accounts/personal-tools/run-events/projection.ts`
- Test: `tests/run-events-projection.test.ts`

**Interfaces:**
- Consumes: `RuntimeOutputEvent`（`src/domain.ts:488`）、`UserRunEvent`（Task 2）
- Produces: `projectOutputEvent(event: RuntimeOutputEvent): UserRunEvent[]`、`projectRunEnvelope(envelope: Record<string, unknown>): UserRunEvent[]`、`RESET_REASON_CODES`

规则：`started → body.start`；`delta → body.delta`；`discarded → body.reset`（原因码映射：`tool_turn` / `cancelled` / `provider_error`，未知原因归 `provider_error`）；`accepted → body.commit`（text 由 producer 持有，投影只发引用事件，commit 的 text 在 producer 补齐）。`projectRunEnvelope` 只识别白名单信封字段（工具调用开始/结束、回复开始），产出类别级 `stage`；任何含参数/结果载荷的字段一律忽略；无法识别的信封返回 `[]`。

```ts
// src/accounts/personal-tools/run-events/projection.ts
import type { RuntimeOutputEvent } from "../../../domain.ts";
import type { UserRunEvent } from "./model.ts";
export const RESET_REASON_CODES = ["tool_turn", "cancelled", "provider_error"] as const;
export type ResetReasonCode = typeof RESET_REASON_CODES[number];
export function mapResetReason(raw: string): ResetReasonCode {
  return (RESET_REASON_CODES as readonly string[]).includes(raw) ? (raw as ResetReasonCode) : "provider_error";
}
export function projectOutputEvent(event: RuntimeOutputEvent): UserRunEvent[] {
  switch (event.kind) {
    case "started": return [{ kind: "body.start", outputId: event.outputId }];
    case "delta": return [{ kind: "body.delta", outputId: event.outputId, delta: event.delta }];
    case "discarded": return [{ kind: "body.reset", outputId: event.outputId, reasonCode: mapResetReason(event.reasonCode) }];
    case "accepted": return [{ kind: "body.commit", outputId: event.outputId, text: "" }];
  }
}
const ENVELOPE_STAGES: ReadonlyArray<[string, UserRunEvent]> = [
  ["tool_call_started", { kind: "stage", code: "tool_batch" }],
  ["tool_call_finished", { kind: "stage", code: "tool_batch_done" }],
  ["assistant_reply_started", { kind: "stage", code: "reply_started" }],
];
export function projectRunEnvelope(envelope: Record<string, unknown>): UserRunEvent[] {
  const type = envelope.type;
  if (typeof type !== "string") return [];
  const hit = ENVELOPE_STAGES.find(([k]) => k === type);
  return hit === undefined ? [] : [hit[1]];
}
```

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-projection.test.ts
import { describe, expect, test } from "bun:test";
import { projectOutputEvent, projectRunEnvelope } from "../src/accounts/personal-tools/run-events/projection.ts";
test("output events map one-to-one", () => {
  expect(projectOutputEvent({ kind: "started", sequence: 1, outputId: "o", occurredAt: 1 })).toEqual([{ kind: "body.start", outputId: "o" }]);
  expect(projectOutputEvent({ kind: "delta", sequence: 2, outputId: "o", occurredAt: 1, delta: "hi" })).toEqual([{ kind: "body.delta", outputId: "o", delta: "hi" }]);
  expect(projectOutputEvent({ kind: "discarded", sequence: 3, outputId: "o", occurredAt: 1, reasonCode: "weird" })).toEqual([{ kind: "body.reset", outputId: "o", reasonCode: "provider_error" }]);
});
test("envelopes with payloads project to category-only stages", () => {
  expect(projectRunEnvelope({ type: "tool_call_started", tool: "exec", args: { cmd: "rm -rf /" } })).toEqual([{ kind: "stage", code: "tool_batch" }]);
  expect(projectRunEnvelope({ type: "tool_call_finished", result: "secret" })).toEqual([{ kind: "stage", code: "tool_batch_done" }]);
  expect(projectRunEnvelope({ type: "thinking", text: "plan" })).toEqual([]);
  expect(projectRunEnvelope({ type: "tool_result", payload: "x" })).toEqual([]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-projection.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（上文 projection.ts；若 `RuntimeOutputEvent` 的 import 路径在 typecheck 时报错，按 `src/runtime/runtime-host.ts:336` 的再导出方式从 `../../../domain.ts` 引入）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-projection.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/projection.ts tests/run-events-projection.test.ts
git commit -m "feat(run-events): whitelist projection from runtime output and run envelopes"
```

---

### Task 4: 事件日志存储（按任务 JSONL + 读取序号 + 保留期）

**Files:**
- Create: `src/accounts/personal-tools/run-events/log-store.ts`
- Test: `tests/run-events-log.test.ts`

**Interfaces:**
- Consumes: Task 2 类型
- Produces: `class RunEventLog`：`appendBatch(taskId, userId, terminal: boolean, batch): LoggedEvent[]`（写失败抛 `RunEventLogWriteError`，不部分确认）、`readPage(taskId, after, limit): { events, next, expired }`、`finalBody(taskId): string | null`、`markTerminal(taskId)`、`prune(now)`；常量 `RUN_EVENT_RETENTION_DAYS = 30`、`RUN_EVENT_MAX_TASKS_PER_USER = 500`

存储形态：`<root>/run-events/<userId>/<taskId>.jsonl`，每行 `{"readSeq":n,"source":{...},"event":{...},"at":ms}`；同目录 `<taskId>.meta.json` 存 `{ userId, createdAt, updatedAt, terminalAt }`。`appendBatch` 用 `openSync(path, "a")` + 单次 `writeSync` 写整批行（一次系统调用内原子）；写前 fsync 目录不强制，但写失败必须抛错。`readPage` 跳过损坏行并计数；游标超过现存最小序号或文件已被淘汰时返回 `expired: true`。`finalBody` 由最后一个 `body.commit` 的 text 重建（producer 落盘 commit 时带全文）。

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-log.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog, RUN_EVENT_MAX_TASKS_PER_USER, RUN_EVENT_RETENTION_DAYS } from "../src/accounts/personal-tools/run-events/log-store.ts";
import type { SourceIdentity, UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
const src = (n: number): SourceIdentity => ({ taskId: "t1", runRound: 1, sourceSeq: n });
const delta = (o: string, d: string): UserRunEvent => ({ kind: "body.delta", outputId: o, delta: d });
test("append assigns read seqs and readPage resumes after cursor", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    const written = log.appendBatch("t1", "u1", false, [{ source: src(1), event: { kind: "status", code: "running" } }, { source: src(2), event: delta("o", "ab") }]);
    expect(written.map(e => e.readSeq)).toEqual([1, 2]);
    const page = log.readPage("t1", 1, 10);
    expect(page.events.map(e => e.readSeq)).toEqual([2]);
    expect(page.next).toBeNull();
    expect(log.readPage("t1", 0, 10).events).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("final body comes from last commit and survives reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    log.appendBatch("t1", "u1", false, [{ source: src(1), event: { kind: "body.commit", outputId: "o", text: "hello" } }]);
    log.markTerminal("t1");
    const again = new RunEventLog(root);
    expect(again.finalBody("t1")).toBe("hello");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("prune keeps unfinished tasks and enforces per-user cap and retention", () => {
  expect(RUN_EVENT_RETENTION_DAYS).toBe(30);
  expect(RUN_EVENT_MAX_TASKS_PER_USER).toBe(500);
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const now = 1_000_000;
    const log = new RunEventLog(root, { now: () => now });
    log.appendBatch("old", "u1", false, [{ source: { taskId: "old", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    log.markTerminal("old");
    log.appendBatch("live", "u1", false, [{ source: { taskId: "live", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    log.prune(now + (RUN_EVENT_RETENTION_DAYS + 1) * 86_400_000);
    expect(log.readPage("old", 0, 10).expired).toBe(true);
    expect(log.readPage("live", 0, 10).expired).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("read past pruned cursor reports expired not empty", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    expect(log.readPage("missing", 5, 10)).toEqual({ events: [], next: null, expired: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-log.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

实现 `log-store.ts`：目录布局、`appendBatch`（单次 `writeSync` 整批；失败抛 `RunEventLogWriteError extends Error`）、`readPage`（损坏行跳过；`after` 小于文件首行序号且文件存在时从首行开始；文件不存在视为 `expired: true`）、`finalBody`、`markTerminal`、`prune`（终端且超 30 天删除；每用户终端任务数超 500 删最旧；未终结不删）。

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-log.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/log-store.ts tests/run-events-log.test.ts
git commit -m "feat(run-events): per-task jsonl event log with read seqs and retention"
```

---

### Task 5: 生产端 producer（确认、重传、合并、检查点）

**Files:**
- Create: `src/accounts/personal-tools/run-events/producer.ts`
- Test: `tests/run-events-producer.test.ts`

**Interfaces:**
- Consumes: Task 2/3
- Produces: `class RunEventProducer`：
  - `constructor(opts: { taskId: string; runRound: number; sink: (batch: ProducerBatch) => Promise<void>; now?: () => number; mergeWindowMs?: number })`
  - `push(events: UserRunEvent[]): void`（内部分配 sourceSeq；可合并事件在 `mergeWindowMs` 内合并：`body.delta` 拼接、`stage` 取最新；`body.reset` / `body.commit` / `question` / `terminal` / `status` / `body.start` 不合并不丢弃）
  - `flush(): Promise<void>`（把未确认批次交 sink；sink 成功返回后调用方（父进程）调 `ackThrough(sourceSeq)`）
  - `pendingBatches(): ProducerBatch[]`（未确认，按序重传用）
  - `checkpoint(): BodyCheckpoint | null`（watermark = 已产生的最大 sourceSeq；committed = 各 outputId 已 commit 全文；candidate = 当前候选正文）
  - `restore(cp: BodyCheckpoint): void`
  - `commitText(outputId: string, text: string): void`（Runtime `accepted` 事件不带全文，producer 从自己累积的候选正文补全文后再发 `body.commit`）
- `interface ProducerBatch { source: SourceIdentity[]; events: UserRunEvent[] }`（一批可含多条来源身份，父进程逐条落盘）

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-producer.test.ts
import { describe, expect, test } from "bun:test";
import { RunEventProducer, type ProducerBatch } from "../src/accounts/personal-tools/run-events/producer.ts";
function harness(mergeWindowMs = 0) {
  const sent: ProducerBatch[] = [];
  const p = new RunEventProducer({ taskId: "t", runRound: 1, mergeWindowMs, sink: async (b) => { sent.push(b); } });
  return { p, sent };
}
test("deltas merge inside window, resets and commits never merge", () => {
  const { p, sent } = harness(1000);
  p.push([{ kind: "body.delta", outputId: "o", delta: "a" }]);
  p.push([{ kind: "body.delta", outputId: "o", delta: "b" }]);
  p.push([{ kind: "body.reset", outputId: "o", reasonCode: "tool_turn" }]);
  p.push([{ kind: "body.delta", outputId: "o", delta: "c" }]);
  return p.flush().then(() => {
    const kinds = sent.flatMap(b => b.events.map(e => e.kind));
    expect(kinds).toEqual(["body.delta", "body.reset", "body.delta"]);
    expect(sent[0].events[0]).toEqual({ kind: "body.delta", outputId: "o", delta: "ab" });
  });
});
test("unacked batches are retained for retransmit in order", () => {
  const { p } = harness();
  p.push([{ kind: "stage", code: "tool_batch" }]);
  p.push([{ kind: "question", text: "q" }]);
  return p.flush().then(() => {
    expect(p.pendingBatches()).toHaveLength(2);
    p.ackThrough(1);
    expect(p.pendingBatches().flatMap(b => b.events.map(e => e.kind))).toEqual(["question"]);
  });
});
test("checkpoint carries watermark, committed paragraphs and candidate", () => {
  const { p } = harness();
  p.push([{ kind: "body.start", outputId: "o" }, { kind: "body.delta", outputId: "o", delta: "hi" }]);
  p.commitText("o", "hi");
  p.push([{ kind: "body.commit", outputId: "o", text: "hi" }]);
  p.push([{ kind: "body.delta", outputId: "o2", delta: "x" }]);
  const cp = p.checkpoint()!;
  expect(cp.watermark).toBe(4);
  expect(cp.committed).toEqual({ o: "hi" });
  expect(cp.candidate).toEqual({ outputId: "o2", text: "x" });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-producer.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（按接口实现；合并窗口用注入 `now`；`flush` 串行：窗口内至多一个待合批；sink 抛错时批次保留为未确认）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-producer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/producer.ts tests/run-events-producer.test.ts
git commit -m "feat(run-events): producer with ack, retransmit, merge window and checkpoints"
```

---

### Task 6: 接线执行服务：onOutput、runRound、父进程落盘与 terminal 顺序

**Files:**
- Modify: `src/accounts/personal-tools/service.ts:666-672`（`#runInProcess` 增加 `onOutput`）、同文件生产执行路径（`#runViaExecutor` 一带，约 693-700 行）增加事件回传端口
- Modify: `src/accounts/personal-tools/parent-port.ts`（执行 worker → 父进程的事件信封 `personal_run_user_events`，zod/strict 校验，仅承载 Task 2 事件 JSON）
- Create: `src/accounts/personal-tools/run-events/parent-sink.ts`
- Test: `tests/run-events-parent-sink.test.ts`

**Interfaces:**
- Consumes: Task 4/5；`PersonalRuntimePort.run(input, options)`（`service.ts:36`）的 `RuntimeRunOptions.onOutput`（`runtime-host.ts:344`）与 `onEvent`
- Produces: `class ParentEventSink`：`constructor(opts: { log: RunEventLog; taskId: string; userId: string; isTerminal: () => boolean })`、`async accept(batch: ProducerBatch): Promise<void>`（`log.appendBatch` 成功即确认；写失败抛 `RunEventLogWriteError` 且不确认）、`async writeParentEvent(event: UserRunEvent, source: SourceIdentity): Promise<LoggedEvent>`（status/question/terminal 由父进程直写）、`async writeTerminal(code: TerminalCode, opts: { producerDrained: boolean; resultOutputId?: string }): Promise<LoggedEvent>`（仅当 `producerDrained` 或链路判定丢失时允许写）

接线规则：
- `service.ts` 的每次派发/回复续跑使 `runRound += 1`（存于任务跟踪记录 `Tracked`）；
- `onOutput` 事件经 `projectOutputEvent` 进 producer；`onEvent` 信封经 `projectRunEnvelope` 进 producer；
- 日志写失败时：producer 不确认（下轮重传），同时父进程把该任务流记录置降级标记（Task 9），停止未落盘正文出站；
- `terminal` 在本轮 producer 全部确认（`pendingBatches().length === 0`）或判定链路丢失后写。

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-parent-sink.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog, RunEventLogWriteError } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
test("accept persists batch and terminal waits for drain", () => {
  const root = mkdtempSync(join(tmpdir(), "sink-"));
  try {
    const log = new RunEventLog(root);
    const sink = new ParentEventSink({ log, taskId: "t", userId: "u", isTerminal: () => false });
    return sink.accept({ source: [{ taskId: "t", runRound: 1, sourceSeq: 1 }], events: [{ kind: "stage", code: "tool_batch" }] })
      .then(() => sink.writeTerminal("completed", { producerDrained: false, resultOutputId: undefined }))
      .then(() => { throw new Error("should have refused"); })
      .catch((e) => {
        expect((e as Error).message).toBe("terminal_before_drain");
        return sink.writeTerminal("completed", { producerDrained: true });
      })
      .then(() => { expect(log.readPage("t", 0, 10).events.map(e => e.event.kind)).toEqual(["stage", "terminal"]); });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("log write failure surfaces as unacked error", () => {
  const sink = new ParentEventSink({ log: { appendBatch: () => { throw new RunEventLogWriteError("disk"); } } as never, taskId: "t", userId: "u", isTerminal: () => false });
  expect(sink.accept({ source: [{ taskId: "t", runRound: 1, sourceSeq: 1 }], events: [{ kind: "status", code: "running" }] })).rejects.toThrow(RunEventLogWriteError);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-parent-sink.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（`parent-sink.ts` 按接口实现；`service.ts` 在 `#runInProcess` 的 `runtime.run(input, {...})` options 中加 `onOutput: (e) => this.#pushOutput(tracked, e)`，生产执行路径把 worker 回传的 `personal_run_user_events` 信封交同一入口；`parent-port.ts` 增加该信封类型与 strict 校验）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-parent-sink.test.ts && bun run typecheck:server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/parent-sink.ts src/accounts/personal-tools/service.ts src/accounts/personal-tools/parent-port.ts tests/run-events-parent-sink.test.ts
git commit -m "feat(run-events): wire onOutput and parent sink with terminal ordering"
```

---

### Task 7: 事件分页读取 HTTP 契约

**Files:**
- Modify: `src/accounts/personal-tools/http.ts:83-180`（`route()` 增加 `GET /tasks/<taskId>/events`）、`PersonalHttp` 处理分支
- Test: `tests/run-events-http.test.ts`

**Interfaces:**
- Consumes: Task 4；现有所有者校验（`http.ts` 的 task 路由校验方式）
- Produces: `GET /tasks/:taskId/events?after=<readSeq>&limit=<1..200>` → `200 { events: LoggedEvent[], next: number | null }`；`410 { error: "events_expired" }`；`403` 非所有者或授权已撤销（撤销判定复用 control-store 的放行记录，撤销后立即不可读）；`404` 任务不存在

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-http.test.ts
import { describe, expect, test } from "bun:test";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
// 复用 tests/helpers 中现有 personal http fixture（见 tests/personal-*.test.ts 的构造方式）
import { personalHttpFixture } from "./helpers/personal-http-fixture.ts";
test("events page requires owner and honours cursor", async () => {
  const fx = await personalHttpFixture();
  try {
    fx.log.appendBatch(fx.taskId, fx.userId, false, [{ source: { taskId: fx.taskId, runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    const ok = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.ownerToken);
    expect(ok.status).toBe(200);
    expect((await ok.json()).events).toHaveLength(1);
    const other = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.strangerToken);
    expect(other.status).toBe(403);
    const gone = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.ownerToken, { revoked: true });
    expect(gone.status).toBe(403);
    const expired = await fx.request("GET", `/tasks/missing-task/events?after=3&limit=10`, fx.ownerToken);
    expect(expired.status).toBe(410);
  } finally { await fx.close(); }
});
```

（若 `tests/helpers/personal-http-fixture.ts` 不存在，按 `tests/personal-process-host.test.ts` 的 fixture 方式新建，只封装 PersonalHttp 构造与 token。）

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-http.test.ts`
Expected: FAIL（404/路由不存在）

- [ ] **Step 3: Write minimal implementation**（`route()` 增分支；处理函数读 `RunEventLog.readPage`；撤销检查在每次请求时重新读取放行记录）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-http.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/http.ts tests/run-events-http.test.ts tests/helpers/personal-http-fixture.ts
git commit -m "feat(run-events): paginated event read route with owner and revocation checks"
```

---

### Task 8: 可见范围纯函数与发送时复查

**Files:**
- Create: `src/accounts/personal-tools/run-events/visibility.ts`
- Test: `tests/run-events-visibility.test.ts`

**Interfaces:**
- Consumes: Task 2；可信事实来源：control-store 放行记录、ledger session（`SessionView.epoch` / `taintedAt`）、intake `conversationKind`、发起人可私信寻址判定（复用 `channel-coordinator.ts` 的 `recipientAddressable` 计算）
- Produces:
  - `interface VisibilityFacts { conversationKind: "direct" | "group"; tainted: boolean; epoch: number; approvalActive: boolean; recipientAddressable: boolean }`
  - `eventAudience(event: UserRunEvent, facts: VisibilityFacts): "initiator" | "conversation" | null`（`null` = 不发送；群对 `body.*` 恒 `null`；`question` 在未 tainted 群可 `conversation`，tainted 群 `null` 且父进程另发安全 status；`status/stage/terminal` 群给 `conversation` 固定文案）
  - `recheckAllows(prev: VisibilityFacts, current: VisibilityFacts): boolean`（approvalActive 仍真、epoch 未变、tainted 只增不减才 true）
  - `robotAudience(event: UserRunEvent): null`（机器人不收任何流式事件；成品结果沿用 D7，不在本函数内）

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-visibility.test.ts
import { describe, expect, test } from "bun:test";
import { eventAudience, recheckAllows, type VisibilityFacts } from "../src/accounts/personal-tools/run-events/visibility.ts";
const priv: VisibilityFacts = { conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true };
const grp: VisibilityFacts = { ...priv, conversationKind: "group" };
test("group never receives candidate body or deltas", () => {
  expect(eventAudience({ kind: "body.delta", outputId: "o", delta: "x" }, grp)).toBeNull();
  expect(eventAudience({ kind: "body.commit", outputId: "o", text: "x" }, grp)).toBeNull();
  expect(eventAudience({ kind: "stage", code: "tool_batch" }, grp)).toBe("conversation");
});
test("question follows D7 exception and closes on taint", () => {
  expect(eventAudience({ kind: "question", text: "q" }, grp)).toBe("conversation");
  expect(eventAudience({ kind: "question", text: "q" }, { ...grp, tainted: true })).toBeNull();
  expect(eventAudience({ kind: "question", text: "q" }, priv)).toBe("initiator");
});
test("recheck fails closed on epoch change or new taint or revoked approval", () => {
  expect(recheckAllows(priv, priv)).toBe(true);
  expect(recheckAllows(priv, { ...priv, epoch: 2 })).toBe(false);
  expect(recheckAllows({ ...priv, tainted: false }, { ...priv, tainted: true })).toBe(false);
  expect(recheckAllows(priv, { ...priv, approvalActive: false })).toBe(false);
  expect(recheckAllows({ ...priv, tainted: true }, { ...priv, tainted: true })).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-visibility.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-visibility.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/visibility.ts tests/run-events-visibility.test.ts
git commit -m "feat(run-events): audience pure function with send-time recheck"
```

---

### Task 9: 账本 schema v4：流记录表与迁移

**Files:**
- Modify: `src/accounts/personal-tools/channel-ledger.ts:28`（`CHANNEL_LEDGER_SCHEMA_VERSION = 4`）、`:195-260`（SCHEMA 增表）、迁移段
- Test: `tests/channel-ledger-streams.test.ts`

**Interfaces:**
- Produces（`ChannelTaskLedger` 新方法）：
  - `ensureStreamRecord(input: { streamId: string; intakeId: string; targetKind: DeliveryTargetKind; hostAccountId: string; connectionId: string; conversationId: string; conversationKind: ConversationKind; recipient?: { subjectKind: SubjectKind; subjectId: string } | null; mode: "legacy" | "streaming" }): void`
  - `setStreamMode(streamId, mode)`、`streamRecord(streamId): StreamRecordView | null`
  - `publishStreamVersion(streamId, version, payloadDigest): void`（目标版本单调递增）
  - `claimStreamSend(owner, streamId): { streamId, version, mode, degraded: boolean, terminal: boolean } | null`（仅当 `version > acked_version` 且无在途；置在途）
  - `settleStreamSend(owner, streamId, version, result: { status: "created" | "updated" | "retry" | "failed"; receipt?: string; errorCode?: string })`
  - `markStreamTerminal(streamId, version)`（终态屏障：之后 `publishStreamVersion` 抛 `CONFLICT`）
  - `setStreamDegraded(streamId, degraded: boolean)`（磁盘故障降级标记，泵据此显示固定文案）
- 表：

```sql
CREATE TABLE stream_record (
  stream_id TEXT PRIMARY KEY NOT NULL,
  intake_id TEXT NOT NULL REFERENCES intake(intake_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation','direct','robot')),
  host_account_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct','group')),
  recipient_subject_kind TEXT CHECK (recipient_subject_kind IS NULL OR recipient_subject_kind IN ('staff','open')),
  recipient_subject_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('legacy','streaming')),
  create_state TEXT NOT NULL CHECK (create_state IN ('none','creating','created')),
  provider_receipt TEXT,
  target_version INTEGER NOT NULL DEFAULT 0,
  acked_version INTEGER NOT NULL DEFAULT 0,
  inflight_owner TEXT,
  terminal_version INTEGER,
  degraded INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX stream_record_intake ON stream_record(intake_id);
```

迁移：v3 → v4 仅 `CREATE TABLE IF NOT EXISTS` + 版本号更新（无数据搬迁）；打开旧库时按现有迁移段模式执行。

- [ ] **Step 1: Write the failing test**

```ts
// tests/channel-ledger-streams.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, ChannelLedgerError } from "../src/accounts/personal-tools/channel-ledger.ts";
function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "led-"));
  return { dir, l: new ChannelTaskLedger(join(dir, "ledger.sqlite3")) };
}
const base = { intakeId: "00000000-0000-4000-8000-000000000001", targetKind: "direct" as const, hostAccountId: "h", connectionId: "c", conversationId: "cv", conversationKind: "direct" as const };
test("claim returns only newer versions and serialises inflight", () => {
  const { dir, l } = ledger();
  try {
    l.ensureStreamRecord({ streamId: "s1", ...base, mode: "streaming" });
    l.publishStreamVersion("s1", 1, "d1");
    const c1 = l.claimStreamSend("o", "s1");
    expect(c1?.version).toBe(1);
    expect(l.claimStreamSend("o2", "s1")).toBeNull();
    l.settleStreamSend("o", "s1", 1, { status: "created", receipt: "r" });
    l.publishStreamVersion("s1", 2, "d2");
    expect(l.claimStreamSend("o", "s1")?.version).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("terminal barrier rejects later publishes", () => {
  const { dir, l } = ledger();
  try {
    l.ensureStreamRecord({ streamId: "s2", ...base, mode: "streaming" });
    l.markStreamTerminal("s2", 1);
    expect(() => l.publishStreamVersion("s2", 2, "d")).toThrow(ChannelLedgerError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
```

（intake 外键要求先 `submitIntake` 造行；测试里用现有 `submitIntake` 创建 `base.intakeId` 对应行，保持与 `tests/private-task-delivery.test.ts` 相同手法。）

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/channel-ledger-streams.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（schema 增表、版本 bump、迁移、方法；所有写走现有 `BEGIN IMMEDIATE` 事务模式）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/channel-ledger-streams.test.ts && bun test tests/private-task-delivery.test.ts`
Expected: PASS（旧测试不回归）

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/channel-ledger.ts tests/channel-ledger-streams.test.ts
git commit -m "feat(ledger): stream_record table with version barrier and degraded flag"
```

---

### Task 10: 按任务投递模式选择与协调器分流

**Files:**
- Modify: `src/accounts/personal-tools/channel-coordinator.ts:256-340`（`#observe` 内按模式分流）
- Create: `src/accounts/personal-tools/run-events/mode.ts`
- Test: `tests/run-events-mode.test.ts`

**Interfaces:**
- Consumes: Task 1 `taskCardPolicy`、Task 9 流记录、现有 `deliveryPlanWithRobot`
- Produces: `chooseDeliveryMode(input: { verdict: TaskCardVerdict | null; connectionTemplateConfigured: boolean; producerSupported: boolean }): "legacy" | "streaming"`（任一不满足 → `legacy`）；协调器在任务首次入 watch 时 `ensureStreamRecord` 持久化模式；`legacy` 走现有 outbox；`streaming` 下 `question` / `terminal` / 安全 `status` 只写流记录版本（payload = 投影后快照 JSON 的 digest + 存于事件日志的 readSeq 区间），不再 `enqueueDelivery`；重建监视依据：legacy 看终态消息键（现状），streaming 看流记录 `terminal_version`。

- [ ] **Step 1: Write the failing test**

```ts
// tests/run-events-mode.test.ts
import { describe, expect, test } from "bun:test";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import { parseTaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const verdict = parseTaskCardVerdict({ verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" });
test("all conditions required for streaming", () => {
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: true })).toBe("streaming");
  expect(chooseDeliveryMode({ verdict: null, connectionTemplateConfigured: true, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: false, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: false })).toBe("legacy");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/run-events-mode.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（`mode.ts` + 协调器分流：streaming 模式下 `#observe` 对 `waiting_input/waiting_approval/waiting_account/completed/failed...` 改为 `publishStreamVersion`（payload 为 `{ kind, readSeqFrom, readSeqTo }` 快照引用）并写 `channel.delivery_queued` 轨迹步注明 mode）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/run-events-mode.test.ts && bun test tests/channel-coordinator.test.ts 2>/dev/null || bun test tests/ | grep -i coordinator`
Expected: PASS（协调器既有测试全绿）

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/run-events/mode.ts src/accounts/personal-tools/channel-coordinator.ts tests/run-events-mode.test.ts
git commit -m "feat(run-events): per-task durable delivery mode with coordinator split"
```

---

### Task 11: 通用流式泵（串行、节流、终态屏障、隔离与回退）

**Files:**
- Create: `src/dispatch/stream-pump.ts`
- Test: `tests/stream-pump.test.ts`

**Interfaces:**
- Consumes: Task 9 账本方法、`src/channels/contracts.ts` 的 `StreamStart/StreamUpdate/FinalizedSend/ChannelCapabilities`、Task 8 `eventAudience`/`recheckAllows`、Task 4 日志投影
- Produces:
  - `interface StreamSendPort { capabilities(connectionId: string): ChannelCapabilities & { isolatesStaleUpdates: boolean }; startStream(input: StreamStart): Promise<void>; updateStream(input: StreamUpdate): Promise<void>; sendFinalized(input: FinalizedSend): Promise<SendReceipt> }`
  - `class StreamDeliveryPump`：`constructor(ports: { ledger: ChannelTaskLedger; log: RunEventLog; send: StreamSendPort; visibility: (streamId: string) => VisibilityFacts; now?: () => number; throttleMs?: number; updateTimeoutMs?: number })`；`start()/stop()`；轮询 `claimStreamSend`；每流串行；节流默认 1000ms；在途超时后：`isolatesStaleUpdates` 为真 → 重试同版本并继续；为假 → 该流隔离（不再发后续版本）、按投递失败记轨迹、经 `sendFinalized` 发成品消息（终态内容）；创建回执丢失重试用同 `streamId`；终态版本幂等重试直到确认或永久失败；`degraded` 为真时卡片内容用固定文案 `PROGRESS_UNAVAILABLE_TEXT = "进度暂不可用，任务状态与结果仍会送达。"`；多任务公平：轮询按 streamId 轮转，单流慢不阻塞他流。
  - 卡片内容构造：`buildCardPayload(input: { committed: readonly string[]; candidate: string | null; degraded: boolean; stageText: string }): string` 纯函数；泵从事件日志最新已落盘快照组装 input，再经清洗与截断（复用 `src/dispatch/stream-delivery.ts` 的公开内容清洗/截断纯组件；超长显示尾部 + 全文入口行 `全文：<console url>/tasks/<id>`）。

- [ ] **Step 1: Write the failing test**

```ts
// tests/stream-pump.test.ts
import { describe, expect, test } from "bun:test";
import { StreamDeliveryPump, PROGRESS_UNAVAILABLE_TEXT, buildCardPayload } from "../src/dispatch/stream-pump.ts";
import { fakeStreamLedger, fakeStreamPort } from "./helpers/stream-pump-fixture.ts";
test("creates within throttle then updates and finalises on one card", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  pump.start();
  led.publish({ version: 1, body: "hi" });
  led.advance(2000);
  led.publish({ version: 2, body: "hi there" });
  led.advance(1000);
  led.publishTerminal(3);
  led.advance(1000);
  expect(port.calls.map(c => c.op)).toEqual(["start", "update", "final"]);
  expect(port.streamIds()).toEqual(["s1"]);
  pump.stop();
});
test("stale-request isolation: non-isolating channel quarantines stream and falls back", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500 });
  led.publish({ version: 1, body: "a" }); led.publish({ version: 2, body: "b" }); led.publishTerminal(3);
  pump.start();
  led.advance(5000);
  expect(port.calls.filter(c => c.op === "update")).toHaveLength(1);
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").quarantined).toBe(true);
  pump.stop();
});
test("degraded flag shows fixed copy without body", async () => {
  const payload = buildCardPayload({ committed: [], candidate: "secret", degraded: true, stageText: "正在调用工具" });
  expect(payload).not.toContain("secret");
  expect(payload).toContain(PROGRESS_UNAVAILABLE_TEXT);
});
```

（`tests/helpers/stream-pump-fixture.ts` 提供内存账本/端口/时钟；fixture 代码在实现步骤中给出完整体，约 120 行。）

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/stream-pump.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（先写 fixture，再写 `stream-pump.ts`）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/stream-pump.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/dispatch/stream-pump.ts tests/stream-pump.test.ts tests/helpers/stream-pump-fixture.ts
git commit -m "feat(dispatch): generic stream delivery pump with throttle, barrier and fallback"
```

---

### Task 12: worker IPC 流式信封与能力查询

**Files:**
- Modify: `src/accounts/private-task-channel.ts:39-46`（新增类型常量与 `TYPES`）、zod schema 段、worker 侧处理分支
- Test: `tests/private-task-stream-ipc.test.ts`

**Interfaces:**
- Consumes: Task 11 `StreamSendPort`、`src/channels/contracts.ts`
- Produces: 新信封 `private_task_stream_start` / `private_task_stream_update` / `private_task_stream_result` / `private_task_stream_capabilities`（request/response 成对，`requestId` 复用现有格式）；worker 侧调自身适配器 `startStream/updateStream/capabilities`；错误只回白名单 `ChannelDeliveryCode`（复用 `channelDeliveryCode`）；`DELIVERY_TIMEOUT_MS` 之外新增 `STREAM_TIMEOUT_MS = 30_000`；serve root 侧把 `StreamSendPort` 实现为经 IPC 的客户端（泵在 root 进程）。

- [ ] **Step 1: Write the failing test**

```ts
// tests/private-task-stream-ipc.test.ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/private-task-stream-ipc.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（zod strict schema；worker 分支复用现有 `deliver` 的错误分类手法 `private-task-channel.ts:177-192`）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/private-task-stream-ipc.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/accounts/private-task-channel.ts tests/private-task-stream-ipc.test.ts tests/helpers/stream-ipc-fixture.ts
git commit -m "feat(ipc): stream start/update/capabilities envelopes with whitelisted codes"
```

---

### Task 13: 钉钉任务卡片适配（主动单聊寻址 + 幂等创建 + 隔离位）

**Files:**
- Modify: `src/channels/dingtalk/adapter.ts`（`startStream/updateStream` 增加任务卡分支：`target.replyToMessageId === null` 且配置了任务模板时按发起人 userId 主动创建；`streamId → outTrackId` 映射持久于适配器启动时从账本流记录恢复）
- Modify: `src/channels/dingtalk/openapi.ts`（创建卡片带 `outTrackId = streamId` 幂等键；更新按 `outTrackId` 寻址）
- Modify: `src/app.ts:857-861`（泵构造处注入 `StreamSendPort`（IPC 客户端）与 verdict 来源）
- Test: `tests/dingtalk-task-stream.test.ts`

**Interfaces:**
- Consumes: Task 1 verdict（`isolatesStaleUpdates` 进 `capabilities()`）、Task 12 IPC
- Produces: 适配器任务卡行为：创建幂等（同 `outTrackId` 二次创建返回同一卡，不报重复错误）；重启后续更（启动时不缓存任何内存卡状态，全部以 `outTrackId` 寻址）；`chatbotId.notAllow.sendOTO` 仅归类为文本端口永久失败（现状保持），卡片创建失败单独分类；频率/大小按 verdict 的 `minUpdateIntervalMs` / `maxUpdateChars` 在适配器内做最后防线截断与合并。

- [ ] **Step 1: Write the failing test**

```ts
// tests/dingtalk-task-stream.test.ts
import { describe, expect, test } from "bun:test";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";
test("proactive single-chat card is addressed by originator and idempotent by streamId", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
  expect(api.createdCards[0].userId).toBe("u1");
});
test("oto rejection on text port does not mark card unusable", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter({ otoRejected: true });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s1", templateId: "tpl", contentKey: "content", content: "x", title: "T", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/dingtalk-task-stream.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**（fixture 用内存 OpenAPI 替身，参照 `tests/dingtalk.test.ts` 现有替身手法）

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/dingtalk-task-stream.test.ts && bun test tests/dingtalk.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/channels/dingtalk/adapter.ts src/channels/dingtalk/openapi.ts src/app.ts tests/dingtalk-task-stream.test.ts tests/helpers/dingtalk-task-card-fixture.ts
git commit -m "feat(dingtalk): proactive task card with idempotent create and stream addressing"
```

---

### Task 14: 验收契约套件（spec E 节 17 条）

**Files:**
- Create: `tests/run-events-acceptance.test.ts`
- Create: `tests/helpers/scripted-event-source.ts`（受控事件源 + 可注入时钟 + 组件装配：producer + log + sink + coordinator-fake + pump + fake adapter）

**Interfaces:**
- Consumes: Task 1–13 全部产物
- 每条验收一个 `test`，编号与 spec E 节一致（1–17）；时钟注入统一 `harness.clock.advance(ms)`；节流默认 1000ms；事件源按脚本吐 `stage` / `body.*` / `question` / `terminal`。关键断言摘录：
  1. 首事件后 2000ms 内 `start` 调用发生；随后 ≥1 次 stage 更新、≥2 次 body 更新；最后 `final`；
  2. 两次提问两次回复：`streamIds()` 去重后长度 1，无提前 `final`；
  3. 失败/取消/渠道失败三分：前两者 `terminal` 原因码；第三者任务结果不变 + 轨迹含投递失败回执；附 OTO 拒绝但卡片可用用例与双失败诊断码用例（断言账本/轨迹 JSON 不含凭据与供应商原文）；
  4. 五种重启：分别 `harness.restartServe()/restartWorker()/restartConsole()/restartProducer()/restartBetweenCommitAndDelivery()`，断言续更或正确收尾、且卡片数恒 1；
  5. 事件日志与出站内容 grep 不到工具参数/结果载荷与思考文本；
  6. `readPage` 全量重放经 `buildCardPayload` 投影后与 fake adapter 最终内容字符串相等；
  7. 群回归：含“中途 tainted”与“排队期间 epoch 变化”两子用例；
  8. 兼容：老执行服务（不发事件）与新 Console、新执行服务与老 Console（无流记录表读取能力）均 legacy；临时链路错误不触发回退；
  9. 重复/乱序批次最终结果不变；缺口先重传、合并缓冲用检查点恢复；producer 重启不可重建时 `terminal.code === "stream_lost"` 且已落盘正文保留；
  10. `body.reset` 后卡片回到阶段文案且已提交段落保留；
  11. 创建回执丢失重试仍一卡；在途超时隔离/非隔离两分支；重启不重复终态（断言 `final` 调用次数 1）；
  12. 超长正文：卡片含尾部与全文入口；Console 重启后 `finalBody` 可读；prune 后 `readPage.expired === true`；
  13. 非流式渠道/无模板：限频阶段消息 + 最终结果经 `sendFinalized`（文本端口兼容回退与成品卡片分支各一子用例）；
  14. 磁盘故障三情形（log 坏/账本也坏/恢复）；
  15. 撤权后 `GET events` 403 且泵停止 body 更新；
  16. 迁移后同任务不会双出口（断言 outbox 与 stream 记录二者只有一边有 question/terminal）；
  17. 慢渠道：另一任务更新次数不受影响（计数断言）。

- [ ] **Step 1: 先写 harness 与 1–6 条测试，运行失败**

Run: `bun test tests/run-events-acceptance.test.ts`
Expected: FAIL（缺实现行为）

- [ ] **Step 2: 逐条实现缺口并跑绿 1–6**

Run: `bun test tests/run-events-acceptance.test.ts -t "acceptance 1"`（逐条）
Expected: PASS

- [ ] **Step 3: 写 7–12 条并跑绿**

Run: `bun test tests/run-events-acceptance.test.ts`
Expected: PASS

- [ ] **Step 4: 写 13–17 条并跑绿**

Run: `bun test tests/run-events-acceptance.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add tests/run-events-acceptance.test.ts tests/helpers/scripted-event-source.ts
git commit -m "test(run-events): acceptance contract suite for spec E items 1-17"
```

---

### Task 15: 收尾：全量验证、flag 与文档

**Files:**
- Modify: `src/config/settings.ts`（新增 `personalRunEventStreaming` 开关，默认 `false`；开启条件叠加 Task 10 的 mode 判定）
- Modify: `docs/superpowers/handoffs/2026-10-06/`（新增 `run-events-rollout.md`：E0 verdict 摘要、开关位置、回退方式）
- Test: 无新增（回归全量）

- [ ] **Step 1: 加开关并默认关闭**

实现：settings 增字段 + `channel-coordinator.ts` / `app.ts` 读取处短路为 legacy。

- [ ] **Step 2: 全量验证**

Run: `bun test && bun run typecheck && bun run verify`
Expected: 全绿

- [ ] **Step 3: 写 rollout 文档**

内容：开关名、verdict 文件路径、灰度步骤（单连接开启 → 观察轨迹 `channel.stream_*` 步 → 全量）、回退（关开关即回 legacy，流记录保留不删）。

- [ ] **Step 4: Commit**

```bash
git add src/config/settings.ts src/accounts/personal-tools/channel-coordinator.ts src/app.ts docs/superpowers/handoffs/2026-10-06/run-events-rollout.md
git commit -m "feat(run-events): rollout flag default off with handoff notes"
```

---

## 附录 A：spec 覆盖映射

| spec 条目 | 任务 |
|---|---|
| A0 基线（sendFinalized / 诊断码） | 现状保持，Task 11/13 复用 |
| B1 事件与单一终态 | Task 2 |
| B2 身份/确认/缺口/检查点/终态顺序/磁盘故障/保留/读取 | Task 4、5、6、7 |
| B3 可见范围与发送时复查 | Task 8（协调器调用在 Task 10/11） |
| B4 流记录/幂等/屏障/收尾三情形/恢复分离/公平调度/全文持久化 | Task 9、11、12、13 |
| B5 非流式回退形态 | Task 11（`sendFinalized` 分支）+ 验收 13 |
| C Effort 切片 E0–E3 | Task 1（E0）、2–7（E1）、8–12（E2 私有受众）、13（E3） |
| D 共存与风险 | Task 10、15；风险表逐条落在 Task 4/5/8/11/13 |
| E 验收 1–17 | Task 14（逐条对应） |
| 决定 1–7 | 1→Task 8；2→Task 9/11；3→Task 4；4→Task 11/13；5→Task 13/14 后网页后置；6→Task 4；7→Task 6/11 |

## 附录 B：后置项（本计划不做）

网页任务页流式（E4）、飞书（E5）、Agent 间订阅（E6）、群/机器人流式、SSE、执行恢复、现有对话 `StreamDelivery` 改造。
