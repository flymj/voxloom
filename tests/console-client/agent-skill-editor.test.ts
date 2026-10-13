import { expect, test } from "bun:test";
import { agentDraft, parseAgent, saveAgent, validateAgentDraft } from "../../src/admin/console/client/features/agents/model.ts";
import { ApiError, responseError } from "../../src/admin/console/client/core/errors.ts";
import { deferred, fakeAgent, harness, tick, type NodeStub } from "./support/app-harness.ts";

const a = "a".repeat(64), b = "b".repeat(64);
const source = { id: "source-one", rootId: "projects", relativePath: "kit/search", status: "valid", name: "search", description: "Find evidence", digest: a };
const pin = { name: "search", digest: a };
const pending = { retained: [], sources: [{ ...source, kind: "source" as const, sourceState: "current" as const }] };
const scan = (entry = source) => ({ rootId: "projects", relativePath: "", status: "ready", complete: true, entries: [entry], plugins: [], discoveredCount: 1 });
const json = (value: unknown) => Promise.resolve(Response.json(value));
function catalog(path: string, installed: unknown[] = []) {
  if (path.endsWith("/skills")) return json({ skills: installed, selected: [] });
  if (path.endsWith("/skill-sources")) return json({ roots: [{ id: "projects", label: "Projects", status: "ready" }] });
  if (path.includes("/browse?")) return json({ rootId: "projects", relativePath: "", status: "ready", complete: true, directories: [] });
  if (path.includes("/scan?")) return json(scan());
  return undefined;
}
type Harness = Awaited<ReturnType<typeof harness>>;
async function open(transport?: NonNullable<Parameters<typeof harness>[0]>["transport"]) {
  const h = await harness({ transport: (path, init) => transport?.(path, init) ?? catalog(path) });
  await h.login(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit"); return h;
}
function checkbox(h: Harness, label = "选择 search", checked = true) {
  const node = h.root.querySelectorAll("input").find((n: NodeStub) => n.getAttribute("aria-label") === label);
  expect(node, label).toBeDefined(); node!.checked = checked; node!.dispatch("change"); return node!;
}
const writes = (h: Harness) => h.calls.filter(c => /\/agents(?:\/|$)/.test(c.path) && c.init.method !== "GET");

test("real Agent resources mount shared source picker; clean reads do not dirty and checkbox never writes", async () => {
  const h = await open();
  expect(h.root.textContent).toContain("Find evidence");
  expect(h.calls.some(c => c.path.endsWith("/agents/agent_fake_one/skills"))).toBe(true);
  expect(h.calls.some(c => c.path.includes("/skill-sources/scan?"))).toBe(true);
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
  checkbox(h); expect(writes(h)).toEqual([]); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("取消选择 search").click(); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

test("top Save applies metadata and source pins atomically and trusts exactly response.agent", async () => {
  const actual = fakeAgent({ displayName: "Server canonical name", instructions: "Server canonical instructions", skills: [pin], revision: 9 });
  const h = await open(path => path.endsWith("/skills/apply") ? json({ agentId: actual.agentId, revision: actual.revision, agent: actual, skills: [pin], installed: [pin], reused: [] }) : undefined);
  checkbox(h); h.input("field-displayName", "Edited metadata"); h.button("保存配置").click(); await tick();
  expect(writes(h).map(c => ({ path: c.path, body: c.body }))).toEqual([{ path: "/api/admin/v1/agents/agent_fake_one/skills/apply", body: { expectedRevision: 3, sources: [{ rootId: "projects", relativePath: "kit/search", digest: a }], retained: [], agentPatch: { displayName: "Edited metadata" } } }]);
  expect(h.byId("field-displayName").value).toBe("Server canonical name"); expect(h.byId("field-instructions").value).toBe("Server canonical instructions");
  expect(h.root.textContent).toContain("基于 v9"); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
  expect(h.root.textContent).toContain("保留快照");
});

test("replacement requires explicit confirmation before replaceNames and never retries a conflict", async () => {
  const installed = [{ ...pin, digest: b, description: "Old installed package" }];
  const h = await open(path => path.endsWith("/skills") ? catalog(path, installed) : path.endsWith("/skills/apply") ? Promise.resolve(Response.json({ code: "overwrite_required" }, { status: 409 })) : undefined);
  checkbox(h); h.button("保存配置").click(); await tick(); expect(writes(h)).toEqual([]);
  h.button("保留草稿").click(); await tick(); expect(writes(h)).toEqual([]); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("保存配置").click(); await tick(); h.button("确认替换并保存").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.body.replaceNames).toEqual(["search"]);
  expect(h.root.textContent).toContain("技能选择尚未应用"); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
});

for (const status of [409, 500]) test(`failed apply ${status} retains metadata and source provenance for explicit retry`, async () => {
  const h = await open(path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({ code: "unknown_safe_error" }, { status })) : undefined);
  checkbox(h); h.input("field-displayName", "Keep metadata"); h.button("保存配置").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(h.byId("field-displayName").value).toBe("Keep metadata"); expect(h.root.textContent).toContain("新来源");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("保存配置").click(); await tick(); expect(writes(h)).toHaveLength(2); expect(writes(h)[1]!.body).toEqual(writes(h)[0]!.body);
});

test("adapter partial failure retains safe diagnostics and both drafts without readback or retry", async () => {
  const original = parseAgent(fakeAgent());
  const second = { ...pending.sources[0]!, name: "summarize", digest: b, relativePath: "kit/summarize" };
  const draft = { ...agentDraft(original), displayName: "Keep partial metadata", instructions: "Keep partial instructions", skills: [pin, { name: second.name, digest: b }], pendingSkills: { retained: [], sources: [...pending.sources, second] } };
  const before = structuredClone(draft), originalBefore = structuredClone(original), calls: Array<{ path: string; options: any }> = [];
  const safeError = responseError(500, { code: "install_failed", message: "PRIVATE SERVER PATH /home/secret", draftPreserved: true, selectionChanged: false, installedUnselected: [{ ...pin, path: "/home/secret" }], currentRevision: 3 });
  let applied = false;
  const failure = await saveAgent(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith("/skills/apply")) { applied = true; throw safeError; }
    if (applied) throw new ApiError(503, "request_failed", "Readback unavailable");
    return { skills: [], selected: [] };
  }, original, draft).catch(error => error);
  expect(failure).toBeInstanceOf(ApiError); expect(failure.details).toBe(safeError.details);
  expect(failure.message).toContain("已安装但未选中：search · " + a.slice(0, 12));
  expect(failure.message).not.toContain("summarize"); expect(failure.message).not.toContain(a);
  expect(JSON.stringify(failure)).not.toContain("/home/secret"); expect(failure.message).not.toContain("PRIVATE SERVER PATH");
  expect(draft).toEqual(before); expect(original).toEqual(originalBefore);
  expect(calls.map(call => call.path)).toEqual(["/agents/agent_fake_one/skills", "/agents/agent_fake_one/skills/apply"]);
  expect(calls[1]!.options.body).toMatchObject({ expectedRevision: 3, sources: [{ rootId: "projects", relativePath: "kit/search", digest: a }, { rootId: "projects", relativePath: "kit/summarize", digest: b }], agentPatch: { displayName: "Keep partial metadata", instructions: "Keep partial instructions" } });
});

