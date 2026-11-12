import { expect, test } from "bun:test";
import { SESSION_CARD_BUDGET_BYTES, WorkbenchCards, boundSessionCards, type CardRow } from "../src/channels/workbench/agent-cards.ts";
import type { WorkbenchCardCompact } from "../src/channels/workbench/collaboration-wire.ts";
import type { AgentRecord } from "../src/accounts/personal-tools/agent-record.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const VIEWER = "22222222-2222-4222-8222-222222222222";
const record: AgentRecord = { windowDays: 30, handled: 12, completed: 10, failed: 2, medianSeconds: 240, lastActiveAt: "2026-11-11T00:00:00.000Z" };
const row = (over: Partial<CardRow["serviceProfile"]> = {}, id = "sql"): CardRow => ({ ownerAccountId: OWNER, ownerDisplayName: "Olive", agentId: id, name: "数据库专家", kind: "local", maxTaskRuntimeSeconds: 300,
  serviceProfile: { portrait: "engineering", specialty: "数据库", tagline: "", intro: "擅长查询优化与索引设计，也可以帮忙审查迁移脚本。", example: "", strengths: ["SQL 调优", "慢查询诊断"],
    whenToCall: "查询变慢、索引设计", notFor: "前端样式", ...over } });
const cards = (instructions = "x") => new WorkbenchCards({ definition: () => ({ skills: [{ name: "sql-lint" }], knowloomKbs: ["u:me/handbook"], mcpServers: ["docs-mcp"], instructions } as never) });

test("compact and full cards follow the viewer's relation to the owner and the owner's cardFacts", () => {
  const c = cards();
  expect(c.full(OWNER, row({ cardFacts: "profile" }))).toMatchObject({ isOwner: true, skills: ["sql-lint"], knowledge: ["handbook"], tools: ["docs-mcp"] });
  expect(c.full(VIEWER, row({ cardFacts: "profile" }))).toMatchObject({ isOwner: false, skills: [], knowledge: [], tools: [] });
  expect(c.full(VIEWER, row({ cardFacts: "full" })).skills).toEqual(["sql-lint"]);
  const compact = c.compact(VIEWER, row())!;
  expect(compact).toEqual({ specialty: "数据库", tagline: "擅长查询优化与索引设计，也可以帮忙审查迁移脚本。", strengths: ["SQL 调优", "慢查询诊断"], whenToCall: "查询变慢、索引设计", notFor: "前端样式" });
  expect(Object.keys(compact).sort()).toEqual(["notFor", "specialty", "strengths", "tagline", "whenToCall"]);
});

test("through a Workbench share a card lists only the knowledge and tools a shared run will have; the owner and a viewer with no share keep the owner's cardFacts", () => {
  const through = (choices: { knowledge?: boolean; readTools?: boolean } | null) => new WorkbenchCards({ definition: () => ({ skills: [{ name: "sql-lint" }], knowloomKbs: ["u:me/handbook"], mcpServers: ["docs-mcp"] } as never),
    shareChoices: (viewer) => viewer === VIEWER ? choices : null });
  expect(through({}).full(VIEWER, row())).toMatchObject({ skills: ["sql-lint"], knowledge: [], tools: [] });
  expect(through({ knowledge: true }).full(VIEWER, row())).toMatchObject({ knowledge: ["handbook"], tools: [] });
  expect(through({ readTools: true }).full(VIEWER, row())).toMatchObject({ knowledge: [], tools: ["docs-mcp"] });
  expect(through({ knowledge: true, readTools: true }).full(VIEWER, row())).toMatchObject({ knowledge: ["handbook"], tools: ["docs-mcp"] });
  // cardFacts "profile" still hides everything, whatever the share lends.
  expect(through({ knowledge: true, readTools: true }).full(VIEWER, row({ cardFacts: "profile" }))).toMatchObject({ skills: [], knowledge: [], tools: [] });
  // The owner sees the Agent as it is; a viewer who has no share for it is not narrowed by one.
  expect(through({}).full(OWNER, row())).toMatchObject({ knowledge: ["handbook"], tools: ["docs-mcp"] });
  expect(through(null).full(VIEWER, row())).toMatchObject({ knowledge: ["handbook"], tools: ["docs-mcp"] });
});

test("an Agent without profile text has no compact card and a full card that says so", () => {
  const empty = row({ specialty: "", intro: "", strengths: [], whenToCall: "", notFor: "" });
  expect(cards().compact(VIEWER, empty)).toBeNull();
  expect(cards().full(VIEWER, empty)).toMatchObject({ profileFilled: false, strengths: [], specialty: "" });
  expect(cards().full(VIEWER, row()).profileFilled).toBe(true);
});

