import { beforeEach, describe, expect, test } from "bun:test";

import { setLocale } from "../../src/channels/workbench/client/omb/lib/i18n.ts";
import { markdownToPlain } from "../../src/channels/workbench/client/state/plain-text.ts";
import {
  avatarMark,
  avatarTone,
  buildRail,
  byRecent,
  consoleUrl,
  formatRailTime,
  roomMentionNames,
  roomSnippet,
  snippetOf,
} from "../../src/channels/workbench/client/state/selectors.ts";
import type { SessionAgent, SessionRoom, WorkbenchSessionTeam, WorkbenchWorkspaceView } from "../../src/channels/workbench/client/transport/types.ts";

beforeEach(() => { setLocale("zh-CN"); });

const NOW = new Date(2026, 9, 30, 15, 0).getTime();
const at = (days: number, h = 10, m = 5) => new Date(2026, 9, 30 - days, h, m).getTime();

const WORKSPACE: WorkbenchWorkspaceView = { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] };
const last = (text: string, occurredAt: number, direction = "assistant") => ({ text, direction, occurredAt });

function room(id: string, name: string, occurredAt: number | null, extra: Partial<SessionRoom> = {}): SessionRoom {
  return {
    agentId: id, roomId: id, isRoom: true, shared: true, displayName: name, title: name, ownerDisplayName: "产研组", groupId: "g",
    memberIds: [], agentRefs: [], members: [{ id: "u", kind: "human", handle: "u", displayName: "u" }, { id: "a", kind: "agent", handle: "bot", displayName: "bot" }],
    canManage: false, conversationId: id, installationId: "i", taskMode: "private_task", installationRevision: 1, capabilityPacks: [],
    lastMessage: occurredAt === null ? null : last(`摘要${name}`, occurredAt), workspace: WORKSPACE, ...extra,
  };
}
function agent(id: string, name: string, occurredAt: number | null, extra: Record<string, unknown> = {}): SessionAgent {
  return {
    agentId: id, displayName: name, conversationId: `agent:${id}`, installationId: null, taskMode: "conversation", installationRevision: null,
    lastMessage: occurredAt === null ? null : last(`说了${name}`, occurredAt), workspace: WORKSPACE, ...extra,
  } as SessionAgent;
}
const teamAgents: SessionAgent[] = [
  agent("lead", "幕僚长", 1), agent("coder", "研发助手", null), agent("solo", "独行侠", null),
];
function team(enabled = true): WorkbenchSessionTeam {
  return {
    teamId: "t1", name: "产品组", enabled, revision: 1, coordinatorAgentId: "lead", conversationId: "agent:lead", lastMessage: last("团队最后一句", 1, "outbound"),
    members: [
      { agentId: "lead", ownerAccountId: "o", role: "", displayName: "幕僚长", openable: true, isCoordinator: true },
      { agentId: "coder", ownerAccountId: "o", role: "研发", displayName: "研发助手", openable: true, isCoordinator: false },
      { agentId: "far", ownerAccountId: "o", role: "远端", displayName: "远端专家", openable: false, isCoordinator: false },
    ],
  };
}
const input = (over: Partial<Parameters<typeof buildRail>[0]> = {}) => ({ agents: [] as SessionAgent[], teams: [] as WorkbenchSessionTeam[], filter: "", operator: false, sharingAvailable: false, ...over });
const names = (rows: SessionAgent[]) => rows.map((row) => row.displayName);

describe("formatRailTime", () => {
  test("today, yesterday, weekday, same year, other year, missing", () => {
    expect(formatRailTime(at(0, 9, 5), NOW)).toBe("09:05");
    expect(formatRailTime(at(1, 23, 59), NOW)).toBe("昨天");
    expect(formatRailTime(at(2), NOW)).toBe("周三");
    expect(formatRailTime(at(6), NOW)).toBe("周六");
    expect(formatRailTime(at(7), NOW)).toBe("10-23");
    expect(formatRailTime(new Date(2026, 0, 3, 8).getTime(), NOW)).toBe("01-03");
    expect(formatRailTime(new Date(2025, 11, 31, 8).getTime(), NOW)).toBe("2025-12-31");
    expect(formatRailTime(undefined, NOW)).toBe("");
    expect(formatRailTime(null, NOW)).toBe("");
    expect(formatRailTime(Number.NaN, NOW)).toBe("");
  });

  test("English wording follows the locale", () => {
    setLocale("en-US");
    expect(formatRailTime(at(1), NOW)).toBe("Yesterday");
    expect(formatRailTime(at(2), NOW)).toBe("Wed");
  });
});

