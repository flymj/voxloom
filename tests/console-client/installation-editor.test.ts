import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const client = import.meta.dir + "/../../src/admin/console/client";
const agent = { agentId: "a1", displayName: "Owned Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: ["agent-only-kb"] };
const conversation = { provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Owned group", conversationKind: "group" };
const installation = { installationId: "i1", workspaceId: "history1", provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "paused", enabled: false, revision: 7, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2, dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccess: "inherit" };
function receipt(body: any, current: any = installation) {
  const { expectedRevision, ...fields } = body;
  return { ...current, ...fields, revision: (expectedRevision ?? 0) + 1, state: "active", enabled: true };
}
async function editorModule() {
  expect(await Bun.file(client + "/features/installations/editor.ts").exists()).toBe(true);
  return import(client + "/features/installations/editor.ts");
}

for (const editing of [false, true]) test(`shared binding definition uses existing model body and receipt contract (${editing ? "edit" : "new"})`, async () => {
  const { installationEditorDefinition } = await editorModule();
  const { bindingBody, parseInstallationMutation } = await import(client + "/features/installations/model.ts");
  const item = editing ? installation : undefined, calls: any[] = [];
  const definition = installationEditorDefinition({ agents: [agent], item, conversations: () => [conversation], installations: () => editing ? [installation] : [], preselect: conversation }, async (...args: any[]) => { calls.push(args); });
  expect(definition.id).toBe("installation"); expect(definition.saveLabel).toBe("保存绑定");
  expect(definition).not.toHaveProperty("onSaved");
  expect(definition.fields.some((field: any) => field.key.startsWith("kb-") || field.section === "kbs")).toBe(false);
  expect(definition.fields.some((field: any) => String(field.key).startsWith("repository-") || field.key === "defaultRepositoryId")).toBe(false);
  expect(definition.initial.pinnedAgentRevision).toBe(editing ? "2" : "");
  expect(definition.pinChoices("a1").map((choice: string[]) => choice[0])).toEqual(editing ? ["2", "9"] : ["9"]);
  const values = { ...definition.initial, agentId: "a1", agentRevisionPolicy: "pinned", pinnedAgentRevision: editing ? "2" : "9", dreamTimeOverride: "none" };
  expect(definition.validate(values)).toBeNull(); await definition.submit(values);
  const [path, body, parse] = calls[0];
  expect(path).toBe(editing ? "/installations/i1/rebind" : "/installations/bind");
  expect(body).toEqual(bindingBody(values, [agent], item));
  const { expectedRevision: _revision, ...fields } = body;
  const expected = { ...(item ? { installationId: item.installationId, revision: item.revision } : {}), connectionId: "c1", conversationId: "g1", fields };
  const value = receipt(body);
  expect(parse(value)).toEqual(parseInstallationMutation(value, expected));
  for (const bad of [{}, { ...value, workspaceId: undefined }, { ...value, connectionId: "foreign" }, { ...value, agentId: "wrong" }, { ...value, revision: editing ? 7 : 0 }]) expect(() => parse(bad)).toThrow();
  for (const patch of [{ agentId: "foreign" }, { pinnedAgentRevision: "8" }, { dreamTimeOverride: "25:00" }]) {
    let expectedError = "";
    try { bindingBody({ ...values, ...patch }, [agent], item); } catch (error) { expectedError = (error as Error).message; }
    expect(expectedError).not.toBe(""); expect(definition.validate({ ...values, ...patch })).toBe(expectedError);
  }
});

test("shared definition checks live discovery and bindings, not only its initial picker", async () => {
  const { installationEditorDefinition } = await editorModule();
  let found = [conversation], rows: any[] = [];
  const definition = installationEditorDefinition({ agents: [agent], conversations: () => found, installations: () => rows, preselect: conversation }, async () => {});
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
  const item = installation;
  const h = await featureHarness("./features/installations/index.ts", "createInstallationsPage", async (path, input) => input?.method ? receipt(input.body, item)
    : path === "/installations" ? [item] : path === "/agents" ? [{ ...agent, enabled, knowloomKbs: [] }] : path === "/conversations/discovered" ? [conversation] : [], true);
  try {
    await h.page.refresh(); (h.page.node.querySelectorAll("tr") as any[]).find(r => r.dataset.rowId === JSON.stringify(["c1", "g1"]))!.click(); await flush();
    expect(h.page.isDirty()).toBe(false); enabled = false; await h.page.refresh(); await flush();
    h.button("保存绑定").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toEqual([]);
  } finally { h.dispose(); }
});
