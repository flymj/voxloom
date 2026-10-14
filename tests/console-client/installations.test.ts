import { expect, test } from "bun:test";
import { featureHarness, flush, deferred, TestNode } from "./support/feature-harness.ts";
const modulePath = "./features/installations/index.ts";
const installation = { installationId: "i1", workspaceId: "workspace-i1", knowloomKb: null, provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "active", enabled: true, revision: 7, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [{ bindingId: "repo-binding", ordinal: 0, revision: 1, codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }], codingWorkspaceId: "w1", dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccessEnabled: false };
function installationResponse(path: string, options: any, current: any = installation) {
  const { expectedRevision, enabled: _enabled, ...patch } = options.body;
  const repositories = (patch.repositoryBindings ?? current.repositoryBindings ?? []).map((binding: any, ordinal: number) => ({ bindingId: "repo-" + ordinal, ordinal, revision: 1, ...binding }));
  const state = path.endsWith("/pause") ? "paused" : path.endsWith("/unbind") ? "unbound_retained" : path.endsWith("/resume") || path.endsWith("/rebind") || path.endsWith("/bind") ? "active" : current.state;
  return { ...current, ...patch, repositoryBindings: repositories, codingWorkspaceId: repositories.find((binding: any) => binding.isDefault)?.codingWorkspaceId ?? null, revision: (expectedRevision ?? 0) + 1, state, enabled: state === "active", webAccessEnabled: path.endsWith("/web-access") ? options.body.enabled : current.webAccessEnabled };
}
async function setup(write?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/installations/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (options?.method) return write ? write(path, options) : installationResponse(path, options);
    if (path === "/installations") return [installation, { ...installation, installationId: "chat", provider: "chat" }];
    if (path === "/conversations/discovered") return [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }, { provider: "feishu", connectionId: "c2", conversationId: "g2", displayName: "New" }];
    if (path === "/agents") return [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: ["kb1"] }, { agentId: "a2", displayName: "Other", enabled: true, kind: "local", revision: 3, knowloomKbs: [] }];
    if (path === "/coding-workspaces") return [1, 2].map(n => ({ codingWorkspaceId: "w" + n, displayName: "Workspace " + n, enabled: true }));
    if (path === "/knowloom/kbs") return { markdown: "", kbs: [{ kbId: "kb1", name: "One", queryable: true }, { kbId: "kb2", name: "Two", queryable: false }] };
    return { installationId: "i1", dreamState: { lastDreamDay: "2026-09-28", cursorRecordedAt: 123, cursorMessageId: "cursor-message" }, journal: [{ dreamId: "d1", dreamDay: "2026-09-28", rangeStartAt: 1, rangeEndAt: 2, status: "completed", summary: "Summary", errorText: "", entryCount: 3, messageCount: 4, chunkCount: 2, runtimeRunIds: ["all-fields"], createdAt: 3 }] };
  });
}
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method);
async function newBinding(h: Awaited<ReturnType<typeof setup>>) { h.button("绑定新会话").click(); await flush(); h.input("installation-connectionId", "c2", "change"); h.input("installation-conversationId", "g2", "change"); h.input("installation-agentId", "a1", "change"); }
for (const mode of ["new", "rebind"] as const) test(`cutover installation ${mode} picker excludes QCA and rejects its forced selection`, async () => {
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (options?.method) return installationResponse(path, options);
    if (path === "/installations") return [installation];
    if (path === "/conversations/discovered") return [{ provider: "feishu", connectionId: "c2", conversationId: "g2", conversationKind: "group", displayName: "New group", lastSeenAt: 1 }];
    if (path === "/agents") return [{ agentId: "a1", kind: "local", enabled: true, displayName: "Saved local", revision: 9 }, { agentId: "qca", kind: "qca", enabled: true, displayName: "Remote", revision: 2 }, { agentId: "disabled", kind: "local", enabled: false, displayName: "Disabled", revision: 1 }];
    if (path === "/coding-workspaces") return [{ codingWorkspaceId: "w1", displayName: "Repo", enabled: true }];
    throw Error("Unexpected request " + path);
  });
  try {
    await h.page.refresh(); h.button(mode === "new" ? "绑定新会话" : "更换绑定").click(); await flush();
    expect(h.byId("installation-agentId").options.map(option => option.value)).toEqual(["", "a1"]);
    if (mode === "new") { h.input("installation-connectionId", "c2", "change"); h.input("installation-conversationId", "g2", "change"); }
    const before = h.calls.length; h.input("installation-agentId", "qca", "change"); h.button("保存绑定").click(); await flush(); expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0);
    h.input("installation-agentId", "a1", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.agentId).toBe("a1");
    expect(writes(h)[0]?.path).toBe(mode === "new" ? "/installations/bind" : "/installations/i1/rebind");
  } finally { h.dispose(); }
});
test("pinned existing revision is retained until explicit upgrade to current revision", async () => {
  const pinned = { ...installation, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2, repositoryBindings: [], codingWorkspaceId: null };
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? installationResponse(path, options, pinned) : path === "/installations" ? [pinned] : path === "/agents" ? [{ agentId: "a1", displayName: "Agent", kind: "local", enabled: true, revision: 9 }] : []);
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); const pin = h.byId("installation-pinnedAgentRevision"); expect(pin.value).toBe("2"); expect(pin.options.map(o => o.value)).toEqual(["2", "9"]);
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body.pinnedAgentRevision).toBe(2);
  h.button("更换绑定").click(); await flush(); h.input("installation-pinnedAgentRevision", "9", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)[1]?.options.body.pinnedAgentRevision).toBe(9);
  h.button("更换绑定").click(); await flush(); h.input("installation-pinnedAgentRevision", "8", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
});
for (const state of ["disabled", "missing"]) test(state + " existing grant must be explicitly removed, never preserved or silently stripped", async () => {
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? installationResponse(path, options) : path === "/installations" ? [installation] : path === "/agents" ? [{ agentId: "a1", displayName: "Agent", kind: "local", enabled: true, revision: 9 }] : path === "/coding-workspaces" && state === "disabled" ? [{ codingWorkspaceId: "w1", displayName: "Disabled repo", enabled: false }] : []);
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); expect(h.page.node.textContent).toContain("原授权不可用"); expect(h.page.node.textContent).not.toContain("只可保留");
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.page.isDirty()).toBe(true);
  const options = h.byId("installation-repository-w1").options.map(o => o.value); expect(options).toEqual(["unavailable", "off"]);
  h.input("installation-repository-w1", "off", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body.repositoryBindings).toEqual([]); h.dispose();
});
test("opening a binding form reveals it so a long discovery list cannot hide it", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("绑定新会话").click(); await flush();
  const dialog: any = h.byId("installation").closest("dialog");
  // A modal dialog is the reveal: it cannot land below the fold the way an
  // inline editor after a long list did.
  expect(dialog).not.toBeNull();
  expect(dialog.tagName).toBe("DIALOG");
  expect(dialog.open).toBe(true);
  h.dispose();
});

