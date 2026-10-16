import { expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const client = import.meta.dir + "/../../src/admin/console/client";
const editorPath = "./features/installations/editor.ts";
const agent = { agentId: "a1", displayName: "Owned Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: ["agent-only-kb"] };
const connection = { connectionId: "c1", provider: "dingtalk", displayName: "Owned connection", enabled: false, revision: 4, healthState: "stopped" };
const conversation = { provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Owned group", conversationKind: "group" };
const workspaces = [1, 2].map(n => ({ codingWorkspaceId: "w" + n, displayName: "Owned repo " + n, enabled: true }));
const installation = { installationId: "i1", workspaceId: "history1", knowloomKb: null, provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "paused", enabled: false, revision: 7, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2, repositoryBindings: [{ bindingId: "b1", ordinal: 0, revision: 1, codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }], codingWorkspaceId: "w1", dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccessEnabled: false };
function receipt(body: any, current: any = installation) {
  const { expectedRevision, ...fields } = body;
  const bindings = fields.repositoryBindings.map((binding: any, ordinal: number) => ({ bindingId: "b" + ordinal, ordinal, revision: 1, ...binding }));
  return { ...current, ...fields, revision: (expectedRevision ?? 0) + 1, state: "active", enabled: true, repositoryBindings: bindings, codingWorkspaceId: bindings.find((binding: any) => binding.isDefault)?.codingWorkspaceId ?? null };
}
async function editorModule() {
  expect(await Bun.file(client + "/features/installations/editor.ts").exists()).toBe(true);
  return import(client + "/features/installations/editor.ts");
}

for (const editing of [false, true]) test(`shared binding definition uses existing model body and receipt contract (${editing ? "edit" : "new"})`, async () => {
  const { installationEditorDefinition } = await editorModule();
  const { bindingBody, parseInstallationMutation } = await import(client + "/features/installations/model.ts");
  const item = editing ? installation : undefined, calls: any[] = [];
  const definition = installationEditorDefinition({ agents: [agent], workspaces, item, conversations: () => [conversation], installations: () => editing ? [installation] : [], preselect: conversation }, async (...args: any[]) => { calls.push(args); });
  expect(definition.id).toBe("installation"); expect(definition.saveLabel).toBe("保存绑定");
  expect(definition).not.toHaveProperty("onSaved");
  expect(definition.fields.some((field: any) => field.key.startsWith("kb-") || field.section === "kbs")).toBe(false);
  expect(definition.initial["repository-w1"]).toBe(editing ? "read_only" : "off");
  expect(definition.initial.pinnedAgentRevision).toBe(editing ? "2" : "");
  expect(definition.pinChoices("a1").map((choice: string[]) => choice[0])).toEqual(editing ? ["2", "9"] : ["9"]);
  const values = { ...definition.initial, agentId: "a1", agentRevisionPolicy: "pinned", pinnedAgentRevision: editing ? "2" : "9", dreamTimeOverride: "none" };
  expect(definition.validate(values)).toBeNull(); await definition.submit(values);
  const [path, body, parse] = calls[0];
  expect(path).toBe(editing ? "/installations/i1/rebind" : "/installations/bind");
  expect(body).toEqual(bindingBody(values, workspaces, [agent], item));
  const { expectedRevision: _revision, ...fields } = body;
  const expected = { ...(item ? { installationId: item.installationId, revision: item.revision } : {}), connectionId: "c1", conversationId: "g1", fields };
  const value = receipt(body);
  expect(parse(value)).toEqual(parseInstallationMutation(value, expected));
  for (const bad of [{}, { ...value, workspaceId: undefined }, { ...value, connectionId: "foreign" }, { ...value, repositoryBindings: [{}] }, { ...value, agentId: "wrong" }, { ...value, revision: editing ? 7 : 0 }]) expect(() => parse(bad)).toThrow();
  for (const patch of [{ agentId: "foreign" }, { pinnedAgentRevision: "8" }, { dreamTimeOverride: "25:00" }, { "repository-w1": "checkout" }]) {
    let expectedError = "";
    try { bindingBody({ ...values, ...patch }, workspaces, [agent], item); } catch (error) { expectedError = (error as Error).message; }
    expect(expectedError).not.toBe(""); expect(definition.validate({ ...values, ...patch })).toBe(expectedError);
  }
});

test("shared definition preserves unavailable prior grants until explicit revocation, including legacy grants", async () => {
  const { installationEditorDefinition } = await editorModule();
  for (const legacy of [false, true]) {
    const definition = installationEditorDefinition({ agents: [agent], workspaces: [], item: { ...installation, ...(legacy ? { repositoryBindings: undefined } : {}) }, conversations: () => [], installations: () => [] }, async () => {});
    expect(definition.initial["repository-w1"]).toBe("unavailable");
    expect(definition.fields.find((f: any) => f.key === "repository-w1").options.map((o: string[]) => o[0])).toEqual(["unavailable", "off"]);
    expect(definition.validate(definition.initial)).toContain("显式收回");
    expect(definition.validate({ ...definition.initial, "repository-w1": "off" })).toBeNull();
  }
});

test("shared definition checks live discovery and bindings, not only its initial picker", async () => {
  const { installationEditorDefinition } = await editorModule();
  let found = [conversation], rows: any[] = [];
  const definition = installationEditorDefinition({ agents: [agent], workspaces: [], conversations: () => found, installations: () => rows, preselect: conversation }, async () => {});
  const values = { ...definition.initial, agentId: "a1" };
  expect(definition.validate(values)).toBeNull();
  rows = [installation]; expect(definition.validate(values)).toContain("已有绑定");
  rows = []; found = []; expect(definition.validate(values)).toContain("已发现会话");
});

test("Resources invokes the shared definition while retaining knowledge PATCH and its own writer", async () => {
  const source = await Bun.file(client + "/features/installations/binding.ts").text();
  expect(source).toContain('from "./editor.ts"'); expect(source).toContain("installationEditorDefinition(");
  expect(source).not.toContain("bindingBody("); expect(source).not.toContain("pinVersions(");
  expect(source).toContain("write(path, body, parse)"); expect(source).toContain("parseAgentKnowledgePatch");
  // The page itself owns neither the definition nor a duplicate of the binding contract.
  const page = await Bun.file(client + "/features/installations/index.ts").text();
  expect(page).not.toContain("bindingBody("); expect(page).not.toContain("接受最新状态");
});

test("Resources detail form still validates against newly loaded Agents after a clean refresh", async () => {
  let enabled = true;
  const item = { ...installation, repositoryBindings: [], codingWorkspaceId: null };
  const h = await featureHarness("./features/installations/index.ts", "createInstallationsPage", async (path, input) => input?.method ? receipt(input.body, item)
    : path === "/installations" ? [item] : path === "/agents" ? [{ ...agent, enabled, knowloomKbs: [] }] : path === "/conversations/discovered" ? [conversation] : []);
  try {
    await h.page.refresh(); (h.page.node.querySelectorAll("tr") as any[]).find(r => r.dataset.rowId === JSON.stringify(["c1", "g1"]))!.click(); await flush();
    expect(h.page.isDirty()).toBe(false); enabled = false; await h.page.refresh(); await flush();
    h.button("保存绑定").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toEqual([]);
  } finally { h.dispose(); }
});

type Harness = Awaited<ReturnType<typeof featureHarness>>;
const writes = (h: Harness) => h.calls.filter(call => call.options?.method);
async function setupContext(options: any = {}, overrides: Record<string, unknown> = {}, write?: (path: string, input: any) => Promise<unknown>) {
  expect(typeof (await editorModule()).createContextualInstallationEditor).toBe("function");
  const saved: any[] = [];
  const data: Record<string, unknown> = { "/agents": [agent], "/channels": [connection], "/conversations/discovered": [conversation], "/installations": options.installationId === undefined ? [] : [installation], "/coding-workspaces": workspaces, ...overrides };
  const h = await featureHarness(editorPath, "createContextualInstallationEditor", async (path, input) => {
    if (input?.method) return write ? write(path, input) : receipt(input.body);
    if (!Object.hasOwn(data, path)) throw new Error("Unexpected request " + path);
    return data[path];
  }, false, [{ agentId: "a1", connectionId: "c1", conversationId: "g1", ...options, onSaved: options.onSaved ?? ((value: any) => { saved.push(value); }) }]);
  return { ...h, data, saved };
}

// Request fixtures only: no provider connection, smoke/send, or live-server claims.
test("contextual new binding reads owned lists and saves no implicit authority or Agent knowledge", async () => {
  const h = await setupContext();
  try {
    expect(h.calls).toEqual([]); await h.page.refresh();
    expect(h.calls.map(c => c.path).sort()).toEqual(Object.keys(h.data).sort());
    expect(h.page.node.querySelector("dialog")).toBeNull();
    expect(h.byId("installation").scrollIntoViewCalls).toEqual([]);
    for (const [key, label] of [["agentId", "Owned Agent"], ["connectionId", "Owned connection"], ["conversationId", "Owned group"]]) {
      const field = h.byId("installation-" + key); expect(field.disabled).toBe(true); expect(field.options.map(o => o.textContent)).toEqual([label!]);
    }
    expect(h.page.node.querySelectorAll("input").some((n: any) => n.type === "checkbox" || n.type === "password")).toBe(false);
    expect(h.page.node.textContent).toContain("知识能力由 Agent"); expect(h.page.node.textContent).toContain("启用状态");
    expect(h.page.node.textContent).not.toContain("agent-only-kb");
    expect(h.byId("installation-repository-w1").value).toBe("off");
    h.button("保存绑定").click(); await flush();
    expect(writes(h)).toEqual([{ path: "/installations/bind", options: { method: "POST", body: { connectionId: "c1", conversationId: "g1", agentId: "a1", agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [], dreamTimeOverride: null, expectedRevision: null } } }]);
    expect(h.saved).toEqual([{ resourceId: "i1", revision: 1 }]); expect(Object.isFrozen(h.saved[0])).toBe(true);
    expect(h.page.isDirty()).toBe(false); expect(h.navigations).toEqual([]); expect(h.calls).toHaveLength(6);
  } finally { h.dispose(); }
});

test("contextual fixed target ignores forged DOM identifiers, including other owned targets", async () => {
  const options = { agentId: "a1", connectionId: "c1", conversationId: "g1" };
  const h = await setupContext(options, { "/agents": [agent, { ...agent, agentId: "a2" }], "/channels": [connection, { ...connection, connectionId: "c2" }], "/conversations/discovered": [conversation, { ...conversation, connectionId: "c2", conversationId: "g2" }] });
  try {
    await h.page.refresh(); options.agentId = "a2";
    for (const [key, value] of [["agentId", "a2"], ["connectionId", "c2"], ["conversationId", "g2"]]) { const control = h.input("installation-" + key, value!, "change"); control.disabled = false; }
    h.button("保存绑定").click(); await flush();
    expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body).toMatchObject({ agentId: "a1", connectionId: "c1", conversationId: "g1", repositoryBindings: [] });
  } finally { h.dispose(); }
});

for (const upgrade of [false, true]) test(`contextual edit uses exact installation CAS and ${upgrade ? "explicit current" : "prior pinned"} revision`, async () => {
  const h = await setupContext({ installationId: "i1" });
  try {
    await h.page.refresh(); expect(h.byId("installation-pinnedAgentRevision").options.map(o => o.value)).toEqual(["2", "9"]);
    expect(h.byId("installation-pinnedAgentRevision").value).toBe("2");
    if (upgrade) h.input("installation-pinnedAgentRevision", "9", "change");
    h.input("installation-agentId", "foreign", "change"); h.input("installation-connectionId", "foreign", "change");
    h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush();
    expect(writes(h)).toEqual([{ path: "/installations/i1/rebind", options: { method: "POST", body: { agentId: "a1", agentRevisionPolicy: "pinned", pinnedAgentRevision: upgrade ? 9 : 2, repositoryBindings: [{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }], dreamTimeOverride: "none", expectedRevision: 7 } } }]);
    expect(h.saved).toEqual([{ resourceId: "i1", revision: 8 }]);
  } finally { h.dispose(); }
});

test("contextual explicit repository modes require a selected default and validate dream and pin through the model", async () => {
  const h = await setupContext();
  try {
    await h.page.refresh(); h.input("installation-repository-w1", "checkout", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-repository-w1", "read_only", "change"); h.input("installation-repository-w2", "controlled_write", "change");
    h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-defaultRepositoryId", "foreign", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-defaultRepositoryId", "w2", "change"); h.input("installation-dreamTimeOverride", "25:00"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-dreamTimeOverride", "08:30"); h.input("installation-agentRevisionPolicy", "pinned", "change"); h.input("installation-pinnedAgentRevision", "8", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-pinnedAgentRevision", "9", "change"); h.button("保存绑定").click(); await flush();
    expect(writes(h)[0]?.options.body).toMatchObject({ repositoryBindings: [{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: false }, { codingWorkspaceId: "w2", accessMode: "controlled_write", isDefault: true }], dreamTimeOverride: "08:30", pinnedAgentRevision: 9 });
    expect(writes(h)[0]?.options.body).not.toHaveProperty("codingWorkspaceId"); expect(writes(h)).toHaveLength(1);
  } finally { h.dispose(); }
});

for (const mode of ["missing", "disabled", "legacy"]) test(`contextual ${mode} prior repository requires explicit revocation`, async () => {
  const h = await setupContext({ installationId: "i1" }, { "/coding-workspaces": mode === "disabled" ? [{ ...workspaces[0], enabled: false }] : [], "/installations": [{ ...installation, ...(mode === "legacy" ? { repositoryBindings: undefined } : {}) }] });
  try {
    await h.page.refresh(); expect(h.byId("installation-repository-w1").value).toBe("unavailable");
    h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    h.input("installation-repository-w1", "off", "change"); h.button("保存绑定").click(); await flush();
    expect(writes(h)[0]?.options.body.repositoryBindings).toEqual([]);
  } finally { h.dispose(); }
});

const unavailable: Array<[string, any, Record<string, unknown>]> = [
  ["missing Agent", { agentId: "unowned-id" }, {}], ["disabled Agent", {}, { "/agents": [{ ...agent, enabled: false }] }],
  ["QCA", {}, { "/agents": [{ ...agent, kind: "qca" }] }], ["nonlocal Agent", {}, { "/agents": [{ ...agent, kind: "remote" }] }],
  ["duplicate Agent", {}, { "/agents": [agent, agent] }], ["missing connection", { connectionId: "unowned-id" }, {}],
  ["outbound robot", {}, { "/channels": [{ ...connection, provider: "outbound-robot" }] }],
  ["wrong connection provider", {}, { "/channels": [{ ...connection, provider: "feishu" }] }],
  ["duplicate connection", {}, { "/channels": [connection, connection] }], ["undiscovered", { conversationId: "unowned-id" }, {}],
  ["discovered under another connection", {}, { "/conversations/discovered": [{ ...conversation, connectionId: "unowned-id" }] }],
  ["wrong discovery provider", {}, { "/conversations/discovered": [{ ...conversation, provider: "feishu" }] }],
  ["duplicate discovery", {}, { "/conversations/discovered": [conversation, conversation] }],
  ["unexpected existing binding", {}, { "/installations": [installation] }],
  ["missing edit target", { installationId: "unowned-id" }, {}],
  ...["agentId", "connectionId", "conversationId", "provider"].map(key => ["mismatched edit " + key, { installationId: "i1" }, { "/installations": [{ ...installation, [key]: "unowned-id" }] }] as [string, any, Record<string, unknown>]),
  ["duplicate edit target", { installationId: "i1" }, { "/installations": [installation, installation] }],
  ["malformed owned list", {}, { "/installations": {} }],
  ["malformed prior repositories", { installationId: "i1" }, { "/installations": [{ ...installation, repositoryBindings: [null] }] }],
];
for (const [name, options, data] of unavailable) test("contextual rejects " + name + " without writes or raw target echo", async () => {
  const h = await setupContext(options, data);
  try {
    await h.page.refresh(); expect(h.document.getElementById("installation")).toBeNull(); expect(writes(h)).toEqual([]); expect(h.saved).toEqual([]);
    expect(h.page.node.textContent).not.toContain("unowned-id"); expect(h.page.node.textContent).toContain("重新读取");
  } finally { h.dispose(); }
});

test("contextual missing repository catalog gives a safe local hint; no checkout or navigation", async () => {
  const h = await setupContext({}, { "/coding-workspaces": [] });
  try {
    await h.page.refresh(); expect(h.page.node.textContent).toContain("尚未登记代码仓库"); expect(h.page.node.querySelector("a")).toBeNull();
    h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body.repositoryBindings).toEqual([]); expect(h.navigations).toEqual([]);
  } finally { h.dispose(); }
});

for (const failure of ["network", "conflict", "auth", "malformed", "wrong-provider", "wrong-target", "unsafe-reference"]) test("contextual fences unknown " + failure + " results until fresh read and explicit acceptance", async () => {
  const h = await setupContext({}, {}, async (_path, input) => {
    if (failure === "network") throw new Error("raw-server-secret");
    if (failure === "conflict" || failure === "auth") throw { status: failure === "auth" ? 401 : 409, message: "raw-server-secret" };
    const value = receipt(input.body);
    return failure === "malformed" ? {} : failure === "wrong-provider" ? { ...value, provider: "feishu" } : failure === "wrong-target" ? { ...value, conversationId: "unowned-id" } : { ...value, installationId: "https://secret.test?code=raw-server-secret" };
  });
  try {
    await h.page.refresh(); const draft = h.input("installation-dreamTimeOverride", "10:30"); h.button("保存绑定").click(); await flush();
    expect(h.page.isDirty()).toBe(true); expect(h.saved).toEqual([]); expect(h.page.node.textContent).not.toContain("raw-server-secret");
    await h.page.refresh(); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("installation-dreamTimeOverride")).toBe(draft); expect(draft.value).toBe("10:30");
    h.button("重新读取并接受最新状态").click(); await flush(); h.button("继续编辑").click(); await flush(); expect(draft.value).toBe("10:30");
    const before = h.calls.length; h.button("重新读取并接受最新状态").click(); await flush(); expect(h.calls.length).toBe(before + 5);
    h.button("放弃草稿并接受").click(); await flush(); expect(h.page.isDirty()).toBe(false); expect(writes(h)).toHaveLength(1);
    expect(h.byId("installation-agentId").disabled).toBe(true); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(2);
  } finally { h.dispose(); }
});

