// T5: the strict HTTP contract of the rehearsal fields.
import { describe, expect, test } from "bun:test";
import {
  personalAccountSchema, personalAccountsSchema, personalTaskSchema, personalTaskSummarySchema, type PersonalTaskView,
} from "../src/accounts/personal-tools/http-contract.ts";

const uuid = (n: number) => `${String(n).repeat(8)}-1111-2222-3333-444444444444`;
const identity = { subjectId: "s", displayName: "Alice", organizationId: "org" };
const approval = (extra: Record<string, unknown> = {}) => ({
  approvalId: uuid(3), requestId: uuid(1), operationId: uuid(4), actionId: "dws.todo.self.create", digest: "a".repeat(64), provider: "dws",
  bindingGeneration: 1, approvalClass: "caller_exact", targetSummary: "t", effectSummary: "e", operationRevision: 1, revision: 1,
  state: "pending", createdAt: 1, expiresAt: 2, ...extra,
});
const task = (extra: Record<string, unknown> = {}, scope = "web:u"): PersonalTaskView => ({
  request: { requestId: uuid(1), userId: uuid(2), source: { provider: "web", connectionScope: scope, conversationId: "c", messageId: "m" },
    agent: { ownerAccountId: uuid(2), agentId: "assistant", revision: 0 }, policy: { revision: 0, catalogRevision: 1, actionIds: ["dws.doc.search"] },
    inputDigest: "b".repeat(64), accountPins: [{ provider: "dws", generation: null, identity: null }], audience: "private", createdAt: 1, revision: 1, revokedAt: null },
  status: "running", approvals: [], input: "x", question: null, result: null, attention: null, title: "x", ...extra,
}) as PersonalTaskView;
const op = (extra: Record<string, unknown> = {}) => ({ operationId: uuid(5), actionId: "dws.doc.search", outcome: "completed", result: { a: 1 }, truncated: false, completedAt: 1, ...extra });

describe("task view", () => {
  test("`rehearsal: true` is accepted and round-trips; its absence stays valid (real tasks are unchanged)", () => {
    const marked = personalTaskSchema.safeParse(task({ rehearsal: true }));
    expect(marked.success).toBe(true);
    expect(marked.success && marked.data.rehearsal).toBe(true);
    const plain = personalTaskSchema.safeParse(task());
    expect(plain.success).toBe(true);
    expect(plain.success && "rehearsal" in plain.data).toBe(false);
  });
  test("only the literal true is accepted: no string, number, false-by-accident extras", () => {
    for (const bad of ["true", 1, null, {}]) expect(personalTaskSchema.safeParse(task({ rehearsal: bad })).success).toBe(false);
  });
  test("operations may carry `rehearsal: true`, nothing else", () => {
    expect(personalTaskSchema.safeParse(task({ operations: [op({ rehearsal: true })] })).success).toBe(true);
    expect(personalTaskSchema.safeParse(task({ operations: [op()] })).success).toBe(true);
    expect(personalTaskSchema.safeParse(task({ operations: [op({ rehearsal: false })] })).success).toBe(false);
    expect(personalTaskSchema.safeParse(task({ operations: [op({ rehearsal: "yes" })] })).success).toBe(false);
  });
  test("an approval of a rehearsal task has a null binding generation; zero is still invalid", () => {
    expect(personalTaskSchema.safeParse(task({ rehearsal: true, status: "waiting_for_approval", attention: "confirm", approvals: [approval({ bindingGeneration: null })] })).success).toBe(true);
    expect(personalTaskSchema.safeParse(task({ status: "waiting_for_approval", attention: "confirm", approvals: [approval({ bindingGeneration: 1 })] })).success).toBe(true);
    expect(personalTaskSchema.safeParse(task({ status: "waiting_for_approval", attention: "confirm", approvals: [approval({ bindingGeneration: 0 })] })).success).toBe(false);
  });
});

describe("account and summary views", () => {
  const account = (extra: Record<string, unknown> = {}) => ({ provider: "dws", generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: [{ id: "dws", ready: false, reason: null }], ...extra });
  test("accounts may carry `rehearsal: true` only", () => {
    expect(personalAccountSchema.safeParse(account({ rehearsal: true })).success).toBe(true);
    expect(personalAccountSchema.safeParse(account()).success).toBe(true);
    expect(personalAccountSchema.safeParse(account({ rehearsal: false })).success).toBe(false);
    expect(personalAccountsSchema.safeParse([account({ rehearsal: true })]).success).toBe(true);
    expect(personalAccountSchema.safeParse(identity).success).toBe(false);
  });
  test("the task summary may carry the mode flag as a boolean; counts stay strict", () => {
    expect(personalTaskSummarySchema.safeParse({ all: 1, attention: 0, running: 1, done: 0 }).success).toBe(true);
    expect(personalTaskSummarySchema.safeParse({ all: 1, attention: 0, running: 1, done: 0, rehearsal: true }).success).toBe(true);
    expect(personalTaskSummarySchema.safeParse({ all: 1, attention: 0, running: 1, done: 0, rehearsal: "1" }).success).toBe(false);
    expect(personalTaskSummarySchema.safeParse({ all: 1, attention: 0, running: 1, done: 0, extra: 1 }).success).toBe(false);
  });
});
