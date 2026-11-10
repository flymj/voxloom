import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";

const provision = () => ({ revision: 3, providers: [
  { providerId: "alpha", label: "Alpha", baseUrl: "https://alpha.test/v1", apiFormat: "openai", apiKeyConfigured: true, models: ["old"], sharedModels: ["old"] },
  { providerId: "beta", label: "Beta", baseUrl: "https://beta.test/v1", apiFormat: "anthropic", apiKeyConfigured: false, models: ["other"], sharedModels: [] },
] });
const discovery = (extra: object = {}) => ({ providerId: "alpha", revision: 3, models: ["new"], missingModels: ["old"], syncToken: "a".repeat(64), usages: [], ...extra });
async function harness(extra?: (p: string, o: any) => unknown) {
  return featureHarness("./features/settings/platform-models.ts", "createPlatformModelsPanel", async (p, o) => {
    const value = extra?.(p, o); if (value !== undefined) return value;
    if (p === "/provisions") return provision();
    if (p === "/models") return { catalog: { "alpha:old": { provider: "alpha", model: "old", capabilities: ["text_generation"] } } };
    return provision();
  }, true);
}
const click = async (h: any, text: string) => { h.button(text).click(); await flush(); };
test("provider sidebar filters model detail without repeating provider action names", async () => {
  const h = await harness(); await h.page.refresh();
  expect(h.page.node.querySelector(".provider-workspace")).toBeTruthy();
  expect(h.page.node.querySelector(".provider-detail")!.textContent).toContain("old");
  expect(h.page.node.querySelector(".provider-detail")!.textContent).not.toContain("other");
  h.page.node.querySelectorAll("button").find((n: any) => n.dataset.providerId === "beta")!.click(); await flush();
  expect(h.page.node.querySelector(".provider-detail")!.textContent).toContain("other");
  expect(h.page.node.querySelector(".provider-detail")!.textContent).not.toContain("old");
  expect(h.page.node.textContent).not.toContain("刷新模型列表"); h.dispose();
});
test("model synchronization previews upstream-missing models as removals before applying", async () => {
  const h = await harness(p => p.endsWith("/discover") ? discovery() : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  expect(h.page.node.textContent).toContain("同步预览");
  expect(h.calls.filter(c => c.path.endsWith("/sync"))).toHaveLength(0);
  await click(h, "应用同步"); await click(h, "确认");
  expect(h.page.node.textContent).not.toContain("保留旧模型");
  expect(h.calls.find(c => c.path.endsWith("/sync"))).toMatchObject({ path: "/provisions/providers/alpha/sync", options: { body: { revision: 3, models: ["new"], syncToken: "a".repeat(64), replacements: [] } } });
  expect(h.calls.some(c => c.path.startsWith("/models/providers"))).toBe(false); h.dispose();
});

test("sync requires an explicit surviving replacement and shows affected Agent roles", async () => {
  const h = await harness(p => p.endsWith("/discover") ? discovery({ usages: [{ modelId: "alpha:old", upstreamModel: "old", agents: [{ agentId: "agent-a", displayName: "Holmes", fields: ["modelId", "memoryModelId"], modelId: "alpha:old", backupModelId: null }] }] })
    : p === "/models" ? { catalog: { "alpha:old": { provider: "alpha", model: "old" }, "beta:other": { provider: "beta", upstream_model: "other", label: "Other model" } } } : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  expect(h.page.node.textContent).toContain("Holmes");
  expect(h.page.node.textContent).toContain("主模型");
  expect(h.page.node.textContent).toContain("记忆模型");
  expect(h.button("应用同步").disabled).toBe(true);
  const selector = h.byId("sync-replacement-0");
  expect(selector.children.some(option => option.value === "alpha:old")).toBe(false);
  expect(selector.children.some(option => option.value === "beta:other")).toBe(true);
  h.input("sync-replacement-0", "beta:other", "change");
  expect(h.button("应用同步").disabled).toBe(false);
  await click(h, "应用同步");
  expect(h.document.body.textContent).toContain("beta:other");
  expect(h.document.body.textContent).toContain("默认思考等级");
  await click(h, "确认");
  expect(h.calls.find(c => c.path.endsWith("/sync"))?.options.body).toMatchObject({ models: ["new"], replacements: [{ fromModelId: "alpha:old", toModelId: "beta:other", agentId: "agent-a" }] });
  h.dispose();
});

test("cancelled replacement preview writes nothing", async () => {
  const h = await harness(p => p.endsWith("/discover") ? discovery() : undefined);
  await h.page.refresh(); await click(h, "同步模型"); await click(h, "取消同步");
  expect(h.calls.some(c => c.path.endsWith("/sync"))).toBe(false); h.dispose();
});

test("default model replacement only offers shared models and active references block removal", async () => {
  const state = provision(); state.providers[1]!.models.push("shared"); state.providers[1]!.sharedModels.push("shared");
  const h = await harness(p => p === "/provisions" ? state : p.endsWith("/discover") ? discovery({
    usages: [{ modelId: "alpha:old", upstreamModel: "old", globalDefault: true, needsDefaultReplacement: true, agents: [] }],
    blockers: [{ modelId: "alpha:old", upstreamModel: "old", kind: "queued_attempt", id: "running-task" }],
  }) : p === "/models" ? { catalog: { "beta:other": { provider: "beta", model: "other" }, "beta:shared": { provider: "beta", model: "shared" } } } : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  const options = h.byId("sync-replacement-0").children;
  expect(options.some(option => option.value === "beta:other")).toBe(false);
  expect(options.some(option => option.value === "beta:shared")).toBe(true);
  h.input("sync-replacement-0", "beta:shared", "change");
  expect(h.button("应用同步").disabled).toBe(true);
  expect(h.page.node.textContent).toContain("running-task");
  expect(h.page.node.textContent).toContain("平台默认模型");
  h.dispose();
});

test("Agents sharing a removed model can choose independent replacements", async () => {
  const state = provision(); state.providers[1]!.models.push("extra");
  const h = await harness(p => p === "/provisions" ? state : p.endsWith("/discover") ? discovery({ usages: [{ modelId: "alpha:old", upstreamModel: "old", agents: [
    { agentId: "a", displayName: "Main", fields: ["modelId"], modelId: "alpha:old", backupModelId: null }, { agentId: "b", displayName: "Backup", fields: ["backupModelId"], modelId: "beta:other", backupModelId: "alpha:old" },
  ] }] }) : p === "/models" ? { catalog: { "beta:other": { provider: "beta", model: "other" }, "beta:extra": { provider: "beta", model: "extra" } } } : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  h.input("sync-replacement-0", "beta:other", "change");
  expect(h.button("应用同步").disabled).toBe(true);
  h.input("sync-replacement-1", "beta:extra", "change");
  await click(h, "应用同步"); await click(h, "确认");
  expect(h.calls.find(c => c.path.endsWith("/sync"))?.options.body.replacements).toEqual([
    { fromModelId: "alpha:old", toModelId: "beta:other", agentId: "a" }, { fromModelId: "alpha:old", toModelId: "beta:extra", agentId: "b" },
  ]); h.dispose();
});

test("other account references explain ownership and cannot be bypassed by selecting a replacement", async () => {
  const h = await harness(p => p.endsWith("/discover") ? discovery({ blockers: [{ modelId: "alpha:old", upstreamModel: "old", kind: "tenant_agent", id: "other-account/agent/a" }] }) : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  expect(h.page.node.textContent).toContain("所属账号");
  expect(h.button("应用同步").disabled).toBe(true);
  expect(h.calls.some(c => c.path.endsWith("/sync"))).toBe(false); h.dispose();
});

test("same-upstream aliases cannot become both the new primary and backup", async () => {
  const state = provision(); state.providers[0]!.models = ["main", "spare"]; state.providers[0]!.sharedModels = []; state.providers[1]!.models.push("extra");
  const agent = { agentId: "a", displayName: "Holmes", modelId: "alpha:main", backupModelId: "alpha:spare" };
  const h = await harness(p => p === "/provisions" ? state : p.endsWith("/discover") ? discovery({ missingModels: ["main", "spare"], usages: [
    { modelId: "alpha:main", upstreamModel: "main", agents: [{ ...agent, fields: ["modelId"] }] },
    { modelId: "alpha:spare", upstreamModel: "spare", agents: [{ ...agent, fields: ["backupModelId"] }] },
  ] }) : p === "/models" ? { catalog: { "beta:other": { provider: "beta", model: "other" }, "beta:alias": { provider: "beta", model: "other" }, "beta:extra": { provider: "beta", model: "extra" } } } : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  h.input("sync-replacement-0", "beta:other", "change"); h.input("sync-replacement-1", "beta:alias", "change");
  expect(h.button("应用同步").disabled).toBe(true);
  expect(h.page.node.textContent).toContain("主模型与备用模型不能相同");
  h.input("sync-replacement-1", "beta:extra", "change");
  expect(h.button("应用同步").disabled).toBe(false); h.dispose();
});

test("replacement cannot collide with the unaffected backup", async () => {
  const h = await harness(p => p.endsWith("/discover") ? discovery({ usages: [{ modelId: "alpha:old", upstreamModel: "old", agents: [
    { agentId: "a", displayName: "Holmes", fields: ["modelId"], modelId: "alpha:old", backupModelId: "beta:other" },
  ] }] }) : p === "/models" ? { catalog: { "beta:other": { provider: "beta", model: "other" } } } : undefined);
  await h.page.refresh(); await click(h, "同步模型"); h.input("sync-replacement-0", "beta:other", "change");
  expect(h.button("应用同步").disabled).toBe(true); h.dispose();
});

test("a default follower conflict explains how to resolve the backup collision", async () => {
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness(p => p.endsWith("/discover") ? discovery() : p.endsWith("/sync") ? Promise.reject(new h.window.testApiError(409, "platform_default_backup_collision", "")) : undefined);
  await h.page.refresh(); await click(h, "同步模型"); await click(h, "应用同步"); await click(h, "确认");
  expect(h.page.node.textContent).toContain("默认模型与已有备用模型冲突"); h.dispose();
});
test("provider deletion uses provisions and displays blocking references", async () => {
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness(p => p.endsWith("/delete-preview") ? discovery({models:[]}) : p.endsWith("/delete") ? Promise.reject(new h.window.testApiError(409, "platform_model_in_use", "", undefined, undefined, { references: [{ modelId: "alpha:old", kind: "agent", id: "agent-1" }] })) : undefined);
  await h.page.refresh(); await click(h, "删除供应商");
  await click(h, "迁移并删除供应商");
  expect(h.document.body.textContent).toContain("1 个模型"); await click(h, "确认");
  expect(h.calls.find(c => c.path.endsWith("/delete"))!.path).toBe("/provisions/providers/alpha/delete");
  expect(h.page.node.textContent).toContain("agent-1"); h.dispose();
});

test("deletion preview lists affected roles, selects replacements and never discovers upstream",async()=>{
  const h=await harness(p=>p.endsWith("/delete-preview") ? discovery({models:[],usages:[{modelId:"alpha:old",upstreamModel:"old",agents:[{agentId:"a",displayName:"Affected",fields:["backupModelId","memoryModelId"],modelId:"beta:other",backupModelId:"alpha:old"}]}]})
    : p==="/models" ? {catalog:{"alpha:old":{provider:"alpha",model:"old"},"beta:other":{provider:"beta",model:"other"},"beta:alias":{provider:"beta",model:"other"}}} : undefined);
  await h.page.refresh();await click(h,"删除供应商");
  expect(h.page.node.textContent).toContain("删除预览");
  expect(h.page.node.textContent).toContain("Affected");
  expect(h.page.node.textContent).toContain("备用模型");
  expect(h.page.node.textContent).toContain("记忆模型");
  expect(h.button("迁移并删除供应商").disabled).toBe(true);
  expect(h.byId("sync-replacement-0").children.some(o=>o.value==="alpha:old")).toBe(false);
  await click(h,"取消删除");
  expect(h.calls.some(c=>c.path.endsWith("/delete"))).toBe(false);
  expect(h.calls.some(c=>c.path.endsWith("/discover"))).toBe(false);
  h.dispose();
});

test("reviewed provider deletion sends selected migrations and removes the entire provider",async()=>{
  const h=await harness(p=>p.endsWith("/delete-preview") ? discovery({models:[],usages:[{modelId:"alpha:old",upstreamModel:"old",agents:[{agentId:"a",displayName:"Affected",fields:["modelId"],modelId:"alpha:old",backupModelId:null}]}]})
    : p==="/models" ? {catalog:{"alpha:old":{provider:"alpha",model:"old"},"beta:other":{provider:"beta",model:"other"}}} : undefined);
  await h.page.refresh();await click(h,"删除供应商");
  h.input("sync-replacement-0","beta:other","change");
  await click(h,"迁移并删除供应商");await click(h,"确认");
  expect(h.calls.find(c=>c.path.endsWith("/delete"))?.options.body).toEqual({revision:3,syncToken:"a".repeat(64),replacements:[{fromModelId:"alpha:old",toModelId:"beta:other",agentId:"a"}]});
  h.dispose();
});
test("late discovery cannot recreate a disposed preview", async () => {
  const gate = deferred(); const h = await harness(p => p.endsWith("/discover") ? gate.promise : undefined);
  await h.page.refresh(); await click(h, "同步模型"); h.dispose();
  gate.resolve(discovery()); await flush();
  expect(h.page.node.textContent).toBe("");
});

test("connection editing preserves blank credentials and manual model creation uses a revision", async () => {
  const h = await harness(); await h.page.refresh(); await click(h, "编辑连接");
  expect(h.byId("platform-provider-apiKey").value).toBe("");
  h.input("platform-provider-label", "Renamed"); await click(h, "保存");
  expect(h.calls.find(c => c.path === "/provisions/providers")).toMatchObject({ options: { body: { revision: 3, providerId: "alpha", label: "Renamed", models: ["old"], sharedModels: ["old"] } } });
  expect(h.calls.find(c => c.path === "/provisions/providers")!.options.body).not.toHaveProperty("apiKey");
  await click(h, "手动添加"); h.input("platform-model-model", "manual"); await click(h, "保存");
  expect(h.calls.find(c => c.path.endsWith("/sync"))).toMatchObject({ options: { body: { revision: 3, models: ["old", "manual"] } } }); h.dispose();
});

test("save-and-leave completes before selecting a different provider", async () => {
  const h = await harness(); await h.page.refresh(); await click(h, "编辑连接");
  h.input("platform-provider-label", "Renamed");
  h.page.node.querySelectorAll("button").find((n: any) => n.dataset.providerId === "beta")!.click(); await flush();
  await click(h, "保存并离开");
  expect(h.page.node.querySelector(".provider-detail")!.textContent).toContain("Beta");
  expect(h.page.isDirty()).toBe(false); h.dispose();
});

test("credential-bearing endpoint does not appear in the detail or editor", async () => {
  const state = provision(); state.providers[0]!.baseUrl = "https://user:hidden-password@alpha.test/v1?token=hidden-token";
  const h = await harness(p => p === "/provisions" ? state : undefined); await h.page.refresh();
  expect(h.page.node.textContent).not.toContain("hidden-password"); expect(h.page.node.textContent).not.toContain("hidden-token");
  await click(h, "编辑连接"); expect(h.byId("platform-provider-baseUrl").value).toBe(""); h.dispose();
});