test("escape on a dirty binding dialog asks before discarding and keeps the draft", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("绑定新会话").click(); await flush();
  h.input("installation-dreamTimeOverride", "09:00");
  const dialog: any = h.byId("installation").closest("dialog");
  dialog.dispatch("cancel");
  await flush();
  expect(dialog.open).toBe(true);
  expect(h.document.body.textContent).toContain("有未保存的更改");
  h.button("放弃并离开").click(); await flush();
  expect(h.document.getElementById("installation")).toBeNull();
  expect(dialog.open).toBe(false);
  h.dispose();
});

test("an unbound discovered conversation offers a direct bind action preselected to it", async () => {
  const h = await setup(); await h.page.refresh();
  // The pending row itself is the affordance; the head button is not the only
  // way in, and the form must arrive already aimed at that conversation.
  h.button("绑定").click(); await flush();
  expect(h.byId("installation-connectionId").value).toBe("c2");
  expect(h.byId("installation-conversationId").value).toBe("g2");
  expect(h.byId("installation-conversationId").options.map(option => option.value)).toContain("g2");
  h.dispose();
});

test("binding dialog lists knowloom bases as checkboxes seeded from the chosen agent", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("绑定新会话").click(); await flush();
  expect(h.byId("installation-kb-kb1").tagName).toBe("INPUT");
  expect((h.byId("installation-kb-kb1") as any).checked).toBe(false);
  h.input("installation-agentId", "a1", "change");
  expect((h.byId("installation-kb-kb1") as any).checked).toBe(true);
  expect((h.byId("installation-kb-kb2") as any).checked).toBe(false);
  h.input("installation-agentId", "a2", "change");
  expect((h.byId("installation-kb-kb1") as any).checked).toBe(false);
  h.dispose();
});

test("the binding dialog shows knowledge bases as one dense grid with a single explanation", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("绑定新会话").click(); await flush();
  const section = (name: string): TestNode => h.page.node.querySelectorAll(".form-section").find((node: TestNode) => node.getAttribute("data-section") === name)!;
  const list = section("kbs").querySelectorAll(".check-cell") as TestNode[];
  expect(list).toHaveLength(2);
  // One line per base: checkbox, name, identifier and the queryability tag.
  expect(list[0]!.textContent).toBe("Onekb1");
  expect(list[1]!.textContent).toBe("Twokb2不可查询");
  const hints = (h.page.node.querySelectorAll(".hint") as TestNode[]).map(node => node.textContent);
  expect(hints.filter(text => text.includes("知识作用域"))).toHaveLength(1);
  expect(hints).not.toContain("勾选即关联到所选 Agent 的知识作用域。");
  expect(section("kbs").querySelectorAll(".section-count")[0]!.textContent).toBe("已选 0 / 2");
  h.input("installation-agentId", "a1", "change");
  expect(section("kbs").querySelectorAll(".section-count")[0]!.textContent).toBe("已选 1 / 2");
  h.button("全选").click();
  expect((h.byId("installation-kb-kb2") as TestNode).checked).toBe(true);
  expect(section("kbs").querySelectorAll(".section-count")[0]!.textContent).toBe("已选 2 / 2");
  h.dispose();
});

test("repository grants share the dense section layout and count granted repositories", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("绑定新会话").click(); await flush();
  const repos = h.page.node.querySelectorAll(".form-section").find((node: TestNode) => node.getAttribute("data-section") === "repos")!;
  const list = repos.querySelectorAll(".check-cell") as TestNode[];
  // Each repository is one line with its own grant control, so several can be
  // granted at once without the dialog growing a stacked field per repository.
  expect(list).toHaveLength(2);
  expect(list[0]!.querySelectorAll(".check-name")[0]!.textContent).toBe("Workspace 1");
  // A fresh binding grants nothing; each repository is then granted on its own
  // line, so several can be picked without the dialog growing per repository.
  expect((list[0]!.querySelectorAll("select")[0] as TestNode).value).toBe("off");
  expect((list[1]!.querySelectorAll("select")[0] as TestNode).value).toBe("off");
  expect(repos.querySelectorAll(".section-count")[0]!.textContent).toBe("已授权 0 / 2");
  h.input("installation-repository-w1", "read_only", "change");
  h.input("installation-repository-w2", "controlled_write", "change");
  expect(repos.querySelectorAll(".section-count")[0]!.textContent).toBe("已授权 2 / 2");
  h.dispose();
});

