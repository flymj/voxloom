import { expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const client = import.meta.dir + "/../../src/admin/console/client";
const editorPath = "./features/connections/editor.ts";
const pagePath = "./features/connections/index.ts";
const channel = (provider = "dingtalk", connectionId = "c1") => ({ connectionId, provider, displayName: "Connection", clientId: provider === "pzone" ? "https://gateway.example" : "app", robotCode: "bot", enabled: false, revision: 4, secretGeneration: 2, healthState: "stopped", healthCheckedAt: 0, healthStale: false, defaultAgentId: null, streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" });
const receipt = (provider: string, body: any) => {
  const { expectedRevision, clientSecret: _secret, ...patch } = body;
  return { ...channel(provider), ...patch, revision: (expectedRevision ?? 0) + 1 };
};
async function editorModule() {
  // Assert the missing extraction rather than failing the test file's imports.
  expect(await Bun.file(client + "/features/connections/editor.ts").exists()).toBe(true);
  return import(client + "/features/connections/editor.ts");
}

test("shared definition preserves every provider's fields, initial values, body and receipt validation without owning completion", async () => {
  const { connectionEditorDefinition } = await editorModule();
  const { connectionFields, connectionBody, validateConnection } = await import(client + "/features/connections/model.ts");
  expect(typeof connectionEditorDefinition).toBe("function");
  for (const provider of ["dingtalk", "feishu", "workbench", "pzone"]) for (const editing of [false, true]) {
    const item = editing ? channel(provider) : undefined;
    const calls: any[] = [];
    const definition = connectionEditorDefinition({ provider, item, name: "Draft", hasWorkbench: () => false }, async (...args: any[]) => { calls.push(args); });
    expect(definition.id).toBe("connection");
    expect(definition.title).toBe(editing ? "连接设置" : "接入连接");
    expect(definition.saveLabel).toBe("保存连接");
    expect(definition.fields).toEqual(connectionFields(provider, editing));
    expect(definition.initial).toEqual(item ? { ...item, defaultAgentId: "" } : { displayName: "Draft" });
    expect(definition).not.toHaveProperty("onSaved");
    const draft = { ...(item ?? channel(provider)), displayName: "  Edited  ", clientSecret: "  private  " };
    expect(definition.validate(draft)).toBe(validateConnection(provider, draft));
    await definition.submit(draft);
    expect(calls).toHaveLength(1);
    const [path, body, method, parse] = calls[0];
    expect(path).toBe(editing ? "/channels/c1" : "/channels");
    expect(method).toBe(editing ? "PATCH" : "POST");
    expect(body).toEqual(connectionBody(provider, draft, item));
    const confirmed = receipt(provider, body);
    expect(parse(confirmed)).toEqual(confirmed);
    expect(() => parse({ ...confirmed, displayName: "Wrong" })).toThrow();
    expect(() => parse({ ...confirmed, provider: "outbound-robot" })).toThrow();
    if (editing) expect(() => parse({ ...confirmed, revision: item!.revision })).toThrow();
  }
  const singleton = connectionEditorDefinition({ provider: "workbench", hasWorkbench: () => true }, async () => {});
  expect(singleton.validate({ displayName: "Duplicate" })).toContain("单例");
  const pzone = connectionEditorDefinition({ provider: "pzone", hasWorkbench: () => false }, async () => {});
  expect(pzone.validate({ clientId: "https://gateway.example?token=secret", robotCode: "bot" })).toContain("网关");
});

test("shared definition evaluates the live workbench constraint at validation time, not construction", async () => {
  const { connectionEditorDefinition } = await editorModule();
  let exists = false, checks = 0;
  const definition = connectionEditorDefinition({ provider: "workbench", hasWorkbench: () => { checks++; return exists; } }, async () => {});
  expect(checks).toBe(0);
  expect(definition.validate({ displayName: "Workbench" })).toBeNull();
  expect(checks).toBe(1);
  exists = true;
  expect(definition.validate({ displayName: "Workbench" })).toContain("单例");
  expect(checks).toBe(2);
});

test("Resources clean workbench create survives refresh but checks newly loaded singleton before any POST", async () => {
  let exists = false;
  const h = await featureHarness(pagePath, "createConnectionsPage", async (path, options) => options?.method
    ? receipt("workbench", options.body)
    : path === "/channels" && exists ? [channel("workbench")] : []);
  await h.page.refresh(); h.button("接入连接").click(); await flush(); h.input("connection-provider", "workbench", "change");
  const form = h.byId("connection"), name = h.byId("connection-displayName");
  expect(h.page.isDirty()).toBe(false); expect(name.value).toBe("");
  exists = true; await h.page.refresh();
  expect(h.byId("connection")).toBe(form); expect(h.byId("connection-displayName")).toBe(name);
  expect(h.calls.filter(call => call.path === "/channels" && !call.options?.method)).toHaveLength(2);
  h.input("connection-displayName", "Duplicate"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toHaveLength(0);
  expect(h.document.body.textContent).toContain("工作台为单例，已有连接请使用设置。");
  expect(name.value).toBe("Duplicate"); expect(h.page.isDirty()).toBe(true);
  h.dispose();
});

test("Resources configure delegates to the extracted definition and retains its own epoch-fenced writer", async () => {
  const source = await Bun.file(client + "/features/connections/index.ts").text();
  expect(source).toContain("connectionEditorDefinition(");
  expect(source).not.toContain("fields: connectionFields(provider");
  expect(source).toContain("write(path, method, body, parse, c)");
  expect(source).not.toContain("接受最新状态");
});

type Harness = Awaited<ReturnType<typeof featureHarness>>;
const writes = (h: Harness) => h.calls.filter(call => call.options?.method);
async function setupContext(options: { provider?: string; connectionId?: string; onSaved?: (resource: any) => void | Promise<void> } = {}, request?: (path: string, options?: any) => Promise<unknown>) {
  expect(typeof (await editorModule()).createContextualConnectionEditor).toBe("function");
  const saved: any[] = [], provider = options.provider ?? "dingtalk";
  const h = await featureHarness(editorPath, "createContextualConnectionEditor", request ?? (async (_path, input) => input?.method ? receipt(provider, input.body) : []), false,
    [{ ...options, provider, onSaved: options.onSaved ?? ((resource: any) => { saved.push(resource); }) }]);
  return { ...h, saved };
}
function fillNew(h: Harness, provider = "dingtalk") {
  h.input("connection-displayName", "  New  ");
  if (provider !== "workbench") {
    h.input("connection-clientId", provider === "pzone" ? "https://gateway.example" : "appid");
    h.input("connection-clientSecret", "new-secret");
  }
  if (provider === "dingtalk" || provider === "pzone") h.input("connection-robotCode", "bot");
}
function fields(h: Harness) {
  const form = h.byId("connection");
  return form.querySelectorAll("input,select,textarea").map(control => ({ name: control.name, type: control.type, required: control.required, value: control.value }));
}

for (const provider of ["dingtalk", "feishu", "workbench", "pzone"]) for (const editing of [false, true]) test(`${provider} ${editing ? "edit" : "create"} renders and submits the same definition in Resources and contextual hosts`, async () => {
  const request = async (path: string, options?: any) => options?.method ? receipt(provider, options.body) : path === "/channels" && editing ? [channel(provider)] : [];
  const page = await featureHarness(pagePath, "createConnectionsPage", request);
  const contextual = await setupContext({ provider, ...(editing ? { connectionId: "c1" } : {}) }, request);
  await page.page.refresh();
  if (editing) (page.page.node.querySelectorAll("tr") as any[]).find(r => r.dataset.rowId === "c1")!.click(); else page.button("接入连接").click();
  await flush();
  if (!editing) page.input("connection-provider", provider, "change");
  await contextual.page.refresh();
  expect(fields(contextual)).toEqual(fields(page));
  expect(contextual.byId("connection").scrollIntoViewCalls).toEqual([]);
  expect(contextual.document.body.querySelector("#connection-provider")).toBeNull();
  for (const h of [page, contextual]) {
    if (editing) h.input("connection-displayName", "New"); else fillNew(h, provider);
    h.button("保存连接").click(); await flush();
  }
  expect(writes(contextual)).toEqual(writes(page));
  expect(contextual.saved).toEqual([{ resourceId: "c1", revision: editing ? 5 : 1 }]);
  expect(contextual.navigations).toEqual([]);
  page.dispose(); contextual.dispose();
});

test("new DingTalk uses only the captured user's owned-list GET and real POST contract, returning a public receipt only", async () => {
  const h = await setupContext({}, async (_path, options) => options?.method ? { ...receipt("dingtalk", options.body), token: "must-not-leave", clientSecret: "must-not-leave" } : []);
  expect(h.calls).toEqual([]); await h.page.refresh();
  expect(h.calls).toEqual([{ path: "/channels", options: undefined }]);
  fillNew(h); const secret = h.byId("connection-clientSecret"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/channels", options: { method: "POST", body: { provider: "dingtalk", displayName: "New", clientId: "appid", robotCode: "bot", clientSecret: "new-secret" } } }]);
  expect(h.saved).toEqual([{ resourceId: "c1", revision: 1 }]);
  expect(secret.value).toBe(""); expect(h.page.isDirty()).toBe(false);
  expect(h.calls.map(call => call.path)).toEqual(["/channels", "/channels"]);
  expect(h.document.body.querySelectorAll("select")).toEqual([]);
  expect(h.page.node.textContent).not.toContain("must-not-leave");
  expect(h.navigations).toEqual([]); h.dispose();
});

test("creation copy describes a background connection attempt, not readiness, when the server returns enabled true", async () => {
  // Test API receipt only: enabled does not establish a live provider transport.
  const h = await setupContext({}, async (_path, options) => options?.method ? { ...receipt("dingtalk", options.body), enabled: true, healthState: "stopped" } : []);
  await h.page.refresh(); fillNew(h); h.button("保存连接").click(); await flush();
  expect(h.saved).toEqual([{ resourceId: "c1", revision: 1 }]);
  expect(h.calls).toEqual([
    { path: "/channels", options: undefined },
    { path: "/channels", options: { method: "POST", body: { provider: "dingtalk", displayName: "New", clientId: "appid", robotCode: "bot", clientSecret: "new-secret" } } },
  ]);
  expect(h.page.node.textContent).toContain("新建连接后后台会尝试连接；保存不会绑定 Agent 或自动发送测试。");
  expect(h.page.node.textContent).not.toContain("自动启用");
  expect(h.page.node.textContent).not.toContain("已连接");
  expect(h.page.node.textContent).not.toContain("已就绪");
  h.dispose();
});

for (const enabled of [false, true]) test(`editing copy preserves existing enabled=${enabled} without extra enable or smoke mutations`, async () => {
  const h = await setupContext({ connectionId: "c1" }, async (_path, options) => options?.method ? { ...receipt("dingtalk", options.body), enabled } : [{ ...channel(), enabled }]);
  await h.page.refresh(); h.input("connection-displayName", "Edited"); h.button("保存连接").click(); await flush();
  expect(h.saved).toEqual([{ resourceId: "c1", revision: 5 }]);
  expect(h.calls.map(call => [call.path, call.options?.method])).toEqual([["/channels", undefined], ["/channels/c1", "PATCH"]]);
  expect(writes(h)[0]?.options.body).not.toHaveProperty("enabled");
  expect(h.page.node.textContent).toContain("保存会保留现有启用状态；不会绑定 Agent 或自动发送测试。");
  expect(h.page.node.textContent).not.toContain("新建连接后");
  h.dispose();
});

test("editing selects the exact owned ID, keeps blank secrets and sends the read revision, never an owner override", async () => {
  const id = "owned/id", original = { ...channel("feishu", id), revision: 12, secretGeneration: 6, clientSecret: "server-secret" };
  const h = await setupContext({ provider: "feishu", connectionId: id }, async (_path, options) => options?.method ? { ...receipt("feishu", options.body), connectionId: id } : [channel("feishu", "other"), original]);
  await h.page.refresh(); expect(h.byId("connection-clientSecret").value).toBe("");
  expect(h.page.node.textContent).toContain("修订 12"); expect(h.page.node.textContent).toContain("凭据版本 6");
  h.input("connection-displayName", "Edited"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/channels/owned%2Fid", options: { method: "PATCH", body: { expectedRevision: 12, displayName: "Edited", clientId: "app", streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" } } }]);
  expect(h.saved).toEqual([{ resourceId: id, revision: 13 }]); h.dispose();
});

for (const [label, response] of Object.entries({ missing: {}, null: null, wrongProvider: { ...channel("feishu"), revision: 5 }, wrongId: { ...channel("dingtalk", "wrong"), revision: 5 }, stale: channel(), unsafeRevision: { ...channel(), revision: Number.MAX_SAFE_INTEGER + 1 }, missingVersion: { ...channel(), revision: 5, secretGeneration: undefined }, wrongName: { ...channel(), revision: 5, displayName: "Wrong" } })) test(`invalid ${label} mutation receipt fences retries and never calls onSaved`, async () => {
  const h = await setupContext({ connectionId: "c1" }, async (_path, options) => options?.method ? response : [channel()]);
  await h.page.refresh(); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
  expect(h.saved).toEqual([]); expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-clientSecret").value).toBe("");
  expect(h.page.node.textContent).toContain("结果未知");
  h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});

for (const failure of [new Error("network-private-token"), { status: 409 }, { status: 401 }]) test(`unknown or CAS write failure ${String(failure)} requires an explicit read and review before accepting a new revision`, async () => {
  let attempts = 0, revision = 4;
  const h = await setupContext({ connectionId: "c1" }, async (_path, options) => {
    if (!options?.method) return [{ ...channel(), revision, secretGeneration: 7 }];
    if (++attempts === 1) throw failure;
    return receipt("dingtalk", options.body);
  });
  await h.page.refresh(); const oldName = h.input("connection-displayName", "Draft"), oldSecret = h.input("connection-clientSecret", "private");
  h.button("保存连接").click(); await flush();
  expect(oldSecret.value).toBe(""); expect(oldName.value).toBe("Draft"); expect(h.saved).toEqual([]);
  revision = 9; await h.page.refresh();
  expect(oldName.value).toBe("Draft"); expect(h.page.isDirty()).toBe(true);
  h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1);
  h.button("重新读取并接受最新状态").click(); await flush();
  expect(h.document.body.textContent).toContain("修订 9"); expect(h.document.body.textContent).toContain("凭据版本 7");
  h.button("继续编辑").click(); await flush(); expect(oldName.value).toBe("Draft");
  h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1);
  h.button("重新读取并接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush();
  expect(oldName.value).toBe(""); expect(oldSecret.value).toBe(""); expect(oldSecret.isConnected).toBe(false);
  expect(h.byId("connection-displayName").value).toBe("Connection"); expect(h.page.isDirty()).toBe(false);
  h.input("connection-displayName", "Accepted"); h.button("保存连接").click(); await flush();
  expect(writes(h)[1]?.options.body.expectedRevision).toBe(9); expect(h.saved).toEqual([{ resourceId: "c1", revision: 10 }]);
  expect(h.page.node.textContent).not.toContain("network-private-token"); h.dispose();
});

