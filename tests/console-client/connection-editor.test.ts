import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const client = import.meta.dir + "/../../src/admin/console/client";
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
  expect(h.calls.filter(call => call.options?.method)).toHaveLength(0);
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
function fillNew(h: Harness, provider = "dingtalk") {
  h.input("connection-displayName", "  New  ");
  if (provider !== "workbench") {
    h.input("connection-clientId", provider === "pzone" ? "https://gateway.example" : "appid");
    h.input("connection-clientSecret", "new-secret");
  }
  if (provider === "dingtalk" || provider === "pzone") h.input("connection-robotCode", "bot");
}

for (const provider of ["dingtalk", "feishu", "workbench", "pzone"]) for (const editing of [false, true]) test(`Resources submits the ${provider} ${editing ? "edit" : "create"} form`, async () => {
  const item = editing ? channel(provider) : undefined;
  const h = await featureHarness(pagePath, "createConnectionsPage", async (path, options) => options?.method
    ? receipt(provider, options.body)
    : path === "/channels" && item ? [item] : []);
  try {
    await h.page.refresh();
    if (editing) h.page.node.querySelector('tr[data-row-id="c1"]')!.click();
    else h.button("接入连接").click();
    await flush();
    if (!editing) h.input("connection-provider", provider, "change");
    if (editing) h.input("connection-displayName", "New");
    else fillNew(h, provider);
    h.button("保存连接").click();
    await flush();
    const writes = h.calls.filter(call => call.options?.method);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      path: editing ? "/channels/c1" : "/channels",
      options: { method: editing ? "PATCH" : "POST", body: { displayName: "New", ...(item ? { expectedRevision: item.revision } : {}) } },
    });
  } finally {
    h.dispose();
  }
});
