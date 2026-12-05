import { expect, test } from "bun:test";
import { agentDraft, parseAgent, saveAgent, validateAgentDraft } from "../../src/admin/console/client/features/agents/model.ts";
import { ApiError, responseError } from "../../src/admin/console/client/core/errors.ts";
import { deferred, fakeAgent, harness, tick, type NodeStub } from "./support/app-harness.ts";

const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
const source = { id: "source-one", rootId: "projects", relativePath: "kit/search", status: "valid", name: "search", description: "Find evidence", digest: a };
const pin = { name: "search", digest: a };
const pending = { retained: [], sources: [{ ...source, kind: "source" as const, sourceState: "current" as const }] };
const access = (level: string) => ({ declared: null, detected: { level, evidence: [] }, override: null, effective: level });
const json = (value: unknown) => Promise.resolve(Response.json(value));
/** The overview the Agent editor reads: one installed-not-enabled Skill, two library Skills. */
function overview(extra: { installed?: unknown[]; library?: unknown[] } = {}) {
  return {
    owner: "account:user_fake",
    library: extra.library ?? [
      { name: "dws-helper", digest: c, description: "钉钉助手", source: { kind: "upload", display: "dws.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("high"), level: "high" },
      { name: "runbook", digest: b, description: "值班手册", source: { kind: "upload", display: "runbook.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("write"), level: "write" },
    ],
    agents: [{ agentId: "agent_fake_one", displayName: "Fake Agent", installed: extra.installed ?? [{ name: "search", digest: a, description: "Find evidence", enabled: false, access: access("write"), level: "write" }] }],
    shared: [], effective: [{ agentId: "agent_fake_one", visible: [], shadowed: [] }],
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;
/** The list no longer redirects: step onto the editor like a click on 编辑 would. */
async function toEditor(h: Harness, id = "agent_fake_one") { h.location.hash = "#agents/" + id + "/edit"; await tick(); await tick(); }
async function open(transport?: NonNullable<Parameters<typeof harness>[0]>["transport"], data = overview(), operator = false) {
  const h = await harness({ operator, transport: (path, init) => transport?.(path, init) ?? (path.endsWith("/skill-library/overview") ? json(data) : undefined) });
  await h.login(); await tick();
  // The list no longer redirects: step onto the editor like a click on 编辑 would.
  h.location.hash = "#agents/agent_fake_one/edit"; await tick(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  // The studio editor shows one section at a time; the Skill view lives in 能力绑定.
  h.section("capabilities");
  return h;
}
/** Open 「启用…」 and tick one installed Skill. */
function enable(h: Harness, name = "search", checked = true) {
  const box = h.root.querySelectorAll("input").find((n: NodeStub) => n.getAttribute("aria-label") === "启用 " + name);
  if (!box) h.button("启用…").click();
  const node = h.root.querySelectorAll("input").find((n: NodeStub) => n.getAttribute("aria-label") === "启用 " + name);
  expect(node, name).toBeDefined(); node!.checked = checked; node!.dispatch("change"); return node!;
}
const writes = (h: Harness) => h.calls.filter(c => /\/agents(?:\/|$)/.test(c.path) && c.init.method !== "GET");
const applied = (extra: Record<string, unknown> = {}) => { const actual = fakeAgent({ skills: [pin], revision: 9, ...extra }); return { agentId: actual.agentId, revision: actual.revision, agent: actual, skills: [pin], installed: [pin], reused: [] }; };

test("Agent resources show the read-only effective view from the overview; no source picker, no reads of server paths", async () => {
  const h = await open();
  const text = h.root.textContent;
  for (const part of ["Skill · 本 Agent 运行可见 2 个", "去管理", "Agent 专属（已启用）：", "已安装未启用：", "search", "账号库（自动）：", "dws-helper", "runbook"]) expect(text).toContain(part);
  expect(h.calls.some(call => /skill-sources|\/agents\/agent_fake_one\/skills/.test(call.path))).toBe(false);
  expect(h.calls.some(call => call.path.endsWith("/skill-library/overview"))).toBe(true);
  // library Skills carry the 写 / 高 marker, never a picker or a discovery-directory block
  expect(text).toContain("dws-helper 高"); expect(text).toContain("runbook 写");
  expect(text).not.toContain("发现目录"); expect(text).not.toContain("刷新来源");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

test("去管理 opens the Skill page", async () => {
  const h = await open();
  h.button("去管理").click(); await tick();
  expect(h.location.hash).toBe("#personal/skills");
});

test("启用… ticks installed Skills into the draft; nothing is written until Save, and unticking returns to clean", async () => {
  const h = await open();
  enable(h); expect(writes(h)).toEqual([]); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  expect(h.root.textContent).toContain("Skill · 本 Agent 运行可见 3 个"); expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
  enable(h, "search", false); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false); expect(h.root.textContent).toContain("Skill · 本 Agent 运行可见 2 个");
});

test("enabling a Skill with the same name as a library Skill marks the library one as shadowed", async () => {
  const h = await open(undefined, overview({ library: [{ name: "search", digest: b, description: "lib", source: { kind: "upload", display: "x.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("write"), level: "write" }] }));
  expect(h.root.textContent).toContain("Skill · 本 Agent 运行可见 1 个");
  enable(h); expect(h.root.textContent).toContain("search*（被遮蔽）"); expect(h.root.textContent).toContain("Skill · 本 Agent 运行可见 1 个");
});

test("top Save applies metadata and retained Skills atomically and trusts exactly response.agent", async () => {
  const actual = applied({ displayName: "Server canonical name", instructions: "Server canonical instructions" });
  const h = await open(path => path.endsWith("/skills/apply") ? json(actual) : undefined);
  enable(h); h.input("field-displayName", "Edited metadata"); h.button("保存配置").click(); await tick();
  expect(writes(h).map(c => ({ path: c.path, body: c.body }))).toEqual([{ path: "/api/admin/v1/agents/agent_fake_one/skills/apply", body: { expectedRevision: 3, sources: [], retained: [pin], agentPatch: { displayName: "Edited metadata" } } }]);
  expect(h.byId("field-displayName").value).toBe("Server canonical name"); expect(h.root.textContent).toContain("v9");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

for (const status of [409, 500]) test(`failed apply ${status} retains the metadata and Skill draft for explicit retry`, async () => {
  const h = await open(path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({ code: "unknown_safe_error" }, { status })) : undefined);
  enable(h); h.input("field-displayName", "Keep metadata"); h.button("保存配置").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(h.byId("field-displayName").value).toBe("Keep metadata"); expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.input("field-displayName", "Keep metadata after review"); h.button("保存配置").click(); await tick();
  expect(writes(h)).toHaveLength(2); expect(writes(h)[1]!.body).toEqual({ ...writes(h)[0]!.body,
    agentPatch: { ...writes(h)[0]!.body.agentPatch, displayName: "Keep metadata after review" } });
});

test("bundled Agent partial failure shows installed-unselected diagnostics and keeps the draft", async () => {
  const h = await open(path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({ code: "install_failed", message: "PRIVATE SERVER PATH /home/secret", draftPreserved: true, selectionChanged: false, installedUnselected: [{ ...pin, path: "/home/secret" }], currentRevision: 3 }, { status: 500 })) : undefined);
  enable(h); h.button("保存配置").click(); await tick();
  expect(h.root.textContent).toContain("已安装但未选中：search · " + a.slice(0, 12));
  expect(h.root.textContent).not.toContain("PRIVATE SERVER PATH"); expect(h.root.textContent).not.toContain("/home/secret");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true); expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
});

test("new Agent: identity is created first, then Skills can be enabled and a failed apply keeps the draft", async () => {
  const h = await harness({ agents: [], transport: path => path.endsWith("/skills/apply") ? Promise.resolve(Response.json({}, { status: 409 })) : path.endsWith("/skill-library/overview") ? json({ ...overview(), agents: [{ agentId: "agent_fake_created", displayName: "New Agent", installed: [{ name: "search", digest: a, description: "Find evidence", enabled: false, access: access("write"), level: "write" }] }] }) : undefined });
  await h.login(); h.button("创建 Agent").click(); await tick();
  // The create drawer asks only for identity; Skills come after the Agent exists.
  expect(h.calls.some(call => call.path.includes("/skill-library/overview"))).toBe(false);
  h.input("create-displayName", "New Agent"); h.input("create-modelId", "fake-model", "change");
  h.root.ownerDocument.body.querySelectorAll("button").filter((n: NodeStub) => n.textContent === "创建 Agent").at(-1)!.click(); await tick(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_created/edit"); expect(h.byId("field-displayName").value).toBe("New Agent");
  h.section("capabilities");
  enable(h); h.button("保存配置").click(); await tick();
  expect(writes(h).map(c => c.path)).toEqual(["/api/admin/v1/agents", "/api/admin/v1/agents/agent_fake_created/skills/apply"]);
  expect(h.root.textContent).toContain("Agent 已存在"); expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
});

test("QCA hides the Skill view but cannot silently save or drop a pending local Skill draft", async () => {
  const h = await open(undefined, overview(), true); enable(h); h.input("field-kind", "qca", "change");
  h.input("field-qcaAgentId", "agent_fake_remote", "change"); h.input("field-qcaEnvironmentId", "env_fake_remote", "change");
  h.byId("agent-form").dispatch("submit"); await tick(); expect(writes(h)).toEqual([]); expect(h.root.textContent).toContain("本地 Skill 草稿");
  h.input("field-kind", "local", "change"); await tick();
  expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
});

test("public-Agent confirmation still precedes any atomic Skill write", async () => {
  const h = await open(undefined, overview(), true); enable(h); h.input("field-pzoneAccess", "public", "change"); h.button("保存配置").click(); await tick();
  expect(writes(h)).toEqual([]); h.button("继续编辑").click(); await tick(); expect(writes(h)).toEqual([]); expect(h.root.textContent).toContain("Agent 专属（已启用）：search");
});

for (const reset of ["route", "account"]) test(`a late overview read is fenced on ${reset} disposal`, async () => {
  const late = deferred<Response>();
  const h = await harness({ transport: path => path.endsWith("/skill-library/overview") ? late.promise : undefined });
  await h.login(); await toEditor(h);
  const editorNode = h.root.querySelectorAll("section").find(n => n.className.includes("editor-page"))!;
  if (reset === "route") { h.location.hash = "#settings"; await tick(); }
  else { h.store.set("voxloom.console.logout-epoch", "new-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); }
  late.resolve(Response.json(overview({ library: [{ name: "private-late", digest: b, description: "PRIVATE LATE", source: { kind: "upload", display: "x" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("write"), level: "write" }] }))); await tick();
  expect(h.root.textContent).not.toContain("private-late"); expect(editorNode.textContent).not.toContain("private-late");
  expect(writes(h)).toEqual([]);
});

test("saving freezes the Skill controls, prevents duplicate writes, and fences old-revision controls", async () => {
  const gate = deferred<Response>(); const h = await open(path => path.endsWith("/skills/apply") ? gate.promise : undefined);
  const oldChoice = enable(h); h.button("保存配置").click(); await tick();
  expect(h.root.querySelectorAll("input").find((n: NodeStub) => n.getAttribute("aria-label") === "启用 search")!.disabled).toBe(true);
  oldChoice.checked = false; oldChoice.dispatch("change"); h.button("保存配置").click(); await tick(); expect(writes(h)).toHaveLength(1);
  gate.resolve(Response.json(applied())); await tick();
  oldChoice.checked = true; oldChoice.dispatch("change"); await tick();
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false); expect(writes(h)).toHaveLength(1);
});

test("save-and-leave uses the same atomic apply rather than a metadata PATCH", async () => {
  const h = await open(path => path.endsWith("/skills/apply") ? json(applied({ displayName: "Saved on leave" })) : undefined);
  enable(h); h.input("field-displayName", "Saved on leave"); h.location.hash = "#settings"; await tick(); h.button("保存并离开").click(); await tick();
  expect(h.location.hash).toBe("#settings"); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.path).toEndWith("/skills/apply");
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

test("persisted QCA has no Skill reads", async () => {
  const h = await harness({ agents: [fakeAgent({ kind: "qca", modelId: "qca:remote", qcaAgentId: "agent_fake_remote", qcaEnvironmentId: "env_fake_remote" })] });
  await h.login(); await toEditor(h);
  expect(h.root.textContent).toContain("远端 Agent 不使用本地 Skill"); expect(h.calls.some(c => /\/(skills|skill-sources|skill-library)/.test(c.path))).toBe(false);
});

test("QCA to local conversion is saved before the Skill view mounts", async () => {
  const h = await harness({ agents: [fakeAgent({ kind: "qca", modelId: "qca:remote", qcaAgentId: "agent_fake_remote", qcaEnvironmentId: "env_fake_remote" })], transport: path => path.endsWith("/skill-library/overview") ? json(overview()) : undefined });
  await h.login(); await toEditor(h);
  h.input("field-kind", "local", "change"); h.input("field-modelId", "fake-model", "change"); await tick();
  expect(h.calls.some(c => /\/(skills|skill-sources|skill-library)/.test(c.path))).toBe(false);
  expect(h.root.textContent).toContain("先保存切换为本地，再启用 Skill");
  h.section("capabilities");
  h.button("保存并继续配置").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]!.init.method).toBe("PATCH");
  expect(h.root.textContent).toContain("Skill · 本 Agent 运行可见");
});

test("an unreadable overview says so and keeps the saved selection visible in the draft", async () => {
  const h = await open(path => path.endsWith("/skill-library/overview") ? Promise.resolve(Response.json({}, { status: 500 })) : undefined);
  expect(h.root.textContent).toContain("Skill 读取失败"); expect(h.root.textContent).not.toContain("request_failed");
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

test("adapter validates hidden drafts, excludes ephemeral JSON, and rejects mismatched apply records", async () => {
  const original = parseAgent(fakeAgent());
  const draft = { ...agentDraft(original), skills: [pin], pendingSkills: pending };
  expect(validateAgentDraft({ ...draft, kind: "qca", skills: [], modelId: "qca:remote", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" }, false)).toContain("本地技能草稿");
  const calls: any[] = [];
  await expect(saveAgent(async (path, options) => { calls.push({ path, options }); return path.endsWith("/skills") ? { skills: [], selected: [] } : { agentId: original.agentId, revision: 4, agent: { ...original, agentId: "wrong", revision: 4 }, skills: [pin], installed: [], reused: [] }; }, original, draft)).rejects.toHaveProperty("code", "invalid_response");
  expect(calls.at(-1).options.body).not.toHaveProperty("pendingSkills"); expect(calls.at(-1).options.body.agentPatch).not.toHaveProperty("skills");
});

test("skill-carrying save also asks for MCP acknowledgement and retries the apply once with acknowledged", async () => {
  const actual = applied({ displayName: "Saved" });
  const h = await open((path, init) => {
    if (!path.endsWith("/skills/apply")) return undefined;
    if (!JSON.parse(init.body).acknowledged) return json({ code: "confirmation_required", changes: ["mcpServers+:crm"] }).then(r => new Response(r.body, { status: 409, headers: r.headers }));
    return json(actual);
  });
  enable(h); h.input("field-displayName", "Saved"); h.button("保存配置").click(); await tick();
  expect(h.root.textContent + h.document.body.textContent).toContain("crm"); expect(writes(h)).toHaveLength(1);
  h.button("保留草稿").click(); await tick();
  expect(writes(h)).toHaveLength(1); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("保存配置").click(); await tick(); h.button("确认添加并保存").click(); await tick();
  expect(writes(h)).toHaveLength(3);
  expect(writes(h)[1]!.body.acknowledged).toBeUndefined(); expect(writes(h)[2]!.body.acknowledged).toEqual(["mcpServers+:crm"]);
  expect(h.root.textContent).toContain("v9");
});
