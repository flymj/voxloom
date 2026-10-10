import { expect, test } from "bun:test";
import { fakeAgent, harness, tick } from "./support/app-harness.ts";

async function desk() {
  const h = await harness({ agents: [fakeAgent(), fakeAgent({ agentId: "second", displayName: "Second" })], transport(path, init) {
    if (init.method === "GET" && ["/channels", "/conversations/discovered", "/installations", "/knowledge/visible"].some(suffix => path.endsWith(suffix))) return Promise.resolve(Response.json([]));
    return undefined;
  } });
  await h.login(); await tick();
  return h;
}
const choice = (h: Awaited<ReturnType<typeof desk>>, name: string) => h.root.querySelectorAll("button").find(node => node.className.startsWith("agent-config-choice") && node.querySelector("strong")?.textContent === name)!;

test("participant desk combines common controls with owned bindings and folds advanced fields", async () => {
  const h = await desk();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  for (const id of ["agent-search", "field-service-portrait", "field-modelId", "field-capability-exec", "workspace-connection"]) expect(h.document.getElementById(id)).toBeTruthy();
  expect(h.root.textContent).toContain("会话与代码仓库");
  expect(h.root.textContent).not.toContain("真实任务执行尚未接入");
  expect(h.root.querySelectorAll("details").map(node => node.querySelector("summary")?.textContent)).toContain("高级设置");
  expect(h.calls.filter((call: { path: string; init: { method?: string } }) => call.init.method !== "GET" && !call.path.includes("/auth/"))).toHaveLength(0);
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("switching Agents protects dirty config and retains the live form on Stay", async () => {
  const h = await desk();
  h.input("field-displayName", "Unsaved name");
  choice(h, "Second").click(); await tick(); h.button("继续编辑").click(); await tick();
  expect(h.document.getElementById("field-displayName")!.value).toBe("Unsaved name");
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  choice(h, "Second").click(); await tick(); h.button("放弃并离开").click(); await tick();
  expect(h.location.hash).toBe("#agents/second/edit");
  expect(h.document.getElementById("field-displayName")!.value).toBe("Second");
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("desk saves model/profile through existing Agent revision then refreshes bindings", async () => {
  const h = await desk();
  h.input("field-displayName", "Saved name"); h.input("field-service-portrait", "fox", "change");
  h.button("保存配置").click(); await tick(); await tick();
  const patch = h.calls.find((call: { init: { method?: string } }) => call.init.method === "PATCH")!;
  expect(patch.body).toMatchObject({ expectedRevision: 3, displayName: "Saved name", serviceProfile: { portrait: "fox" } });
  expect(h.document.getElementById("field-displayName")!.value).toBe("Saved name");
  expect(h.root.textContent).toContain("配置已同步");
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("new Agent stays editable when save-and-continue validation refuses incomplete input", async () => {
  const h = await desk(); h.button("创建 Agent").click(); await tick();
  h.button("保存并继续配置").click(); await tick();
  const name = h.byId("field-displayName");
  expect(name.ancestors().some(node => node.hidden)).toBe(false);
  expect(h.byId("field-modelId").ancestors().some(node => node.hidden)).toBe(false);
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("desk enable/disable control persists revision and refreshes editor", async () => {
  const h = await desk(); h.button("停用 Agent").click(); await tick(); h.button("确认停用").click(); await tick(); await tick();
  expect(h.calls.some(call => call.path.endsWith("/disable"))).toBe(true);
  expect(h.root.textContent).toContain("启用 Agent");
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("binding timer preserves external busy lock throughout an enable/disable request", async () => {
  let resolve!: (response: Response) => void;
  const gate = new Promise<Response>(done => { resolve = done; });
  const h = await harness({ transport(path) {
    if (path.endsWith("/disable")) return gate;
    if (["/channels", "/conversations/discovered", "/installations"].some(suffix => path.endsWith(suffix))) return Promise.resolve(Response.json([]));
    return undefined;
  } });
  await h.login(); h.button("停用 Agent").click(); await tick(); h.button("确认停用").click(); await tick();
  await new Promise(done => setTimeout(done, 300));
  expect(h.byId("field-displayName").ancestors().find(node => node.tagName.toLowerCase() === "fieldset")!.disabled).toBe(true);
  resolve(Response.json(fakeAgent({ enabled: false, revision: 4 }))); await tick(); await tick();
  expect(h.byId("field-displayName").ancestors().find(node => node.tagName.toLowerCase() === "fieldset")!.disabled).toBe(false);
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test.each(["pzone", "workbench", "feishu"])("desk binds owned %s conversations without assuming DingTalk", async provider => {
  const connection = { connectionId: "own", provider, displayName: "Own channel", clientId: "fixture", robotCode: "fixture", enabled: true, revision: 1, secretGeneration: 1, healthState: "ready", healthStale: false, healthCheckedAt: 1, defaultAgentId: null, streamingCardTemplateId: null, codingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null };
  const conversation = { provider, connectionId: "own", conversationId: "conversation", displayName: "Owned conversation", conversationKind: "group", firstSeenAt: 1, lastSeenAt: 2 };
  const h = await harness({ transport(path, init) {
    if (init.method === "GET") {
      if (path.endsWith("/channels")) return Promise.resolve(Response.json([connection]));
      if (path.endsWith("/conversations/discovered")) return Promise.resolve(Response.json([conversation]));
      if (["/installations", "/coding-workspaces"].some(suffix => path.endsWith(suffix))) return Promise.resolve(Response.json([]));
    }
    return undefined;
  } });
  await h.login(); await tick();
  h.input("workspace-connection", "own", "change"); await tick();
  h.input("workspace-conversation", "conversation", "change"); await tick();
  h.button("配置此会话").click(); await tick(); await tick();
  expect(h.document.getElementById("installation-agentRevisionPolicy")).toBeTruthy();
  expect(h.root.textContent).not.toContain("Unavailable binding context");
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});

test("能力说明 sits in the common area with its audience hint; the other profile fields stay in the 服务介绍 fold", async () => {
  const h = await desk();
  const intro = h.document.getElementById("field-service-intro")!;
  const chain = intro.ancestors();
  expect(chain.some((node: any) => node.className === "agent-common-grid")).toBe(true);
  const row = chain.find((node: any) => node.className === "field")!;
  expect(row.textContent).toContain("能力说明"); expect(row.textContent).toContain("说明擅长什么、能完成什么、通常交付什么；成员和团队会看到");
  expect(h.root.textContent).not.toContain("服务简介");
  const fold = h.root.querySelectorAll("details").find(node => node.querySelector("summary")?.textContent === "服务介绍")!;
  expect(fold.querySelectorAll("*").some(node => node.id === "field-service-intro")).toBe(false);
  for (const id of ["field-service-specialty", "field-service-tagline", "field-service-example"]) expect(fold.querySelectorAll("*").some(node => node.id === id)).toBe(true);
  h.input("field-service-intro", "擅长梳理需求"); expect(h.document.getElementById("field-service-intro")!.value).toBe("擅长梳理需求");
  h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
});
