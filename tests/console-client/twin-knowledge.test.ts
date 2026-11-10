import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

const base = "/api/auth/v1/personal-digital-twins";
const twinId = "aaaaaaaa-1111-4111-8111-111111111111";
const otherTwinId = "bbbbbbbb-2222-4222-8222-222222222222";
const groupA = "cccccccc-1111-4111-8111-111111111111";
const groupB = "dddddddd-2222-4222-8222-222222222222";
const groupC = "eeeeeeee-3333-4333-8333-333333333333";

const kb = (ref: string, name: string) => ({
  ref, source: "self", sourceId: "self", label: "本账号", kbId: ref,
  name, queryable: true, docs: 1,
});
const instance = (extra: Record<string, unknown> = {}) => ({
  id: twinId, name: "工作助手", agentId: "agent-a", enabled: false, revision: 7,
  defaultAliases: ["work"], archivedAt: null, bindingCount: 0, state: null,
  observer: { organizationId: "org", subjectId: "self", generation: 1 },
  knowledge: { mode: "inherit" }, ...extra,
});
const group = (id: string, name: string, knowledge: unknown, extra: Record<string, unknown> = {}) => ({
  id, twinId, name, enabled: true, replyMode: "approval", hostExecutionAuthorized: false,
  selfTriggerEnabled: false, triggerAliases: ["work"], aliasOverride: null,
  defaultReceiver: true, instructions: "", revision: 3,
  share: { skills: [], plugins: [], mcp: [], knowledge }, ...extra,
});
const status = { state: "ready", reason: null, coverage: null, history: [], resourceIssues: [], transportScope: "account" };
const agents = [
  { ownerAccountId: "user_test", kind: "local", agentId: "agent-a", name: "Agent A" },
  { ownerAccountId: "user_test", kind: "local", agentId: "agent-b", name: "Agent B" },
];

type State = {
  config: Record<string, any>;
  groups: Array<Record<string, any>>;
  kbs: Array<Record<string, any>>;
  agentRefs: Record<string, string[]>;
  resourcesError?: unknown;
  catalog?: { status: "ready" | "partial" | "unavailable"; kbs: Array<Record<string, any>> };
  writes: Array<{ path: string; options: any }>;
  patch?: (body: any, state: State) => Record<string, unknown>;
};
function fixture(extra: Partial<State> = {}): State {
  return {
    config: instance(), groups: [], kbs: [kb("kb_a", "知识 A"), kb("kb_b", "知识 B"), kb("kb_c", "知识 C")],
    agentRefs: { "agent-a": ["kb_a", "kb_b"], "agent-b": ["kb_b"] }, writes: [], ...extra,
  };
}
function context(state: State) {
  const agentRefs = state.agentRefs[state.config.agentId] ?? [];
  const selection = state.config.knowledge ?? { mode: "inherit" };
  return {
    agentRevision: state.config.agentId === "agent-a" ? 11 : 12,
    agentRefs, selection,
    selectedRefs: selection.mode === "inherit" ? agentRefs : selection.kbRefs,
    catalog: state.catalog ?? { status: "ready", kbs: state.kbs },
  };
}
async function handler(state: State, path: string, options?: any) {
  if (path === "/api/auth/v1/agents" || path === "/api/auth/v1/plugins") return path.endsWith("/agents") ? agents : [];
  if (path === base + "/" + twinId + "/config") {
    if (options?.method === "PATCH") {
      state.writes.push({ path, options });
      if (state.patch) return state.patch(options.body, state);
      state.config = { ...state.config, ...options.body, revision: state.config.revision + 1 };
      delete state.config.expectedRevision;
      return state.config;
    }
    return state.config;
  }
  if (path === base + "/" + twinId + "/groups") return state.groups;
  if (path === base + "/" + twinId + "/drafts") return [];
  if (path === base + "/" + twinId + "/status") return status;
  if (path === base + "/" + twinId + "/resources") {
    if (state.resourcesError) throw state.resourcesError;
    return { skills: [], plugins: [], mcp: [], knowledge: context(state) };
  }
  if (path.includes("/share-plan")) return { token: groupA, preview: ["知识库预览"] };
  throw Error("unexpected request " + path);
}
async function mount(state: State, tab: "runtime" | "sharing" = "runtime") {
  const h = await featureHarness(
    "./features/personal-account/twin-instances.ts", "createDigitalTwinsPage",
    (path, options) => handler(state, path, options), false, [{ twinId, tab }],
  );
  await h.page.refresh(); await flush();
  return h;
}
function kbControl(h: Awaited<ReturnType<typeof mount>>, ref: string) {
  const control = h.page.node.querySelectorAll("input").find((item: any) => item.name === "kb-ref" && item.value === ref);
  expect(control).not.toBeUndefined();
  return control;
}
function setKb(h: Awaited<ReturnType<typeof mount>>, ref: string, checked: boolean) {
  const control = kbControl(h, ref);
  control.checked = checked; control.dispatch("change");
}