test("saving a binding with changed knowledge bases patches the agent first with CAS", async () => {
  const h = await setup(async (path, options) => path === "/agents/a1" ? { agentId: "a1", revision: 10, knowloomKbs: options.body.knowloomKbs } : installationResponse(path, options));
  await h.page.refresh(); await newBinding(h);
  const kb2 = h.byId("installation-kb-kb2") as any; kb2.checked = true; kb2.dispatch("change");
  h.button("保存绑定").click(); await flush();
  expect(writes(h)).toHaveLength(2);
  expect(writes(h)[0]).toEqual({ path: "/agents/a1", options: { method: "PATCH", body: { expectedRevision: 9, knowloomKbs: ["kb1", "kb2"] } } });
  expect(writes(h)[1]?.path).toBe("/installations/bind");
  h.dispose();
});

test("an agent knowledge patch conflict aborts before the bind write and keeps the draft", async () => {
  const h = await setup(async (path, options) => { if (path === "/agents/a1") throw { status: 409 }; return installationResponse(path, options); });
  await h.page.refresh(); await newBinding(h);
  const kb2 = h.byId("installation-kb-kb2") as any; kb2.checked = true; kb2.dispatch("change");
  h.button("保存绑定").click(); await flush();
  expect(writes(h)).toHaveLength(1);
  expect(writes(h)[0]?.path).toBe("/agents/a1");
  expect(h.page.isDirty()).toBe(true);
  h.dispose();
});

test("an empty workspace catalog names the registration page inside the dialog", async () => {
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? installationResponse(path, options) : path === "/installations" ? [installation] : path === "/coding-workspaces" ? [] : path === "/knowloom/kbs" ? { markdown: "", kbs: [] } : path === "/agents" ? [{ agentId: "a1", kind: "local", enabled: true, displayName: "Agent", revision: 9, knowloomKbs: [] }] : []);
  await h.page.refresh(); h.button("绑定新会话").click(); await flush();
  expect(h.page.node.textContent).toContain("编程工作区");
  h.button("前往编程工作区").click(); await flush();
  expect(h.navigations).toEqual(["#workspaces"]);
  h.dispose();
});

