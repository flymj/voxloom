import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peerCardOf, type PeerCardProfile } from "../src/accounts/agent-capability.ts";
import { rankPeers } from "../src/accounts/agent-peer-rank.ts";
import { AGENT_CALL_INSTRUCTION, AGENT_CALL_LIST_BUDGET_BYTES, agentCallDescribeResultSchema, agentCallFindResultSchema, agentCallListResultSchema, type AgentCallOperation } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AgentCallCoordinator, type AgentCallParent, type CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { agentRecordLine } from "../src/accounts/personal-tools/agent-record.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-11-12T00:00:00Z");
const MINUTE = 60_000;
const SIGNAL = new AbortController().signal;

const roots: string[] = [];
const controls: PersonalControlStore[] = [];
afterEach(() => { for (const control of controls.splice(0)) { try { control.close(); } catch { /* closed */ } } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function callable(id: string, name: string, profile: PeerCardProfile, kind: "local" | "a2a" = "local"): CallableAgent {
  return { ownerAccountId: USER, agentId: id, revision: 1, name, summary: profile.intro || "尚未填写能力说明", maxTaskRuntimeSeconds: 300, kind, ...(kind === "a2a" ? { a2aCardUrl: "https://peer.example/card" } : {}),
    card: () => peerCardOf({ ownerAccountId: USER, agentId: id, name, kind, serviceProfile: profile, maxTaskRuntimeSeconds: 300 }, { ownerDisplayName: "我", viewer: "owner" }) };
}

function setup(agents: CallableAgent[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-record-"))); roots.push(root);
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); controls.push(control);
  const store = control.collaboration();
  let n = 0;
  /** `completed` + `failed` settled calls of the Agent, each completed one taking `minutes`. */
  const history = (agentId: string, completed: number, failed = 0, minutes = 4) => {
    for (let index = 0; index < completed + failed; index += 1) {
      n += 1;
      const createdAt = NOW - 2 * 86_400_000 + n * 1000;
      const { record } = store.createCall({ userId: USER, parentRequestId: `req-${n}`, parentToolCallId: `tool-${n}`, callerOwnerAccountId: USER, callerAgentId: "other-lead",
        target: { ownerAccountId: USER, agentId }, chainId: `chain-${n}`, depth: 1, path: ["a", "b"], deadlineAt: null, now: createdAt });
      store.transition(record.callId, index < completed ? "completed" : "failed", { now: createdAt + minutes * MINUTE, ...(index < completed ? {} : { reason: "child_failed" }) });
    }
  };
  const parent: AgentCallParent = { userId: USER, requestId: "req", agent: { ownerAccountId: USER, agentId: "lead" }, team: null, role: null, deadlineAt: () => NOW + 60_000, runRound: () => 1, isLive: () => true };
  const coordinator = new AgentCallCoordinator({ store, callableAgents: () => agents, now: () => NOW,
    startChild: async () => { throw new Error("unused"); }, replyChild: async () => undefined, cancelChild: async () => undefined });
  const invoke = (operation: AgentCallOperation, args: Record<string, unknown>) => coordinator.port(parent).invoke(operation, args, { toolCallId: "t", signal: SIGNAL, deadlineAt: null });
  return { history, invoke };
}
type Row = { agent_id: string; record?: string; strengths?: string[]; score?: number; matched?: string[] };
const rows = (result: Record<string, unknown>) => result.targets as Row[];
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

const SQL = callable("sql", "数据库专家", { specialty: "数据库", strengths: ["SQL 调优", "慢查询诊断"], whenToCall: "查询变慢、索引设计" });
const WRITER = callable("writer", "文档写手", { specialty: "技术文档", strengths: ["发布说明"], whenToCall: "写文档" });
const REMOTE = callable("remote", "外部翻译", { specialty: "翻译", strengths: ["中英翻译"] }, "a2a");

test("list and find rows carry a one-line record for Agents with recent history, and no key for the rest", async () => {
  const { history, invoke } = setup([SQL, WRITER, REMOTE]);
  history("sql", 10, 1);
  history("remote", 3);
  const list = agentCallListResultSchema.parse(await invoke("list", {}));
  const byId = new Map(rows(list as never).map(row => [row.agent_id, row]));
  expect(byId.get("sql")!.record).toBe("近30天被委派 11 次，完成 10（91%），失败 1，中位 4 分钟");
  expect(Object.hasOwn(byId.get("writer")!, "record")).toBe(false);
  expect(Object.hasOwn(byId.get("remote")!, "record")).toBe(false);
  const found = agentCallFindResultSchema.parse(await invoke("find", { query: "SQL 慢查询" }));
  expect(rows(found as never)[0]).toMatchObject({ agent_id: "sql", record: byId.get("sql")!.record });
});

test("describe returns the structured record, and none when nothing was handled in the window", async () => {
  const { history, invoke } = setup([SQL, WRITER, REMOTE]);
  history("sql", 2, 1, 3);
  const described = agentCallDescribeResultSchema.parse(await invoke("describe", { target: { agent_id: "sql", owner_account_id: USER } }));
  expect(described.record).toEqual({ windowDays: 30, handled: 3, completed: 2, failed: 1, medianSeconds: 180, lastActiveAt: expect.any(String) });
  const none = agentCallDescribeResultSchema.parse(await invoke("describe", { target: { agent_id: "writer" } }));
  expect(Object.hasOwn(none, "record")).toBe(false);
  const remote = agentCallDescribeResultSchema.parse(await invoke("describe", { target: { agent_id: "remote" } }));
  expect(Object.hasOwn(remote, "record")).toBe(false);
});

test("a record never decides who is found first: scores, matches and order are the same with and without history", async () => {
  const agents = [SQL, callable("sql2", "数据库助手", { specialty: "数据库", strengths: ["SQL 调优"], whenToCall: "查询变慢" }), WRITER];
  const bare = setup(agents), seasoned = setup(agents);
  // The best fit has a poor record, a weaker fit has an excellent one.
  seasoned.history("sql", 0, 8);
  seasoned.history("sql2", 30, 0, 1);
  seasoned.history("writer", 30);
  for (const query of ["SQL 慢查询诊断", "数据库 索引设计", "写发布说明"]) {
    const plain = rows(await bare.invoke("find", { query }) as never), withHistory = rows(await seasoned.invoke("find", { query }) as never);
    expect(withHistory.map(({ record: _record, ...rest }) => rest)).toEqual(plain);
  }
  expect(rows(await seasoned.invoke("find", { query: "SQL 慢查询诊断" }) as never)[0]!.agent_id).toBe("sql");
  // The ranking function does not read the field at all.
  const card = (id: string, record?: Parameters<typeof agentRecordLine>[0]) => ({ ...peerCardOf({ ownerAccountId: USER, agentId: id, name: id, serviceProfile: { specialty: "数据库", strengths: ["SQL 调优"] } }, { ownerDisplayName: "", viewer: "owner" }), ...(record === undefined ? {} : { record }) });
  const good = { windowDays: 30 as const, handled: 50, completed: 50, failed: 0, medianSeconds: 5, lastActiveAt: null };
  expect(rankPeers("SQL 调优", [card("a"), card("b", good)], 5).map(match => [match.card.agentId, match.score]))
    .toEqual(rankPeers("SQL 调优", [card("a"), card("b")], 5).map(match => [match.card.agentId, match.score]));
  expect(rankPeers("SQL 调优", [card("b", good), card("a")], 5).map(match => match.card.agentId)).toEqual(["a", "b"]);
});

test("an oversized list drops the record lines first, then the card fields, then trailing targets", async () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => callable(`agent-${String(index).padStart(3, "0")}`, `专家${index}`, {
    specialty: "领域".repeat(10), strengths: ["标签甲乙丙丁", "标签戊己庚辛", "标签壬癸子丑"], whenToCall: "何时调用".repeat(40), notFor: "不适合".repeat(30), intro: "简介".repeat(20) }));
  const budget = AGENT_CALL_LIST_BUDGET_BYTES - 64;
  let withRecords: number | null = null, without: number | null = null;
  for (let count = 10; count <= 120 && withRecords === null; count += 1) {
    const agents = many(count), s = setup(agents);
    for (const agent of agents) s.history(agent.agentId, 3);
    const result = await s.invoke("list", {}) as { targets: Row[]; omitted?: number };
    expect(bytes(result)).toBeLessThanOrEqual(AGENT_CALL_LIST_BUDGET_BYTES);
    const hasRecords = result.targets.every(row => row.record !== undefined), hasStrengths = result.targets.every(row => row.strengths !== undefined);
    if (hasRecords && result.omitted === undefined) { without = count; continue; }
    // First size at which the lines no longer fit: they go, the card fields stay and nothing is omitted.
    expect(result.targets.some(row => row.record !== undefined)).toBe(false);
    expect(hasStrengths).toBe(true);
    expect(result.omitted).toBeUndefined();
    expect(result.targets).toHaveLength(count);
    withRecords = count;
  }
  expect(without).not.toBeNull();
  expect(withRecords).toBe(without! + 1);
  expect(bytes({ targets: [] }) < budget).toBe(true);
  // Far beyond the budget the old order still holds: plain rows without record, trailing targets omitted.
  const huge = many(120), s = setup(huge);
  for (const agent of huge) s.history(agent.agentId, 3);
  const result = await s.invoke("list", {}) as { targets: Row[]; omitted?: number };
  expect(result.targets.some(row => row.record !== undefined || row.strengths !== undefined)).toBe(false);
  expect(bytes(result)).toBeLessThanOrEqual(AGENT_CALL_LIST_BUDGET_BYTES);
});

test("a store that cannot answer leaves every row as it was", async () => {
  const coordinator = new AgentCallCoordinator({ store: null as never, callableAgents: () => [SQL], now: () => NOW,
    startChild: async () => { throw new Error("unused"); }, replyChild: async () => undefined, cancelChild: async () => undefined });
  const parent: AgentCallParent = { userId: USER, requestId: "req", agent: { ownerAccountId: USER, agentId: "lead" }, team: null, role: null, deadlineAt: () => NOW + 60_000, runRound: () => 1, isLive: () => true };
  const result = await coordinator.port(parent).invoke("list", {}, { toolCallId: "t", signal: SIGNAL, deadlineAt: null }) as { targets: Row[] };
  expect(result.targets.map(row => row.agent_id)).toEqual(["sql"]);
  expect(Object.hasOwn(result.targets[0]!, "record")).toBe(false);
});

test("the instruction says a record is observed history and an absent one is no bad sign", () => {
  expect(AGENT_CALL_INSTRUCTION).toMatch(/record[^。]*观察[^。]*没有 record[^。]*不是差评[^。]*一起权衡/u);
});