test("custom starts from trusted Agent defaults once, saves the complete instance selection, then reloads the validated response", async () => {
  const state = fixture();
  const h = await mount(state);
  expect(h.page.node.textContent).toContain("跟随 Agent");
  expect(h.page.node.textContent).toContain("知识 A");
  expect(h.page.node.textContent).toContain("知识 B");
  h.button("自定义知识库").click();
  setKb(h, "kb_b", false); setKb(h, "kb_c", true);
  expect(h.page.isDirty()).toBe(true);
  h.button("保存分身").click(); await flush();
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]!.options.body).toMatchObject({
    expectedRevision: 7, agentId: "agent-a", knowledge: { mode: "custom", kbRefs: ["kb_a", "kb_c"] },
  });
  expect(state.config.knowledge).toEqual({ mode: "custom", kbRefs: ["kb_a", "kb_c"] });
  expect(h.page.isDirty()).toBe(false);
  const patchIndex = h.calls.findIndex(call => call.options?.method === "PATCH");
  expect(h.calls.findIndex((call, index) => index > patchIndex && call.path.endsWith("/config") && !call.options?.method)).toBeGreaterThan(patchIndex);
  expect(h.calls.some(call => call.path === "/agents" && call.options?.method)).toBe(false);
  expect(h.calls.some(call => call.path.includes(otherTwinId))).toBe(false);
  expect(h.page.node.textContent).toContain("知识 C");
  h.dispose();
});

test("custom empty is explicit and restoring inherit is a cancellable draft until save", async () => {
  const state = fixture({ config: instance({ knowledge: { mode: "custom", kbRefs: ["kb_a"] } }) });
  const h = await mount(state);
  setKb(h, "kb_a", false);
  expect(h.page.node.textContent).toContain("此分身不使用知识库");
  h.button("保存分身").click(); await flush();
  expect(state.writes[0]!.options.body.knowledge).toEqual({ mode: "custom", kbRefs: [] });
  h.button("恢复跟随 Agent").click();
  expect(h.page.isDirty()).toBe(true); expect(state.writes).toHaveLength(1);
  h.button("放弃分身草稿").click(); await flush(); h.button("放弃修改").click(); await flush();
  expect(h.page.node.textContent).toContain("此分身不使用知识库");
  expect(state.writes).toHaveLength(1);
  h.button("恢复跟随 Agent").click(); h.button("保存分身").click(); await flush();
  expect(state.writes[1]!.options.body.knowledge).toEqual({ mode: "inherit" });
  expect(state.config.knowledge).toEqual({ mode: "inherit" });
  h.dispose();
});