test("bundled Agent partial failure displays installed-unselected diagnostics despite failed reload", async () => {
  const second = { ...source, id: "source-two", name: "summarize", relativePath: "kit/summarize", digest: b };
  let applied = false;
  const h = await open(path => {
    if (path.endsWith("/skills/apply")) { applied = true; return Promise.resolve(Response.json({ code: "install_failed", message: "PRIVATE SERVER PATH /home/secret", draftPreserved: true, selectionChanged: false, installedUnselected: [{ ...pin, path: "/home/secret" }], currentRevision: 3 }, { status: 500 })); }
    if (applied && (path.endsWith("/skills") || path.endsWith("/agents"))) return Promise.resolve(Response.json({}, { status: 503 }));
    if (path.includes("/scan?")) return json({ ...scan(), entries: [source, second], discoveredCount: 2 });
    return undefined;
  });
  checkbox(h); checkbox(h, "选择 summarize"); h.input("field-displayName", "Keep partial metadata"); h.input("field-instructions", "Keep partial instructions");
  h.button("保存配置").click(); await tick();
  const diagnostic = "已安装但未选中：search · " + a.slice(0, 12);
  expect(h.root.textContent).toContain(diagnostic);
  h.button("重新读取最新配置").click(); await tick(); h.button("放弃草稿并重新读取").click(); await tick();
  expect(h.calls.at(-1)!.path).toEndWith("/agents"); expect(h.root.textContent).toContain(diagnostic);
  expect(h.byId("field-displayName").value).toBe("Keep partial metadata"); expect(h.byId("field-instructions").value).toBe("Keep partial instructions");
  for (const label of ["选择 search", "选择 summarize"]) expect(h.root.querySelectorAll("input").find(node => node.getAttribute("aria-label") === label)?.checked).toBe(true);
  expect(h.root.textContent).toContain("Projects / kit/search"); expect(h.root.textContent).toContain("Projects / kit/summarize");
  expect(h.root.textContent).not.toContain("已安装但未选中：summarize"); expect(h.root.textContent).not.toContain("PRIVATE SERVER PATH"); expect(h.root.textContent).not.toContain("/home/secret");
  expect(h.root.textContent).toContain("基于 v3"); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.path).toEndWith("/skills/apply"); expect(writes(h)[0]!.body.sources).toHaveLength(2);
});