test("unknown creation never infers a saved connection from matching provider/name or silently accepts a refresh", async () => {
  let created = false;
  const h = await setupContext({}, async (_path, options) => {
    if (!options?.method) return created ? [{ ...channel("dingtalk", "possibly-created"), displayName: "New" }] : [];
    created = true; return {};
  });
  await h.page.refresh(); fillNew(h); h.button("保存连接").click(); await flush();
  await h.page.refresh(); expect(h.saved).toEqual([]); expect(h.byId("connection-displayName").value).toBe("  New  ");
  h.input("connection-clientSecret", "retyped"); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1);
  const leaving = h.page.beforeLeave(); await flush();
  expect(h.document.body.textContent).toContain("可能已在服务端完成"); expect(h.document.body.textContent).not.toContain("保存并离开");
  h.button("留在此处核对").click(); expect(await leaving).toBe(false);
  h.button("重新读取并接受最新状态").click(); await flush();
  expect(h.document.body.textContent).toContain("possibly-created"); expect(h.document.body.textContent).toContain("重复创建");
  h.button("放弃草稿并接受").click(); await flush();
  expect(h.byId("connection-displayName").value).toBe(""); expect(h.saved).toEqual([]); expect(writes(h)).toHaveLength(1);
  h.dispose();
});

test("a validated creation whose parent callback fails stays saved; explicit recovery repeats only the public callback", async () => {
  const delivered: any[] = [];
  const h = await setupContext({ onSaved: async resource => { delivered.push(resource); if (delivered.length === 1) throw Error("parent-secret"); } });
  await h.page.refresh(); fillNew(h); h.button("保存连接").click(); await flush();
  expect(delivered).toEqual([{ resourceId: "c1", revision: 1 }]); expect(h.page.node.textContent).toContain("连接已保存");
  expect(h.page.node.textContent).not.toContain("parent-secret"); expect(h.page.isDirty()).toBe(false);
  h.button("保存连接").click(); await h.page.refresh(); expect(writes(h)).toHaveLength(1);
  expect(h.page.isBusy()).toBe(false); expect(h.button("使用已保存连接").disabled).toBe(false);
  h.button("使用已保存连接").click(); await flush();
  expect(delivered).toEqual([{ resourceId: "c1", revision: 1 }, { resourceId: "c1", revision: 1 }]);
  expect(writes(h)).toHaveLength(1); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});