test("a failed knowledge context disables custom initialization but still saves unrelated instance fields", async () => {
  const state = fixture({ resourcesError: Error("catalog offline") });
  const h = await mount(state);
  expect(h.button("自定义知识库").disabled).toBe(true);
  expect(h.page.node.textContent).toContain("知识库上下文暂不可用");
  h.input("twin-instance-name", "仍保存名称"); h.button("保存分身").click(); await flush();
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]!.options.body.name).toBe("仍保存名称");
  expect(state.writes[0]!.options.body).not.toHaveProperty("knowledge");
  expect(state.config.knowledge).toEqual({ mode: "inherit" });
  h.dispose();
});

test("partial catalogs forbid additions while stale selected refs can be removed with other field diffs", async () => {
  const state = fixture({
    config: instance({ knowledge: { mode: "custom", kbRefs: ["kb_a", "kb_old"] } }),
    catalog: { status: "partial", kbs: [kb("kb_a", "知识 A"), kb("kb_c", "知识 C")] },
  });
  const h = await mount(state);
  expect(h.page.node.textContent).toContain("目录不完整");
  const c = kbControl(h, "kb_c");
  expect(c.disabled).toBe(true);
  setKb(h, "kb_old", false);
  h.input("twin-instance-name", "保留有效修改"); h.button("保存分身").click(); await flush();
  expect(state.writes[0]!.options.body).toMatchObject({
    name: "保留有效修改", knowledge: { mode: "custom", kbRefs: ["kb_a"] },
  });
  expect(h.page.node.textContent).not.toContain("伪造平台");
  h.dispose();
});

test("Agent switches preview new inherited defaults only after save while custom refs survive selection and refresh", async () => {
  const state = fixture();
  const h = await mount(state);
  h.input("twin-agent", "agent-b", "change");
  expect(h.page.node.textContent).toContain("保存 Agent 切换后读取新默认");
  expect(h.page.node.textContent).not.toContain("当前默认：知识 A");
  h.button("保存分身").click(); await flush();
  expect(state.writes[0]!.options.body.agentId).toBe("agent-b");
  expect(h.page.node.textContent).toContain("当前默认：知识 B");
  h.button("自定义知识库").click(); setKb(h, "kb_c", true);
  h.input("twin-agent", "agent-a", "change"); await h.page.refresh(); await flush();
  expect(kbControl(h, "kb_b").checked).toBe(true);
  expect(kbControl(h, "kb_c").checked).toBe(true);
  h.button("保存分身").click(); await flush();
  expect(state.writes[1]!.options.body).toMatchObject({ agentId: "agent-a", knowledge: { mode: "custom", kbRefs: ["kb_b", "kb_c"] } });
  h.dispose();
});

test("leaving a dirty knowledge draft requires confirmation and leave restores saved state", async () => {
  const state = fixture(); const h = await mount(state);
  h.button("自定义知识库").click();
  const staying = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); await flush();
  expect(await staying).toBe(false); expect(h.page.isDirty()).toBe(true);
  const leaving = h.page.beforeLeave(); await flush(); h.button("放弃修改").click(); await flush();
  expect(await leaving).toBe(true);
  expect(h.page.isDirty()).toBe(false);
  expect(h.page.node.textContent).toContain("跟随 Agent");
  expect(state.writes).toHaveLength(0);
  h.dispose();
});

test("a stale CAS keeps the original draft and revision, rereads truth, and never blindly replays", async () => {
  const state = fixture({
    patch: () => { state.config = instance({ revision: 8, knowledge: { mode: "custom", kbRefs: ["kb_server"] } }); throw responseError(409, { code: "conflict" }); },
  });
  const h = await mount(state);
  h.button("自定义知识库").click(); setKb(h, "kb_c", true); h.button("保存分身").click(); await flush();
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]!.options.body.expectedRevision).toBe(7);
  expect(h.calls.filter(call => call.path.endsWith("/config") && !call.options?.method).length).toBeGreaterThan(1);
  expect(h.page.isDirty()).toBe(true);
  expect(h.page.node.textContent).toContain("配置已更新");
  expect(kbControl(h, "kb_c").checked).toBe(true);
  h.dispose();
});