test("contextual unknown successful creation never silently turns into rebind on acceptance", async () => {
  const h = await setupContext({}, {}, async () => { throw new Error("unknown"); });
  try {
    await h.page.refresh(); h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush();
    expect(h.page.isBusy()).toBe(false); expect(h.button("重新读取并接受最新状态").disabled).toBe(false);
    h.data["/installations"] = [installation]; h.button("重新读取并接受最新状态").click(); await flush();
    expect(h.page.node.textContent).toContain("已有绑定"); expect(h.document.body.textContent).not.toContain("放弃草稿并接受");
    h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.saved).toEqual([]); expect(h.page.isDirty()).toBe(true);
  } finally { h.dispose(); }
});

test("contextual acceptance reloads edit CAS; failed reads cannot unlock a write", async () => {
  let first = true;
  const h = await setupContext({ installationId: "i1" }, {}, async (_path, input) => { if (first) { first = false; throw new Error("unknown"); } return receipt(input.body); });
  try {
    await h.page.refresh(); h.button("保存绑定").click(); await flush();
    h.data["/channels"] = []; h.button("重新读取并接受最新状态").click(); await flush(); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1);
    h.data["/channels"] = [connection]; h.data["/installations"] = [{ ...installation, revision: 12 }];
    h.button("重新读取并接受最新状态").click(); await flush(); expect(h.document.body.textContent).toContain("修订 12"); h.button("放弃草稿并接受").click(); await flush();
    h.button("保存绑定").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(12); expect(h.saved).toEqual([{ resourceId: "i1", revision: 13 }]);
  } finally { h.dispose(); }
});

