import { expect, test } from "bun:test";
import { CAPABILITY_MISSING_TEXT, peerCardOf, peerFactsOf, publicCapabilitySummary, type PeerCardSource } from "../src/accounts/agent-capability.ts";
import { agentCreateSchema, DEFAULT_AGENT_SERVICE_PROFILE } from "../src/domain.ts";
import { peerCardOfView, type PeerCardHost } from "../src/accounts/personal-tools/peer-card.ts";
import type { PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const base = (over: Partial<PeerCardSource> = {}): PeerCardSource => ({
  ownerAccountId: OWNER, agentId: "analyst", name: "数据分析师", maxTaskRuntimeSeconds: 600,
  serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, specialty: "数据分析", tagline: "用数据说话", intro: "做 SQL 调优和指标口径核对。", example: "这条 SQL 为什么慢？",
    strengths: ["SQL 调优", "指标口径"], whenToCall: "慢查询、口径不一致", notFor: "不做前端页面", examples: ["对比两周留存"] },
  facts: { skills: ["sql-review", "metrics"], knowledge: ["kb-warehouse"], tools: ["warehouse-mcp"] }, ...over,
});

test("the card carries owner-written fields, derived facts and the operational time limit", () => {
  const card = peerCardOf(base(), { ownerDisplayName: "王工", viewer: "owner" });
  expect(card).toEqual({
    agentId: "analyst", ownerAccountId: OWNER, name: "数据分析师", ownerDisplayName: "王工", kind: "local",
    specialty: "数据分析", tagline: "用数据说话", intro: "做 SQL 调优和指标口径核对。", strengths: ["SQL 调优", "指标口径"],
    whenToCall: "慢查询、口径不一致", notFor: "不做前端页面",
    // The single example comes first, then the list.
    examples: ["这条 SQL 为什么慢？", "对比两周留存"],
    skills: ["sql-review", "metrics"], knowledge: ["kb-warehouse"], tools: ["warehouse-mcp"], maxTaskRuntimeSeconds: 600,
  });
  expect("record" in card).toBe(false);
});

test("cardFacts hides skills, knowledge and tools from other accounts only", () => {
  const hidden = base({ serviceProfile: { ...base().serviceProfile!, cardFacts: "profile" } });
  const other = peerCardOf(hidden, { ownerDisplayName: "王工", viewer: "other" });
  expect([other.skills, other.knowledge, other.tools]).toEqual([[], [], []]);
  expect(other.strengths).toEqual(["SQL 调优", "指标口径"]);
  expect(other.maxTaskRuntimeSeconds).toBe(600);
  expect(peerCardOf(hidden, { ownerDisplayName: "王工", viewer: "owner" }).skills).toEqual(["sql-review", "metrics"]);
  for (const cardFacts of [undefined, "full"] as const) {
    const shared = peerCardOf(base({ serviceProfile: { ...base().serviceProfile!, ...(cardFacts === undefined ? {} : { cardFacts }) } }), { ownerDisplayName: "", viewer: "other" });
    expect(shared.skills).toEqual(["sql-review", "metrics"]);
  }
});

test("an Agent without any card fields still has a card", () => {
  for (const serviceProfile of [undefined, null, { ...DEFAULT_AGENT_SERVICE_PROFILE }]) {
    const card = peerCardOf({ ownerAccountId: OWNER, agentId: "a", name: "A", serviceProfile }, { ownerDisplayName: "", viewer: "other" });
    expect(card).toMatchObject({ specialty: "", tagline: "", intro: "", strengths: [], whenToCall: "", notFor: "", examples: [], skills: [], knowledge: [], tools: [], maxTaskRuntimeSeconds: null, kind: "local" });
  }
  expect(peerCardOf({ ownerAccountId: OWNER, agentId: "r", name: "R", kind: "a2a" }, { ownerDisplayName: "", viewer: "other" }).kind).toBe("a2a");
});

test("lists are trimmed, de-duplicated and bounded", () => {
  const card = peerCardOf(base({
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, strengths: [" A ", "a", "B", "", ...Array.from({ length: 12 }, (_, i) => `t${i}`)], example: " ", examples: ["x", "x", "y", "z"] },
    facts: { skills: ["s", "S", "  ", ...Array.from({ length: 80 }, (_, i) => `k${i}`)], knowledge: ["k".repeat(200)], tools: [] },
  }), { ownerDisplayName: "", viewer: "owner" });
  expect(card.strengths).toHaveLength(8);
  expect(card.strengths.slice(0, 3)).toEqual(["A", "B", "t0"]);
  expect(card.examples).toEqual(["x", "y", "z"]);
  expect(card.skills).toHaveLength(64);
  expect(card.skills.slice(0, 2)).toEqual(["s", "k0"]);
  expect(Array.from(card.knowledge[0]!)).toHaveLength(80);
});

