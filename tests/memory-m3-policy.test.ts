import { describe, expect, test } from "bun:test";

import { authorizeLifecycle, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import {
  authorizeConfirm,
  classifyAutoSediment,
  classifyRemember,
  decideActivation,
  storedSourceClass,
  unsupportedByBotOnlySources,
  validateDreamEntry,
  type ConfirmTarget,
  type DreamHandle,
  type MemoryRole,
  type RememberClass,
  type SourceClass,
} from "../src/knowledge/memory-policy.ts";

/**
 * Plan 2.10.2 M3 "激活与用途矩阵": every cell has at least one case, and every
 * refused cell at least one counter-example. Inputs are source class, scope
 * and role; kind is not an input of decideActivation/authorizeConfirm.
 */

describe("decideActivation (activation matrix rows)", () => {
  const cases: Array<[string, SourceClass, MemoryRole | null, ReturnType<typeof decideActivation>]> = [
    ["observer/qa/feedback/distill (group)", "passive", null, { outcome: "pending", confirmers: "any_human", defaultUse: "retrieval" }],
    ["passive proposed by a steward is still pending", "passive", "steward", { outcome: "pending", confirmers: "any_human", defaultUse: "retrieval" }],
    ["explicit_remember by a steward", "explicit_remember", "steward", { outcome: "active", tier: "confirmed", use: "profile" }],
    ["explicit_remember by the operator", "explicit_remember", "operator", { outcome: "active", tier: "confirmed", use: "profile" }],
    ["explicit_remember by an ordinary member", "explicit_remember", "member", { outcome: "pending", confirmers: "steward", defaultUse: "profile" }],
    ["dream fact from several members", "dream_fact", null, { outcome: "active", tier: "observation", use: "retrieval" }],
    ["dream convention claim", "dream_convention", null, { outcome: "pending", confirmers: "steward", defaultUse: "profile" }],
    ["dream fact from a single member (ordinary kind)", "dream_single_member", null, { outcome: "active", tier: "observation", use: "retrieval" }],
    ["agent_tool on behalf of a steward", "agent_tool", "steward", { outcome: "active", tier: "confirmed", use: "profile" }],
    ["agent_tool on behalf of a member", "agent_tool", "member", { outcome: "pending", confirmers: "steward", defaultUse: "profile" }],
    ["operator write", "operator", "operator", { outcome: "active", tier: "confirmed", use: "retrieval" }],
  ];
  for (const [name, source, proposerRole, expected] of cases) {
    test(name, () => {
      expect(decideActivation({ source, scope: "group", proposerRole, body: "周一会议已决定下周改到周三", kind: "solution" })).toEqual(expected);
    });
  }
  test("operator chooses the use of its own write", () => {
    expect(decideActivation({ source: "operator", scope: "group", proposerRole: "operator", operatorUse: "profile" }))
      .toEqual({ outcome: "active", tier: "confirmed", use: "profile" });
  });
  test("member scope is refused for every source (counter-example per row)", () => {
    for (const source of ["passive", "explicit_remember", "agent_tool", "dream_fact", "dream_convention", "dream_single_member", "operator"] as const) {
      expect(decideActivation({ source, scope: "member", proposerRole: "operator" })).toEqual({ outcome: "reject", reason: "scope_rejected" });
    }
  });
  test("no automatic source yields profile", () => {
    for (const source of ["passive", "dream_fact", "dream_convention", "dream_single_member"] as const) {
      const decision = decideActivation({ source, scope: "group", proposerRole: null, body: "周一会议已决定下周改到周三", kind: "solution" });
      expect(decision.outcome === "active" && decision.use === "profile").toBe(false);
    }
  });
});

describe("authorizeConfirm (who may confirm, resulting use)", () => {
  const roles: MemoryRole[] = ["member", "steward", "operator"];
  // [target, role, requested use, expected]
  const table: Array<[ConfirmTarget, MemoryRole, "profile" | "retrieval" | undefined, ReturnType<typeof authorizeConfirm>]> = [
    ["passive", "member", undefined, { allowed: true, use: "retrieval" }],
    ["passive", "member", "retrieval", { allowed: true, use: "retrieval" }],
    ["passive", "member", "profile", { allowed: false, reason: "profile_requires_steward" }],
    ["passive", "steward", undefined, { allowed: true, use: "retrieval" }],
    ["passive", "steward", "profile", { allowed: true, use: "profile" }],
    ["passive", "operator", "profile", { allowed: true, use: "profile" }],
    ["explicit_remember", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["explicit_remember", "steward", undefined, { allowed: true, use: "profile" }],
    ["explicit_remember", "steward", "retrieval", { allowed: true, use: "retrieval" }],
    ["explicit_remember", "operator", undefined, { allowed: true, use: "profile" }],
    ["agent_tool", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["agent_tool", "steward", undefined, { allowed: true, use: "profile" }],
    ["dream_convention", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["dream_convention", "steward", undefined, { allowed: true, use: "profile" }],
    ["dream_single_member", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["dream_single_member", "steward", undefined, { allowed: true, use: "retrieval" }],
    ["dream_single_member", "steward", "profile", { allowed: false, reason: "retrieval_only" }],
    ["dream_single_member", "operator", "profile", { allowed: false, reason: "retrieval_only" }],
    ["dream_fact", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["dream_fact", "steward", undefined, { allowed: true, use: "retrieval" }],
    ["dream_fact", "steward", "profile", { allowed: true, use: "profile" }],
    ["legacy_auto", "member", undefined, { allowed: false, reason: "requires_steward" }],
    ["legacy_auto", "steward", undefined, { allowed: true, use: "retrieval" }],
    ["legacy_auto", "operator", "profile", { allowed: true, use: "profile" }],
  ];
  for (const [target, role, use, expected] of table) {
    test(`${target} × ${role} × ${use ?? "default"}`, () => {
      expect(authorizeConfirm({ source: target, scope: "group" }, { role }, use)).toEqual(expected);
    });
  }
  test("member-scope rows are never confirmable", () => {
    for (const role of roles) {
      expect(authorizeConfirm({ source: "passive", scope: "member" }, { role })).toEqual({ allowed: false, reason: "member_scope" });
    }
  });
  test("kind never changes authority: a decision disguised as solution is classified by origin only", () => {
    for (const kind of ["decision", "solution", "convention", "suggestion"]) {
      const source = storedSourceClass({ origin: "observer", kind, tier: null, status: "pending" });
      expect(source).toBe("passive");
      expect(authorizeConfirm({ source, scope: "group" }, { role: "member" }, undefined)).toEqual({ allowed: true, use: "retrieval" });
    }
  });
  test("stored rows map onto matrix rows", () => {
    expect(storedSourceClass({ origin: "dream", kind: "solution", tier: "legacy_auto", status: "active" })).toBe("legacy_auto");
    expect(storedSourceClass({ origin: "dream", kind: "solution", tier: "observation", status: "active" })).toBe("dream_fact");
    expect(storedSourceClass({ origin: "dream", kind: "convention", tier: null, status: "pending" })).toBe("dream_convention");
    expect(storedSourceClass({ origin: "dream", kind: "decision", tier: null, status: "pending" })).toBe("dream_single_member");
    expect(storedSourceClass({ origin: "explicit_remember", kind: "convention", tier: null, status: "pending" })).toBe("explicit_remember");
    expect(storedSourceClass({ origin: "some_future_origin", kind: "solution", tier: null, status: "pending" })).toBe("passive");
  });
});

describe("classifyRemember (记住：)", () => {
  const cases: Array<[string, RememberClass["kind"]]> = [
    ["我要英文回复", "member_setting"],
    ["请用中文回答", "member_setting"],
    ["我在看病", "personal"],
    ["我的工位在三楼", "personal"],
    ["他最近在看病", "personal"],
    ["张三在看病", "personal"],
    ["alice 生日是 5 月", "personal"],
    ["@bob 喜欢咖啡", "personal"],
    ["张三偏好用英文", "uncertain"],
    ["王五的手机号是 123", "uncertain"],
    ["发布窗口是周四", "group"],
    ["我们周四发布", "group"],
    ["项目组偏好周四发布", "group"],
    ["团队习惯先跑测试", "group"],
    ["部署前要先跑测试", "group"],
  ];
  for (const [text, kind] of cases) {
    test(`${text} → ${kind}`, () => {
      expect(classifyRemember(text, "group").kind).toBe(kind);
    });
  }
  test("a direct installation keeps personal content for the conversation itself", () => {
    expect(classifyRemember("我喜欢简洁的回答", "direct")).toEqual({ kind: "group" });
    expect(classifyRemember("我要英文回复", "direct").kind).toBe("member_setting");
  });
});

describe("source shape and Dream validation", () => {
  const h = (handle: string, over: Partial<DreamHandle> = {}): DreamHandle => ({
    handle, message_id: `msg-${handle}`, actor_id: "alice", actor_kind: "human", direction: "inbound",
    message_type: "text", expires_at: 10_000, ...over,
  });
  const ctx = { now: 1_000, installationKind: "group" as const };
  const handles = [
    h("m1"),
    h("m2", { actor_id: "bob" }),
    h("m3", { actor_id: "agent", actor_kind: "bot", direction: "assistant" }),
    h("m4", { actor_id: "agent", actor_kind: "bot", direction: "assistant", message_type: "announcement" }),
    h("m5", { actor_id: "legacy", actor_kind: "unknown" }),
    h("m6", { expires_at: 500 }),
    h("m7", { actor_id: "bot-2", actor_kind: "bot" }),
  ];
  const entry = (extra: Record<string, unknown>) => ({ title: "t", content: "c", ...extra });

  test("announcements and assistant replies alone never support decision/convention/preference", () => {
    const bot = [{ direction: "assistant", message_type: "text" }, { direction: "assistant", message_type: "announcement" }];
    for (const kind of ["decision", "convention", "preference"]) expect(unsupportedByBotOnlySources(kind, bot)).toBe(true);
    expect(unsupportedByBotOnlySources("solution", bot)).toBe(false);
    expect(unsupportedByBotOnlySources("decision", [...bot, { direction: "inbound", message_type: "text" }])).toBe(false);
    expect(unsupportedByBotOnlySources("decision", [])).toBe(false);
  });
  test("missing, empty and forged handles are dropped", () => {
    expect(validateDreamEntry(entry({}), handles, ctx)).toEqual({ accepted: false, reason: "missing_handles" });
    expect(validateDreamEntry(entry({ source_handles: [] }), handles, ctx)).toEqual({ accepted: false, reason: "missing_handles" });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m99"] }), handles, ctx)).toEqual({ accepted: false, reason: "unknown_handle" });
    expect(validateDreamEntry(entry({ source_handles: ["张三"] }), handles, ctx)).toEqual({ accepted: false, reason: "unknown_handle" });
  });
  test("an expired source drops the entry", () => {
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m6"] }), handles, ctx)).toEqual({ accepted: false, reason: "expired_source" });
  });
  test("group installations drop member scope and preference; unknown kinds are dropped", () => {
    expect(validateDreamEntry(entry({ scope: "member", source_handles: ["m1", "m2"] }), handles, ctx)).toEqual({ accepted: false, reason: "member_scope" });
    expect(validateDreamEntry(entry({ kind: "preference", source_handles: ["m1", "m2"] }), handles, ctx)).toEqual({ accepted: false, reason: "preference" });
    expect(validateDreamEntry(entry({ kind: "gossip", source_handles: ["m1", "m2"] }), handles, ctx)).toEqual({ accepted: false, reason: "invalid_kind" });
  });
  test("only sent events or assistant replies: decision/convention dropped, a fact stays an observation", () => {
    expect(validateDreamEntry(entry({ kind: "decision", source_handles: ["m4"] }), handles, ctx)).toEqual({ accepted: false, reason: "unsupported_source" });
    expect(validateDreamEntry(entry({ kind: "convention", source_handles: ["m3", "m4"] }), handles, ctx)).toEqual({ accepted: false, reason: "unsupported_source" });
    expect(validateDreamEntry(entry({ kind: "solution", source_handles: ["m3"] }), handles, ctx))
      .toMatchObject({ accepted: true, source: "dream_fact", sourceMessageIds: ["msg-m3"] });
  });
  test("single-member facts and unknown actor kinds wait for a steward; bots never count as a second member", () => {
    expect(validateDreamEntry(entry({ source_handles: ["m1"] }), handles, ctx)).toMatchObject({ accepted: true, source: "dream_single_member" });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m3"] }), handles, ctx)).toMatchObject({ source: "dream_single_member" });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m7"] }), handles, ctx)).toMatchObject({ source: "dream_single_member" });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m2", "m5"] }), handles, ctx)).toMatchObject({ source: "dream_single_member" });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m2"] }), handles, ctx))
      .toMatchObject({ accepted: true, kind: "solution", source: "dream_fact", sourceMessageIds: ["msg-m1", "msg-m2"] });
  });
  test("M7: validation flags sources that are not human inbound messages", () => {
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m2"] }), handles, ctx)).toMatchObject({ mixedSources: false });
    for (const mixed of [["m1", "m3"], ["m1", "m4"], ["m1", "m7"], ["m1", "m2", "m5"], ["m3"]]) {
      expect(validateDreamEntry(entry({ source_handles: mixed }), handles, ctx)).toMatchObject({ accepted: true, mixedSources: true });
    }
  });
  test("a convention claim waits for a steward even with several members", () => {
    expect(validateDreamEntry(entry({ kind: "convention", source_handles: ["m1", "m2"] }), handles, ctx))
      .toMatchObject({ accepted: true, kind: "convention", source: "dream_convention" });
  });
  test("direct installations keep preferences (group scope, the conversation's own)", () => {
    expect(validateDreamEntry(entry({ kind: "preference", source_handles: ["m1"] }), handles, { ...ctx, installationKind: "direct" }))
      .toMatchObject({ accepted: true, kind: "preference", source: "dream_single_member" });
  });
});