test("installation discovery is readable without opening a binding form", async () => {
  const h = await featureHarness(modulePath, "createInstallationsPage", async path => path === "/installations" ? [installation] : path === "/conversations/discovered" ? [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "Bound group", lastSeenAt: 123 }, { provider: "feishu", connectionId: "c2", conversationId: "u1", conversationKind: "direct", displayName: "Unbound direct", lastSeenAt: 456 }, { provider: "chat", connectionId: "chat", conversationId: "chat", displayName: "Excluded chat", lastSeenAt: 789 }] : []);
  h.context.session = { status: "ready", operator: false, user: null }; await h.page.refresh(); const text = h.page.node.textContent; for (const value of ["Bound group", "Unbound direct", "已绑定", "未绑定"]) expect(text).toContain(value); expect(text).not.toContain("Excluded chat"); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("post-save delayed installation GET owns the original save-and-switch", async () => {
  const wait = deferred<unknown>(); let reads = 0;
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? installationResponse(path, options) : path === "/installations" ? ++reads === 2 ? wait.promise : [installation] : path === "/agents" ? [{ agentId: "a1", kind: "local", enabled: true, revision: 9, displayName: "Agent" }] : path === "/coding-workspaces" ? [{ codingWorkspaceId: "w1", enabled: true, displayName: "Repo" }] : []);
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "10:00"); h.button("绑定新会话").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(h.page.isBusy()).toBe(true);
  h.button("更换绑定").click(); await flush(); wait.resolve([{ ...installation, revision: 8 }]); await flush(); expect(h.byId("installation-connectionId").value).toBe(""); h.input("installation-dreamTimeOverride", "11:00"); expect(h.page.isDirty()).toBe(true); h.dispose();
});
for (const result of [{}, { ...installation, revision: 8, installationId: "wrong" }, { ...installation, revision: 8, workspaceId: undefined }, { ...installation, revision: 7 }, { ...installation, revision: 8, repositoryBindings: [{ codingWorkspaceId: "w1" }] }]) test("invalid installation response preserves nonsecret draft " + JSON.stringify(result), async () => {
  const h = await setup(async () => Object.keys(result).length ? { ...result, dreamTimeOverride: "10:00" } : result); await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "10:00"); h.button("保存绑定").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(h.byId("installation-dreamTimeOverride").value).toBe("10:00"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("installation action receipts must confirm requested state and target", async () => {
  const h = await setup(async () => ({ ...installation, revision: 8 })); await h.page.refresh(); h.button("暂停").click(); await flush(); expect(h.page.isDirty()).toBe(true); h.button("暂停").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("service-contract fixture requires explicit unavailable grant removal and pin upgrade", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { AdminService } = await import("../../src/admin/admin-service.ts"), { Registry } = await import("../../src/storage/registry.ts"), { CredentialStore } = await import("../../src/secrets/credential-store.ts"), { WorkspaceManager } = await import("../../src/workspaces/workspace-manager.ts"), { resolvePaths } = await import("../../src/config/paths.ts");
  const root = mkdtempSync(join(tmpdir(), "vox-installations-contract-")), paths = resolvePaths(root), registry = Registry.open(paths.registryDb), workspaces = new WorkspaceManager(paths.workspacesDir), admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    let agent = admin.createAgent({ displayName: "Fixture", modelId: "fixture:model", capabilityPacks: ["coding"] }); agent = admin.updateAgent(agent.agentId, agent.revision, { displayName: "Fixture 2" });
    const connection = admin.createChannel({ provider: "workbench", displayName: "Fixture", clientId: "", clientSecret: "" });
    registry.discover({ provider: "workbench", connectionId: connection.connectionId, conversationId: "fixture-group", conversationKind: "group", displayName: "Fixture group", seenAt: 123 });
    const workspace = registry.createCodingWorkspace({ displayName: "Fixture repo", rootPath: root });
    const installation = admin.bindInstallation({ connectionId: connection.connectionId, conversationId: "fixture-group", agentId: agent.agentId, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2, repositoryBindings: [{ codingWorkspaceId: workspace.codingWorkspaceId, accessMode: "read_only", isDefault: true }], expectedRevision: null });
    while (agent.revision < 9) agent = admin.updateAgent(agent.agentId, agent.revision, { displayName: "Fixture " + (agent.revision + 1) });
    registry.setCodingWorkspaceEnabled(workspace.codingWorkspaceId, false, workspace.revision);
    expect(() => admin.rebindInstallation({ installationId: installation.installationId, expectedRevision: installation.revision, agentId: agent.agentId, repositoryBindings: installation.repositoryBindings })).toThrow();
    h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? admin.rebindInstallation({ ...options.body, installationId: installation.installationId }) : path === "/installations" ? admin.listInstallations() : path === "/agents" ? admin.listAgents() : path === "/coding-workspaces" ? admin.listCodingWorkspaces() : admin.listDiscoveredConversations());
    await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(0);
    h.input("installation-repository-" + workspace.codingWorkspaceId, "off", "change"); h.button("保存绑定").click(); await flush(); expect(admin.installation(installation.installationId)).toMatchObject({ pinnedAgentRevision: 2, repositoryBindings: [] });
    h.button("更换绑定").click(); await flush(); h.input("installation-pinnedAgentRevision", "9", "change"); h.button("保存绑定").click(); await flush(); expect(admin.installation(installation.installationId).pinnedAgentRevision).toBe(9);
  } finally { h?.dispose(); workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});
test("new binding defaults to no repositories, follows real schema", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); await newBinding(h);
  h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ connectionId: "c2", conversationId: "g2", agentId: "a1", agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [], dreamTimeOverride: null, expectedRevision: null });
  expect(h.page.node.textContent).not.toContain("chat"); h.dispose();
});
test("explicit workspace access and exactly one default; pinned revision", async () => {
  const h = await setup(); await h.page.refresh(); await newBinding(h);
  h.input("installation-repository-w1", "read_only", "change"); h.input("installation-repository-w2", "controlled_write", "change"); h.input("installation-agentRevisionPolicy", "pinned", "change");
  h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("installation-defaultRepositoryId", "w1", "change"); h.button("保存绑定").click(); await flush();
  expect(writes(h)[0]?.options.body.repositoryBindings).toEqual([{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }, { codingWorkspaceId: "w2", accessMode: "controlled_write", isDefault: false }]);
  expect(writes(h)[0]?.options.body.pinnedAgentRevision).toBe(9); expect(writes(h)[0]?.options.body).not.toHaveProperty("codingWorkspaceId"); h.dispose();
});
test("rebind preserves read-only permissions and uses installation revision", async () => {
  const h = await setup(); await h.page.refresh(); h.button("更换绑定").click(); await flush();
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush();
  expect(writes(h)[0]?.path).toBe("/installations/i1/rebind"); expect(writes(h)[0]?.options.body).toMatchObject({ expectedRevision: 7, repositoryBindings: [{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }], dreamTimeOverride: "none" }); h.dispose();
});
test("changing Agent or connection clears incompatible choices", async () => {
  const h = await setup(); await h.page.refresh(); await newBinding(h); h.input("installation-repository-w1", "controlled_write", "change");
  h.input("installation-agentId", "a2", "change"); expect(h.byId("installation-repository-w1").value).toBe("off");
  h.input("installation-connectionId", "c1", "change"); expect(h.byId("installation-conversationId").value).toBe(""); expect(h.byId("installation-agentId").value).toBe(""); h.dispose();
});
test("409 keeps draft; refresh and reselect cannot bypass explicit acceptance", async () => {
  const h = await setup(async () => { throw { status: 409 }; }); await h.page.refresh(); h.button("更换绑定").click(); await flush();
  h.input("installation-dreamTimeOverride", "10:30"); h.button("保存绑定").click(); await flush(); expect(h.page.isDirty()).toBe(true);
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("installation-dreamTimeOverride").value).toBe("10:30");
  h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("pause, reply, web expansion, journal and unbind are separate actions", async () => {
  const h = await setup(); await h.page.refresh(); h.button("暂停").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 7 });
  h.button("启用自适应回复").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 7, replyMode: "adaptive" });
  h.button("启用网页访问").click(); await flush(); expect(writes(h)).toHaveLength(2); h.button("确认扩大外网访问").click(); await flush(); expect(writes(h)[2]?.options.body).toEqual({ expectedRevision: 7, enabled: true });
  h.button("自省日志").click(); await flush(); expect(h.page.node.textContent).toContain("all-fields");
  h.button("解绑并保留历史").click(); await flush(); h.button("确认解绑").click(); await flush(); expect(writes(h)[3]?.path).toBe("/installations/i1/unbind"); h.dispose();
});
test("dirty discard, readonly and stale deferred leave no writes", async () => {
  const h = await setup(); await h.page.refresh(); await newBinding(h); const leave = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); expect(await leave).toBe(true);
  const old = h.button("保存绑定"); h.dispose(); old.click(); await flush(); expect(writes(h)).toHaveLength(0);
  const wait = deferred<unknown>(); const late = await featureHarness(modulePath, "createInstallationsPage", () => wait.promise); const loading = late.page.refresh(); late.dispose(); wait.resolve([]); await loading; expect(late.page.node.textContent).not.toContain("Existing");
  const ro = await setup(); ro.context.session = { status: "ready", operator: false, user: null }; await ro.page.refresh(); expect(ro.button("暂停").disabled).toBe(true); ro.dispose();
});
test("journal presents all real state and record fields as readable details", async () => {
  const h = await setup(); await h.page.refresh(); h.button("自省日志").click(); await flush();
  for (const text of ["最近梦境日", "游标消息", "游标记录时间", "消息范围", "消息数", "分段数", "沉淀知识数", "运行记录", "记录时间", "cursor-message", "all-fields"]) expect(h.page.node.textContent).toContain(text); h.dispose();
});
test("legacy repository retained, one read-only default, resume and revoke actions", async () => {
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? installationResponse(path, options, { ...installation, replyMode: "adaptive", webAccessEnabled: true }) : path === "/installations" ? [{ ...installation, state: "paused", replyMode: "adaptive", webAccessEnabled: true, repositoryBindings: undefined }] : path === "/agents" ? [{ agentId: "a1", enabled: true, kind: "local", revision: 9, displayName: "Agent" }] : path === "/coding-workspaces" ? [{ codingWorkspaceId: "w1", displayName: "Workspace", enabled: true }] : []);
  await h.page.refresh(); h.button("恢复").click(); await flush(); expect(writes(h)[0]?.path).toBe("/installations/i1/resume"); h.button("仅提及时回复").click(); await flush(); expect(writes(h)[1]?.options.body.replyMode).toBe("mention_only"); h.button("关闭网页访问").click(); await flush(); expect(writes(h)[2]?.options.body.enabled).toBe(false);
  h.button("更换绑定").click(); await flush(); h.button("保存绑定").click(); await flush(); expect(writes(h)[3]?.options.body.repositoryBindings).toEqual([{ codingWorkspaceId: "w1", accessMode: "controlled_write", isDefault: true }]);
  h.button("更换绑定").click(); await flush(); h.input("installation-repository-w1", "read_only", "change"); h.input("installation-defaultRepositoryId", "", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)[4]?.options.body.repositoryBindings).toEqual([{ codingWorkspaceId: "w1", accessMode: "read_only", isDefault: true }]); h.dispose();
});
test("dirty save completes before selection and detached save cannot post", async () => {
  const h = await setup(); await h.page.refresh(); h.button("更换绑定").click(); await flush(); const old = h.button("保存绑定"); h.input("installation-dreamTimeOverride", "11:00"); h.button("绑定新会话").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("installation-connectionId").value).toBe(""); old.click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("save before pause uses the refreshed installation CAS revision", async () => {
  let revision = 7;
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => options?.method ? { ...installationResponse(path, options), revision: ++revision } : path === "/installations" ? [{ ...installation, revision }] : path === "/agents" ? [{ agentId: "a1", kind: "local", enabled: true, revision: 9, displayName: "Agent" }] : path === "/coding-workspaces" ? [{ codingWorkspaceId: "w1", displayName: "Repo", enabled: true }] : []);
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "11:00"); h.button("暂停").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(8); h.dispose();
});
test("an older inflight read cannot satisfy the post-conflict acceptance requirement", async () => {
  const wait = deferred<unknown>(); let read = 0;
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (options?.method) throw { status: 409 };
    if (path === "/installations") return ++read === 2 ? wait.promise : [installation];
    if (path === "/agents") return [{ agentId: "a1", enabled: true, kind: "local", displayName: "Agent", revision: 9 }];
    if (path === "/coding-workspaces") return [{ codingWorkspaceId: "w1", displayName: "Repo", enabled: true }];
    return [];
  });
  await h.page.refresh(); const refresh = h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "10:00"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); wait.resolve([installation]); await refresh;
  h.button("接受最新状态").click(); await flush(); expect(h.document.body.textContent).not.toContain("放弃草稿并接受"); expect(h.page.isDirty()).toBe(true); h.dispose();
});
test("401 keeps permission drafts; stale write after account disposal cannot publish", async () => {
  const h = await setup(async () => { throw { status: 401 }; }); await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-dreamTimeOverride", "12:00"); h.button("保存绑定").click(); await flush(); await h.page.refresh(); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.page.isDirty()).toBe(true); h.dispose();
  const wait = deferred<unknown>(); const late = await setup(() => wait.promise); await late.page.refresh(); await newBinding(late); late.button("保存绑定").click(); await flush(); late.dispose(); wait.resolve(installation); await flush(); expect(late.notices).toHaveLength(0); expect(late.calls.filter(c => c.path === "/installations")).toHaveLength(1);
});

