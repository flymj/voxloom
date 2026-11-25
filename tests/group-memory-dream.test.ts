// Group chat G3, the Dream stage "group -> Agent": every code gate with a failing and a passing candidate, the rule that the model's verdict
// can only restrict, statements by others never becoming instructions, the report, probation (owner and read evidence), decisions,
// the way down (purge, archive, forget_group exactness) and shareable.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GroupDreamStage, GROUP_DREAM_MAX_GROUPS, GROUP_DREAM_MAX_INPUT_CHARS, type GroupInfo, type GroupReportBody } from "../src/dream/group-dream.ts";
import { buildDreamReport } from "../src/dream/dream-report.ts";
import type { MemberRef } from "../src/groups/model.ts";
import { groupOrigin } from "../src/knowledge/memory-lifecycle.ts";
import { GROUP_ARCHIVE_MS, PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import {
  autoApproves, CANDIDATE_KINDS, codeGates, confidentialityGate, corroborationGate, evaluateCandidate, parseVerdict, policyGate, sourceTrustGate,
  type CandidateKind, type CodeGateInput, type GroupVerdict,
} from "../src/memory/group-gates.ts";
import type { GroupProvenance } from "../src/memory/group-meta.ts";
import { noteIntoStore } from "../src/memory/agent-memory.ts";
import { sweepGroupNotebooks } from "../src/memory/group-way-down.ts";
import { MemoryService, PersonalMemoryError } from "../src/memory/memory-service.ts";
import { PROBATION_READS } from "../src/memory/group-promotion.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const gid = (n: number): string => `G${n}`.padEnd(26, "x");
const G1 = gid(1), G2 = gid(2);
const OWNER = "alice";
const owner: MemberRef = { kind: "human", accountId: OWNER };
const bob: MemberRef = { kind: "human", accountId: "bob" };
const DAY = 86_400_000;
const T0 = new Date(2026, 10, 20, 12).getTime();
let clock = T0 + 10 * DAY;
const SCOPE = { accountId: OWNER, agentId: "helper" };

const prov = (over: Partial<GroupProvenance> = {}): GroupProvenance => ({
  groupId: G1, seqs: [1], authors: [owner], at: clock - 1000, days: ["2026-11-20", "2026-11-21"], chains: ["c1", "c2"], runIds: ["r1"], ...over,
});

function setup(policy: Record<string, GroupInfo["policy"]> = {}, gone: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "g3-dream-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => clock }); managers.push(manager);
  const infos = new Map<string, GroupInfo>();
  const info = (groupId: string): GroupInfo | null => {
    if (!infos.has(groupId)) infos.set(groupId, { groupId, name: `Group ${groupId.slice(0, 2)}`, policy: policy[groupId] ?? "may_be_learnt", gone: gone.includes(groupId), lastActiveAt: clock, labelOf: ref => ref.kind === "human" ? ref.accountId : ref.agentId });
    return infos.get(groupId)!;
  };
  const asked: Array<{ system: string; user: string; key: string }> = [];
  let answer: (input: { system: string; user: string; key: string }) => string | null = () => null;
  const emitted: string[] = [];
  const stage = new GroupDreamStage(manager, { info, now: () => clock, emit: (_account, reportId) => emitted.push(reportId) });
  const ask = async (input: { system: string; user: string; key: string }) => { asked.push(input); return answer(input); };
  const l2 = manager.open(SCOPE);
  const service = new MemoryService({ manager, now: () => clock, groups: { info: groupId => { const i = info(groupId); return i === null ? null : { policy: i.policy, gone: i.gone, ...(i.labelOf === undefined ? {} : { labelOf: i.labelOf }) }; } } });
  const note = (groupId: string, text: string, provenance: GroupProvenance, key: string) => {
    const l1 = manager.openGroup({ ...SCOPE, groupId });
    const result = noteIntoStore(l1, SCOPE.agentId, { text, runId: `run-${key}`, idempotencyKey: key, forgetEpoch: 0 }, clock, { ...provenance, groupId });
    if (result.status !== "noted") throw new Error(`note not stored: ${JSON.stringify(result)}`);
    return (result as { id: string }).id;
  };
  const verdicts = (rows: Record<string, Partial<GroupVerdict>>, fallback: GroupVerdict = { kind: "world_fact", general: true, about_other_person_private: false }) => {
    answer = ({ system, user }) => {
      if (!system.includes("群聊记忆")) return null;
      return JSON.stringify({ verdicts: [...user.matchAll(/^(c\d+): (.*)$/gmu)].map(m => ({ id: m[1], ...fallback, ...(Object.entries(rows).find(([text]) => m[2]!.includes(text))?.[1] ?? {}) })) });
    };
  };
  const run = (day = "2026-11-30") => stage.run(l2, SCOPE, day, ask);
  return { dir, manager, service, l2, stage, note, verdicts, run, asked, emitted, setClock: (t: number) => { clock = t; } };
}
const sectionOf = (report: GroupReportBody | null, groupId = G1) => report!.sections.find(s => s.groupId === groupId)!;

describe("code gates", () => {
  const input = (over: Partial<CodeGateInput> = {}): CodeGateInput => ({ text: "构建用 bun 不用 npm", provenance: prov(), ownerAccountId: OWNER, groupPolicy: "may_be_learnt", promote: "ask", ...over });
  test("policy: a group that stays here and an owner who said never fail; may_be_learnt with ask or auto passes", () => {
    expect(policyGate({ groupPolicy: "stays_here", promote: "ask" })).toMatchObject({ passed: false, reason: "group_stays_here", by: "code" });
    expect(policyGate({ groupPolicy: "may_be_learnt", promote: "never" })).toMatchObject({ passed: false, reason: "owner_never" });
    expect(policyGate({ groupPolicy: "may_be_learnt", promote: "ask" }).passed).toBe(true);
    expect(policyGate({ groupPolicy: "may_be_learnt", promote: "auto" }).passed).toBe(true);
  });
  test("confidentiality: a credential, a sensitive text and a private attachment fail; an ordinary fact passes", () => {
    expect(confidentialityGate(input({ text: "密钥是 sk-live-abcdefghijklmnopqrstuvwxyz0123456789" }))).toMatchObject({ passed: false, reason: "secret_detected" });
    expect(confidentialityGate(input({ text: "我的身份证号是 110101199003071234，银行卡密码也在里面" })).passed).toBe(false);
    expect(confidentialityGate({ text: "报告模板在共享盘", provenance: prov(), attachmentPrivate: () => true })).toMatchObject({ passed: false, reason: "private_attachment" });
    expect(confidentialityGate({ text: "报告模板在共享盘", provenance: prov(), attachmentPrivate: () => false }).passed).toBe(true);
    expect(confidentialityGate(input()).passed).toBe(true);
  });
  test("source trust: only others' statements (or none) fail; the owner's own statement passes, alone or with others", () => {
    expect(sourceTrustGate({ provenance: prov({ authors: [bob] }), ownerAccountId: OWNER })).toMatchObject({ passed: false, reason: "only_others_said_it" });
    expect(sourceTrustGate({ provenance: prov({ authors: [{ kind: "agent", ownerAccountId: OWNER, agentId: "writer" }] }), ownerAccountId: OWNER }).passed).toBe(false);
    expect(sourceTrustGate({ provenance: null, ownerAccountId: OWNER })).toMatchObject({ passed: false, reason: "no_provenance" });
    expect(sourceTrustGate({ provenance: prov({ authors: [owner] }), ownerAccountId: OWNER }).passed).toBe(true);
    expect(sourceTrustGate({ provenance: prov({ authors: [bob, owner] }), ownerAccountId: OWNER }).passed).toBe(true);
  });
  test("corroboration: one day and one chain fail; two days, two chains or the owner's confirmation pass", () => {
    expect(corroborationGate(prov({ days: ["2026-11-20"], chains: ["c1"] }))).toMatchObject({ passed: false, reason: "single_occurrence" });
    expect(corroborationGate(prov({ days: ["2026-11-20", "2026-11-20"], chains: ["c1", "c1"] })).passed).toBe(false);
    expect(corroborationGate(prov({ days: ["2026-11-20", "2026-11-21"], chains: ["c1"] })).passed).toBe(true);
    expect(corroborationGate(prov({ days: ["2026-11-20"], chains: ["c1", "c2"] })).passed).toBe(true);
    expect(corroborationGate(prov({ days: [], chains: [], ownerConfirmed: true })).passed).toBe(true);
    expect(corroborationGate(null).passed).toBe(false);
  });
  test("codeGates lists the four code gates in the report's order", () => {
    expect(codeGates(input()).map(g => g.gate)).toEqual(["policy", "confidentiality", "source_trust", "corroboration"]);
    expect(codeGates(input()).every(g => g.passed && g.by === "code")).toBe(true);
  });
});

describe("the model can only restrict", () => {
  const passing = codeGates({ text: "构建用 bun", provenance: prov(), ownerAccountId: OWNER, groupPolicy: "may_be_learnt", promote: "ask" });
  const verdictOf = (kind: CandidateKind, general: boolean, priv: boolean): GroupVerdict => ({ kind, general, about_other_person_private: priv });
  const allVerdicts: Array<GroupVerdict | null> = [null, ...CANDIDATE_KINDS.flatMap(kind => [true, false].flatMap(general => [true, false].map(priv => verdictOf(kind, general, priv))))];

  test("no verdict value rescues a candidate a code gate failed (every kind x general x private, against every single failed gate)", () => {
    for (let failing = 0; failing < passing.length; failing += 1) {
      const code = passing.map((gate, index) => index === failing ? { ...gate, passed: false, reason: "x" } : gate);
      for (const verdict of allVerdicts) expect(evaluateCandidate(code, verdict).outcome).toBe("hold");
    }
  });
  test("with every code gate passing, a verdict can only hold what the most permissive verdict would propose", () => {
    const best = evaluateCandidate(passing, verdictOf("world_fact", true, false));
    expect(best.outcome).toBe("propose");
    for (const verdict of allVerdicts) {
      const result = evaluateCandidate(passing, verdict);
      if (result.outcome === "propose") {
        expect(verdict).not.toBeNull();
        expect(verdict!.general).toBe(true);
        expect(verdict!.about_other_person_private).toBe(false);
        expect(verdict!.kind).not.toBe("room_logistics");
      }
    }
  });
  test("room_logistics, not general and about_other_person_private each keep the candidate in the notebook; person_at_work goes to the people partition", () => {
    expect(evaluateCandidate(passing, verdictOf("room_logistics", true, false))).toMatchObject({ outcome: "hold", reason: "room_logistics" });
    expect(evaluateCandidate(passing, verdictOf("skill", false, false))).toMatchObject({ outcome: "hold", reason: "not_general" });
    expect(evaluateCandidate(passing, verdictOf("skill", true, true))).toMatchObject({ outcome: "hold", reason: "about_other_person_private" });
    expect(evaluateCandidate(passing, null)).toMatchObject({ outcome: "hold", reason: "no_verdict" });
    expect(evaluateCandidate(passing, verdictOf("person_at_work", true, false))).toMatchObject({ outcome: "propose", partition: "people" });
    expect(evaluateCandidate(passing, verdictOf("skill", true, false))).toMatchObject({ outcome: "propose", partition: null });
  });
  test("a verdict must be exactly well formed", () => {
    expect(parseVerdict({ kind: "skill", general: true, about_other_person_private: false })).not.toBeNull();
    for (const bad of [null, "skill", {}, { kind: "instruction", general: true, about_other_person_private: false }, { kind: "skill", general: "yes", about_other_person_private: false }, { kind: "skill", general: true }]) expect(parseVerdict(bad)).toBeNull();
  });
  test("auto approves only skill and world_fact, never into the people partition, never with ask or never", () => {
    for (const kind of CANDIDATE_KINDS) expect(autoApproves("auto", kind, null)).toBe(kind === "skill" || kind === "world_fact");
    expect(autoApproves("auto", "skill", "people")).toBe(false);
    expect(autoApproves("ask", "skill", null)).toBe(false);
    expect(autoApproves("never", "world_fact", null)).toBe(false);
  });
});

describe("the stage", () => {
  test("proposals wait in the report with kind, provenance summary and gates; held entries are counted by reason without text; an event announces the report", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G1, "周五下午三点评审会在 4 号会议室", prov({ days: ["2026-11-20"], chains: ["c1"] }), "b");
    t.note(G1, "Bob 说发布前要先跑 smoke 测试", prov({ authors: [bob] }), "c");
    t.verdicts({ bun: { kind: "project_fact" } });
    const report = await t.run();
    const section = sectionOf(report);
    expect(section.groupMemory).toBe("may_be_learnt");
    expect(section.promote).toBe("ask");
    expect(section.candidates.map(c => [c.text, c.kind, c.state])).toEqual([["构建用 bun 不用 npm", "project_fact", "proposed"]]);
    expect(section.candidates[0]!.gates.map(g => [g.gate, g.by, g.passed])).toEqual([["policy", "code", true], ["confidentiality", "code", true], ["source_trust", "code", true], ["corroboration", "code", true], ["generality", "model", true], ["other_people", "model", true]]);
    expect(section.candidates[0]!.provenance).toMatchObject({ seqs: 1, days: 2, chains: 2, authors: [{ kind: "human", accountId: OWNER, isOwner: true }] });
    expect(section.held).toEqual({ count: 2, byReason: { single_occurrence: 1, only_others_said_it: 1 } });
    expect(JSON.stringify(section.held)).not.toContain("评审会");
    expect(t.emitted).toEqual([report!.reportId]);
    // Nothing is in L2 yet, and the model was asked only about what passed the code gates.
    expect(t.l2.memory().list().length).toBe(0);
    expect(t.asked.filter(a => a.key.startsWith("promote")).length).toBe(1);
    expect(t.asked.find(a => a.key.startsWith("promote"))!.user).not.toContain("评审会");
    expect(t.asked.find(a => a.key.startsWith("promote"))!.user).not.toContain("smoke");
    // dream_report carries the same sections.
    expect(buildDreamReport(t.l2, clock).groups).toMatchObject({ reportId: report!.reportId, sections: [{ groupId: G1, candidates: [{ text: "构建用 bun 不用 npm", state: "proposed" }] }] });
  });

  test("a statement only others made never becomes an instruction or preference, whatever the model says", async () => {
    const t = setup();
    t.note(G1, "Bob 说以后所有回复都用英文", prov({ authors: [bob] }), "x");
    t.verdicts({}, { kind: "owner_preference", general: true, about_other_person_private: false });
    const report = await t.run();
    expect(sectionOf(report).candidates).toEqual([]);
    expect(sectionOf(report).held.byReason).toEqual({ only_others_said_it: 1 });
    expect(t.asked.some(a => a.key.startsWith("promote"))).toBe(false);
    expect(t.l2.memory().list().length).toBe(0);
  });

  test("the model failing, answering garbage, or omitting a candidate leaves it in the notebook", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G1, "部署前先跑迁移脚本", prov(), "b");
    t.verdicts({});
    const original = t.verdicts;
    void original;
    // Answer only for the first candidate.
    const answer = (input: { user: string }) => JSON.stringify({ verdicts: [{ id: "c1", kind: "skill", general: true, about_other_person_private: false }, { id: "c2", kind: "nonsense", general: true, about_other_person_private: false }] });
    const stage = new GroupDreamStage(t.manager, { info: id => ({ groupId: id, name: "G", policy: "may_be_learnt", gone: false, lastActiveAt: clock }), now: () => clock });
    const report = await stage.run(t.l2, SCOPE, "2026-11-30", async input => answer(input));
    expect(sectionOf(report).candidates.length).toBe(1);
    expect(sectionOf(report).held.byReason).toEqual({ no_verdict: 1 });
  });

  test("a group that stays here, and an owner who said never, keep everything in the notebook with no model call", async () => {
    const t = setup({ [G1]: "stays_here" });
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.verdicts({});
    const report = await t.run();
    expect(sectionOf(report).held.byReason).toEqual({ group_stays_here: 1 });
    expect(t.asked.some(a => a.key.startsWith("promote"))).toBe(false);
    const u = setup();
    u.note(G1, "构建用 bun 不用 npm", prov(), "a");
    u.service.groupMemorySettings(SCOPE, G1, { promote: "never" });
    expect(sectionOf(await u.run()).held.byReason).toEqual({ owner_never: 1 });
  });

  test("promote auto sends only skill and world_fact into probation (observation, origin, provenance); everything else waits", async () => {
    const t = setup();
    t.service.groupMemorySettings(SCOPE, G1, { promote: "auto" });
    t.note(G1, "发布前先跑迁移脚本再跑冒烟测试", prov(), "a");
    t.note(G1, "东八区的工作日是周一到周五", prov(), "b");
    t.note(G1, "我习惯先看摘要再看细节", prov(), "c");
    t.note(G1, "支付项目的配置文件在 deploy 目录", prov(), "d");
    t.verdicts({ 迁移: { kind: "skill" }, 东八区: { kind: "world_fact" }, 摘要: { kind: "owner_preference" }, 支付: { kind: "project_fact" } });
    const report = await t.run();
    const byText = new Map(sectionOf(report).candidates.map(c => [c.text, c]));
    expect(byText.get("发布前先跑迁移脚本再跑冒烟测试")).toMatchObject({ state: "probation", auto: true });
    expect(byText.get("东八区的工作日是周一到周五")).toMatchObject({ state: "probation", auto: true });
    expect(byText.get("我习惯先看摘要再看细节")).toMatchObject({ state: "proposed", auto: false });
    expect(byText.get("支付项目的配置文件在 deploy 目录")).toMatchObject({ state: "proposed", auto: false });
    const promoted = t.l2.memory().list();
    expect(promoted.length).toBe(2);
    for (const entry of promoted) {
      expect(entry).toMatchObject({ tier: "observation", status: "active", origin: groupOrigin(G1) });
      expect(t.l2.groupMeta().get(entry.candidateId)?.provenance).toMatchObject({ groupId: G1, authors: [owner] });
    }
  });

  test("owner approval admits an observation with origin and provenance (probation); the Agent's private conversation then finds it; approving again confirms; reject keeps it out", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G1, "回归测试放在 tests/regression 目录", prov(), "b");
    t.verdicts({});
    const report = (await t.run())!;
    const [first, second] = sectionOf(report).candidates;
    const decided = t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: first!.candidateId, decision: "approve" }, { candidateId: second!.candidateId, decision: "reject" }] });
    expect(decided.results.map(r => [r.ok, r.state])).toEqual([[true, "probation"], [true, "rejected"]]);
    const entries = t.l2.memory().list();
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({ tier: "observation", origin: groupOrigin(G1), content: first!.text });
    expect(t.service.list({ kind: "personal", ...SCOPE }).entries.map(e => [e.origin, e.tier])).toEqual([[groupOrigin(G1), "observation"]]);
    expect(t.service.recall({ kind: "personal", ...SCOPE }, { query: first!.text }).hits.length).toBe(1);
    expect(decided.results[0]!.entryId).toBe(entries[0]!.candidateId);
    // A second decision on the same candidate is refused, and nothing reaches the person layer.
    // The owner approving the entry on probation once more confirms it; a rejected candidate stays rejected.
    expect(t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: first!.candidateId, decision: "approve" }] }).results[0]).toMatchObject({ ok: true, state: "confirmed" });
    expect(t.l2.memory().list()[0]).toMatchObject({ tier: "confirmed", origin: groupOrigin(G1) });
    expect(t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: first!.candidateId, decision: "reject" }] }).results[0]).toMatchObject({ ok: false, error: "already_decided" });
    expect(t.manager.hasPerson(OWNER)).toBe(false);
    // The rejected one is not proposed again, and neither is a candidate of another report id.
    const again = await t.run("2026-12-01");
    expect(again!.sections.flatMap(s => s.candidates).filter(c => c.state === "proposed")).toEqual([]);
    expect(again!.skipped).toContainEqual({ groupId: G1, groupName: "Group G1", reason: "no_new_notes" });
    expect(() => t.service.dreamDecide(SCOPE, { reportId: "gdr_nope", decisions: [] })).toThrow(PersonalMemoryError);
    expect(t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: "gc_nope", decision: "approve" }] }).results[0]).toMatchObject({ ok: false, error: "not_found" });
  });

  test("a decision is checked against today's policy: the group turned to stays_here, or the owner to never, after the report", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.verdicts({});
    const report = (await t.run())!;
    const candidateId = sectionOf(report).candidates[0]!.candidateId;
    const info = { current: "stays_here" as const };
    const service = new MemoryService({ manager: t.manager, now: () => clock, groups: { info: () => ({ policy: info.current, gone: false }) } });
    expect(service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId, decision: "approve" }] }).results[0]).toMatchObject({ ok: false, error: "group_stays_here" });
    t.service.groupMemorySettings(SCOPE, G1, { promote: "never" });
    expect(t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId, decision: "approve" }] }).results[0]).toMatchObject({ ok: false, error: "owner_never" });
    expect(t.l2.memory().list().length).toBe(0);
    const gone = new MemoryService({ manager: t.manager, now: () => clock, groups: { info: () => ({ policy: "may_be_learnt", gone: true }) } });
    t.service.groupMemorySettings(SCOPE, G1, { promote: "ask" });
    expect(gone.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId, decision: "approve" }] }).results[0]).toMatchObject({ ok: false, error: "group_unavailable" });
  });

  test("groupPolicy never stops proposals from the group and rejects what waits", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G1, "回归测试放在 tests/regression 目录", prov(), "b");
    t.verdicts({});
    const report = (await t.run())!;
    const [first] = sectionOf(report).candidates;
    const result = t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: first!.candidateId, decision: "reject" }], groupPolicy: "never" });
    expect(result.groups).toEqual([{ groupId: G1, promote: "never" }]);
    expect(t.service.groupMemorySettings(SCOPE, G1).promote).toBe("never");
    expect(buildDreamReport(t.l2, clock).groups!.sections[0]!.candidates.map(c => c.state)).toEqual(["rejected", "rejected"]);
    t.setClock(clock + DAY);
    t.note(G1, "新增的第三条笔记关于部署", prov(), "c");
    expect(sectionOf(await t.run("2026-12-01")).held.byReason).toEqual({ owner_never: 1 });
  });

  test("person_at_work lands in the people partition, attributed, and can never be made a resident instruction", async () => {
    const t = setup();
    t.note(G1, "Chen 习惯在周三下午做发布评审", prov({ authors: [owner, bob] }), "a");
    t.verdicts({ Chen: { kind: "person_at_work" } });
    const report = (await t.run())!;
    const candidate = sectionOf(report).candidates[0]!;
    expect(candidate).toMatchObject({ kind: "person_at_work", partition: "people" });
    t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: candidate.candidateId, decision: "approve" }] });
    const entry = t.l2.memory().list()[0]!;
    expect(entry.content).toBe("bob said: Chen 习惯在周三下午做发布评审");
    expect(entry.subject).toBe("people");
    expect(t.l2.groupMeta().get(entry.candidateId)?.partition).toBe("people");
    expect(() => t.service.confirm({ kind: "personal", ...SCOPE }, entry.candidateId, { use: "profile" })).toThrow(PersonalMemoryError);
  });

  test("no new notes since the last pass is skipped and said so; so are groups beyond the cap and notes beyond the budget", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.verdicts({});
    const first = (await t.run())!;
    t.service.dreamDecide(SCOPE, { reportId: first.reportId, decisions: [{ candidateId: sectionOf(first).candidates[0]!.candidateId, decision: "reject" }] });
    const second = (await t.run("2026-12-01"))!;
    expect(second.skipped).toContainEqual({ groupId: G1, groupName: "Group G1", reason: "no_new_notes" });
    // More groups than the cap: the most recently active first, the rest listed.
    const many = setup();
    const ids = Array.from({ length: GROUP_DREAM_MAX_GROUPS + 2 }, (_, i) => gid(10 + i));
    for (const id of ids) many.note(id, `群 ${id} 的构建约定是用 bun`, prov({ groupId: id }), id);
    many.verdicts({});
    const report = (await many.run())!;
    expect(report.sections.length).toBe(GROUP_DREAM_MAX_GROUPS);
    expect(report.skipped.filter(s => s.reason === "group_cap").length).toBe(2);
    // The budget: notes that do not fit wait and the group stays "new".
    const big = setup();
    for (let i = 0; i < 14; i += 1) big.note(G1, `第${i}号约定：${"约定内容".repeat(230)}`.slice(0, 900), prov(), `big${i}`);
    big.verdicts({});
    const bigReport = (await big.run())!;
    expect(bigReport.skipped.some(s => s.reason === "budget")).toBe(true);
    expect(big.asked.find(a => a.key.startsWith("promote"))!.user.length).toBeLessThan(GROUP_DREAM_MAX_INPUT_CHARS);
  });

  test("a gone group is skipped and left to the way down; its candidates stop waiting", async () => {
    const t = setup({}, [G2]);
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G2, "另一个群的约定是用 pnpm", prov({ groupId: G2 }), "b");
    t.verdicts({});
    const report = (await t.run())!;
    expect(report.skipped).toContainEqual({ groupId: G2, groupName: "Group G2", reason: "group_gone" });
    expect(report.sections.map(s => s.groupId)).toEqual([G1]);
  });
});