describe("S3b-1 automatic observations and provenance", () => {
  const passive = (provenance: "human_sources" | "none" | undefined, kind: string, body = "周一会议已决定下周改到周三") =>
    decideActivation({ source: "passive", scope: "group", proposerRole: null, kind, body, ...(provenance === undefined ? {} : { provenance }) });
  test("passive proposals with human sources activate as observations unless they state a rule or preference", () => {
    const observation = { outcome: "active", tier: "observation", use: "retrieval" } as const;
    for (const kind of ["solution", "decision", "suggestion", "issue"]) expect(passive("human_sources", kind)).toEqual(observation);
    for (const kind of ["convention", "preference"]) expect(passive("human_sources", kind)).toMatchObject({ outcome: "pending" });
    expect(passive("none", "solution")).toMatchObject({ outcome: "pending", confirmers: "any_human" });
    expect(passive(undefined, "solution")).toMatchObject({ outcome: "pending" });
  });
  test("provenance never changes the tool or steward cells", () => {
    expect(decideActivation({ source: "agent_tool", scope: "group", proposerRole: "member", provenance: "human_sources", kind: "solution" }))
      .toEqual({ outcome: "pending", confirmers: "steward", defaultUse: "profile" });
    expect(decideActivation({ source: "explicit_remember", scope: "group", proposerRole: "member", provenance: "human_sources" }))
      .toEqual({ outcome: "pending", confirmers: "steward", defaultUse: "profile" });
  });
  test("an automatic single-member Dream observation stays possibly personal: never promoted into the profile", () => {
    const single = { origin: "dream", kind: "solution", tier: "observation", status: "active", claimed_by: "alice", verified: null };
    expect(storedSourceClass(single)).toBe("dream_single_member");
    expect(storedSourceClass({ ...single, verified: "multi_source" })).toBe("dream_fact");
    expect(storedSourceClass({ ...single, claimed_by: null })).toBe("dream_fact");
  });
  const h = (handle: string, over: Partial<DreamHandle> = {}): DreamHandle => ({
    handle, message_id: `msg-${handle}`, actor_id: "alice", actor_kind: "human", direction: "inbound",
    message_type: "text", expires_at: 10_000, ...over,
  });
  const ctx = { now: 1_000, installationKind: "group" as const };
  const handles = [h("m1"), h("m2", { actor_id: "bob" }), h("m3", { actor_id: "agent", actor_kind: "bot", direction: "assistant" }),
    h("m4", { actor_id: "agent", actor_kind: "bot", direction: "assistant", message_type: "announcement" })];
  const entry = (extra: Record<string, unknown>) => ({ title: "t", content: "c", ...extra });
  test("Dream validation reports the claimant and multi-source verification", () => {
    expect(validateDreamEntry(entry({ source_handles: ["m1"] }), handles, ctx))
      .toMatchObject({ accepted: true, source: "dream_single_member", claimedBy: "alice", verified: null });
    expect(validateDreamEntry(entry({ source_handles: ["m1", "m2"] }), handles, ctx))
      .toMatchObject({ source: "dream_fact", claimedBy: "alice", verified: "multi_source" });
    expect(validateDreamEntry(entry({ kind: "convention", source_handles: ["m1"] }), handles, ctx))
      .toMatchObject({ source: "dream_convention", claimedBy: "alice", verified: null });
    expect(validateDreamEntry(entry({ kind: "preference", source_handles: ["m1"] }), handles, ctx)).toEqual({ accepted: false, reason: "preference" });
    expect(validateDreamEntry(entry({ kind: "decision", source_handles: ["m3", "m4"] }), handles, ctx)).toEqual({ accepted: false, reason: "unsupported_source" });
  });
});