test("binding editor uses the visible-KB picker and keeps the Agent PATCH payload an array of refs", async () => {
  const visible = { kbs: [
    { ref: "kb1", source: "self", sourceId: "self", label: "self", kbId: "kb1", name: "One", queryable: true, docs: 1 },
    { ref: "p:k/kb9", source: "provisioned", sourceId: "p:k", label: "Platform", kbId: "kb9", name: "Nine", queryable: true, docs: 2 },
  ], sources: [] };
  const h = await featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (path === "/knowledge/visible") return visible;
    if (path === "/knowloom/kbs") throw new Error("legacy catalog must not be needed");
    if (path === "/agents/a1") return { agentId: "a1", revision: 10, knowloomKbs: options.body.knowloomKbs };
    if (options?.method) return installationResponse(path, options);
    if (path === "/installations") return [installation];
    if (path === "/conversations/discovered") return [{ provider: "feishu", connectionId: "c2", conversationId: "g2", displayName: "New" }];
    if (path === "/agents") return [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: ["kb1"] }];
    if (path === "/coding-workspaces") return [];
    return [];
  });
  try {
    await h.page.refresh(); await newBinding(h);
    const boxes = h.document.body.querySelectorAll("input").filter((n: TestNode) => n.name === "kb-ref");
    expect(boxes.map((b: TestNode) => b.value)).toEqual(["kb1", "p:k/kb9"]); expect(boxes[0]!.checked).toBe(true); expect(h.page.node.textContent).toContain("平台共享"); expect((boxes[1]!.parentNode as TestNode & { title: string }).title).toContain("共享 · Platform");
    boxes[1]!.checked = true; boxes[1]!.dispatch("change"); expect(h.page.isDirty()).toBe(true);
    h.button("保存绑定").click(); await flush();
    expect(writes(h)[0]).toEqual({ path: "/agents/a1", options: { method: "PATCH", body: { expectedRevision: 9, knowloomKbs: ["kb1", "p:k/kb9"] } } });
    expect(writes(h)[1]?.path).toBe("/installations/bind");
  } finally { h.dispose(); }
});
test("task mode select shows the current value and sends only the changed value to the dedicated route", async () => {
  const h = await setup(); await h.page.refresh(); h.button("更换绑定").click(); await flush();
  const select = h.byId("installation-taskMode");
  expect(select.value).toBe("conversation"); expect(select.options.map(option => option.textContent)).toEqual(["普通对话", "私有任务（发起人身份）"]);
  expect(h.page.node.textContent).toContain("私有任务模式下，发给 Agent 的请求会成为发起人本人的私有任务，使用发起人自己绑定的工作账号。");
  h.button("保存任务模式").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("installation-taskMode", "private_task", "change"); h.button("保存任务模式").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.path).toBe("/installations/i1/task-mode");
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 7, taskMode: "private_task" }); h.dispose();
});
test("task mode receipt must echo the requested mode", async () => {
  const h = await setup(async (path, options) => ({ ...installationResponse(path, options), taskMode: "conversation" }));
  await h.page.refresh(); h.button("更换绑定").click(); await flush(); h.input("installation-taskMode", "private_task", "change"); h.button("保存任务模式").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.page.isDirty()).toBe(true); h.dispose();
});