test("derived facts are labels only: skill names, knowledge-base ids without their source, MCP server ids", () => {
  expect(peerFactsOf({
    skills: [{ name: "sql-review" }], knowloomKbs: ["kb-plain", "p:platform/kb-a", "u:7f3a/kb-b", "s:share-1/kb-c"], mcpServers: ["warehouse-mcp"],
  })).toEqual({ skills: ["sql-review"], knowledge: ["kb-plain", "kb-a", "kb-b", "kb-c"], tools: ["warehouse-mcp"] });
  expect(peerFactsOf({})).toEqual({ skills: [], knowledge: [], tools: [] });
});

test("private instructions are never an input: changing them never changes the card", () => {
  const make = (instructions: string) => agentCreateSchema.parse({ displayName: "分析师", modelId: "m", instructions, skills: [], knowloomKbs: ["p:platform/kb-a"], mcpServers: ["warehouse-mcp"],
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "公开介绍", strengths: ["SQL"] } });
  const cardOf = (definition: ReturnType<typeof make>) => peerCardOf({ ownerAccountId: OWNER, agentId: "a", name: definition.displayName, serviceProfile: definition.serviceProfile, facts: peerFactsOf(definition) },
    { ownerDisplayName: "王工", viewer: "other" });
  const one = cardOf(make("SECRET-ONE 只给本 Agent"));
  const two = cardOf(make("完全不同的内部指令 SECRET-TWO"));
  expect(two).toEqual(one);
  expect(JSON.stringify(one)).not.toContain("SECRET");
  // The facts helper copies named fields, so a whole definition (instructions included) can be passed without leaking.
  expect(JSON.stringify(peerFactsOf(make("SECRET-THREE")))).not.toContain("SECRET");
});

test("publicCapabilitySummary is the card's text projection: intro, else tagline, else specialty", () => {
  const profile = base().serviceProfile!;
  expect(publicCapabilitySummary(profile)).toBe("做 SQL 调优和指标口径核对。");
  const card = peerCardOf(base({ serviceProfile: { ...profile, intro: "" } }), { ownerDisplayName: "", viewer: "other" });
  expect(publicCapabilitySummary(card)).toBe("用数据说话");
  expect(publicCapabilitySummary({ ...card, tagline: "" })).toBe("数据分析");
  expect(publicCapabilitySummary({ ...card, tagline: "", specialty: "" })).toBe("");
  expect(CAPABILITY_MISSING_TEXT).toBe("尚未填写能力说明");
});

test("a directory row becomes the card its viewer may see; the definition's instructions are never consulted", () => {
  const view: PersonalAgentView = { ownerAccountId: OWNER, agentId: "a", revision: 1, name: "分析师", access: "off", kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: 120,
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "公开介绍", cardFacts: "profile" } };
  const loaded: string[] = [];
  const definition = { skills: [{ name: "sql-review" }], knowloomKbs: ["p:platform/kb-a"], mcpServers: ["warehouse-mcp"], instructions: "SECRET" };
  const host: PeerCardHost = { loadDefinition: ref => { loaded.push(ref.agentId); return definition; }, ownerDisplayName: id => (id === OWNER ? "王工" : "") };
  const mine = peerCardOfView(host, OWNER, view);
  expect(mine).toMatchObject({ ownerDisplayName: "王工", skills: ["sql-review"], knowledge: ["kb-a"], tools: ["warehouse-mcp"], maxTaskRuntimeSeconds: 120 });
  const theirs = peerCardOfView(host, "22222222-2222-4222-8222-222222222222", view);
  expect([theirs.skills, theirs.knowledge, theirs.tools]).toEqual([[], [], []]);
  expect(JSON.stringify([mine, theirs])).not.toContain("SECRET");
  // A remote Agent has no local definition to read.
  loaded.length = 0;
  expect(peerCardOfView(host, OWNER, { ...view, kind: "a2a", a2aCardUrl: "https://peer.example/card" }).skills).toEqual([]);
  expect(loaded).toEqual([]);
  expect(peerCardOfView({ ...host, loadDefinition: () => null }, OWNER, view).skills).toEqual([]);
});