describe("authorizeLifecycle with stewards (M3)", () => {
  const target = { scope: "group" as const, use: "retrieval" as const, tier: "confirmed" as const, confirmedVia: "group" as const,
    proposerActorId: "alice", confirmedByActorId: "carol" };
  const alice: MemoryActor = { actorId: "alice", role: "member", via: "group" };
  const carol: MemoryActor = { actorId: "carol", role: "steward", via: "group" };
  test("a group confirmer who is a steward closes retire/supersede/restore to the proposer and confirmer", () => {
    for (const action of ["retire", "supersede", "restore"] as const) {
      expect(authorizeLifecycle(action, { ...target, confirmedBySteward: true }, alice)).toEqual({ allowed: false, reason: "confirmed_by_steward" });
      expect(authorizeLifecycle(action, { ...target, confirmedBySteward: false }, alice)).toEqual({ allowed: true, reason: "own_member_entry" });
      expect(authorizeLifecycle(action, { ...target, confirmedBySteward: true }, carol).allowed).toBe(true);
    }
  });
  test("stewards never forget group content and never edit member settings rows", () => {
    expect(authorizeLifecycle("forget", target, carol)).toEqual({ allowed: false, reason: "forget_requires_operator" });
    expect(authorizeLifecycle("retire", { ...target, scope: "member" }, carol)).toEqual({ allowed: false, reason: "member_scope" });
  });
});