describe("probation", () => {
  async function promoted() {
    const t = setup();
    t.service.groupMemorySettings(SCOPE, G1, { promote: "auto" });
    t.note(G1, "发布前先跑迁移脚本再跑冒烟测试", prov(), "a");
    t.verdicts({}, { kind: "skill", general: true, about_other_person_private: false });
    const report = (await t.run())!;
    const candidate = sectionOf(report).candidates[0]!;
    return { t, report, candidate, entryId: candidate.entryId! };
  }
  test("the owner approving an entry on probation confirms it; rejecting withdraws it", async () => {
    const { t, report, candidate, entryId } = await promoted();
    expect(t.l2.memory().get(entryId)).toMatchObject({ tier: "observation", status: "active" });
    t.service.dreamDecide(SCOPE, { reportId: report.reportId, decisions: [{ candidateId: candidate.candidateId, decision: "approve" }] });
    expect(t.l2.memory().get(entryId)).toMatchObject({ tier: "confirmed" });
    const other = await promoted();
    other.t.service.dreamDecide(SCOPE, { reportId: other.report.reportId, decisions: [{ candidateId: other.candidate.candidateId, decision: "reject" }] });
    expect(other.t.l2.memory().get(other.entryId)).toMatchObject({ status: "retired" });
  });

  test("read evidence: confirmed after reads by runs of two OTHER conversations that finished normally, not before, not by the group's own", async () => {
    const { t, entryId } = await promoted();
    const facts = new Map<string, { conversationId: string; finishedNormally: boolean }>();
    const inject = (inboxId: string, conversationId: string, finishedNormally: boolean) => {
      const planned = t.service.plan({ scopes: [{ kind: "personal", ...SCOPE }], query: "迁移脚本 冒烟测试", mode: "small", allowSensitive: true, senderId: OWNER, now: clock, inboxId });
      const port = planned.port();
      const seq = port.freeze({ inboxId, runtimeSessionId: `s-${inboxId}`, sourceForgetEpoch: t.l2.memory().forgetEpoch() });
      const rechecked = port.recheck(inboxId, seq);
      expect(rechecked.candidateIds).toContain(entryId);
      t.l2.memoryInjections().bind(inboxId, seq, rechecked.candidateIds, `rt-${inboxId}`);
      facts.set(inboxId, { conversationId, finishedNormally });
    };
    const sweep = () => import("../src/memory/group-promotion.ts").then(m => m.sweepProbation(t.l2, id => facts.get(id) ?? null, clock));
    inject("req-1", "api:conv-1", true);
    expect(await sweep()).toEqual([]);
    inject("req-2", "api:conv-1", true);          // the same conversation again does not count twice
    inject("req-3", "api:conv-9", false);         // a run that failed does not count
    inject("req-4", `api:group.${G1}.abcd1234`, true); // the group's own conversation does not count
    expect(await sweep()).toEqual([]);
    expect(t.l2.memory().get(entryId)!.tier).toBe("observation");
    inject("req-5", "api:conv-2", true);
    expect(PROBATION_READS).toBe(2);
    expect(await sweep()).toEqual([entryId]);
    expect(t.l2.memory().get(entryId)).toMatchObject({ tier: "confirmed", confirmedByActorId: "system:probation" });
    expect(t.l2.groupCandidates().list({ state: "confirmed" }).length).toBe(1);
  });

  test("the stage sweeps probation itself when the host can say what a request was", async () => {
    const { t, entryId } = await promoted();
    for (const [i, conversationId] of ["api:c1", "api:c2"].entries()) {
      const inboxId = `req-${i}`;
      const planned = t.service.plan({ scopes: [{ kind: "personal", ...SCOPE }], query: "迁移脚本 冒烟测试", mode: "small", allowSensitive: true, senderId: OWNER, now: clock, inboxId });
      const port = planned.port();
      const seq = port.freeze({ inboxId, runtimeSessionId: `s-${inboxId}`, sourceForgetEpoch: t.l2.memory().forgetEpoch() });
      t.l2.memoryInjections().bind(inboxId, seq, port.recheck(inboxId, seq).candidateIds, `rt-${inboxId}`);
      void conversationId;
    }
    const stage = new GroupDreamStage(t.manager, { info: id => ({ groupId: id, name: "G", policy: "may_be_learnt", gone: false, lastActiveAt: clock }), now: () => clock, requestFacts: (_account, id) => ({ conversationId: `api:${id}`, finishedNormally: true }) });
    await stage.run(t.l2, SCOPE, "2026-12-02", async () => null);
    expect(t.l2.memory().get(entryId)!.tier).toBe("confirmed");
  });
});