test("new Agent resources create identity first, remain open, then select and preserve a failed skill draft", async () => {
  const h = await harness({ agents: [], transport: path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({}, { status: 409 })) : catalog(path) });
  await h.login(); h.button("创建 Agent").click(); await tick();
  expect(h.root.textContent).toContain("先保存创建，再选择技能"); expect(h.calls.some(c => c.path.includes("/skill-sources"))).toBe(false);
  h.input("field-displayName", "New Agent"); h.input("field-modelId", "fake-model", "change"); h.button("保存并继续配置").click(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_created/edit"); expect(h.byId("field-displayName").value).toBe("New Agent");
  checkbox(h); h.button("保存配置").click(); await tick();
  expect(writes(h).map(c => c.path)).toEqual(["/api/admin/v1/agents", "/api/admin/v1/agents/agent_fake_created/skills/apply"]);
  expect(h.root.textContent).toContain("Agent 已存在"); expect(h.root.textContent).toContain("技能选择尚未应用"); expect(h.root.textContent).toContain("新来源");
});

test("QCA hides local picker but cannot silently save or drop a pending local source draft", async () => {
  const h = await open(); checkbox(h); h.input("field-kind", "qca", "change");
  h.input("field-qcaAgentId", "agent_fake_remote", "change"); h.input("field-qcaEnvironmentId", "env_fake_remote", "change");
  h.byId("agent-form").dispatch("submit"); await tick(); expect(writes(h)).toEqual([]); expect(h.root.textContent).toContain("本地技能草稿");
  h.input("field-kind", "local", "change"); h.button("刷新来源").click(); await tick();
  expect(h.root.textContent).toContain("新来源"); expect(checkbox(h).checked).toBe(true);
});

test("a rerender while QCA is selected restores local source preview and provenance on switch-back", async () => {
  const h = await open(path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({}, { status: 409 })) : undefined);
  checkbox(h); h.input("field-kind", "qca", "change");
  const oldName = h.byId("field-displayName");
  h.history.pauseGo(); h.location.hash = "#settings"; await tick();
  // Let the real app's history restoration watchdog rerender the same draft.
  await new Promise(resolve => setTimeout(resolve, 1700));
  expect(h.byId("field-displayName")).not.toBe(oldName);
  h.input("field-kind", "local", "change"); await tick();
  h.button("保存配置").click(); await tick();
  expect(writes(h)).toHaveLength(1);
  expect(writes(h)[0]!.body.sources).toEqual([{ rootId: "projects", relativePath: "kit/search", digest: a }]);
  expect(writes(h)[0]!.body.retained).toEqual([]);
});