describe("rail grouping", () => {
  test("rooms by recency then title; team members never repeat in 私聊", () => {
    const model = buildRail(input({
      teams: [team()],
      agents: [...teamAgents, room("r-none-b", "乙群", null), room("r-old", "旧群", 100), room("r-none-a", "甲群", null), room("r-new", "新群", 900)],
    }));
    expect(names(model.rooms.rows)).toEqual(["新群", "旧群", "甲群", "乙群"]);
    expect(model.teams).toHaveLength(1);
    expect(names(model.direct)).toEqual(["独行侠"]);
    expect(model.empty).toBeNull();
  });

  test("roomSnippet and the viewer's own last message", () => {
    expect(roomSnippet(room("r", "讨论", 5))).toBe("摘要讨论");
    expect(roomSnippet(room("r", "讨论", null))).toBe("2 位成员 · 产研组");
    expect(roomSnippet(room("r", "讨论", 5, { lastMessage: last("我的话", 5, "inbound") }))).toBe("我：我的话");
  });

  test("私聊: own Agents before shared, each by recency", () => {
    const model = buildRail(input({
      agents: [
        agent("s1", "共享新", 900, { shared: true, ownerDisplayName: "王五" }),
        agent("o1", "自有旧", 100), agent("o2", "自有新", 500), agent("o3", "无消息", null),
      ],
    }));
    expect(names(model.direct)).toEqual(["自有新", "自有旧", "无消息", "共享新"]);
    expect(model.rooms.visible).toBe(false);
    expect(model.teams).toEqual([]);
  });

  test("byRecent breaks ties by Chinese title order", () => {
    expect(byRecent(agent("a", "乙", 1), agent("b", "甲", 1))).toBeGreaterThan(-1);
    expect([agent("a", "乙", 1), agent("b", "甲", 1)].sort(byRecent).map((row) => row.agentId)).toEqual(["b", "a"]);
  });

  test("a disabled team does not claim its members", () => {
    const model = buildRail(input({ agents: teamAgents, teams: [team(false)] }));
    expect(names(model.direct)).toEqual(expect.arrayContaining(["研发助手", "幕僚长", "独行侠"]));
    expect(model.teams[0]!.team.enabled).toBe(false);
  });

  test("群聊 visibility: operators never get the create button; members of a sharing deployment get an empty group", () => {
    const base = { agents: [agent("a", "助手", 1)] };
    let model = buildRail(input({ ...base, operator: true, sharingAvailable: true }));
    expect(model.rooms).toMatchObject({ visible: false, canCreate: false });
    model = buildRail(input({ ...base, sharingAvailable: false }));
    expect(model.rooms.visible).toBe(false);
    model = buildRail(input({ ...base, sharingAvailable: true }));
    expect(model.rooms).toMatchObject({ visible: true, canCreate: true, rows: [] });
    model = buildRail(input({ agents: [room("r", "群", 1)], sharingAvailable: false }));
    expect(model.rooms).toMatchObject({ visible: true, canCreate: false });
    expect(model.empty).toBe("none");
  });

  test("a search hides the empty create group and filters teams and Agents together", () => {
    const agents = [...teamAgents, agent("far2", "远端专家", null), room("r", "周报讨论", 5)];
    let model = buildRail(input({ agents, teams: [team()], filter: "研发" }));
    expect(model.searching).toBe(true);
    expect(model.teams[0]!.members.map((member) => member.displayName)).toEqual(["研发助手"]);
    expect(model.rooms.visible).toBe(false);
    expect(model.direct).toEqual([]);
    model = buildRail(input({ agents, teams: [team()], filter: "产品" }));
    expect(model.teams[0]!.members).toHaveLength(3);
    model = buildRail(input({ agents, teams: [team()], filter: "独行" }));
    expect(names(model.direct)).toEqual(["独行侠"]);
    expect(model.teams).toEqual([]);
    model = buildRail(input({ agents, teams: [team()], filter: "周报" }));
    expect(names(model.rooms.rows)).toEqual(["周报讨论"]);
    expect(model.teams).toEqual([]);
    expect(buildRail(input({ agents, teams: [team()], filter: "没有这个" })).empty).toBe("no-match");
    expect(buildRail(input({ agents, teams: [team()], filter: "  研发  " })).teams).toHaveLength(1);
  });

  test("a search matches the member's role", () => {
    const model = buildRail(input({ agents: teamAgents, teams: [team()], filter: "远端" }));
    expect(model.teams[0]!.members.map((member) => member.agentId)).toEqual(["far"]);
  });
});