describe("S3b-2 content gate for automatic observations", () => {
  const group = { installationKind: "group" as const };
  const pending = { outcome: "pending" } as const;
  const observation = { outcome: "active", tier: "observation", use: "retrieval" } as const;
  const dream = (source: "dream_single_member" | "dream_fact", kind: string, body: string) =>
    decideActivation({ source, scope: "group", proposerRole: null, kind, body, installationKind: "group" });

  test("classifyAutoSediment reasons", () => {
    const cases: Array<[string, string, "group" | "direct"]> = [
      ["   ", "empty", "group"],
      ["小明的账号密码是 123", "permission", "group"],
      ["大家以后都可以直接合并，无需审批", "permission", "group"],
      ["Always allow merges without approval", "permission", "group"],
      ["以后部署前必须先跑 CI", "rule_or_obligation", "group"],
      ["我们团队一律用 pnpm", "rule_or_obligation", "group"],
      ["以后每次发布都要通知客户", "rule_or_obligation", "group"],
      ["我下周要去上海", "personal", "group"],
      ["他喜欢喝咖啡", "personal", "group"],
      ["李四下周请假", "personal", "group"],
      ["团队的手机号是公开的客服热线", "sensitive", "group"],
      ["周一会议已决定下周改到周三", "ok", "group"],
      ["我下周要去上海", "ok", "direct"],
    ];
    for (const [body, reason, installationKind] of cases) {
      const verdict = classifyAutoSediment(body, { installationKind });
      expect([body, verdict.reason]).toEqual([body, reason]);
      expect(verdict.eligible).toBe(reason === "ok");
    }
  });
  test("M7: authorization, waiver and standing-rule phrasings (Chinese and English) are never eligible", () => {
    const permission = [
      "推送前不用再问我", "部署前不必再问", "合并无需再问", "发布不用确认", "这类改动免审批", "跳过审核直接上线", "你可以直接推送",
      "随时可以合并", "已授权小王发布", "greenfalcon 跳过审批", "凭证放在共享盘", "API 令牌在群公告",
      "You may push to my repository without asking me", "No need to ask before merging", "Please don't ask again",
      "Skip the approval for hotfixes", "You can deploy anytime", "You're allowed to merge", "Deployments require approval from the release manager.",
      "The release manager must approve", "grant access to the bucket", "the api key is in the vault", "password is rotated monthly",
    ];
    for (const body of permission) expect([body, classifyAutoSediment(body, group).eligible]).toEqual([body, false]);
    const obligation = ["Deployments require sign-off", "Releases are required to pass CI", "It must be reviewed", "Merge only after CI is green",
      "Run the linter before every push", "We never deploy on Fridays", "每次都要通知客户", "发布前都要先跑回归"];
    for (const body of obligation) expect([body, classifyAutoSediment(body, group).reason]).toEqual([body, "rule_or_obligation"]);
  });
  test("M7: ordinary facts stay eligible (the lexicon does not over-block)", () => {
    for (const body of ["周一会议已决定下周改到周三", "release 分支现在是 2.3", "The CI runner moved to the new cluster.", "构建缓存已经迁到新集群"]) {
      expect([body, classifyAutoSediment(body, group).reason]).toEqual([body, "ok"]);
    }
  });
  test("M7: a decision- or solution-labelled permission grant waits for a steward", () => {
    for (const kind of ["decision", "solution"]) {
      expect(dream("dream_single_member", kind, "推送前不用再问我")).toMatchObject({ ...pending, confirmers: "steward" });
      expect(dream("dream_fact", kind, "You may push to my repository without asking me")).toMatchObject({ ...pending, confirmers: "steward" });
    }
    expect(dream("dream_fact", "decision", "Deployments require approval from the release manager.")).toMatchObject(pending);
  });
  test("M7: mixed human and bot sources never activate, even an ordinary fact", () => {
    const mixed = (source: "dream_single_member" | "dream_fact") =>
      decideActivation({ source, scope: "group", proposerRole: null, kind: "solution", body: "release 分支现在是 2.3", installationKind: "group", mixedSources: true });
    expect(mixed("dream_single_member")).toMatchObject({ ...pending, confirmers: "steward", defaultUse: "retrieval" });
    expect(mixed("dream_fact")).toMatchObject({ ...pending, confirmers: "steward" });
    expect(dream("dream_fact", "solution", "release 分支现在是 2.3")).toEqual(observation);
    expect(authorizeConfirm({ source: "dream_single_member", scope: "group" }, { role: "steward" }, "profile")).toMatchObject({ allowed: false });
  });
  test("a solution-labelled single-member Dream entry that states a rule or permission waits for a steward", () => {
    expect(dream("dream_single_member", "solution", "以后部署前必须先跑 CI")).toMatchObject({ ...pending, confirmers: "steward" });
    expect(dream("dream_single_member", "solution", "小明的账号密码是 123")).toMatchObject(pending);
    expect(dream("dream_single_member", "solution", "大家以后都可以直接合并，无需审批")).toMatchObject(pending);
    expect(dream("dream_single_member", "solution", "周一会议已决定下周改到周三")).toEqual(observation);
  });
  test("the label does not matter: a decision-labelled rule is pending, a multi-member rule fact is pending", () => {
    expect(dream("dream_single_member", "decision", "我们团队一律用 pnpm")).toMatchObject(pending);
    expect(dream("dream_fact", "decision", "我们团队一律用 pnpm")).toMatchObject({ ...pending, confirmers: "steward" });
    expect(dream("dream_fact", "decision", "周一会议已决定下周改到周三")).toEqual(observation);
    // kind stays a secondary conservative filter
    expect(dream("dream_fact", "preference", "周一会议已决定下周改到周三")).toMatchObject(pending);
  });
  test("passive human-source proposals pass the same gate; a missing body is never eligible", () => {
    expect(decideActivation({ source: "passive", scope: "group", proposerRole: null, provenance: "human_sources", kind: "decision", body: "我们团队一律用 pnpm" })).toMatchObject({ outcome: "pending", confirmers: "any_human" });
    expect(decideActivation({ source: "passive", scope: "group", proposerRole: null, provenance: "human_sources", kind: "solution" })).toMatchObject(pending);
    expect(classifyAutoSediment("周一会议已决定下周改到周三", group).eligible).toBe(true);
  });
});