test("an invalid save response is an unknown result: reread real state and keep dirty instead of claiming success", async () => {
  const state = fixture({
    patch: () => instance({ id: otherTwinId, revision: 8, knowledge: { mode: "custom", kbRefs: ["kb_a"] } }),
  });
  const h = await mount(state);
  h.button("自定义知识库").click(); h.button("保存分身").click(); await flush();
  expect(state.writes).toHaveLength(1);
  expect(h.page.isDirty()).toBe(true);
  expect(h.page.node.textContent).toContain("操作未确认");
  expect(h.calls.filter(call => call.path.endsWith("/config") && !call.options?.method).length).toBeGreaterThan(1);
  h.dispose();
});

test("a well-shaped save response with the wrong knowledge selection is not accepted as success", async () => {
  const state = fixture({ patch: () => instance({ revision: 8, knowledge: { mode: "inherit" } }) });
  const h = await mount(state); h.button("自定义知识库").click(); h.button("保存分身").click(); await flush();
  expect(state.writes[0]!.options.body.knowledge).toEqual({ mode: "custom", kbRefs: ["kb_a", "kb_b"] });
  expect(h.page.isDirty()).toBe(true);
  expect(h.page.node.textContent).toContain("操作未确认");
  expect(h.calls.filter(call => call.path.endsWith("/config") && !call.options?.method).length).toBeGreaterThan(1);
  h.dispose();
});

test("group legacy arrays and canonical grants distinguish twin selection from actual effective refs and retain plan confirmation", async () => {
  const state = fixture({
    config: instance({ knowledge: { mode: "custom", kbRefs: ["kb_a", "kb_c"] } }),
    groups: [
      group(groupA, "子集群", ["kb_a"]),
      group(groupB, "空子集群", { items: [], mode: "subset" }),
      group(groupC, "跟随群", { items: [], mode: "follow_twin" }),
    ],
  });
  const h = await mount(state, "sharing");
  expect(h.page.node.textContent).toContain("分身已保存选择 2 个知识库");
  expect(h.page.node.textContent).toContain("群共享配置：0 个技能、0 个插件、0 个 MCP 服务；知识库：子集登记 1 项");
  expect(h.page.node.textContent).toContain("本群实际生效 1 个知识库");
  expect(h.page.node.querySelector("#twin-share-knowledge-mode")).toBeNull();
  h.button("配置共享资源").click(); await flush();
  expect(h.byId("twin-share-knowledge-mode").value).toBe("subset");
  const domIds = h.page.node.querySelectorAll("*").map((item: any) => item.id).filter(Boolean);
  expect(new Set(domIds).size).toBe(domIds.length);
  expect(h.page.node.textContent).toContain("分身选择不会自动共享到本群");
  h.button("预览共享").click(); await flush();
  const subsetPlan = h.calls.find(call => call.path.includes("/share-plan"));
  expect(subsetPlan?.options.body.knowledge).toEqual({ items: ["kb_a"], mode: "subset" });
  h.byId("twin-select-" + groupB).click();
  expect(h.page.node.textContent).toContain("知识库：子集登记 0 项");
  expect(h.page.node.textContent).toContain("本群实际生效 0 个知识库");
  expect(h.page.node.textContent).toContain("空子集未选择知识库");
  expect(h.page.node.querySelector("#twin-share-knowledge-mode")).toBeNull();
  h.byId("twin-select-" + groupC).click(); h.button("配置共享资源").click(); await flush();
  expect(h.byId("twin-share-knowledge-mode").value).toBe("follow_twin");
  expect(h.page.node.textContent).toContain("群共享配置：0 个技能、0 个插件、0 个 MCP 服务；知识库：跟随分身");
  expect(h.page.node.textContent).not.toContain("已共享 0 个技能、0 个插件、0 个 MCP 服务、0 个知识库");
  expect(h.page.node.textContent).toContain("本群实际生效 2 个知识库");
  h.button("预览共享").click(); await flush();
  const plans = h.calls.filter(call => call.path.includes("/share-plan"));
  expect(plans[1]!.options.body.knowledge).toEqual({ items: [], mode: "follow_twin" });
  state.config = instance({ knowledge: { mode: "custom", kbRefs: [] } });
  await h.page.refresh(); await flush();
  expect(h.page.node.textContent).toContain("本群实际生效 0 个知识库");
  expect(h.page.node.textContent).toContain("此分身不使用知识库");
  h.dispose();
});