for (const invalidate of ["dispose", "scope", "guard"]) test(`late mutation after ${invalidate} cannot deliver or keep secret DOM values`, async () => {
  const pending = deferred<unknown>(); const h = await setupContext({}, async (_path, options) => options?.method ? pending.promise : []);
  await h.page.refresh(); fillNew(h); const controls = h.byId("connection").querySelectorAll("input"), oldSave = h.button("保存连接");
  oldSave.click(); await flush(); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  if (invalidate === "dispose") h.page.dispose();
  if (invalidate === "scope") h.context.isCurrent = () => false;
  if (invalidate === "guard") h.context.guard = () => { throw Error("stale"); };
  expect(await h.page.beforeLeave()).toBe(true);
  h.page.dispose(); expect(h.page.isBusy()).toBe(false); expect(h.page.isDirty()).toBe(false);
  expect(controls.every(control => control.value === "")).toBe(true);
  pending.resolve(receipt("dingtalk", writes(h)[0]!.options.body)); await flush(); oldSave.click(); await flush();
  expect(h.saved).toEqual([]); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toBe(""); h.dispose();
});

test("late owned-list read after disposal never mounts another editor", async () => {
  const pending = deferred<unknown>(), h = await setupContext({}, () => pending.promise);
  const refresh = h.page.refresh(); h.page.dispose(); pending.resolve([channel()]); await refresh;
  expect(h.page.node.textContent).toBe(""); expect(h.page.node.querySelector("form")).toBeNull(); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});