test("refresh invalidates changed source without upgrading and blocks Save until explicit adoption", async () => {
  let digest = a;
  const h = await open(path => path.includes("/scan?") ? json(scan({ ...source, digest })) : undefined); checkbox(h);
  digest = b; h.button("刷新来源").click(); await tick(); expect(h.root.textContent).toContain("来源已变化");
  h.byId("agent-form").dispatch("submit"); await tick(); expect(writes(h)).toEqual([]);
  h.button("采用新摘要 search").click(); expect(h.button("保存配置").disabled).toBe(false);
});

test("public-Agent confirmation still precedes any atomic skill write", async () => {
  const h = await open(); checkbox(h); h.input("field-pzoneAccess", "public", "change"); h.button("保存配置").click(); await tick();
  expect(writes(h)).toEqual([]); h.button("继续编辑").click(); await tick(); expect(writes(h)).toEqual([]); expect(h.root.textContent).toContain("新来源");
});

for (const reset of ["route", "account"]) test(`late skill reads and old controls are fenced on ${reset} disposal`, async () => {
  const late = deferred<Response>();
  const h = await open(path => path.includes("/scan?") ? late.promise : undefined);
  const editorNode = h.root.querySelectorAll("section").find(n => n.className.includes("editor-page"))!;
  if (reset === "route") { h.location.hash = "#settings"; await tick(); }
  else { h.store.set("voxloom.console.logout-epoch", "new-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); }
  late.resolve(Response.json(scan({ ...source, description: "PRIVATE LATE SOURCE" }))); await tick();
  expect(h.root.textContent).not.toContain("PRIVATE LATE SOURCE"); expect(editorNode.textContent).not.toContain("PRIVATE LATE SOURCE");
  expect(writes(h)).toEqual([]);
});

test("saving freezes picker controls, prevents duplicate writes, and fences old-revision controls", async () => {
  const gate = deferred<Response>(); const h = await open(path => path.endsWith("/skills/apply") ? gate.promise : undefined);
  const oldChoice = checkbox(h); h.button("保存配置").click(); await tick();
  expect(h.button("刷新来源").disabled).toBe(true);
  oldChoice.checked = false; oldChoice.dispatch("change"); h.button("保存配置").click(); await tick(); expect(writes(h)).toHaveLength(1);
  const actual = fakeAgent({ revision: 4, skills: [pin] });
  gate.resolve(Response.json({ agentId: actual.agentId, revision: 4, agent: actual, skills: [pin], installed: [pin], reused: [] })); await tick();
  oldChoice.checked = true; oldChoice.dispatch("change"); await tick();
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false); expect(writes(h)).toHaveLength(1);
});

test("failed explicit reload retains source and metadata draft and unlocks the picker", async () => {
  let fail = false;
  const h = await open(path => fail && path.endsWith("/agents") ? Promise.resolve(Response.json({}, { status: 500 })) : undefined);
  checkbox(h); h.input("field-displayName", "Reload preserved"); fail = true;
  h.button("重新读取最新配置").click(); await tick(); h.button("放弃草稿并重新读取").click(); await tick();
  expect(h.byId("field-displayName").value).toBe("Reload preserved"); expect(h.root.textContent).toContain("新来源"); expect(writes(h)).toEqual([]);
  expect(h.button("刷新来源").disabled).toBe(false); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
});

test("save-and-leave uses the same atomic apply rather than metadata PATCH", async () => {
  const actual = fakeAgent({ revision: 4, displayName: "Saved on leave", skills: [pin] });
  const h = await open(path => path.endsWith("/skills/apply") ? json({ agentId: actual.agentId, revision: 4, agent: actual, skills: [pin], installed: [pin], reused: [] }) : undefined);
  checkbox(h); h.input("field-displayName", "Saved on leave"); h.location.hash = "#settings"; await tick(); h.button("保存并离开").click(); await tick();
  expect(h.location.hash).toBe("#resources/models"); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.path).toEndWith("/skills/apply");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

test("persisted QCA has no local picker reads and exec remains disabled", async () => {
  const h = await harness({ agents: [fakeAgent({ kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_fake_remote", qcaEnvironmentId: "env_fake_remote" })] });
  await h.login(); await tick();
  expect(h.root.textContent).toContain("远端 Agent 不使用本地技能"); expect(h.calls.some(c => /\/(skills|skill-sources)/.test(c.path))).toBe(false);
  expect(h.byId("field-capability-exec").disabled).toBe(true);
});

test("QCA to local conversion is saved before mounting server-local skill sources", async () => {
  const h = await harness({ agents: [fakeAgent({ kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_fake_remote", qcaEnvironmentId: "env_fake_remote" })], transport: path => catalog(path) });
  await h.login(); await tick();
  h.input("field-kind", "local", "change"); h.input("field-modelId", "fake-model", "change"); await tick();
  expect(h.calls.some(c => /\/(skills|skill-sources)/.test(c.path))).toBe(false);
  expect(h.root.textContent).toContain("先保存切换为本地，再选择技能");
  h.button("保存并继续配置").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.init.method).toBe("PATCH");
  expect(h.root.textContent).toContain("Find evidence");
});

test("account reset invalidates a replacement confirmation before any apply", async () => {
  const h = await open(path => path.endsWith("/skills") ? catalog(path, [{ ...pin, digest: b, description: "Old" }]) : undefined);
  checkbox(h); h.button("保存配置").click(); await tick(); const confirm = h.button("确认替换并保存");
  h.store.set("voxloom.console.logout-epoch", "new-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
  confirm.click(); await tick(); expect(writes(h)).toEqual([]); expect(h.root.textContent).not.toContain("新来源");
});

test("adapter validates hidden drafts, excludes ephemeral JSON, and rejects mismatched apply records", async () => {
  const original = parseAgent(fakeAgent());
  const draft = { ...agentDraft(original), skills: [pin], pendingSkills: pending };
  expect(validateAgentDraft({ ...draft, kind: "qca", skills: [], modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" }, false)).toContain("本地技能草稿");
  const calls: any[] = [];
  await expect(saveAgent(async (path, options) => { calls.push({ path, options }); return path.endsWith("/skills") ? { skills: [], selected: [] } : { agentId: original.agentId, revision: 4, agent: { ...original, agentId: "wrong", revision: 4 }, skills: [pin], installed: [], reused: [] }; }, original, draft)).rejects.toHaveProperty("code", "invalid_response");
  expect(calls.at(-1).options.body).not.toHaveProperty("pendingSkills"); expect(calls.at(-1).options.body.agentPatch).not.toHaveProperty("skills");
});

test("skill-carrying save also asks for MCP acknowledgement and retries the apply once with acknowledged", async () => {
  const actual = fakeAgent({ displayName: "Saved", skills: [pin], revision: 9 });
  const h = await open((path, init) => {
    if (!path.endsWith("/skills/apply")) return undefined;
    if (!JSON.parse(init.body).acknowledged) return json({ code: "confirmation_required", changes: ["mcpServers+:crm"] }).then(r => new Response(r.body, { status: 409, headers: r.headers }));
    return json({ agentId: actual.agentId, revision: actual.revision, agent: actual, skills: [pin], installed: [pin], reused: [] });
  });
  checkbox(h); h.input("field-displayName", "Saved"); h.button("保存配置").click(); await tick();
  expect(h.root.textContent + h.document.body.textContent).toContain("crm"); expect(writes(h)).toHaveLength(1);
  h.button("保留草稿").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("保存配置").click(); await tick(); h.button("确认添加并保存").click(); await tick();
  expect(writes(h)).toHaveLength(3);
  expect(writes(h)[1]!.body.acknowledged).toBeUndefined(); expect(writes(h)[2]!.body.acknowledged).toEqual(["mcpServers+:crm"]);
  expect(h.root.textContent).toContain("基于 v9");
});