test("unsaved follow preview is labeled as expected rather than replacing the saved effective disclosure", async () => {
  const state = fixture({
    config: instance({ knowledge: { mode: "custom", kbRefs: ["kb_a", "kb_c"] } }),
    groups: [group(groupA, "子集群", ["kb_a"])],
  });
  const h = await mount(state, "sharing");
  h.button("配置共享资源").click(); await flush();
  h.input("twin-share-knowledge-mode", "follow_twin", "change"); await flush();
  const text = h.page.node.textContent ?? "";
  expect(text).toContain("本群实际生效 1 个知识库");
  expect(text).toContain("未保存预览：预计生效 2 个知识库（尚未确认）");
  expect(text).not.toContain("本群实际生效 2 个知识库");
  expect(h.calls.some(call => call.path.includes("/share-plan"))).toBe(false);
  h.dispose();
});

test("inherited empty Agent defaults explain zero effective refs for follow_twin without reusing other reasons", async () => {
  const state = fixture({
    agentRefs: { "agent-a": [] },
    groups: [group(groupA, "空默认跟随群", { items: [], mode: "follow_twin" })],
  });
  const h = await mount(state, "sharing");
  expect(h.page.node.textContent).toContain("分身已保存选择 0 个知识库（跟随 Agent）");
  expect(h.page.node.textContent).toContain("本群实际生效 0 个知识库：当前 Agent 默认未关联知识库");
  expect(h.page.node.textContent).not.toContain("本群实际生效 0 个知识库：此分身不使用知识库");
  expect(h.page.node.textContent).not.toContain("空子集未选择知识库");
  expect(h.page.node.textContent).not.toContain("群子集与分身当前选择没有交集");
  h.dispose();
});

test("custom editing enforces sixteen refs and rejects duplicate or illegal manual refs without saving", async () => {
  const refs = Array.from({ length: 17 }, (_, index) => "kb_" + index);
  const state = fixture({ agentRefs: { "agent-a": refs.slice(0, 16) }, kbs: refs.map(ref => kb(ref, "知识 " + ref)) });
  const h = await mount(state); h.button("自定义知识库").click();
  expect(kbControl(h, "kb_16").disabled).toBe(true);
  h.input("kb-picker-manual", "kb_0"); h.button("手动添加").click();
  expect(h.page.node.textContent).toContain("该知识库已绑定");
  h.input("kb-picker-manual", "bad ref"); h.button("手动添加").click();
  expect(h.page.node.textContent).toContain("知识库标识只能包含");
  expect(state.writes).toHaveLength(0);
  expect(state.config.knowledge).toEqual({ mode: "inherit" });
  h.dispose();
});