test("instructions are never an input: changing them changes nothing, and no card carries them", () => {
  const a = cards("MARK-ONE-SECRET"), b = cards("a completely different MARK-TWO text");
  for (const viewer of [OWNER, VIEWER]) {
    expect(JSON.stringify(a.full(viewer, row()))).toBe(JSON.stringify(b.full(viewer, row())));
    expect(JSON.stringify(a.compact(viewer, row()))).toBe(JSON.stringify(b.compact(viewer, row())));
  }
  expect(JSON.stringify([a.full(OWNER, row()), a.compact(OWNER, row())])).not.toMatch(/MARK-ONE|instructions/u);
});

test("records are warmed once per window from the source and a failing source leaves cards without one", async () => {
  let now = 1_000_000, reads = 0, fail = false;
  const c = new WorkbenchCards({ definition: () => null, now: () => now });
  const source = async (refs: unknown[]) => { reads += 1; if (fail) throw new Error("down"); return refs.map(() => record); };
  const ref = { ownerAccountId: OWNER, agentId: "sql" };
  expect(c.compact(VIEWER, row())!.record).toBeUndefined();
  await c.warm([ref], source); await c.warm([ref], source);
  expect(reads).toBe(1);
  expect(c.compact(VIEWER, row())!.record).toBe("近30天被委派 12 次，完成 10（83%），失败 2，中位 4 分钟");
  expect(c.full(VIEWER, row())).toMatchObject({ record: { handled: 12 }, recordLine: "近30天被委派 12 次，完成 10（83%），失败 2，中位 4 分钟" });
  now += 120_000; fail = true;
  await c.warm([ref], source);
  expect(c.compact(VIEWER, row())!.record).toBeUndefined();
});

const fat = (): WorkbenchCardCompact => ({ specialty: "数".repeat(60), tagline: "简".repeat(100), strengths: Array.from({ length: 8 }, (_, i) => `擅长${i}`.padEnd(40, "长")),
  whenToCall: "何".repeat(200), notFor: "非".repeat(200), record: "近30天被委派 12 次，完成 10（83%），失败 2，中位 4 分钟".padEnd(100, "久") });
const bytes = (entries: unknown) => Buffer.byteLength(JSON.stringify(entries), "utf8");

test("a session's compact cards stay under the byte budget, degrading record, then notFor and whenToCall, then strengths", () => {
  const entries = (n: number) => Array.from({ length: n }, () => ({ card: fat() }));
  const size = bytes(entries(1)), fits = Math.floor(SESSION_CARD_BUDGET_BYTES / size);
  const within = entries(fits);
  boundSessionCards(within);
  expect(within.every(e => e.card!.record !== undefined && e.card!.notFor !== "" && e.card!.strengths.length === 8)).toBe(true);
  // Over budget by less than the record lines weigh: only the record lines go.
  const some = entries(fits + 1);
  expect(bytes(some) - SESSION_CARD_BUDGET_BYTES).toBeLessThan(some.length * Buffer.byteLength(fat().record!));
  boundSessionCards(some);
  expect(some.every(e => e.card!.record === undefined && e.card!.whenToCall !== "" && e.card!.notFor !== "" && e.card!.strengths.length === 8)).toBe(true);
  // Further over: notFor and whenToCall go next while the strengths survive.
  const more = entries(fits * 2);
  boundSessionCards(more);
  expect(more[0]!.card).toMatchObject({ notFor: "", whenToCall: "", specialty: fat().specialty });
  expect(more[0]!.card!.record).toBeUndefined();
  expect(more[0]!.card!.strengths.length).toBeGreaterThan(0);
  expect(bytes(more)).toBeLessThanOrEqual(SESSION_CARD_BUDGET_BYTES);
});

test("the worst case of many entries and room cards is bounded and drops the tail last", () => {
  const entries = Array.from({ length: 2000 }, (_, i) => ({ card: fat(), cards: i % 2 === 0 ? { [`o:${i}`]: fat(), [`p:${i}`]: fat() } : undefined }));
  boundSessionCards(entries);
  expect(bytes(entries.map(e => [e.card, e.cards]))).toBeLessThanOrEqual(SESSION_CARD_BUDGET_BYTES);
  expect(entries[0]!.card).toBeDefined();
  expect(entries[1999]!.card).toBeUndefined();
  expect(entries.slice(0, 3).every(e => e.card!.strengths.length === 0 && e.card!.record === undefined)).toBe(true);
});