// Group sharing section: modes, source account, MCP read/write tools, account plugins.
const tools = [{ name: "get_quote", tier: "read", share: "read", description: "Quote" }, { name: "submit_order", tier: "write", share: "write", description: "Order" }, { name: "list_items", tier: "read", share: "read", description: "" }, { name: "drop_all", tier: "write", share: "denied", description: "" }];
const candidates = [{ accountId: "acc1", displayName: "Alice", plugins: [{ id: "calendar", label: "Calendar" }, { id: "mail", label: "Mail" }], mcpServers: [{ serverId: "alice-crm", label: "Alice CRM" }] }];
async function sharedSetup(opts: { kind?: string; shared?: any[]; mode?: string; extra?: Record<string, unknown>; readOnly?: boolean; cands?: any[]; audit?: any[]; put?: (path: string, options: any) => Promise<unknown> } = {}) {
  const item = { ...installation, sharedMcp: opts.shared ?? [], groupShareMode: opts.mode ?? "mcp", ...opts.extra };
  const convo = { provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing", ...(opts.kind ? { conversationKind: opts.kind } : {}) };
  return featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (options?.method === "PUT" && opts.put) return opts.put(path, options);
    if (options?.method === "PUT" && path.endsWith("/group-sharing")) return { ...item, revision: item.revision + 1, groupShareMode: options.body.mode, shareSourceAccountId: options.body.sourceAccountId ?? null, sharedPluginIds: options.body.pluginIds ?? [] };
    if (options?.method === "PUT") return { ...item, revision: item.revision + 1, sharedMcp: options.body.servers.map((s: any) => ({ ...s, status: "active" })) };
    if (options?.method) return installationResponse(path, options);
    if (path === "/installations") return [item];
    if (path === "/conversations/discovered") return [convo];
    if (path === "/agents") return [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: [] }];
    if (path === "/mcp/servers") return { servers: [{ serverId: "quotes", label: "Quotes", profile: "generic" }, { serverId: "kb", label: "KB", profile: "knowloom" }] };
    if (path.startsWith("/mcp/servers/quotes/tools")) return { server: { serverId: "quotes", readOnly: opts.readOnly ?? true }, tools };
    if (path.startsWith("/mcp/servers/alice-crm/tools")) return { server: { serverId: "alice-crm", readOnly: false }, tools };
    if (path.endsWith("/group-sharing/candidates")) return { candidates: opts.cands ?? candidates };
    if (path.endsWith("/shared-mcp/audit")) return { writes: opts.audit ?? [] };
    if (path === "/knowledge/visible") return null;
    return [];
  });
}
async function openEditor(h: Awaited<ReturnType<typeof sharedSetup>>) { await h.page.refresh(); h.button("更换绑定").click(); await flush(); }
const put = (h: Awaited<ReturnType<typeof sharedSetup>>) => h.calls.filter(c => c.options?.method === "PUT");
async function addQuotes(h: Awaited<ReturnType<typeof sharedSetup>>, ...names: string[]) {
  h.button("添加服务").click(); await flush();
  h.input("shared-mcp-server", "quotes", "change"); h.button("读取工具").click(); await flush();
  for (const n of names) { const box = h.byId("shared-mcp-tool-" + n); box.checked = true; box.dispatch("change"); }
}
function tick(h: Awaited<ReturnType<typeof sharedSetup>>, id: string, on = true) { const box = h.byId(id); box.checked = on; box.dispatch("change"); return box; }
test("shared MCP section shows for group and unknown kind, hides for direct", async () => {
  for (const [kind, shown] of [["group", true], [undefined, true], ["direct", false]] as const) {
    const h = await sharedSetup(kind ? { kind } : {}); await openEditor(h);
    expect(h.page.node.textContent.includes("群共享")).toBe(shown); h.dispose();
  }
});
test("shared MCP hides denied tools, tags read and write, excludes knowloom, and expansion needs the acknowledgement", async () => {
  const h = await sharedSetup({ kind: "group" }); await openEditor(h);
  await addQuotes(h, "get_quote");
  expect(h.document.getElementById("shared-mcp-tool-drop_all")).toBeNull();
  const tags = (id: string) => h.byId(id).parentNode!.querySelectorAll(".tag").map((n: TestNode) => n.textContent);
  expect(tags("shared-mcp-tool-get_quote")).toEqual(["读"]); expect(tags("shared-mcp-tool-submit_order")).toEqual(["写"]);
  expect(h.byId("shared-mcp-server").options.map((o: TestNode) => o.value)).toEqual(["", "quotes"]);
  expect(h.page.node.textContent).toContain("本群任何成员");
  expect(h.button("保存群共享工具").disabled).toBe(true);
  const ack = h.byId("shared-mcp-ack"); ack.checked = true; ack.dispatch("change");
  expect(h.button("保存群共享工具").disabled).toBe(false);
  h.button("保存群共享工具").click(); await flush();
  expect(put(h)).toHaveLength(1); expect(put(h)[0]!.path).toBe("/installations/i1/shared-mcp");
  expect(put(h)[0]!.options.body).toEqual({ servers: [{ serverId: "quotes", tools: [{ name: "get_quote", access: "read" }] }], expectedRevision: 7, acknowledged: ["group_share"] });
  h.dispose();
});
test("shared MCP status labels render and shrinking saves without acknowledgement", async () => {
  const shared = [{ serverId: "quotes", tools: ["get_quote", "list_items"], status: "needs_reconfirm" }, { serverId: "gone", tools: ["x"], status: "unavailable" }];
  const h = await sharedSetup({ kind: "group", shared }); await openEditor(h);
  const text = h.page.node.textContent; expect(text).toContain("需重新确认"); expect(text).toContain("不可用");
  expect(h.button("保存群共享工具").disabled).toBe(true);
  h.button("移除服务").click(); await flush();
  expect(h.document.getElementById("shared-mcp-ack")).toBeNull(); expect(h.button("保存群共享工具").disabled).toBe(false);
  h.button("保存群共享工具").click(); await flush();
  expect(put(h)[0]!.options.body).toEqual({ servers: [{ serverId: "gone", tools: [{ name: "x", access: "read" }] }], expectedRevision: 7 }); h.dispose();
});
test("shared MCP 409 confirmation_required shows the server preview and requires the checkbox", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  const h = await sharedSetup({ kind: "group", put: async () => { throw new ApiError(409, "confirmation_required", "x", undefined, undefined, { preview: "SERVER-PREVIEW-TEXT", changes: [] }); } });
  await openEditor(h); await addQuotes(h, "get_quote");
  const ack = h.byId("shared-mcp-ack"); ack.checked = true; ack.dispatch("change");
  h.button("保存群共享工具").click(); await flush();
  expect(h.page.node.textContent).toContain("SERVER-PREVIEW-TEXT"); expect(h.byId("shared-mcp-ack").checked).toBe(false);
  expect(h.button("保存群共享工具").disabled).toBe(true); h.dispose();
});
test("shared MCP revision conflict and shared_mcp_* errors show Chinese messages", async () => {
  const { responseError } = await import("../../src/admin/console/client/core/errors.ts");
  expect(responseError(400, { code: "shared_mcp_tool_not_read_only", message: "en" }).message).toContain("只读");
  expect(responseError(400, { code: "shared_mcp_direct_conversation" }).message).toContain("单聊");
  expect(responseError(409, { code: "confirmation_required", details: { preview: "P", changes: ["a"] } }).extra).toEqual({ preview: "P", changes: ["a"] });
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  const h = await sharedSetup({ kind: "group", put: async () => { throw new ApiError(409, "revision_conflict", "x"); } });
  await openEditor(h); await addQuotes(h, "get_quote");
  const ack = h.byId("shared-mcp-ack"); ack.checked = true; ack.dispatch("change");
  h.button("保存群共享工具").click(); await flush();
  expect(h.page.node.textContent).toContain("内容已变化"); h.dispose();
});