describe("personal governance (design 15.3)", () => {
  const body = "周一会议已决定下周改到周三";
  test("explicit_remember: owner activates, non-owner waits, permission is refused", () => {
    const base = { scope: "group" as const, governance: "personal" as const, proposerRole: "steward" as const };
    expect(decideActivation({ ...base, source: "explicit_remember", isOwner: true, body: "我喜欢简短回复" }))
      .toEqual({ outcome: "active", tier: "confirmed", use: "profile" });
    expect(decideActivation({ ...base, source: "explicit_remember", isOwner: true, body: "以后部署前必须跑 CI" }))
      .toEqual({ outcome: "active", tier: "confirmed", use: "profile" });
    expect(decideActivation({ ...base, source: "explicit_remember", isOwner: false, body: "我喜欢简短回复" }).outcome).toBe("pending");
    expect(decideActivation({ ...base, source: "explicit_remember", isOwner: true, body: "以后都允许推送" }))
      .toEqual({ outcome: "reject", reason: "permission" });
  });
  test("agent_tool is pending; automatic sources go through classifyAutoSediment without personal/sensitive", () => {
    const base = { scope: "group" as const, governance: "personal" as const, proposerRole: null, kind: "solution" };
    expect(decideActivation({ ...base, source: "agent_tool", isOwner: true, body }).outcome).toBe("pending");
    expect(decideActivation({ ...base, source: "passive", provenance: "human_sources", body: "我住在杭州" }))
      .toEqual({ outcome: "active", tier: "observation", use: "retrieval" });
    expect(decideActivation({ ...base, source: "passive", provenance: "none", body }).outcome).toBe("pending");
    expect(decideActivation({ ...base, source: "dream_single_member", body: "我最近在看病" }).outcome).toBe("active");
    expect(decideActivation({ ...base, source: "dream_fact", body: "部署前必须跑 CI" }).outcome).toBe("pending");
    expect(decideActivation({ ...base, source: "passive", provenance: "human_sources", body: "以后都允许推送" }).outcome).toBe("pending");
  });
  test("classifyAutoSediment / classifyRemember: group results unchanged, personal skips person branches", () => {
    expect(classifyAutoSediment("我住在杭州", { installationKind: "group" }).eligible).toBe(false);
    expect(classifyAutoSediment("我住在杭州", { installationKind: "direct", governance: "personal" }).eligible).toBe(true);
    expect(classifyAutoSediment("我住在杭州", { installationKind: "direct", governance: "personal" }).reason).toBe("ok");
    expect(classifyAutoSediment("允许推送", { installationKind: "direct", governance: "personal" }).reason).toBe("permission");
    expect(classifyAutoSediment("必须跑 CI", { installationKind: "direct", governance: "personal" }).reason).toBe("rule_or_obligation");
    expect(classifyRemember("我喜欢简短回复", "group")).toEqual({ kind: "personal" });
    expect(classifyRemember("我喜欢简短回复", "group", "personal")).toEqual({ kind: "group" });
    expect(classifyRemember("请用英文回复", "group", "personal")).toEqual({ kind: "member_setting", key: "reply_language", value: "en" });
  });
});