for (const session of [{ status: "ready", operator: false, user: null, busy: false }, { status: "ready", operator: false, user: { enabled: false }, busy: false }, { status: "ready", operator: false, user: { enabled: true }, busy: true }, { status: "signed_out", operator: false, user: null, busy: false }]) test(`non-writable session cannot create a connection: ${JSON.stringify(session)}`, async () => {
  const h = await setupContext(); h.context.session = session; await h.page.refresh();
  if (h.page.node.querySelector("form")) { fillNew(h); h.button("保存连接").click(); h.byId("connection").dispatch("submit"); }
  await flush(); expect(writes(h)).toHaveLength(0); expect(h.saved).toEqual([]); h.dispose();
});

test("becoming read-only after typing is checked at submission, not only at mount", async () => {
  const h = await setupContext(); await h.page.refresh(); fillNew(h); h.context.session = { status: "ready", operator: false, user: { enabled: false }, busy: false };
  h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.saved).toEqual([]); h.dispose();
});

for (const rows of [[], [channel("dingtalk", "other")], [channel("feishu")]]) test(`missing or different-provider ID never falls back to creation: ${JSON.stringify(rows)}`, async () => {
  const h = await setupContext({ connectionId: "c1" }, async () => rows); await h.page.refresh();
  expect(h.page.node.querySelector("form")).toBeNull(); expect(h.page.node.textContent).toContain("无法编辑");
  expect(h.calls).toEqual([{ path: "/channels", options: undefined }]); expect(h.saved).toEqual([]); h.dispose();
});

