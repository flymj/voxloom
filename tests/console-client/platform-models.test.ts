import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";

const provision = () => ({ revision: 3, providers: [
  { providerId: "alpha", label: "Alpha", baseUrl: "https://alpha.test/v1", apiFormat: "openai", apiKeyConfigured: true, models: ["old"], sharedModels: ["old"] },
  { providerId: "beta", label: "Beta", baseUrl: "https://beta.test/v1", apiFormat: "anthropic", apiKeyConfigured: false, models: ["other"], sharedModels: [] },
] });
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
test("model synchronization previews before applying through provisions and keeps missing models", async () => {
  const h = await harness(p => p.endsWith("/discover") ? { providerId: "alpha", revision: 3, models: ["new"], missingModels: ["old"] } : undefined);
  await h.page.refresh(); await click(h, "同步模型");
  expect(h.page.node.textContent).toContain("同步预览");
  expect(h.calls.filter(c => c.path.endsWith("/sync"))).toHaveLength(0);
  await click(h, "应用同步"); await click(h, "确认");
  expect(h.calls.find(c => c.path.endsWith("/sync"))).toMatchObject({ path: "/provisions/providers/alpha/sync", options: { body: { revision: 3, models: ["old", "new"] } } });
  expect(h.calls.some(c => c.path.startsWith("/models/providers"))).toBe(false); h.dispose();
});
test("provider deletion uses provisions and displays blocking references", async () => {
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness(p => p.endsWith("/delete") ? Promise.reject(new h.window.testApiError(409, "platform_model_in_use", "", undefined, undefined, { references: [{ modelId: "alpha:old", kind: "agent", id: "agent-1" }] })) : undefined);
  await h.page.refresh(); await click(h, "删除供应商");
  expect(h.document.body.textContent).toContain("1 个模型"); await click(h, "确认");
  expect(h.calls.find(c => c.path.endsWith("/delete"))!.path).toBe("/provisions/providers/alpha/delete");
  expect(h.page.node.textContent).toContain("agent-1"); h.dispose();
});
test("late discovery cannot recreate a disposed preview", async () => {
  const gate = deferred(); const h = await harness(p => p.endsWith("/discover") ? gate.promise : undefined);
  await h.page.refresh(); await click(h, "同步模型"); h.dispose();
  gate.resolve({ providerId: "alpha", revision: 3, models: ["new"], missingModels: ["old"] }); await flush();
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