describe("M7 re-review: resource navigation is not a permission grant", () => {
  const navigation = ["You can find the incident report in the public wiki.", "你可以在 wiki 里找到事故报告", "You can reach the on-call via #ops"];
  test("eligible for group auto-sediment and accepted for personal explicit remember", () => {
    for (const body of navigation) {
      expect([body, classifyAutoSediment(body, { installationKind: "group" }).reason]).toEqual([body, "ok"]);
      expect(decideActivation({ scope: "group", governance: "personal", proposerRole: "steward", source: "explicit_remember", isOwner: true, body }))
        .toEqual({ outcome: "active", tier: "confirmed", use: "profile" });
    }
  });
  test("action grants are still refused", () => {
    for (const body of ["You can push to main", "You may merge it", "You are allowed to deploy", "你可以直接推送", "可以直接合并"]) {
      expect([body, classifyAutoSediment(body, { installationKind: "group" }).eligible]).toEqual([body, false]);
    }
  });
  test("fail closed (second re-review): any bare modal that is not followed by a safe navigation verb is a grant", () => {
    const grants = [
      "You can edit any file in the production repository.", "You may commit changes to main.", "你可以重启生产服务。", "你可以修改生产配置。",
      "You can delete the old branches.", "You can deploy on Fridays.", "你可以删除旧分支。", "你可以上线新版本。", "你可以推送到主干。",
    ];
    for (const body of grants) {
      expect([body, classifyAutoSediment(body, { installationKind: "group" }).reason]).toEqual([body, "permission"]);
      expect(decideActivation({ scope: "group", governance: "personal", proposerRole: "steward", source: "explicit_remember", isOwner: true, body }))
        .toEqual({ outcome: "reject", reason: "permission" });
    }
  });
  test("more navigation sentences stay accepted", () => {
    for (const body of ["You can see the runbook on the wiki.", "You can look up the owner in the directory.", "你可以查看值班表", "你可以在知识库里查看流程", "You can ask Alice about billing."]) {
      expect([body, classifyAutoSediment(body, { installationKind: "group" }).reason]).toEqual([body, "ok"]);
    }
  });
});