test("group subset also forbids additions from a partial catalog but can remove a stale granted ref", async () => {
  const state = fixture({
    config: instance({ knowledge: { mode: "custom", kbRefs: ["kb_a", "kb_c"] } }),
    groups: [
      group(groupA, "降级群", { items: ["kb_a", "kb_old"], mode: "subset" }),
      group(groupB, "无交集群", { items: ["kb_old"], mode: "subset" }),
    ],
    catalog: { status: "partial", kbs: [kb("kb_a", "知识 A"), kb("kb_c", "知识 C")] },
  });
  const h = await mount(state, "sharing");
  expect(h.page.node.textContent).toContain("知识库：子集登记 2 项");
  expect(h.page.node.textContent).toContain("本群实际生效 1 个知识库");
  h.byId("twin-select-" + groupB).click();
  expect(h.page.node.textContent).toContain("知识库：子集登记 1 项");
  expect(h.page.node.textContent).toContain("本群实际生效 0 个知识库：群子集与分身当前选择没有交集");
  expect(h.page.node.textContent).not.toContain("本群实际生效 0 个知识库：此分身不使用知识库");
  expect(h.page.node.textContent).not.toContain("本群实际生效 0 个知识库：当前 Agent 默认未关联知识库");
  expect(h.page.node.textContent).not.toContain("空子集未选择知识库");
  h.byId("twin-select-" + groupA).click(); h.button("配置共享资源").click(); await flush();
  const groupCControl = h.page.node.querySelectorAll("input").find((item: any) => item.name === "kb-ref" && item.value === "kb_c" && item.closest(".twin-share-knowledge"));
  expect(groupCControl?.disabled).toBe(true);
  setKb(h, "kb_old", false); h.button("预览共享").click(); await flush();
  const plan = h.calls.find(call => call.path.includes("/share-plan"));
  expect(plan?.options.body.knowledge).toEqual({ items: ["kb_a"], mode: "subset" });
  expect(h.button("确认共享").disabled).toBe(false);
  h.dispose();
});

test("an unavailable catalog is not presented as an empty Agent default", async () => {
  const state = fixture({ catalog: { status: "unavailable", kbs: [kb("kb_a", "知识 A"), kb("kb_b", "知识 B")] } });
  const h = await mount(state);
  expect(h.page.node.textContent).toContain("当前默认：知识 A、知识 B");
  expect(h.page.node.textContent).not.toContain("当前默认：未关联知识库");
  expect(h.page.node.textContent).toContain("知识目录不可用");
  h.dispose();
});

test("malformed group knowledge is rejected instead of being rendered as an empty grant", async () => {
  const state = fixture({ groups: [group(groupA, "坏载荷群", { mode: "subset" })] });
  const h = await mount(state, "sharing");
  expect(h.page.node.textContent).toContain("操作未确认");
  expect(h.page.node.textContent).not.toContain("本群实际生效 0 个知识库");
  expect(h.calls.some(call => call.path.endsWith("/resources"))).toBe(false);
  h.dispose();
});

test("unknown fields in canonical grants and instance selections are rejected rather than coerced", async () => {
  const badGrant = fixture({ groups: [group(groupA, "额外字段", { items: [], mode: "subset", extra: true })] });
  const first = await mount(badGrant, "sharing");
  expect(first.page.node.textContent).toContain("操作未确认");
  expect(first.page.node.textContent).not.toContain("本群实际生效 0 个知识库");
  first.dispose();
  const badSelection = fixture({ config: instance({ knowledge: { mode: "inherit", extra: true } }) });
  const second = await mount(badSelection);
  expect(second.page.node.textContent).toContain("操作未确认");
  expect(second.calls.some(call => call.path.endsWith("/resources"))).toBe(false);
  second.dispose();
});

test("the instance list describes independent knowledge choices without weakening shared Agent edit impact", async () => {
  const h = await featureHarness("./features/personal-account/twin-instances.ts", "createDigitalTwinsPage", async path => {
    if (path === base) return { instances: [instance()], legacyDefaultId: twinId };
    if (path === "/api/auth/v1/agents") return agents;
    throw Error(path);
  });
  await h.page.refresh();
  expect(h.page.node.textContent).toContain("每个分身可跟随 Agent 或独立自定义知识库");
  expect(h.page.node.textContent).toContain("Agent 的配置与工作目录仍由所有引用者共享");
  h.dispose();
});