test("mode radios switch sections; saving none/mcp posts the group-sharing PUT", async () => {
  const h = await sharedSetup({ kind: "group", mode: "none" }); await openEditor(h);
  expect(h.page.node.textContent).toContain("当前状态：未共享");
  expect(["none", "mcp", "account"].map(m => h.document.getElementById("group-share-mode-" + m))).not.toContain(null);
  expect(h.document.getElementById("shared-mcp-server")).toBeNull();
  expect(h.document.getElementById("group-share-source")).toBeNull();
  tick(h, "group-share-mode-mcp");
  expect(h.byId("group-share-source").options.map((o: TestNode) => o.textContent)).toEqual(["平台", "Alice"]);
  h.input("group-share-source", "acc1", "change"); h.button("保存共享方式").click(); await flush();
  expect(put(h)[0]!.path).toBe("/installations/i1/group-sharing");
  expect(put(h)[0]!.options.body).toEqual({ mode: "mcp", sourceAccountId: "acc1", expectedRevision: 7 });
  h.dispose();
});
test("MCP tools of an account source come from its candidates and are fetched with ?source=", async () => {
  const h = await sharedSetup({ kind: "group", mode: "mcp", extra: { shareSourceAccountId: "acc1", shareSourceDisplayName: "Alice", sharingStatus: "active" } }); await openEditor(h);
  expect(h.page.node.textContent).toContain("当前状态：生效"); expect(h.page.node.textContent).toContain("Alice");
  h.button("添加服务").click(); await flush();
  expect(h.calls.some(c => c.path === "/mcp/servers")).toBe(false);
  expect(h.byId("shared-mcp-server").options.map((o: TestNode) => o.value)).toEqual(["", "alice-crm"]);
  h.input("shared-mcp-server", "alice-crm", "change"); h.button("读取工具").click(); await flush();
  expect(h.calls.some(c => c.path === "/mcp/servers/alice-crm/tools?source=acc1")).toBe(true);
  h.dispose();
});
test("write tools need the second acknowledgement and send both keys; read-only tools only the first", async () => {
  const h = await sharedSetup({ kind: "group", mode: "mcp", readOnly: false }); await openEditor(h);
  await addQuotes(h, "submit_order");
  expect(h.page.node.textContent).toContain("写工具"); expect(h.button("保存群共享工具").disabled).toBe(true);
  tick(h, "shared-mcp-ack"); expect(h.button("保存群共享工具").disabled).toBe(true);
  tick(h, "shared-mcp-ack-write"); expect(h.button("保存群共享工具").disabled).toBe(false);
  expect(h.byId("shared-mcp-ack-write").parentNode!.textContent).toContain("我已了解写操作风险：群内任何成员都可发起，每次需发起人在群里确认");
  h.button("保存群共享工具").click(); await flush();
  expect(put(h)[0]!.options.body).toEqual({ servers: [{ serverId: "quotes", tools: [{ name: "submit_order", access: "write" }] }], expectedRevision: 7, acknowledged: ["group_share", "group_share_write"] });
  h.dispose();
});
test("a read-only server disables its write tools with a hint", async () => {
  const h = await sharedSetup({ kind: "group", mode: "mcp", readOnly: true }); await openEditor(h);
  await addQuotes(h);
  const box = h.byId("shared-mcp-tool-submit_order"); expect(box.disabled).toBe(true);
  box.checked = true; box.dispatch("change"); expect(h.document.getElementById("shared-mcp-ack-write")).toBeNull();
  expect(h.page.node.textContent).toContain("该服务为只读，需先在「MCP 服务」中开启写入");
  expect(h.byId("shared-mcp-tool-get_quote").disabled).toBe(false); h.dispose();
});
test("a group_share_write 409 asks for the write acknowledgement even without a client-side write change", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  let calls = 0;
  const h = await sharedSetup({ kind: "group", mode: "mcp", put: async () => { calls++; throw new ApiError(409, "confirmation_required", "x", undefined, undefined, { preview: "WRITE-PREVIEW", changes: ["group_share_write"] }); } });
  await openEditor(h); await addQuotes(h, "get_quote"); tick(h, "shared-mcp-ack");
  h.button("保存群共享工具").click(); await flush();
  expect(calls).toBe(1); expect(h.page.node.textContent).toContain("WRITE-PREVIEW");
  expect(h.byId("shared-mcp-ack").checked).toBe(false); expect(h.byId("shared-mcp-ack-write").checked).toBe(false);
  tick(h, "shared-mcp-ack"); tick(h, "shared-mcp-ack-write"); expect(h.button("保存群共享工具").disabled).toBe(false); h.dispose();
});
test("account mode multi-selects the source's plugins and handles the account_share 409 with preview and acknowledgement", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  let first = true;
  const h = await sharedSetup({ kind: "group", mode: "none", put: async (_p, options) => {
    if (first) { first = false; throw new ApiError(409, "confirmation_required", "x", undefined, undefined, { preview: "ACCOUNT-PREVIEW", changes: ["account_share"] }); }
    return { ...installation, revision: 8, groupShareMode: "account", shareSourceAccountId: "acc1", sharedPluginIds: options.body.pluginIds, sharedMcp: [] };
  } });
  await openEditor(h); tick(h, "group-share-mode-account");
  expect(h.byId("group-share-source").options.map((o: TestNode) => o.textContent)).toEqual(["请选择来源账号", "Alice"]);
  expect(h.document.getElementById("group-share-plugin-calendar")).toBeNull();
  h.input("group-share-source", "acc1", "change");
  expect(h.button("保存共享方式").disabled).toBe(true);
  tick(h, "group-share-plugin-calendar"); tick(h, "group-share-plugin-mail");
  h.button("保存共享方式").click(); await flush();
  expect(h.page.node.textContent).toContain("ACCOUNT-PREVIEW"); expect(h.button("保存共享方式").disabled).toBe(true);
  tick(h, "group-share-ack"); h.button("保存共享方式").click(); await flush();
  expect(put(h)).toHaveLength(2);
  expect(put(h)[0]!.options.body).toEqual({ mode: "account", sourceAccountId: "acc1", pluginIds: ["calendar", "mail"], expectedRevision: 7 });
  expect(put(h)[1]!.options.body).toEqual({ mode: "account", sourceAccountId: "acc1", pluginIds: ["calendar", "mail"], expectedRevision: 7, acknowledged: ["account_share"] });
  h.dispose();
});
test("sharing status labels, including the withdrawn state", async () => {
  for (const [status, label] of [["active", "生效"], ["inactive_source_disabled", "来源账号已停用"], ["inactive_no_plugins", "未选择插件"], ["withdrawn", "已被来源账号撤回"], ["none", "未共享"]] as const) {
    const mode = status === "withdrawn" || status === "none" ? "none" : "account";
    const h = await sharedSetup({ kind: "group", mode, extra: { sharingStatus: status, shareSourceAccountId: mode === "none" ? null : "acc1", shareSourceDisplayName: "Alice", sharedPluginIds: [] } });
    await openEditor(h); expect(h.page.node.textContent).toContain("当前状态：" + label); h.dispose();
  }
});
test("existing write entries list the recent write audit", async () => {
  const shared = [{ serverId: "quotes", tools: [{ name: "submit_order", access: "write" }], status: "active" }];
  const h = await sharedSetup({ kind: "group", shared, audit: [{ createdAt: 1_700_000_000_000, senderId: "u-77", serverId: "quotes", tool: "submit_order", outcome: "rejected" }] });
  await openEditor(h);
  expect(h.page.node.textContent).toContain("最近写调用记录"); expect(h.page.node.textContent).toContain("u-77"); expect(h.page.node.textContent).toContain("quotes/submit_order"); expect(h.page.node.textContent).toContain("被拒绝");
  h.dispose();
});
test("new group-sharing error codes have Chinese messages", async () => {
  const { responseError } = await import("../../src/admin/console/client/core/errors.ts");
  for (const code of ["group_share_invalid", "group_share_source_invalid", "group_share_source_must_be_host", "group_share_plugin_not_installed", "group_share_direct_conversation", "group_share_provider_unsupported", "group_share_unavailable", "shared_mcp_server_read_only", "shared_mcp_tool_not_write"]) {
    expect(responseError(400, { code, message: "en" }).message).toMatch(/[一-鿿]/);
  }
});