describe("snippets, tones, console link", () => {
  test("snippetOf", () => {
    expect(snippetOf(null, false)).toBe("还没有消息");
    expect(snippetOf(last("hi", 1), false)).toBe("hi");
    expect(snippetOf(last("hi", 1), true)).toBe("正在思考…");
  });

  test("avatar tone is stable per id and mark is the first character", () => {
    expect(avatarTone("coder")).toBe(avatarTone("coder"));
    expect(avatarTone("coder")).toMatch(/^#[0-9a-f]{6}$/);
    expect(avatarMark("研发助手")).toBe("研");
    expect(avatarMark("")).toBe("·");
    expect(avatarMark(undefined)).toBe("·");
  });

  test("console link derives host and protocol with port 47821 and carries no credentials", () => {
    expect(consoleUrl("https://vox.example:47823/some/path?x=1#token=secret", "")).toBe("https://vox.example:47821/");
    expect(consoleUrl("https://user:pw@vox.example:47823/", "")).toBe("https://vox.example:47821/");
    expect(consoleUrl("https://vox.example:47823/", "https://console.example/anything")).toBe("https://console.example/");
    expect(consoleUrl("https://vox.example:47823/", "javascript:alert(1)")).toBe("https://vox.example:47821/");
    expect(consoleUrl("https://vox.example:47823/", "not a url")).toBe("https://vox.example:47821/");
  });

  test("mention names: a room's Agent handles, none in a one-to-one chat", () => {
    expect(roomMentionNames(room("r", "群", null))).toEqual(["bot"]);
    expect(roomMentionNames(teamAgents[0]!)).toEqual([]);
    expect(roomMentionNames(agent("sh", "共享", 1, { shared: true }))).toEqual([]);
  });
});

describe("plain-text previews of Markdown", () => {
  test("headings, emphasis, code, links, lists and quotes read as plain text", () => {
    expect(markdownToPlain("## 慢查询优化建议\n针对 `orders` 表，**先**加索引，见 [文档](https://x.example/a)。")).toBe("慢查询优化建议 针对 orders 表，先加索引，见 文档。");
    expect(markdownToPlain("- [ ] 第一项\n- [x] 第二项\n1. 三\n2) 四\n> 引用 *斜体* 与 _另一种_ 和 ~~删除~~")).toBe("第一项 第二项 三 四 引用 斜体 与 另一种 和 删除");
    expect(markdownToPlain("![图](https://x.example/i.png) 与 <https://x.example/z>")).toBe("图 与 https://x.example/z");
    expect(markdownToPlain("a\\*b\\*c \\# not a heading")).toBe("a*b*c # not a heading");
  });

  test("identifiers and arithmetic keep their underscores and asterisks", () => {
    expect(markdownToPlain("use user_id and created_at, 2*3*4 = 24, snake_case_name")).toBe("use user_id and created_at, 2*3*4 = 24, snake_case_name");
  });

  test("a code fence previews as its first code line, or a placeholder when it is empty; an unterminated one still does", () => {
    expect(markdownToPlain("先看这个：\n```sql\n\nSELECT * FROM orders;\nSELECT 2;\n```\n然后重试")).toBe("先看这个： SELECT * FROM orders; 然后重试");
    expect(markdownToPlain("```\n```\n好")).toBe("[代码] 好");
    expect(markdownToPlain("~~~ts\nconst a = 1;")).toBe("const a = 1;");
  });

  test("tables show their cells and drop the rule row; rules and blank lines vanish", () => {
    expect(markdownToPlain("| 列 | 说明 |\n| --- | :---: |\n| id | 主键 |\n\n---\n结束")).toBe("列 说明 id 主键 结束");
  });

  test("HTML is left as text, nothing is interpreted, a markup-only message still shows, and the output is bounded", () => {
    expect(markdownToPlain("<img src=x onerror=alert(1)> **b**")).toBe("<img src=x onerror=alert(1)> b");
    expect(markdownToPlain("---")).toBe("---");
    const long = markdownToPlain("字".repeat(5_000));
    expect(Array.from(long)).toHaveLength(200);
    expect(long.endsWith("…")).toBe(true);
    expect(markdownToPlain("x".repeat(50), 10)).toBe("xxxxxxxxx…");
  });

  test("the rail snippets use it for agents and rooms, and a room's own messages keep the 我: prefix", () => {
    expect(snippetOf(last("## 标题\n`code`", 1), false)).toBe("标题 code");
    expect(roomSnippet(room("r", "群", 1, { lastMessage: last("**好**", 1, "inbound") }))).toBe("我：好");
    expect(roomSnippet(room("r", "群", 1, { lastMessage: last("**好**", 1, "assistant") }))).toBe("好");
  });
});