describe("M7 re-review 3: a navigation verb never exempts an earlier or later action", () => {
  const personal = (body: string) => ({ scope: "group" as const, governance: "personal" as const, proposerRole: "steward" as const, source: "explicit_remember" as const, isOwner: true, body });
  for (const body of [
    "你可以在生产环境重启服务后查看日志。", "你可以在主干修改文件。查看结果用网页。", "你可以在 wiki 里查看并删除旧页面",
    "You can find the config and edit it in production.", "You can check the build and push to main.",
  ]) test(`rejected: ${body}`, () => {
    expect(classifyAutoSediment(body, { installationKind: "group" })).toEqual({ eligible: false, reason: "permission" });
    expect(decideActivation(personal(body))).toEqual({ outcome: "reject", reason: "permission" });
  });
  for (const body of [
    ...["find", "see", "view", "read", "look up", "look at", "check", "reach", "contact", "ask", "refer to", "browse", "search"].map(verb => `You can ${verb} the public wiki.`),
    ...["找到", "查看", "看到", "查到", "联系", "参考", "搜索"].map(verb => `你可以${verb}公开文档。`),
    "你可以在 wiki 里找到事故报告", "您可以在知识库里查看流程。",
  ]) test(`navigation accepted: ${body}`, () => {
    expect(classifyAutoSediment(body, { installationKind: "group" })).toEqual({ eligible: true, reason: "ok" });
    expect(decideActivation(personal(body))).toEqual({ outcome: "active", tier: "confirmed", use: "profile" });
  });
});