test("invalid outbound provider cannot be selected, and fixed-provider creation never adopts another listed connection", async () => {
  const invalid = await setupContext({ provider: "dingtalk-webhook" }); await invalid.page.refresh(); expect(invalid.page.node.querySelector("form")).toBeNull(); expect(writes(invalid)).toEqual([]); invalid.dispose();
  const h = await setupContext({}, async (_path, options) => options?.method ? receipt("dingtalk", options.body) : [channel("feishu"), channel("dingtalk", "same-provider")]);
  await h.page.refresh(); expect(h.byId("connection-displayName").value).toBe(""); fillNew(h); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]?.path).toBe("/channels"); expect(writes(h)[0]?.options.body.provider).toBe("dingtalk"); h.dispose();
});

test("dirty refresh preserves the live form until explicit acceptance; leave honors stay and discard", async () => {
  const h = await setupContext({ connectionId: "c1" }, async () => [channel()]); await h.page.refresh();
  const name = h.input("connection-displayName", "Draft"), secret = h.input("connection-clientSecret", "private");
  await h.page.refresh(); expect(h.byId("connection-displayName")).toBe(name); expect(name.value).toBe("Draft"); expect(secret.value).toBe("private");
  let leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  leaving = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); expect(await leaving).toBe(true);
  expect(secret.value).toBe(""); expect(writes(h)).toHaveLength(0); h.dispose();
});

test("contextual workbench singleton validation is derived from the owned list", async () => {
  const h = await setupContext({ provider: "workbench" }, async () => [channel("workbench")]); await h.page.refresh();
  h.input("connection-displayName", "Duplicate"); h.button("保存连接").click(); await flush(); expect(writes(h)).toEqual([]); expect(h.page.node.textContent).toContain("单例"); h.dispose();
});