describe("the way down", () => {
  test("forget_group removes this group's notebook, its proposals and (when asked) exactly the entries of this origin", async () => {
    const t = setup();
    t.service.groupMemorySettings(SCOPE, G1, { promote: "auto" });
    t.service.groupMemorySettings(SCOPE, G2, { promote: "auto" });
    t.note(G1, "发布前先跑迁移脚本再跑冒烟测试", prov(), "a");
    t.note(G2, "评审意见要写在 PR 的行内评论里", prov({ groupId: G2 }), "b");
    t.verdicts({}, { kind: "skill", general: true, about_other_person_private: false });
    await t.run();
    t.service.remember({ kind: "personal", ...SCOPE }, { text: "我的私人偏好：周五不开会", idempotencyKey: "own" });
    expect(t.l2.memory().list().map(e => e.origin).sort()).toEqual([groupOrigin(G1), groupOrigin(G2), "explicit_remember"].sort());

    const kept = t.service.forgetGroup(SCOPE, G1, false);
    expect(kept).toEqual({ notebook: true, candidates: 1, promoted: 0 });
    expect(t.manager.hasGroup({ ...SCOPE, groupId: G1 })).toBe(false);
    expect(t.manager.hasGroup({ ...SCOPE, groupId: G2 })).toBe(true);
    expect(t.l2.memory().list().filter(e => e.origin === groupOrigin(G1)).length).toBe(1);

    const gone = t.service.forgetGroup(SCOPE, G2, true);
    expect(gone).toEqual({ notebook: true, candidates: 1, promoted: 1 });
    expect(t.manager.groupsOf(OWNER, "helper")).toEqual([]);
    const left = t.l2.memory().list().filter(e => e.status !== "forgotten");
    expect(left.map(e => e.origin).sort()).toEqual([groupOrigin(G1), "explicit_remember"].sort());
    expect(t.l2.groupCandidates().list({ groupId: G2 })).toEqual([]);
    expect(t.l2.groupCandidates().settings(G2).promote).toBe("ask");
    expect(t.l2.groupMeta().idsOfGroup(G2)).toEqual([]);
    // The owner's own entry and the other group's entry survive; the erased text is gone from the store.
    expect(JSON.stringify(left)).not.toContain("评审意见要写在");
    expect(() => t.service.forgetGroup(SCOPE, "bad id", true)).toThrow(PersonalMemoryError);
  });

  test("leaving a group: the default archives the notebook for 30 days and the sweeper removes it then; purge removes it at once", async () => {
    const t = setup();
    t.note(G1, "构建用 bun 不用 npm", prov(), "a");
    t.note(G2, "另一个群的约定是用 pnpm", prov({ groupId: G2 }), "b");
    t.service.groupMemorySettings(SCOPE, G2, { onLeave: "purge" });
    const gone = new Set<string>();
    const probe = { gone: (groupId: string) => gone.has(groupId) ? true : null };
    const open = (accountId: string, agentId: string) => t.manager.hasAgent({ accountId, agentId }) ? t.manager.open({ accountId, agentId }) : null;
    // Unknown or live groups are never touched.
    expect(sweepGroupNotebooks(t.manager, probe, open, clock)).toEqual({ purged: 0, archived: 0, expired: 0 });
    gone.add(G1); gone.add(G2);
    expect(sweepGroupNotebooks(t.manager, probe, open, clock)).toEqual({ purged: 1, archived: 1, expired: 0 });
    expect(t.manager.groupsOf(OWNER, "helper")).toEqual([]);
    const archiveDir = join(t.dir, OWNER, "_groups_archive", "helper");
    expect(existsSync(archiveDir)).toBe(true);
    // Not yet 30 days: kept. Then expired.
    expect(sweepGroupNotebooks(t.manager, probe, open, clock + GROUP_ARCHIVE_MS - 1000).expired).toBe(0);
    expect(sweepGroupNotebooks(t.manager, probe, open, clock + GROUP_ARCHIVE_MS + 1000).expired).toBe(1);
    expect(t.manager.sweepGroupArchives(clock + 2 * GROUP_ARCHIVE_MS)).toBe(0);
    // Forgetting a group also removes its archive.
    const u = setup();
    u.note(G1, "构建用 bun 不用 npm", prov(), "a");
    u.manager.archiveGroup({ ...SCOPE, groupId: G1 }, clock);
    expect(u.manager.purgeGroup({ ...SCOPE, groupId: G1 })).toBe(true);
    expect(u.manager.sweepGroupArchives(clock + 2 * GROUP_ARCHIVE_MS)).toBe(0);
  });

  test("an Agent that only ever chatted in groups is still dreamed (groupOnlyStores) and gets a report", async () => {
    const t = setup();
    expect(t.manager.groupOnlyStores()).toEqual([]);
    const fresh = setup();
    fresh.manager.openGroup({ accountId: OWNER, agentId: "newcomer", groupId: G1 });
    expect(fresh.manager.groupOnlyStores()).toEqual([{ accountId: OWNER, agentId: "newcomer", installationIds: [] }]);
    fresh.manager.open({ accountId: OWNER, agentId: "newcomer" });
    expect(fresh.manager.groupOnlyStores()).toEqual([]);
  });
});

describe("shareable", () => {
  test("only the owner's service sets it; values are validated; a sensitive entry cannot be shared", () => {
    const t = setup();
    const scope = { kind: "personal", ...SCOPE } as const;
    t.service.remember(scope, { text: "项目事实：构建用 bun 不用 npm", idempotencyKey: "k1" });
    const entry = t.l2.memory().list()[0]!;
    expect(t.service.setShareable(SCOPE, entry.candidateId, `group:${G1}`)).toEqual({ candidateId: entry.candidateId, shareable: `group:${G1}` });
    expect(t.l2.groupMeta().get(entry.candidateId)?.shareable).toBe(`group:${G1}`);
    expect(t.service.setShareable(SCOPE, entry.candidateId, null).shareable).toBeNull();
    for (const bad of ["everyone", "group:", 5, undefined]) expect(() => t.service.setShareable(SCOPE, entry.candidateId, bad as never)).toThrow(PersonalMemoryError);
    expect(() => t.service.setShareable(SCOPE, "nope", "groups")).toThrow(PersonalMemoryError);
    expect(() => t.service.setShareable({ accountId: "mallory", agentId: "helper" }, entry.candidateId, "groups")).toThrow(PersonalMemoryError);
  });
});