test("contextual callback failure is latched success and recovery only invokes the callback", async () => {
  const callback = deferred<void>(); let count = 0; const refs: any[] = [];
  const h = await setupContext({ onSaved: async (value: any) => { refs.push(value); if (++count === 1) await callback.promise; } });
  try {
    await h.page.refresh(); h.button("保存绑定").click(); await flush(); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    h.button("保存绑定").click(); await h.page.refresh(); expect(writes(h)).toHaveLength(1);
    callback.reject(new Error("parent-secret")); await flush(); expect(h.page.isBusy()).toBe(false); expect(h.page.isDirty()).toBe(false);
    expect(h.page.node.textContent).not.toContain("parent-secret"); expect(h.page.node.textContent).toContain("绑定已保存");
    h.button("保存绑定").disabled = false; h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1);
    h.button("使用已保存绑定").click(); await flush(); expect(count).toBe(2); expect(refs[0]).toBe(refs[1]); expect(writes(h)).toHaveLength(1); expect(h.calls).toHaveLength(6);
  } finally { h.dispose(); }
});

test("contextual refresh preserves a dirty draft and stale detached controls cannot submit", async () => {
  const h = await setupContext();
  try {
    await h.page.refresh(); const old = h.button("保存绑定"), draft = h.input("installation-dreamTimeOverride", "11:00");
    await h.page.refresh(); expect(h.byId("installation-dreamTimeOverride")).toBe(draft); expect(draft.value).toBe("11:00");
    h.button("重新读取并接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush();
    old.click(); await flush(); expect(writes(h)).toEqual([]); expect(draft.value).toBe("");
    expect(h.byId("installation-agentId").disabled).toBe(true);
  } finally { h.dispose(); }
});

for (const transition of ["refresh", "accept", "dispose"]) test(`contextual ${transition} scrubs retained owned option and label nodes before detaching`, async () => {
  const h = await setupContext();
  try {
    await h.page.refresh();
    const oldForm = h.byId("installation"), oldSave = h.button("保存绑定");
    const targetOptions = ["agentId", "connectionId", "conversationId"].map(key => h.byId("installation-" + key).options[0]!);
    const repo = h.byId("installation-repository-w1");
    const repoLabel: any = oldForm.querySelectorAll(".check-name").find(n => n.textContent === "Owned repo 1")!;
    const defaultOption = h.byId("installation-defaultRepositoryId").options.find(n => n.value === "w1")!;
    const review = h.page.node.querySelectorAll(".hint").find((n: any) => n.textContent.includes("Owned Agent · Owned connection · Owned group"));
    expect(targetOptions.map(n => [n.value, n.textContent])).toEqual([["a1", "Owned Agent"], ["c1", "Owned connection"], ["g1", "Owned group"]]);
    expect(repo.id).toBe("installation-repository-w1"); expect(repo.name).toBe("repository-w1");
    expect(repoLabel.title).toBe("Owned repo 1"); expect(repoLabel.getAttribute("for")).toBe(repo.id);
    expect([defaultOption.value, defaultOption.textContent]).toEqual(["w1", "Owned repo 1"]);
    expect(review).toBeDefined(); expect(review.textContent).toContain("Owned group");
    // The shared stub stores text/value properties directly. Mirror browser
    // text nodes and reflected attributes so retained references are checked too.
    const textNodes = [...targetOptions, defaultOption, repoLabel, review].map(n => {
      const text = h.document.createTextNode(n.textContent); n.replaceChildren(text); return text;
    });
    for (const option of [...targetOptions, defaultOption]) option.setAttribute("value", option.value);
    repoLabel.setAttribute("title", repoLabel.title);
    expect(textNodes.map(n => n.textContent)).toEqual(["Owned Agent", "Owned connection", "Owned group", "Owned repo 1", "Owned repo 1", review.textContent]);
    expect(targetOptions.map(n => n.getAttribute("value"))).toEqual(["a1", "c1", "g1"]);
    expect(repoLabel.getAttribute("title")).toBe("Owned repo 1");
    if (transition === "accept") {
      h.input("installation-dreamTimeOverride", "11:00");
      h.button("重新读取并接受最新状态").click(); await flush();
      expect(targetOptions[0]!.textContent).toBe("Owned Agent");
      h.button("放弃草稿并接受").click(); await flush();
    } else if (transition === "refresh") await h.page.refresh();
    else h.page.dispose();
    for (const retained of [oldForm, ...targetOptions, defaultOption, repo, repoLabel, review, ...textNodes]) {
      expect(retained.isConnected).toBe(false); expect(retained.textContent).toBe("");
    }
    for (const option of [...targetOptions, defaultOption]) { expect(option.value).toBe(""); expect(option.getAttribute("value")).toBeNull(); }
    expect(repo.id).toBe(""); expect(repo.name).toBe(""); expect(repo.value).toBe("");
    expect(repoLabel.title).toBe(""); expect(repoLabel.getAttribute("for")).toBeNull(); expect(repoLabel.getAttribute("title")).toBeNull();
    oldSave.click(); await flush(); expect(writes(h)).toEqual([]);
    if (transition !== "dispose") {
      expect(h.byId("installation")).not.toBe(oldForm);
      expect(h.byId("installation-agentId").value).toBe("a1"); expect(h.byId("installation-agentId").disabled).toBe(true);
      expect(h.byId("installation-repository-w1").value).toBe("off");
      h.input("installation-repository-w1", "read_only", "change"); h.button("保存绑定").click(); await flush();
      expect(writes(h)[0]?.options.body.repositoryBindings).toEqual([{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }]);
      expect(h.saved).toEqual([{ resourceId: "i1", revision: 1 }]);
    } else { expect(h.page.node.textContent).toBe(""); expect(h.saved).toEqual([]); }
  } finally { h.dispose(); }
});

test("contextual reads lock writes and cannot overwrite draft edits made while awaiting results", async () => {
  const h = await setupContext(), pending = deferred<unknown>();
  try {
    await h.page.refresh(); h.data["/agents"] = pending.promise; const loading = h.page.refresh(); await flush();
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    h.input("installation-dreamTimeOverride", "12:00"); h.button("保存绑定").click(); expect(writes(h)).toEqual([]);
    pending.resolve([agent]); await loading; expect(h.byId("installation-dreamTimeOverride").value).toBe("12:00"); expect(h.page.isDirty()).toBe(true);
  } finally { h.dispose(); }
});

for (const invalidation of ["dispose", "account", "guard"]) test("contextual " + invalidation + " fences late writes and old callbacks", async () => {
  const pending = deferred<unknown>(); const h = await setupContext({}, {}, () => pending.promise);
  try {
    await h.page.refresh(); const old = h.button("保存绑定"), draft = h.input("installation-dreamTimeOverride", "13:00"); old.click(); await flush();
    if (invalidation === "dispose") h.page.dispose();
    else if (invalidation === "account") h.context.session.user = { userId: "other-user", enabled: true };
    else h.context.guard = () => { throw new Error("guard-secret"); };
    pending.resolve(receipt(writes(h)[0]?.options.body)); await flush(); old.click(); await h.page.refresh();
    expect(writes(h)).toHaveLength(1); expect(h.saved).toEqual([]); expect(h.notices).toEqual([]); expect(h.navigations).toEqual([]); expect(await h.page.beforeLeave()).toBe(true);
    if (invalidation === "dispose") { expect(draft.value).toBe(""); expect(h.page.node.textContent).toBe(""); }
  } finally { h.dispose(); }
});

test("contextual disposed initial reads and stale acceptance cannot mount or authorize writes", async () => {
  const pending = deferred<unknown>(), h = await setupContext({}, { "/agents": pending.promise });
  const loading = h.page.refresh(); h.page.dispose(); pending.resolve([agent]); await loading;
  expect(h.page.node.textContent).toBe(""); expect(h.saved).toEqual([]); h.dispose();
  const second = await setupContext({}, {}, async () => { throw new Error("unknown"); });
  try {
    await second.page.refresh(); second.button("保存绑定").click(); await flush();
    const answer = deferred<string>(); second.context.dialogs.ask = () => answer.promise;
    second.button("重新读取并接受最新状态").click(); await flush(); second.context.session.user.userId = "new-user"; answer.resolve("yes"); await flush();
    second.button("保存绑定").click(); await flush(); expect(writes(second)).toHaveLength(1); expect(second.saved).toEqual([]);
  } finally { second.dispose(); }
});

test("contextual dirty and blocked leave guards stay local and do not replay", async () => {
  const h = await setupContext({}, {}, async () => { throw new Error("unknown"); });
  try {
    await h.page.refresh(); h.input("installation-dreamTimeOverride", "14:00"); let leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
    h.button("保存绑定").click(); await flush(); leaving = h.page.beforeLeave(); await flush(); h.button("留在此处核对").click(); expect(await leaving).toBe(false);
    leaving = h.page.beforeLeave(); await flush(); h.button("离开编辑器").click(); expect(await leaving).toBe(true); expect(writes(h)).toHaveLength(1); expect(h.navigations).toEqual([]);
  } finally { h.dispose(); }
});

test("contextual read-only and changed-principal controls cannot issue writes", async () => {
  for (const change of ["disabled", "busy", "principal"]) {
    const h = await setupContext();
    try {
      await h.page.refresh();
      if (change === "disabled") h.context.session.user.enabled = false;
      else if (change === "busy") h.context.session.busy = true;
      else h.context.session.user.userId = "another-user";
      h.button("保存绑定").click(); await flush(); expect(writes(h)).toEqual([]);
    } finally { h.dispose(); }
  }
});
