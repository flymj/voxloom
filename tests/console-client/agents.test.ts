import { removeAccountTestRoot } from "../helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { buildConsoleBundle } from "../../scripts/lib/console-bundle.ts";
import type { AgentDraft, AgentRecord, AgentRequest, ModelChoices } from "../../src/admin/console/client/features/agents/model.ts";
import { createEditor } from "../../src/admin/console/client/core/editor.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startAdminConsole } from "../../src/admin/console-server.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { createConsoleApi } from "../../src/admin/console/client/core/api.ts";
import { createScope } from "../../src/admin/console/client/core/scope.ts";
import type { QcaReadinessReport } from "../../src/qca/readiness.ts";
import { BUILTIN_AGENT_INSTRUCTIONS } from "../../src/domain.ts";
import { TestNode, deferred, flush } from "./support/feature-harness.ts";

const qcaReady: QcaReadinessReport = { kind: "qca", status: "ready", endpointConfigured: true, tokenConfigured: true,
  agents: [{ id: "agent_remote", name: "Remote coder", version: 7 }], environments: [{ id: "env_remote", name: "Sandbox" }], issues: [] };

async function model() {
  expect(await Bun.file(resolve(import.meta.dir, "../../src/admin/console/client/features/agents/model.ts")).exists()).toBe(true);
  return import("../../src/admin/console/client/features/agents/model.ts");
}
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(noLocalModels = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-agent-ui-"))); cleanups.push(() => removeAccountTestRoot(root));
  const host = await startAdminConsole({ paths: resolvePaths(root), port: 0, qcaReadiness: async () => qcaReady, runtimeConfig: async method => method === "runtime.config.get"
    ? { config: { providers: {}, catalog: noLocalModels ? {} : { "fixture:model": { provider: "fixture", model: "model" } } } }
    : method === "runtime.config.coding_models" ? { models: [] } : { ok: true } });
  cleanups.push(() => host.stop());
  const scope = createScope();
  const api = createConsoleApi({ capture: () => ({ ...scope.capture(), principal: { kind: "operator", token: host.token } }),
    fetch: (path, init) => { const headers = new Headers(init.headers); headers.set("origin", host.origin); return fetch(host.origin + path, { ...init, headers }); }, onRejected() {} });
  return { request: api.request, origin: host.origin, token: host.token, root };
}

test("Agent data adapter creates, edits and toggles a real temporary Console Agent", async () => {
  const m = await model(); const f = await fixture();
  const draft = m.emptyAgentDraft(); draft.displayName = "My Agent"; draft.modelId = "fixture:model";
  const agent = await m.saveAgent(f.request, null, draft);
  expect(agent.agentId).toBeString(); expect(agent.enabled).toBe(true); expect(agent.revision).toBe(1);
  expect(agent.instructions.length).toBeGreaterThan(0);
  const next = m.agentDraft(agent); next.displayName = "Renamed"; next.instructions = "New instructions";
  const updated = await m.saveAgent(f.request, agent, next);
  expect(updated).toMatchObject({ agentId: agent.agentId, revision: 2, displayName: "Renamed", instructions: "New instructions" });
  expect(await m.loadAgents(f.request)).toEqual([updated]);
  const disabled = await m.toggleAgent(f.request, updated, false); expect(disabled).toMatchObject({ enabled: false, revision: 3 });
  await expect(m.saveAgent(f.request, updated, { ...next, displayName: "Stale edit" })).rejects.toMatchObject({ status: 409 });
  expect(await m.loadAgents(f.request)).toEqual([disabled]);
  const enabled = await m.toggleAgent(f.request, disabled, true);
  expect(enabled).toMatchObject({ enabled: true, revision: 4 });
  expect(await m.loadModels(f.request)).toMatchObject({ options: [{ id: "fixture:model", label: "fixture · fixture:model" }], efforts: {}, qca: qcaReady });
});

test("Agent adapter applies source skills and metadata in one real loopback registry revision", async () => {
  const m = await model(), f = await fixture();
  const original = await m.saveAgent(f.request, null, { ...m.emptyAgentDraft(), displayName: "Combined", modelId: "fixture:model" });
  const path = join(f.root, "projects", "synthetic-skill"); await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), "---\nname: synthetic-skill\ndescription: Synthetic loopback guidance\n---\nOnly a test fixture.\n");
  const { parseScan } = await import("../../src/admin/console/client/features/extensions/picker-model.ts");
  const scan = parseScan(await f.request(`/agents/${original.agentId}/skill-sources/scan?rootId=projects&path=synthetic-skill`));
  const source = scan.entries.find(entry => entry.status === "valid"); if (!source || source.status !== "valid") throw new Error("Expected synthetic source");
  const ref = { name: source.name, digest: source.digest };
  const pendingSkills = { retained: [], sources: [{ ...source, kind: "source" as const, sourceState: "current" as const }] };
  const calls: Array<{ path: string; options: any }> = [];
  const saved = await m.saveAgent(async (path, options) => { calls.push({ path, options }); return f.request(path, options); }, original, { ...m.agentDraft(original), displayName: "Atomic rename", skills: [ref], pendingSkills });
  expect(saved).toMatchObject({ agentId: original.agentId, revision: 2, displayName: "Atomic rename", skills: [ref] });
  expect(await m.loadAgents(f.request)).toEqual([saved]); expect(saved).not.toHaveProperty("pendingSkills");
  expect(calls.filter(call => call.options?.method)).toEqual([{ path: `/agents/${original.agentId}/skills/apply`, options: { method: "POST", body: { expectedRevision: 1, sources: [{ rootId: source.rootId, relativePath: source.relativePath, digest: source.digest }], retained: [], agentPatch: { displayName: "Atomic rename" } } } }]);
});

test("session, preview proxy and real Agent service complete one authenticated workflow", async () => {
  const m = await model(); const f = await fixture();
  const { startConsolePreview } = await import("../../scripts/lib/console-preview.ts");
  const { createSessionController } = await import("../../src/admin/console/client/core/session.ts");
  const proxy = await startConsolePreview({ upstream: f.origin, assets: { html: "fixture", css: "", js: "" } });
  cleanups.push(proxy.stop);
  const storage = new Map<string, string>();
  const session = createSessionController({ storage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); }, removeItem: key => { storage.delete(key); } },
    fetch: (path, init) => { const headers = new Headers(init.headers); headers.set("origin", proxy.origin); return fetch(proxy.origin + path, { ...init, headers }); }, onReset() {} });
  cleanups.push(() => session.dispose());
  await session.login({ mode: "operator", token: f.token });
  expect(session.view()).toMatchObject({ status: "ready", operator: true });
  const draft = m.emptyAgentDraft(); draft.displayName = "End-to-end Agent"; draft.modelId = "fixture:model";
  const created = await m.saveAgent(session.request, null, draft);
  expect((await m.loadAgents(session.request))[0]?.agentId).toBe(created.agentId);
  await session.logout();
  expect(session.view()).toMatchObject({ status: "signed_out", operator: false, canRetryLogout: false });
  expect(storage.has("voxloom.console.token")).toBe(false);
  await expect(session.request("/agents")).rejects.toHaveProperty("code", "session_not_ready");
});

test("changedAgentFields: keys, labels and owning sections; kind is its own platform change", async () => {
  const m = await model();
  const original = m.emptyAgentDraft();
  expect(m.changedAgentFields(m.emptyAgentDraft(), original)).toEqual([]);
  expect(m.changedAgentFields(m.emptyAgentDraft(), null)).toEqual([]);
  const draft = { ...m.emptyAgentDraft(), displayName: "B", kind: "qca" as const, instructions: "x", pzoneAccess: "public" as const };
  const byKey = Object.fromEntries(m.changedAgentFields(draft, original).map((field: any) => [field.key, field]));
  expect(byKey.displayName).toMatchObject({ label: "名称", section: "basic", controlId: "field-displayName" });
  expect(byKey.kind).toMatchObject({ label: "执行位置", section: "platform", controlId: "field-kind" });
  expect(byKey.instructions).toMatchObject({ label: "指令", section: "instructions", controlId: "field-instructions" });
  expect(byKey.advanced).toMatchObject({ label: "高级", section: "limits" });
  expect(byKey.modelId).toBeUndefined();
  expect(m.changedFieldLabels(draft, original)).toEqual(["名称", "执行位置", "指令", "高级"]);
  const remote = { ...draft, modelId: "qca:remote" };
  expect(m.changedFieldLabels(remote, original)).toEqual(["名称", "执行位置", "模型", "指令", "高级"]);
  expect(Object.keys(byKey)).toEqual(Object.keys(Object.fromEntries(m.changedAgentFields(remote, original).filter((f: any) => f.key !== "modelId").map((f: any) => [f.key, f]))));
});

test("Agent edits send only changed fields and preserve old knowledge, skills and fractional metadata", async () => {
  const m = await model(); const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "a", revision: 9, enabled: true, instructions: "Original", displayName: "A", modelId: "fixture:model", skills: [{ name: "existing", digest: "a".repeat(64) }], knowloomKbs: ["kb-existing"], dreamTime: "03:47", limits: { ...m.emptyAgentDraft().limits, maxToolCallsPerTask: 7 } });
  const draft = m.agentDraft(original); draft.displayName = "New";
  const calls: Array<{ path: string; options: any }> = [];
  await m.saveAgent(async (path, options) => { calls.push({ path, options }); return { ...original, displayName: "New", revision: 10 }; }, original, draft);
  expect(calls).toEqual([{ path: "/agents/a", options: { method: "PATCH", body: { expectedRevision: 9, displayName: "New" } } }]);
  draft.knowloomKbs.push("other"); expect(original.knowloomKbs).toEqual(["kb-existing"]);
});

test("Agent draft validation does not invent an implicit model or permit invalid limits", async () => {
  const m = await model(); const draft = m.emptyAgentDraft();
  expect(draft.modelId).toBe(""); expect(draft.skills).toEqual([]); expect(draft.knowloomKbs).toEqual([]);
  expect(m.validateAgentDraft(draft, true)).toBeString();
  draft.displayName = "A"; draft.modelId = "fixture:model"; expect(m.validateAgentDraft(draft, true)).toBeNull();
  draft.limits.maxToolCallsPerTask = 0; expect(m.validateAgentDraft(draft, true)).toBeString();
  let calls = 0;
  await expect(m.saveAgent(async () => { calls++; return {}; }, null, draft)).rejects.toHaveProperty("code", "invalid_request");
  expect(calls).toBe(0);
});

test("Agent remote identity and effort rules match the current server contract", async () => {
  const m = await model(); const draft = m.emptyAgentDraft(); Object.assign(draft, { displayName: "Remote", modelId: "qca:remote", kind: "qca" });
  expect(m.validateAgentDraft(draft, true)).toBeString();
  draft.qcaAgentId = "agent_fixture"; draft.qcaEnvironmentId = "env_fixture";
  expect(m.validateAgentDraft(draft, true)).toBeNull();
  draft.thinkingEffort = "high"; expect(m.validateAgentDraft(draft, true)).toBeString();
});

test("Agent adapters reject malformed or wrong-identity responses instead of showing fake success", async () => {
  const m = await model();
  await expect(m.loadAgents(async () => ({ agents: [] }))).rejects.toHaveProperty("code", "invalid_response");
  expect(() => m.parseAgent({ agentId: "x" })).toThrow();
  const agent = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "a", enabled: true, revision: 2, displayName: "A", modelId: "fixture:model", instructions: "I" });
  await expect(m.toggleAgent(async () => ({ ...agent, agentId: "b" }), agent, false)).rejects.toHaveProperty("code", "invalid_response");
  await expect(m.saveAgent(async () => ({ ...agent, agentId: "b" }), agent, { ...m.agentDraft(agent), displayName: "B" })).rejects.toHaveProperty("code", "invalid_response");
  await expect(m.saveAgent(async () => agent, agent, { ...m.agentDraft(agent), displayName: "Unsaved new name" })).rejects.toHaveProperty("code", "invalid_response");
  await expect(m.toggleAgent(async () => ({ ...agent, enabled: false }), agent, false)).rejects.toHaveProperty("code", "invalid_response");
});

test("a same-revision stale save receipt preserves the editor draft and dirty state", async () => {
  const m = await model(), original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "stale-receipt", revision: 7, enabled: true,
    displayName: "Old", instructions: "Use the manuals", modelId: "fixture:model" });
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, { original, request: async () => original });
  h.input("field-displayName", "Unsaved new name"); h.button("保存配置").click();
  expect(await h.saved()).toBe(false);
  expect(h.controller.view()).toMatchObject({ dirty: true, revision: 7, draft: { displayName: "Unsaved new name" } });
  expect(h.byId("field-displayName").value).toBe("Unsaved new name");
});

test("Agent responses never invent defaults for omitted configuration fields", async () => {
  const m = await model();
  const complete = { ...m.emptyAgentDraft(), agentId: "a", enabled: true, revision: 1, displayName: "A", modelId: "fixture:model", instructions: "I" };
  for (const key of Object.keys(m.emptyAgentDraft())) {
    const partial: Record<string, unknown> = { ...complete }; delete partial[key];
    if (key === "serviceProfile") expect(m.parseAgent(partial)).toHaveProperty("serviceProfile", { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" });
    else expect(() => m.parseAgent(partial)).toThrow();
  }
  expect(m.parseAgent(complete)).toMatchObject(complete);
});

test("model choices identify the actual provider without exposing credentials", async () => {
  const m = await model();
  const models = await m.loadModels(async () => ({ providers: { secret: { credential: "must-not-leak" } }, catalog: { "p:m": { provider: "p", model: "m", label: "Model" } }, reasoningProfiles: { "p:m": { param_format: "openai_reasoning_effort", levels: ["low", "high", "private-ref"], default: "high" } } }));
  expect(models.options).toEqual([{ id: "p:m", label: "p · Model" }]);
  expect(models.efforts["p:m"]).toEqual(["low", "high"]);
  expect(JSON.stringify(models)).not.toContain("must-not-leak"); expect(JSON.stringify(models)).not.toContain("private-ref");
});

test("same-named models remain distinguishable by provider through selection and catalog refresh", async () => {
  const m = await model();
  const metadata = { providers: { genius: { label: "内部供应商", api_key: "must-not-leak", base_url: "https://private.invalid" }, bailian: { label: "百炼", shared: true } },
    catalog: { "Qwen3.8-Max": { provider: "genius", label: "Qwen Max" }, "bailian:qwen-max": { provider: "bailian", label: "Qwen Max", shared: true }, "legacy:unknown": { label: "Unknown" } } };
  const catalog = await m.loadModels(async path => path === "/models" ? metadata : qcaReady);
  const h = await editorHarness({ modelId: "Qwen3.8-Max" }, catalog);
  const choices = () => h.byId("field-modelId").children.filter(node => node.value);
  expect(choices().find(node => node.value === "Qwen3.8-Max")?.textContent).toBe("内部供应商（genius） · Qwen Max");
  expect(choices().find(node => node.value === "bailian:qwen-max")?.textContent).toBe("百炼（bailian） · Qwen Max · 平台共享");
  expect(choices().find(node => node.value === "legacy:unknown")?.textContent).toBe("供应商未知 · Unknown");
  h.input("field-modelId", "bailian:qwen-max", "change");
  h.ui.updateModels(catalog, "");
  expect(h.byId("field-modelId").value).toBe("bailian:qwen-max");
  expect(h.draft().modelId).toBe("bailian:qwen-max");
  expect(h.document.body.textContent).not.toContain("must-not-leak");
  expect(h.document.body.textContent).not.toContain("private.invalid");
});

test("backup selection survives model refresh and local/remote draft switches", async () => {
  const catalog = { options: [{ id: "primary", label: "P" }, { id: "backup", label: "B" }], efforts: {}, qca: qcaReady };
  const h = await editorHarness({ modelId: "primary" }, catalog);
  h.input("field-backupModelId", "backup", "change");
  expect(h.draft().backupModelId).toBe("backup");
  h.ui.updateModels(catalog, "");
  expect(h.byId("field-backupModelId").value).toBe("backup");
  h.input("field-kind", "qca", "change");
  expect(h.draft().backupModelId).toBeNull();
  h.input("field-kind", "local", "change");
  expect(h.draft().backupModelId).toBe("backup");
});

test("changing the primary to the selected backup keeps the conflict visible and lets the user clear it", async () => {
  const catalog = { options: [{ id: "primary", label: "P" }, { id: "backup", label: "B" }], efforts: {}, qca: qcaReady };
  const h = await editorHarness({ modelId: "primary", backupModelId: "backup" }, catalog);
  h.input("field-modelId", "backup", "change");
  expect(h.byId("field-backupModelId").children.find(option => option.value === "backup")?.textContent).toContain("与主模型相同");
  expect(h.byId("field-backupModelId").value).toBe("backup");
  expect(h.draft().backupModelId).toBe("backup");
  h.input("field-backupModelId", "", "change");
  expect(h.draft().backupModelId).toBeNull();
});

test("backup model creates, changes and clears through the real Console API", async () => {
  const m = await model(), f = await fixture();
  await mkdir(join(f.root, "runtime"), { recursive: true });
  await writeFile(join(f.root, "runtime/runtime-models.json"), JSON.stringify({ providers: { fixture: { base_url: "https://example.invalid/v1", api_format: "openai" } }, catalog: { "fixture:model": { provider: "fixture", model: "primary" }, "fixture:backup": { provider: "fixture", model: "backup" } } }));
  const draft = { ...m.emptyAgentDraft(), displayName: "Backup API", modelId: "fixture:model", backupModelId: "fixture:backup" };
  const created = await m.saveAgent(f.request, null, draft);
  expect(created.backupModelId).toBe("fixture:backup");
  await expect(m.saveAgent(f.request, null, { ...draft, modelId: "missing-primary" })).rejects.toMatchObject({ status: 400 });
  await expect(m.saveAgent(f.request, created, { ...m.agentDraft(created), backupModelId: "not-authorized" })).rejects.toMatchObject({ status: 400 });
  const cleared = await m.saveAgent(f.request, created, { ...m.agentDraft(created), backupModelId: null });
  expect(cleared.backupModelId).toBeNull();
  expect((await m.loadAgents(f.request))[0]?.backupModelId).toBeNull();
});

test("QCA catalog uses the actual server report and remote creation needs no local model", async () => {
  const m = await model(), f = await fixture(true);
  const choices = await m.loadModels(f.request);
  expect(choices).toMatchObject({ options: [], qca: qcaReady });
  const draft = { ...m.emptyAgentDraft(), displayName: "Remote", kind: "qca" as const, modelId: "qca:remote", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" };
  const saved = await m.saveAgent(f.request, null, draft);
  expect(saved).toMatchObject({ kind: "qca", modelId: "qca:remote", thinkingEffort: null, skills: [] });
  const local = { ...m.agentDraft(saved), kind: "local" as const, modelId: "manual:model", qcaAgentId: "", qcaEnvironmentId: "" };
  const converted = await m.saveAgent(f.request, saved, local);
  expect(converted.kind).toBe("local");
  expect((await m.saveAgent(f.request, converted, { ...draft, instructions: converted.instructions })).kind).toBe("qca");
});

test("model failure and pending request do not gate QCA updates; QCA failure does not gate local choices", async () => {
  const m = await model(); const pending = deferred<unknown>(); const updates: any[] = [];
  const result = m.loadModels(path => path === "/models" ? pending.promise : Promise.resolve(qcaReady), value => updates.push(value));
  await flush(); expect(updates.at(-1)?.qca).toEqual(qcaReady);
  pending.reject(new Error("model unavailable"));
  expect(await result).toMatchObject({ options: [], qca: qcaReady, modelMessage: expect.any(String) });
  const local = await m.loadModels(async path => { if (path === "/qca/catalog") throw new Error("offline"); return { catalog: { "manual:model": {} } }; });
  expect(local).toMatchObject({ options: [{ id: "manual:model", label: "供应商未知 · manual:model" }], qca: null, qcaMessage: expect.any(String) });
});

test("QCA report parser rejects malformed identities instead of inventing ready choices", async () => {
  const m = await model();
  for (const report of [{ agents: [], environments: [] }, { ...qcaReady, agents: [{ id: "bad", name: "Bad", version: 1 }] }, { ...qcaReady, environments: [{ id: "env_remote" }] }]) {
    const choices = await m.loadModels(async path => path === "/models" ? { catalog: {} } : report);
    expect(choices.qca).toBeNull(); expect(choices.qcaMessage).toBeTruthy();
  }
});

let editorBundle: Promise<string> | undefined;
async function editorHarness(patch: Partial<AgentDraft> = {}, catalog: ModelChoices = { options: [], efforts: {}, qca: qcaReady }, existing = false, confirmInstructionReset?: () => Promise<boolean>, persistence?: { original: AgentRecord; request: AgentRequest }, kbs?: (path: string) => Promise<unknown>, mcp?: (path: string) => Promise<unknown>, skills?: (path: string) => Promise<unknown>, manageSkills?: () => void, manageMcp?: () => void, extra: Record<string, unknown> = {}) {
  editorBundle ??= (async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-agent-editor-"));
    try {
      const client = join(root, "src/admin/console/client");
      await cp(resolve(import.meta.dir, "../../src/admin/console/client"), client, { recursive: true });
      await writeFile(join(client, "entry.ts"), 'import { createAgentEditor } from "./features/agents/view.ts"; import { setEnabledFeatures } from "./core/features.ts"; Object.assign(window, { createAgentEditor, setEnabledFeatures });');
      return (await buildConsoleBundle(root)).js;
    } finally { removeAccountTestRoot(root); }
  })();
  const document: any = { activeElement: null };
  document.createElement = (tag: string) => new TestNode(tag.toUpperCase(), document);
  document.createElementNS = (_ns: string, tag: string) => document.createElement(tag);
  document.createTextNode = (text: string) => { const node = new TestNode("#text", document); node.textContent = text; return node; };
  document.body = document.createElement("body"); const window: any = {};
  new Function("document", "window", await editorBundle)(document, window);
  window.setEnabledFeatures(extra.features);
  const m = await model(); let draft = { ...m.emptyAgentDraft(), ...patch }; const changes: AgentDraft[] = []; let saves = 0;
  let original = persistence?.original ?? null, pendingSave = Promise.resolve(false);
  const controller = createEditor<AgentDraft>({
    validate: value => m.validateAgentDraft(value, !existing),
    async save({ value }) {
      if (!persistence) throw new Error("No persistence fixture configured");
      original = await m.saveAgent(persistence.request, original, value);
      return { objectId: original.agentId, revision: original.revision, value: m.agentDraft(original) };
    },
  });
  controller.open({ objectId: original?.agentId ?? (existing ? "existing" : null), revision: original?.revision ?? (existing ? 2 : null), value: draft });
  const ui = window.createAgentEditor(controller.view(), catalog, catalog.modelMessage ?? "", {
    change(value: AgentDraft, options?: { preserveFeedback?: boolean }) { draft = structuredClone(value); changes.push(draft); controller.change(draft, options?.preserveFeedback === true); },
    save() { saves++; if (persistence) pendingSave = controller.save(); }, back() {}, reload() {}, reloadModels() {}, confirmInstructionReset,
    workspaceStatus: () => original?.workspaceStatus,
    ...(kbs ? { kbs: { isCurrent: () => true, guard() {}, request: kbs } } : {}),
    ...(mcp ? { mcp: { isCurrent: () => true, guard() {}, request: mcp } } : {}),
    ...(skills ? { skills: { isCurrent: () => true, guard() {}, request: skills } } : {}),
    ...(manageSkills ? { manageSkills } : {}), ...(manageMcp ? { manageMcp } : {}),
    // R9: the platform-only options (kind, QCA/A2A, publish, chat access, 介绍...) are the operator's; participant cases pass { operator: false }.
    operator: true, ...extra,
  });
  document.body.append(ui.node); controller.subscribe(state => { if (state.draft) draft = structuredClone(state.draft); ui.update(state); });
  const byId = (id: string): TestNode => { const node = document.body.querySelector("#" + id); expect(node, id).toBeTruthy(); return node!; };
  const button = (text: string): TestNode => { const node = document.body.querySelectorAll("button").find((node: TestNode) => node.textContent === text); expect(node, text).toBeTruthy(); return node!; };
  return { ui, document, byId, button, changes, controller, draft: () => draft, saves: () => saves, saved: () => pendingSave,
    input(id: string, value: string, event = "input") { const node = byId(id); node.value = value; node.dispatch(event); return node; } };
}

async function persistedEditor(patch: Partial<AgentDraft>, metadata: unknown) {
  const m = await model(), f = await fixture();
  const original = await m.saveAgent(f.request, null, { ...m.emptyAgentDraft(), displayName: "Effort fixture", instructions: "Help", modelId: "fixture:model", ...patch });
  const catalog = await m.loadModels(async path => path === "/models" ? metadata : qcaReady);
  const calls: Array<{ path: string; options: unknown }> = [];
  const h = await editorHarness(m.agentDraft(original), catalog, true, undefined, { original, request: async (path, options) => { calls.push({ path, options }); return f.request(path, options); } });
  return { ...h, root: f.root, original, calls, persisted: async () => (await m.loadAgents(f.request))[0]! };
}

// Legacy account-ui:80,106,146. Exercise the current editor/controller/adapter
// against the temporary real Console service, not serialized script fragments.
test("local thinking effort selection saves the exact edited PATCH and server value", async () => {
  const h = await persistedEditor({ modelId: "bailian:qwen3.8-27b", thinkingEffort: "medium" }, {
    catalog: { "bailian:qwen3.8-27b": { model: "qwen3.8-27b" } },
    reasoningProfiles: { "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"], default: "xhigh" } },
  });
  const effort = h.byId("field-thinkingEffort"); expect(effort.options.map(option => option.value)).toEqual(["", "auto", "low", "medium", "xhigh"]); expect(effort.value).toBe("medium");
  h.input("field-thinkingEffort", "xhigh", "change"); expect(h.calls).toEqual([]);
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls).toEqual([{ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: 1, thinkingEffort: "xhigh" } } }]);
  expect(await h.persisted()).toMatchObject({ thinkingEffort: "xhigh", revision: 2 }); expect(h.controller.view().dirty).toBe(false);
});

test("switching compatible models retains saved effort and sends only the model change", async () => {
  const h = await persistedEditor({ modelId: "bailian:qwen3.8-27b", thinkingEffort: "low" }, {
    catalog: { "bailian:qwen3.8-27b": {}, "moonshot:kimi-k3": {} }, reasoningProfiles: {
      "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"] },
      "moonshot:kimi-k3": { param_format: "moonshot_reasoning_effort", levels: ["low", "high", "max"] },
    },
  });
  h.input("field-modelId", "moonshot:kimi-k3", "change");
  expect(h.byId("field-thinkingEffort").options.map(option => option.value)).toEqual(["", "auto", "low", "high", "max"]);
  expect(h.byId("field-thinkingEffort").value).toBe("low"); expect(h.draft().thinkingEffort).toBe("low");
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls).toEqual([{ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: 1, modelId: "moonshot:kimi-k3" } } }]);
  expect(await h.persisted()).toMatchObject({ modelId: "moonshot:kimi-k3", thinkingEffort: "low", revision: 2 });
});

test("missing model metadata preserves existing effort on rename and explicitly clears it with null PATCH", async () => {
  const h = await persistedEditor({ modelId: "custom:reasoner", thinkingEffort: "high" }, { catalog: { "custom:reasoner": {} } });
  expect(h.byId("field-thinkingEffort").disabled).toBe(true); expect(h.ui.node.textContent).toContain("目录未确认当前强度 high");
  h.input("field-displayName", "Renamed reasoner"); h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls[0]).toEqual({ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: 1, displayName: "Renamed reasoner" } } });
  expect(await h.persisted()).toMatchObject({ thinkingEffort: "high", revision: 2 });
  h.button("清除当前思考强度").click(); expect(h.draft().thinkingEffort).toBeNull(); expect(h.calls).toHaveLength(1);
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls[1]).toEqual({ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: 2, thinkingEffort: null } } });
  expect(await h.persisted()).toMatchObject({ thinkingEffort: null, revision: 3 });
});

// Legacy account-ui:128: provider-specific thinking APIs are not an effort enum.
test("unsupported reasoning parameter formats cannot offer local effort choices", async () => {
  const h = await persistedEditor({ modelId: "anthropic:claude", thinkingEffort: null }, {
    catalog: { "anthropic:claude": {} }, reasoningProfiles: { "anthropic:claude": { param_format: "anthropic_thinking_required", levels: ["low", "high"] } },
  });
  expect(h.byId("field-thinkingEffort").options.map(option => option.value)).toEqual(["", "auto"]);
  expect(h.draft().thinkingEffort).toBeNull(); expect(h.calls).toEqual([]);
});

test("QCA ignores local reasoning metadata and cannot select a local effort", async () => {
  const h = await persistedEditor({ kind: "qca", modelId: "qca:remote", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" }, {
    catalog: { "qca:remote": {} }, reasoningProfiles: { "qca:remote": { param_format: "openai_reasoning_effort", levels: ["low", "high"] } },
  });
  expect(h.byId("field-thinkingEffort").disabled).toBe(true); expect(h.byId("field-thinkingEffort").options.map(option => option.value)).toEqual([""]);
  h.input("field-displayName", "Remote renamed"); h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls).toEqual([{ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: 1, displayName: "Remote renamed" } } }]);
  expect((await h.persisted()).thinkingEffort).toBeNull();
});

// Legacy admin-service:124,172: both independent switches persist, while the
// displayed policy never promises access to machine/system/private roots.
test("both disclosure toggles save independent PATCHes and state the machine-path privacy floor", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  await h.ui.load();
  const sources = h.byId("field-discloseKnowledgeSources"), paths = h.byId("field-discloseCodePaths");
  expect(sources.type).toBe("checkbox"); expect(paths.type).toBe("checkbox"); expect(sources.checked).toBe(false); expect(paths.checked).toBe(false);
  expect(h.ui.node.textContent).toContain("机器路径、帐号目录、知识库标识与快照编号始终隐藏");
  expect(h.ui.node.textContent).toContain("不披露机器、系统或私有根目录");
  expect(h.ui.node.textContent).toContain("Runtime、工具、工作区和动态记忆产生的路径仍隐藏");
  for (const [control, key, value, expected] of [
    [sources, "discloseKnowledgeSources", true, { discloseKnowledgeSources: true, discloseCodePaths: false }],
    [paths, "discloseCodePaths", true, { discloseKnowledgeSources: true, discloseCodePaths: true }],
    [sources, "discloseKnowledgeSources", false, { discloseKnowledgeSources: false, discloseCodePaths: true }],
    [paths, "discloseCodePaths", false, { discloseKnowledgeSources: false, discloseCodePaths: false }],
  ] as const) {
    const revision = h.calls.length + 1; control.checked = value; control.dispatch("change");
    expect(h.calls).toHaveLength(revision - 1); h.button("保存配置").click(); expect(await h.saved()).toBe(true);
    expect(h.calls.at(-1)).toEqual({ path: "/agents/" + h.original.agentId, options: { method: "PATCH", body: { expectedRevision: revision, [key]: value } } });
    expect(await h.persisted()).toMatchObject({ ...expected, revision: revision + 1 });
  }
});

test("the editor has no capability-pack or coding-mode control", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  for (const id of ["field-capability-assistant", "field-capability-coding", "field-capability-exec", "field-codingExecutionMode"]) expect(h.document.body.querySelector("#" + id)).toBeNull();
});

test("guided QCA creation selects real remote catalog IDs and canonical execution fields", async () => {
  const h = await editorHarness({ displayName: "Remote" });
  h.input("field-kind", "qca", "change");
  expect(h.byId("field-qcaAgentId").tagName).toBe("SELECT");
  expect(h.byId("field-qcaEnvironmentId").tagName).toBe("SELECT");
  expect(h.byId("field-qcaAgentId").textContent).toContain("Remote coder");
  h.input("field-qcaAgentId", "agent_remote", "change"); h.input("field-qcaEnvironmentId", "env_remote", "change");
  expect(h.draft()).toMatchObject({ modelId: "qca:remote", thinkingEffort: null, skills: [], qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" });
  expect((await model()).validateAgentDraft(h.draft(), true)).toBeNull();
  expect(h.byId("field-modelId").disabled).toBe(true); expect(h.saves()).toBe(0);
});

test("unready, empty and failed QCA catalogs block new conversions but keep local manual fallback", async () => {
  for (const qca of [null, { ...qcaReady, agents: [], issues: ["No remote agent"] }, { ...qcaReady, environments: [] }, { ...qcaReady, status: "failed" as const, issues: ["Offline"] }, { ...qcaReady, status: "unused" as const, endpointConfigured: false }]) {
    const h = await editorHarness({}, { options: [], efforts: {}, qca, qcaMessage: "QCA catalog unavailable" });
    expect(h.byId("field-kind").options.find(option => option.value === "qca")?.disabled).toBe(true);
    h.input("field-kind", "qca", "change"); expect(h.draft().kind).toBe("local");
    h.input("field-modelId-manual", "manual:custom"); expect(h.draft().modelId).toBe("manual:custom");
    expect(h.ui.node.textContent).toContain("设置"); expect(h.ui.node.textContent).not.toContain("原控制台");
  }
});

test("archived IDs and hidden remote fields survive rename and async catalog changes", async () => {
  const h = await editorHarness({ kind: "qca", displayName: "Old", modelId: "legacy:remote", instructions: "Original", qcaAgentId: "agent_archived", qcaEnvironmentId: "env_archived" }, { options: [], efforts: {}, qca: null }, true);
  expect(h.byId("field-qcaAgentId").textContent).toContain("不在目录中");
  const name = h.input("field-displayName", "Rename"); name.focus();
  h.ui.updateModels({ options: [{ id: "new:model", label: "New" }], efforts: {}, qca: qcaReady }, "");
  expect(h.document.activeElement).toBe(name); expect(h.byId("field-displayName")).toBe(name);
  expect(h.byId("field-qcaAgentId").value).toBe("agent_archived"); expect(h.byId("field-qcaEnvironmentId").value).toBe("env_archived");
  expect(h.draft()).toMatchObject({ displayName: "Rename", modelId: "legacy:remote" });
  h.input("field-qcaAgentId", "agent_invented", "change"); expect(h.draft().qcaAgentId).toBe("agent_archived");
});

test("existing local and QCA definitions can convert with independent per-kind drafts and warnings", async () => {
  const local = { displayName: "Local", instructions: "Custom", modelId: "local:old", thinkingEffort: "high" as const, skills: [{ name: "bound-skill", digest: "a".repeat(64) }], knowloomKbs: ["keep"], pzoneAccess: "off" as const };
  const h = await editorHarness(local, { options: [], efforts: {}, qca: qcaReady }, true);
  expect(h.byId("field-kind").disabled).toBe(false);
  h.input("field-kind", "qca", "change"); h.input("field-qcaAgentId", "agent_remote", "change"); h.input("field-qcaEnvironmentId", "env_remote", "change");
  expect(h.draft()).toMatchObject({ kind: "qca", modelId: "qca:remote", thinkingEffort: null, skills: [], knowloomKbs: ["keep"] });
  expect(h.ui.node.textContent).toContain("执行模型"); expect(h.ui.node.textContent).toContain("不会自动授权");
  h.input("field-kind", "local", "change"); expect(h.draft()).toMatchObject(local); expect(h.draft().qcaAgentId).toBe("");
  h.input("field-kind", "qca", "change"); expect(h.draft().qcaAgentId).toBe("agent_remote");
  const remote = await editorHarness({ kind: "qca", modelId: "qca:remote", qcaAgentId: "agent_archived", qcaEnvironmentId: "env_archived" }, { options: [], efforts: {}, qca: null }, true);
  remote.input("field-kind", "local", "change"); expect(remote.draft()).toMatchObject({ kind: "local", modelId: "", qcaAgentId: "", qcaEnvironmentId: "" });
  remote.input("field-modelId-manual", "manual:local");
  remote.input("field-kind", "qca", "change"); expect(remote.draft().qcaAgentId).toBe("agent_archived");
});

test("instruction reset uses the build-time default, confirms replacement, and only changes the draft", async () => {
  let accept = false, asks = 0;
  const h = await editorHarness({ instructions: "Changed custom instructions" }, undefined, true, async () => { asks++; return accept; });
  h.button("恢复内置指令").click(); await flush(); expect(h.draft().instructions).toBe("Changed custom instructions");
  accept = true; h.button("恢复内置指令").click(); await flush();
  expect(h.draft().instructions).toBe(BUILTIN_AGENT_INSTRUCTIONS); expect(h.byId("field-instructions").value).toBe(BUILTIN_AGENT_INSTRUCTIONS);
  expect(asks).toBe(2); expect(h.saves()).toBe(0);
  expect(h.ui.node.textContent).toContain("系统"); expect(h.ui.node.textContent).toContain("私有"); expect(h.ui.node.textContent).toContain("单聊");
});

test("catalog loss blocks unsaved QCA choices, including save-and-leave validation, without deleting the draft", async () => {
  const m = await model(), h = await editorHarness({ displayName: "New" });
  h.input("field-kind", "qca", "change"); h.input("field-qcaAgentId", "agent_remote", "change"); h.input("field-qcaEnvironmentId", "env_remote", "change");
  const offline = { options: [], efforts: {}, qca: null, qcaMessage: "Offline" };
  h.ui.updateModels(offline, "");
  expect(h.byId("field-qcaAgentId").value).toBe("agent_remote");
  expect(h.button("保存配置").disabled).toBe(true);
  h.byId("agent-form").dispatch("submit"); expect(h.saves()).toBe(0);
  expect(m.validateAgentSelection(h.draft(), offline, null)).toBeString();
  expect(m.validateAgentSelection(h.draft(), { ...offline, qca: qcaReady }, null)).toBeNull();
  expect(m.validateAgentSelection(h.draft(), offline, h.draft())).toBeNull();
});

test("late reset confirmation cannot replace newer instructions or a detached editor", async () => {
  for (const detach of [false, true]) {
    const confirmation = deferred<boolean>(); const h = await editorHarness({ instructions: "Before" }, undefined, true, () => confirmation.promise);
    h.button("恢复内置指令").click(); await flush();
    if (detach) h.ui.node.remove(); else h.input("field-instructions", "Newer draft");
    confirmation.resolve(true); await flush(); expect(h.draft().instructions).toBe(detach ? "Before" : "Newer draft");
  }
});

test("service profile editor saves actual typed form values and reads back the public fields", async () => {
  const m = await model(), f = await fixture();
  const original = await m.saveAgent(f.request, null, { ...m.emptyAgentDraft(), displayName: "Profile reader", modelId: "fixture:model" });
  const calls: Array<{ path: string; options: any }> = [];
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, { original, request: async (path, options) => { calls.push({ path, options }); return f.request(path, options); } });
  h.input("field-service-portrait", "research", "change"); h.input("field-service-specialty", "资料研究"); h.input("field-service-tagline", "保留证据"); h.input("field-service-intro", "阅读授权材料，标清待验证的判断。"); h.input("field-service-example", "比较这两份材料的共同结论。");
  expect(h.controller.view().dirty).toBe(true);
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  const expected = { portrait: "research", specialty: "资料研究", tagline: "保留证据", intro: "阅读授权材料，标清待验证的判断。", example: "比较这两份材料的共同结论。" };
  expect(calls).toEqual([{ path: "/agents/" + original.agentId, options: { method: "PATCH", body: { expectedRevision: 1, serviceProfile: expected } } }]);
  expect((await m.loadAgents(f.request))[0]).toHaveProperty("serviceProfile", expected);
  expect(h.controller.view().dirty).toBe(false);
});

test("collaboration card fields are typed, saved as one profile and read back; emptied fields are not stored", async () => {
  const m = await model(), f = await fixture();
  const original = await m.saveAgent(f.request, null, { ...m.emptyAgentDraft(), displayName: "Card owner", modelId: "fixture:model" });
  const calls: Array<{ path: string; options: any }> = [];
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, { original, request: async (path, options) => { calls.push({ path, options }); return f.request(path, options); } });
  h.input("field-service-strengths", "SQL 调优、合同审阅, SQL 调优\n慢查询诊断");
  h.input("field-service-whenToCall", "查询变慢、索引设计"); h.input("field-service-notFor", "不做前端页面");
  h.input("field-service-examples", "这条 SQL 为什么慢？\n\n对比两周留存"); h.input("field-service-cardFacts", "profile", "change");
  expect(h.controller.view().dirty).toBe(true);
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  const profile = calls[0]!.options.body.serviceProfile;
  expect(profile).toMatchObject({ whenToCall: "查询变慢、索引设计", notFor: "不做前端页面", examples: ["这条 SQL 为什么慢？", "对比两周留存"], cardFacts: "profile" });
  // The server stores the de-duplicated tags.
  const saved = (await m.loadAgents(f.request))[0]!.serviceProfile;
  expect(saved.strengths).toEqual(["SQL 调优", "合同审阅", "慢查询诊断"]);
  expect(h.byId("field-service-strengths").value).toBe("SQL 调优、合同审阅、慢查询诊断");
  // Clearing a field removes the key; the default "full" is stored as no key at all.
  h.input("field-service-whenToCall", ""); h.input("field-service-cardFacts", "full", "change");
  const draft = h.draft().serviceProfile!;
  expect(Object.hasOwn(draft, "whenToCall")).toBe(false);
  expect(Object.hasOwn(draft, "cardFacts")).toBe(false);
});

test("service profile drafts survive refused and unknown saves and ignore late stale editor results", async () => {
  const m = await model();
  const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "profile", revision: 1, enabled: true, displayName: "Profile", instructions: "Internal", modelId: "fixture:model" });
  for (const failure of [new (await import("../../src/admin/console/client/core/errors.ts")).ApiError(409, "revision_conflict", "Conflict"), new Error("Unknown response")]) {
    const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, { original, request: async () => { throw failure; } });
    h.input("field-service-intro", "未保存的服务介绍"); h.button("保存配置").click(); expect(await h.saved()).toBe(false);
    expect(h.controller.view()).toMatchObject({ dirty: true, draft: { serviceProfile: { intro: "未保存的服务介绍" } } });
    expect(h.byId("field-service-intro").value).toBe("未保存的服务介绍");
  }
  const pending = deferred<unknown>();
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, { original, request: () => pending.promise });
  h.input("field-service-intro", "旧身份的草稿"); h.button("保存配置").click();
  h.controller.open({ objectId: "fresh", revision: 1, value: { ...m.agentDraft(original), displayName: "Fresh", serviceProfile: { portrait: "project", specialty: "", tagline: "", intro: "新身份的草稿", example: "" } } } as any, true);
  pending.resolve({ ...original, revision: 2, serviceProfile: { portrait: "research", specialty: "", tagline: "", intro: "旧身份的草稿", example: "" } });
  expect(await h.saved()).toBe(false); expect(h.controller.view()).toMatchObject({ objectId: "fresh", draft: { serviceProfile: { intro: "新身份的草稿" } } });
});

test("Agent client normalizes old profiles and refuses unsafe profile drafts and responses", async () => {
  const m = await model(), full: Record<string, unknown> = { ...m.emptyAgentDraft(), agentId: "legacy", revision: 1, enabled: true, displayName: "Legacy", instructions: "Internal", modelId: "m" };
  delete full.serviceProfile;
  expect(m.parseAgent(full)).toHaveProperty("serviceProfile", { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" });
  for (const profile of [{ portrait: "engineering", specialty: "", tagline: "", intro: "\uD800", example: "" }, { portrait: "engineering", specialty: "", tagline: "", intro: "<script>bad()</script>", example: "" }, { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "", modelId: "secret" }]) {
    expect(m.validateAgentDraft({ ...m.emptyAgentDraft(), displayName: "A", modelId: "m", serviceProfile: profile } as any, true)).toBeString();
    expect(() => m.parseAgent({ ...full, serviceProfile: profile })).toThrow();
  }
});

// --- KB picker (GET /knowledge/visible) ---
const kbRows = [
  { ref: "own", source: "self", sourceId: "self", label: "self", kbId: "own", name: "Own KB", queryable: true, docs: 4 },
  { ref: "p:k1/shared", source: "provisioned", sourceId: "p:k1", label: "Platform docs", kbId: "shared", name: "Shared KB", queryable: false, docs: 9 },
  { ref: "u:mine/remote", source: "user", sourceId: "u:mine", label: "My KL", kbId: "remote", name: "Remote KB", queryable: true, docs: 1 },
];
const kbSources = [
  { sourceId: "self", kind: "self", label: "self", available: true },
  { sourceId: "p:k1", kind: "provisioned", label: "Platform docs", available: true },
  { sourceId: "u:mine", kind: "user", label: "My KL", available: true },
];
async function kbEditor(refs: string[], kbs: (path: string) => Promise<unknown> = async () => ({ kbs: kbRows, sources: kbSources })) {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", knowloomKbs: refs }, undefined, true, undefined, undefined, kbs, undefined, undefined, undefined, undefined, { operator: false });
  await h.ui.load(); await flush(); return h;
}
const kbBoxes = (h: any) => h.document.body.querySelectorAll("input").filter((n: TestNode) => n.name === "kb-ref");
const kbBox = (h: any, ref: string) => kbBoxes(h).find((n: TestNode) => n.value === ref)!;
const kbChip = (h: any, ref: string) => h.document.body.querySelectorAll("label").find((n: TestNode) => n.children.includes(kbBox(h, ref)))!;
const collidingKbRows = [
  { ref: "manual", source: "self", sourceId: "self", label: "self", kbId: "manual", name: "My manual", queryable: true, docs: 1 },
  { ref: "p:docs/manual", source: "provisioned", sourceId: "p:docs", label: "Platform docs", kbId: "manual", name: "Platform manual", queryable: true, docs: 2 },
  { ref: "u:mine/manual", source: "user", sourceId: "u:mine", label: "My source", kbId: "manual", name: "Source manual", queryable: true, docs: 3 },
];
const collidingKbSources = [
  { sourceId: "self", kind: "self", label: "self", available: true },
  { sourceId: "p:docs", kind: "provisioned", label: "Platform docs", available: true },
  { sourceId: "u:mine", kind: "user", label: "My source", available: true },
];

test("visible KB parsing atomically validates the complete source and KB DTO", async () => {
  const { parseOperatorInstallationVisibleKbs, parseVisibleCatalog, parseVisibleKbs } = await import("../../src/admin/console/client/ui/kb-picker.ts");
  const shared = { ref: "s:team/manual", source: "shared", sourceId: "s:team", label: "Team share", kbId: "manual", name: "Legacy shared manual", queryable: false, docs: 0 };
  const sharedSource = { sourceId: "s:team", kind: "shared", label: "Team share", available: true };
  const sources = [...collidingKbSources, sharedSource], kbs = [...collidingKbRows, shared];
  expect(parseVisibleKbs({ kbs, sources })?.map(row => row.ref)).toEqual(["manual", "p:docs/manual", "u:mine/manual", "s:team/manual"]);
  expect(parseVisibleCatalog({ kbs: [], sources: [] })).toBeNull();
  expect(parseVisibleKbs({ kbs: [], sources: [] })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: [] })).toBeNull();
  // Only the explicitly named operator/installations adapter accepts the legacy empty-source DTO.
  expect(parseOperatorInstallationVisibleKbs({ kbs: [], sources: [] })).toEqual([]);
  expect(parseOperatorInstallationVisibleKbs({ kbs: collidingKbRows, sources: [] })?.map(row => row.ref)).toEqual(["manual", "p:docs/manual", "u:mine/manual"]);
  const invalidRows: any[] = [
    { ...collidingKbRows[0], source: "platform" },
    { ...collidingKbRows[0], ref: "p:docs/manual" },
    { ...collidingKbRows[1], sourceId: "p:other" },
    { ...collidingKbRows[1], source: "user" },
    { ...collidingKbRows[2], kbId: "other" },
    { ...shared, sourceId: "u:team" },
    { ...collidingKbRows[0], sourceId: 7 },
    { ...collidingKbRows[0], label: null },
    { ...collidingKbRows[0], name: {} },
    { ...collidingKbRows[0], queryable: 1 },
    { ...collidingKbRows[0], docs: "1" },
  ];
  for (const row of invalidRows) expect(parseVisibleKbs({ kbs: [row], sources })).toBeNull();
  expect(parseVisibleKbs({ kbs: [collidingKbRows[1], { ...collidingKbRows[1] }], sources })).toBeNull();
  expect(parseVisibleKbs({ kbs })).toBeNull();
  expect(parseVisibleKbs([])).toBeNull();
  expect(parseVisibleKbs({ kbs, sources: {} })).toBeNull();
  expect(parseVisibleKbs({ kbs, sources: collidingKbSources })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: collidingKbSources.map((source, index) => index === 1 ? { ...source, kind: "user" } : source) })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: collidingKbSources.map((source, index) => index === 1 ? { ...source, available: 1 } : source) })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: [...collidingKbSources, collidingKbSources[0]] })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: collidingKbSources.map((source, index) => index === 1 ? { ...source, available: false } : source) })).toBeNull();
  expect(parseVisibleKbs({ kbs: collidingKbRows, sources: collidingKbSources.map((source, index) => index === 1 ? { ...source, sourceId: "not a source" } : source) })).toBeNull();
});

test("same bare kbId from self, provisioned and user sources stays as three independent selections", async () => {
  const h = await kbEditor([], async () => ({ kbs: collidingKbRows, sources: collidingKbSources }));
  for (const ref of ["u:mine/manual", "p:docs/manual", "manual"]) { const box = kbBox(h, ref); box.checked = true; box.dispatch("change"); }
  expect(h.draft().knowloomKbs).toEqual(["manual", "p:docs/manual", "u:mine/manual"]);
  const group = (source: string) => h.document.body.querySelectorAll(".kb-group").find((node: TestNode) => node.getAttribute("data-source") === source)!;
  expect(group("provisioned").textContent).toContain("Platform manual");
  expect(group("user").textContent).toContain("Source manual");
  expect(group("provisioned").textContent).not.toContain("Source manual");
});

test("KB picker groups compact KB chips by source and keeps metadata in tooltips", async () => {
  const h = await kbEditor(["own"]);
  const text = h.document.body.textContent;
  for (const word of ["本账号", "平台共享", "我的来源", "Own KB", "Shared KB", "Remote KB"]) expect(text).toContain(word);
  expect(text).not.toContain("4 篇");
  expect(kbChip(h, "own").title).toContain("4 篇");
  expect(kbChip(h, "p:k1/shared").title).toContain("不可检索");
  expect(kbBox(h, "own").checked).toBe(true); expect(kbBox(h, "p:k1/shared").checked).toBe(false);
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
});
test("toggling KB rows updates the draft with refs in listing order", async () => {
  const h = await kbEditor([]);
  for (const ref of ["u:mine/remote", "own"]) { const box = kbBox(h, ref); box.checked = true; box.dispatch("change"); }
  expect(h.draft().knowloomKbs).toEqual(["own", "u:mine/remote"]);
  const box = kbBox(h, "own"); box.checked = false; box.dispatch("change"); expect(h.draft().knowloomKbs).toEqual(["u:mine/remote"]);
});
test("refs missing from the listing render as unavailable and stay removable", async () => {
  const h = await kbEditor(["p:gone/old", "own"]);
  expect(kbChip(h, "p:gone/old").title).toContain("不可用（来源已撤销或未列出）");
  expect(kbBox(h, "p:gone/old").checked).toBe(true);
  const box = kbBox(h, "p:gone/old"); box.checked = false; box.dispatch("change"); expect(h.draft().knowloomKbs).toEqual(["own"]);
});
test("personal KB selection has no arbitrary ref input and retains the 16 cap", async () => {
  const h = await kbEditor(["own"]);
  expect(h.document.body.querySelector("#kb-picker-manual")).toBeNull();
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
  expect(h.document.body.textContent).not.toContain("手动添加");
  const many = Array.from({ length: 16 }, (_, i) => "kb" + i);
  const full = await kbEditor(many);
  expect(full.draft().knowloomKbs).toEqual(many);
  expect(kbBox(full, "own").disabled).toBe(true); expect(kbBox(full, "kb0").disabled).toBe(false);
});
test("an initially failed listing shows only visible unavailable bindings and a real retry, never a hidden ref editor", async () => {
  let down = true;
  const h = await kbEditor(["a", "b"], async () => { if (down) throw new Error("down"); return { kbs: kbRows, sources: kbSources }; });
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
  expect(h.document.body.textContent).toContain("读取失败");
  expect(h.document.body.textContent).toContain("当前可用性与授权未确认");
  expect(kbBoxes(h).map((box: TestNode) => box.value)).toEqual(["a", "b"]);
  for (const box of kbBoxes(h)) { expect(box.checked).toBe(true); expect(box.disabled).toBe(false); expect(box.hidden).toBe(false); }
  expect(h.document.body.querySelector("#kb-picker-manual")).toBeNull();
  const retry = h.button("刷新知识库"); expect(retry.hidden).toBe(false); expect(retry.disabled).toBe(false);
  const removed = kbBox(h, "a"); removed.checked = false; removed.dispatch("change");
  expect(h.draft().knowloomKbs).toEqual(["b"]);
  down = false; retry.click(); await flush();
  expect(h.document.body.textContent).toContain("Own KB");
  expect(kbBox(h, "own").disabled).toBe(false);
});

 test("auto thinking selection persists as a Runtime policy even without fixed effort metadata", async () => {
  const h = await persistedEditor({ modelId: "custom:reasoner", thinkingEffort: null }, { catalog: { "custom:reasoner": {} } });
  expect(h.byId("field-thinkingEffort").options.map(option => option.value)).toContain("auto");
  h.input("field-thinkingEffort", "auto", "change");
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(await h.persisted()).toMatchObject({ thinkingEffort: "auto", revision: 2 });
});

test("工作目录 tab adds, edits, defaults and removes entries and saves them through the real service", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  expect(h.ui.node.textContent).toContain("工作目录（自动创建）");
  expect(h.ui.node.textContent).not.toContain("agent-homes/"); expect(h.ui.node.textContent).not.toContain(h.root);
  expect(h.ui.node.textContent).toContain("未启用沙箱：工作目录按只读生效，可在设置中开启无沙箱写入");
  expect(h.ui.node.textContent).not.toContain("voxloom config");
  const path = h.byId("field-workspace-path");
  for (const bad of ["relative/dir", "/a/../b", ""]) { h.input("field-workspace-path", bad); h.button("添加目录").click(); expect(h.draft().workspaceDirectories).toHaveLength(1); }
  expect(h.ui.node.textContent).toContain("请输入不含 .. 的绝对路径");
  const repo = join(h.root, "projects", "repo-a");
  h.input("field-workspace-path", repo); h.button("添加目录").click(); expect(path.value).toBe("");
  expect(h.draft().workspaceDirectories).toEqual([
    { kind: "home", path: "", access: "read_write", isDefault: true },
    { kind: "path", path: repo, access: "read_write", isDefault: false },
  ]);
  expect(h.ui.node.textContent).toContain("projects/repo-a"); expect(h.ui.node.textContent).not.toContain(h.root);
  h.input("field-workspace-path", repo); h.button("添加目录").click(); expect(h.draft().workspaceDirectories).toHaveLength(2);
  h.input("workspace-access-1", "read_only", "change"); expect(h.draft().workspaceDirectories[1]!.access).toBe("read_only");
  const radios = h.document.body.querySelectorAll("input").filter((node: TestNode) => node.name === "field-workspace-default");
  expect(radios).toHaveLength(2); radios[1]!.checked = true; radios[1]!.dispatch("change");
  expect(h.draft().workspaceDirectories.map(item => item.isDefault)).toEqual([false, true]);
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(h.calls.at(-1)!.options).toMatchObject({ method: "PATCH", body: { expectedRevision: 1, workspaceDirectories: [
    { kind: "home", path: "", access: "read_write", isDefault: false }, { kind: "path", path: repo, access: "read_only", isDefault: true }] } });
  const saved = await h.persisted();
  expect(saved.workspaceDirectories).toHaveLength(2); expect(saved.workspaceStatus?.directories.map(item => item.effectiveAccess)).toEqual(["read_only", "read_only"]);
  h.button("删除").click();
  expect(h.draft().workspaceDirectories).toEqual([{ kind: "home", path: "", access: "read_write", isDefault: true }]);
});

test("Agent workspace directory validation and omitted-field handling", async () => {
  const m = await model(), home = { kind: "home" as const, path: "", access: "read_write" as const, isDefault: true };
  expect(m.validateAgentDraft({ ...m.emptyAgentDraft(), displayName: "A", modelId: "x", workspaceDirectories: [home, { ...home, kind: "path", path: "/a", isDefault: false }, { ...home, kind: "path", path: "/a", isDefault: false }] }, true)).toContain("重复");
  expect(m.validateWorkspaceDirectories([{ ...home, isDefault: false }])).toContain("默认");
  expect(m.validateWorkspaceDirectories([home, { ...home, kind: "path", path: "/a", isDefault: true }])).toContain("默认");
  expect(m.validateWorkspaceDirectories([home, { ...home, kind: "path", path: "/a/../b", isDefault: false }])).toContain("绝对路径");
  expect(m.validateWorkspaceDirectories(Array.from({ length: 17 }, (_, i) => ({ kind: "path", path: "/p" + i, access: "read_write", isDefault: false })))).toContain("16");
  expect(m.agentDraft({ ...m.emptyAgentDraft(), workspaceDirectories: undefined } as unknown as AgentDraft).workspaceDirectories).toEqual([home]);
});

test("knowledge listing can recover after failure without dropping saved bindings", async () => {
  let calls = 0, unavailable = true;
  const h = await kbEditor(["own"], async () => { calls++; if (unavailable) throw new Error("unavailable"); return { kbs: kbRows, sources: kbSources }; });
  expect(h.draft().knowloomKbs).toEqual(["own"]);
  expect(h.document.body.textContent).toContain("已有绑定已保留");
  unavailable = false; const before = calls;
  h.button("刷新知识库").click(); await flush();
  expect(calls).toBe(before + 1);
  expect(h.document.body.textContent).toContain("Own KB");
  expect(kbBox(h, "own").checked).toBe(true);
});

test("503 and malformed refreshes retain last-known picker rows and selections instead of emptying them", async () => {
  let mode: "ready" | "down" | "duplicate" = "ready";
  const h = await kbEditor(["manual", "p:docs/manual"], async () => {
    if (mode === "down") throw { status: 503 };
    return { kbs: mode === "duplicate" ? [...collidingKbRows, { ...collidingKbRows[1] }] : collidingKbRows, sources: collidingKbSources };
  });
  expect(kbBoxes(h)).toHaveLength(3);
  mode = "down"; h.button("刷新知识库").click(); await flush();
  expect(kbBoxes(h)).toHaveLength(3);
  expect(kbBox(h, "manual").checked).toBe(true);
  expect(kbBox(h, "p:docs/manual").checked).toBe(true);
  expect(h.document.body.textContent).toContain("读取失败；已有绑定已保留");
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
  mode = "duplicate"; h.button("刷新知识库").click(); await flush();
  expect(kbBoxes(h)).toHaveLength(3);
  expect(h.draft().knowloomKbs).toEqual(["manual", "p:docs/manual"]);
  expect(h.document.body.textContent).toContain("读取失败；已有绑定已保留");
  expect(h.document.body.textContent).toContain("当前可用性与授权未确认");
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
  expect(kbBox(h, "u:mine/manual").disabled).toBe(true);
  expect(kbBox(h, "manual").disabled).toBe(false);
  expect(h.document.body.querySelector("#kb-picker-manual")).toBeNull();
});

test("a partial picker disables only stale-source additions while fresh sources remain selectable", async () => {
  let partial = false;
  const h = await kbEditor(["p:docs/manual"], async () => ({
    kbs: partial ? collidingKbRows.filter(row => row.sourceId !== "p:docs") : collidingKbRows,
    sources: partial ? collidingKbSources.map(source => source.sourceId === "p:docs" ? { ...source, available: false } : source) : collidingKbSources,
  }));
  partial = true; h.button("刷新知识库").click(); await flush();
  expect(kbBox(h, "p:docs/manual").checked).toBe(true);
  expect(kbBox(h, "p:docs/manual").disabled).toBe(false);
  expect(kbBox(h, "u:mine/manual").disabled).toBe(false);
  expect(kbBox(h, "manual").disabled).toBe(false);
  expect(h.document.body.querySelector("#kb-picker-manual")).toBeNull();
  const fresh = kbBox(h, "u:mine/manual"); fresh.checked = true; fresh.dispatch("change");
  expect(h.draft().knowloomKbs).toEqual(["p:docs/manual", "u:mine/manual"]);
  expect(h.document.body.textContent).toContain("当前可用性与授权未确认");
});

test("stale KB additions cannot save until a real refresh, while removals and other fields retain diff plus CAS saves", async () => {
  const m = await model();
  const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "stale-kbs", revision: 4, enabled: true,
    displayName: "Reader", instructions: "Use the manuals", modelId: "fixture:model", knowloomKbs: ["manual", "p:gone/old"] });
  let down = false;
  const calls: Array<{ path: string; options: any }> = [];
  const h = await editorHarness(m.agentDraft(original), undefined, true, undefined, {
    original,
    request: async (path: string, options: any) => { calls.push({ path, options }); return { ...original, ...options?.body, revision: original.revision + 1 }; },
  }, async () => { if (down) throw { status: 503 }; return { kbs: collidingKbRows, sources: collidingKbSources }; }, undefined, undefined, undefined, undefined, { operator: false });
  await h.ui.load(); await flush();
  const added = kbBox(h, "p:docs/manual"); added.checked = true; added.dispatch("change");
  down = true; h.button("刷新知识库").click(); await flush();
  h.button("保存配置").click(); await flush();
  expect(calls).toEqual([]);
  expect(h.document.body.textContent).toContain("新增绑定");
  expect(h.document.body.textContent).toContain("当前可用性与授权未确认");
  expect(h.document.body.querySelector("#kb-picker-manual")).toBeNull();
  expect(kbBox(h, "u:mine/manual").disabled).toBe(true);
  expect(await h.controller.leave(async () => "save")).toBe(false);
  expect(calls).toEqual([]);

  down = false; h.button("刷新知识库").click(); await flush();
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(calls.at(-1)).toEqual({ path: "/agents/stale-kbs", options: { method: "PATCH", body: {
    expectedRevision: 4, knowloomKbs: ["manual", "p:docs/manual", "p:gone/old"],
  } } });

  const removalOriginal = { ...original, revision: 5 };
  const removalCalls: Array<{ path: string; options: any }> = [];
  const removal = await editorHarness(m.agentDraft(removalOriginal), undefined, true, undefined, {
    original: removalOriginal,
    request: async (path: string, options: any) => { removalCalls.push({ path, options }); return { ...removalOriginal, ...options?.body, revision: 6 }; },
  }, async () => { throw { status: 503 }; }, undefined, undefined, undefined, undefined, { operator: false });
  await removal.ui.load(); await flush();
  const gone = kbBox(removal, "p:gone/old"); gone.checked = false; gone.dispatch("change");
  removal.input("field-displayName", "Renamed while stale");
  removal.button("保存配置").click(); expect(await removal.saved()).toBe(true);
  expect(removalCalls).toEqual([{ path: "/agents/stale-kbs", options: { method: "PATCH", body: {
    expectedRevision: 5, displayName: "Renamed while stale", knowloomKbs: ["manual"],
  } } }]);
});

test("a catalog response during save replaces stale proof before any retry after failure", async () => {
  const m = await model(), original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "proof-race", revision: 4, enabled: true,
    displayName: "Reader", instructions: "Use the manuals", modelId: "fixture:model", knowloomKbs: ["manual"] });
  const refreshed = deferred<unknown>(), saved = deferred<unknown>(), calls: Array<{ path: string; options: any }> = [];
  let catalogReads = 0;
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, {
    original, request: async (path: string, options: any) => { calls.push({ path, options }); return saved.promise; },
  }, async () => {
    catalogReads++;
    if (catalogReads === 1) return { kbs: collidingKbRows, sources: collidingKbSources };
    return refreshed.promise;
  }, undefined, undefined, undefined, undefined, { operator: false });
  await h.ui.load(); await flush();
  const added = kbBox(h, "p:docs/manual"); added.checked = true; added.dispatch("change");
  h.button("刷新知识库").click(); await flush();
  h.button("保存配置").click(); await flush();
  refreshed.resolve({ kbs: collidingKbRows.filter(row => row.ref !== "p:docs/manual"), sources: collidingKbSources });
  await flush(); saved.resolve(original);
  expect(await h.saved()).toBe(false);
  expect(h.controller.view().dirty).toBe(true);
  expect(h.draft().knowledgeConfirmation?.freshRefs).not.toContain("p:docs/manual");
  const beforeRetry = calls.length;
  h.button("保存配置").click(); await flush();
  expect(calls).toHaveLength(beforeRetry);
});

test("a late catalog response preserves the conflict status and recovery actions", async () => {
  const m = await model(), original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "conflict-catalog", revision: 7, enabled: true,
    displayName: "Reader", instructions: "Use the manuals", modelId: "fixture:model", knowloomKbs: ["manual"] });
  const visible = deferred<unknown>();
  const h = await editorHarness(m.agentDraft(original), { options: [], efforts: {} }, true, undefined, {
    original, request: async () => { throw new (await import("../../src/admin/console/client/core/errors.ts")).ApiError(409, "revision_conflict", "版本冲突"); },
  }, () => visible.promise, undefined, undefined, undefined, undefined, { operator: false });
  const loading = h.ui.load(); await flush();
  h.input("field-displayName", "Changed while catalog pending"); h.button("保存配置").click();
  expect(await h.saved()).toBe(false);
  expect(h.controller.view().status).toBe("conflict");
  visible.resolve({ kbs: collidingKbRows, sources: collidingKbSources }); await loading; await flush();
  expect(h.controller.view().status).toBe("conflict");
  expect(h.controller.view().error).not.toBe("");
  expect(h.ui.node.textContent).toContain("查看差异"); expect(h.ui.node.textContent).toContain("载入最新");
});

test("real Agent editor and save use picker refs with only diff fields and expectedRevision", async () => {
  const m = await model();
  const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "kb-editor", revision: 12, enabled: true,
    displayName: "Reader", instructions: "Use the manuals", modelId: "fixture:model",
    knowloomKbs: ["manual"], skills: [{ name: "existing", digest: "a".repeat(64) }], mcpServers: ["docs"] });
  const calls: Array<{ path: string; options: any }> = [];
  const h = await editorHarness(m.agentDraft(original), undefined, true, undefined, {
    original,
    request: async (path, options) => {
      calls.push({ path, options });
      const body = options?.body;
      if (body === null || typeof body !== "object" || !("knowloomKbs" in body)
        || !Array.isArray(body.knowloomKbs) || !body.knowloomKbs.every((ref): ref is string => typeof ref === "string")) {
        throw new Error("Expected a knowledge ref PATCH body");
      }
      return { ...original, knowloomKbs: body.knowloomKbs, revision: 13 };
    },
  }, async () => ({ kbs: collidingKbRows, sources: collidingKbSources }), undefined, undefined, undefined, undefined, { operator: false });
  await h.ui.load(); await flush();
  expect(h.document.body.querySelector("#field-knowloomKbs")).toBeNull();
  for (const ref of ["p:docs/manual", "u:mine/manual"]) { const box = kbBox(h, ref); box.checked = true; box.dispatch("change"); }
  h.button("保存配置").click(); expect(await h.saved()).toBe(true);
  expect(calls).toEqual([{ path: "/agents/kb-editor", options: { method: "PATCH", body: {
    expectedRevision: 12,
    knowloomKbs: ["manual", "p:docs/manual", "u:mine/manual"],
  } } }]);
  expect(calls[0]!.options.body).not.toHaveProperty("modelId");
  expect(calls[0]!.options.body).not.toHaveProperty("skills");
  expect(calls[0]!.options.body).not.toHaveProperty("mcpServers");
});

// --- MCP picker and write acknowledgement ---
const mcpAvailable = { servers: [
  { serverId: "docs", label: "Docs", readOnly: true, credentialConfigured: true },
  { serverId: "crm", label: "CRM", readOnly: false, credentialConfigured: false },
] };
async function mcpEditor(selected: string[], list: (path: string) => Promise<unknown> = async () => mcpAvailable) {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", mcpServers: selected }, undefined, true, undefined, undefined, undefined, list);
  await h.ui.load(); await flush(); return h;
}
test("MCP picker lists available services with read/write badges and a credential warning", async () => {
  const paths: string[] = [];
  const h = await mcpEditor(["docs"], async path => { paths.push(path); return mcpAvailable; });
  expect(paths).toEqual(["/mcp/available", "/mcp/servers"]);
  const text = h.document.body.textContent;
  expect(text).toContain("MCP · 已挂载"); expect(text).toContain("Docs"); expect(text).toContain("CRM"); expect(text).toContain("只读"); expect(text).toContain("可写");
  expect(text).toContain("MCP · 已挂载 1/2"); expect(text).toContain("缺凭据"); expect(text).toContain("未检查"); expect(text).not.toContain("凭证未配置");
  expect(h.byId("field-mcp-docs").checked).toBe(true); expect(h.byId("field-mcp-crm").checked).toBe(false);
  h.byId("field-mcp-crm").checked = true; h.byId("field-mcp-crm").dispatch("change");
  expect(h.draft().mcpServers).toEqual(["docs", "crm"]);
  h.ui.update({ ...h.controller.view(), draft: h.draft() }); expect(h.document.body.textContent).toContain("MCP · 已挂载 2/2");
  h.byId("field-mcp-docs").checked = false; h.byId("field-mcp-docs").dispatch("change");
  expect(h.draft().mcpServers).toEqual(["crm"]);
});
test("MCP rows show the live status from /mcp/servers and 去管理 opens the MCP page", async () => {
  let managed = 0;
  const server = (id: string, state: string) => ({ serverId: id, label: id, url: "https://x.example/mcp", auth: { kind: "none" }, readOnly: true, credential: { state: "not_needed" }, status: { state, checkedAt: 1, counts: null }, usedBy: { agents: [], installations: [] } });
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", mcpServers: ["docs"] }, undefined, true, undefined, undefined, undefined,
    async path => path === "/mcp/servers" ? { servers: [server("docs", "connected"), server("crm", "unreachable")] } : mcpAvailable, undefined, undefined, () => { managed++; });
  await h.ui.load(); await flush();
  const text = h.document.body.textContent;
  expect(text).toContain("已连接"); expect(text).toContain("不可达");
  h.button("去管理").click(); expect(managed).toBe(1);
});
test("a bound MCP service that is no longer listed stays visible and removable; a failed listing keeps bindings", async () => {
  const h = await mcpEditor(["gone"]);
  expect(h.document.body.textContent).toContain("gone（已不可用）"); expect(h.byId("field-mcp-gone").checked).toBe(true);
  h.byId("field-mcp-gone").checked = false; h.byId("field-mcp-gone").dispatch("change"); expect(h.draft().mcpServers).toEqual([]);
  const failed = await mcpEditor(["docs"], async () => { throw new Error("down"); });
  expect(failed.document.body.textContent).toContain("MCP 服务列表读取失败"); expect(failed.draft().mcpServers).toEqual(["docs"]);
});
test("adding MCP services needs acknowledgement: the 409 is confirmed once, then retried with acknowledged", async () => {
  const m = await model(); const calls: any[] = [];
  const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "a", enabled: true, revision: 2, displayName: "A", modelId: "fixture:model", instructions: "I" });
  const request = async (path: string, options?: any) => {
    calls.push({ path, options });
    if (!options.body.acknowledged) { throw (await import("../../src/admin/console/client/core/errors.ts")).responseError(409, { code: "confirmation_required", changes: ["mcpServers+:crm"] }); }
    return { ...original, ...options.body, revision: 3 };
  };
  const asked: string[][] = [];
  const saved = await m.saveAgent(request as any, original, { ...m.agentDraft(original), mcpServers: ["crm"] }, { async confirmMcp(ids) { asked.push(ids); return true; } });
  expect(asked).toEqual([["crm"]]);
  expect(calls.map(c => c.options.body)).toEqual([{ expectedRevision: 2, mcpServers: ["crm"] }, { expectedRevision: 2, mcpServers: ["crm"], acknowledged: ["mcpServers+:crm"] }]);
  expect(saved.mcpServers).toEqual(["crm"]);
  calls.length = 0;
  await expect(m.saveAgent(request as any, original, { ...m.agentDraft(original), mcpServers: ["crm"] }, { async confirmMcp() { return false; } })).rejects.toHaveProperty("code", "cancelled");
  expect(calls).toHaveLength(1);
});
test("saving without MCP changes sends no mcpServers or acknowledged keys", async () => {
  const m = await model(); const bodies: any[] = [];
  const original = m.parseAgent({ ...m.emptyAgentDraft(), agentId: "a", enabled: true, revision: 2, displayName: "A", modelId: "fixture:model", instructions: "I", mcpServers: ["docs"] });
  await m.saveAgent((async (_p: string, o: any) => { bodies.push(o.body); return { ...original, displayName: "B", revision: 3 }; }) as any, original, { ...m.agentDraft(original), displayName: "B" });
  expect(bodies).toEqual([{ expectedRevision: 2, displayName: "B" }]);
});

// --- Skill effective view (U4) ---
const skillAccess = (level: string) => ({ declared: null, detected: { level, evidence: [] }, override: null, effective: level });
const skillOverview = { owner: "account:u", library: [
  { name: "dws-helper", digest: "c".repeat(64), description: "d", source: { kind: "upload", display: "dws.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: skillAccess("high"), level: "high" },
  { name: "runbook", digest: "b".repeat(64), description: "r", source: { kind: "upload", display: "r.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: skillAccess("read"), level: "read" },
], agents: [{ agentId: "existing", displayName: "A", installed: [
  { name: "search", digest: "a".repeat(64), description: "Find", enabled: true, access: skillAccess("write"), level: "write" },
  { name: "notes", digest: "e".repeat(64), description: "Notes", enabled: false, access: skillAccess("read"), level: "read" },
] }], shared: [], effective: [] };
test("Agent editor Skill section is the read-only effective view: counts, markers, 去管理 link and no discovery-directory block", async () => {
  const paths: string[] = []; let managed = 0;
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", skills: [{ name: "search", digest: "a".repeat(64) }] }, undefined, true, undefined, undefined, undefined, undefined, async path => { paths.push(path); return skillOverview; }, () => { managed++; });
  await h.ui.load(); await flush();
  expect(paths.filter(path => path.startsWith("/skill-library"))).toEqual(["/skill-library/overview"]);
  const text = h.document.body.textContent;
  for (const part of ["Skill · 本 Agent 运行可见 3 个", "Agent 专属（已启用）：search", "已安装未启用：notes", "账号库（自动）：", "dws-helper 高", "runbook"]) expect(text).toContain(part);
  expect(text).not.toContain("发现目录"); expect(text).not.toContain("/home/"); expect(text).not.toContain("技能选择");
  h.button("去管理").click(); expect(managed).toBe(1);
});
test("启用… writes installed Skills into draft.skills with a retained selection; unticking restores the saved list", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", skills: [{ name: "search", digest: "a".repeat(64) }] }, undefined, true, undefined, undefined, undefined, undefined, async () => skillOverview);
  await h.ui.load(); await flush();
  h.button("启用…").click();
  const box = h.document.body.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === "启用 notes")!;
  box.checked = true; box.dispatch("change");
  expect(h.draft().skills).toEqual([{ name: "search", digest: "a".repeat(64) }, { name: "notes", digest: "e".repeat(64) }]);
  expect((h.draft().pendingSkills?.retained ?? []).map(item => item.name)).toEqual(["search", "notes"]);
  expect(h.document.body.textContent).toContain("Skill · 本 Agent 运行可见 4 个");
  const again = h.document.body.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === "启用 notes")!;
  again.checked = false; again.dispatch("change");
  expect(h.draft().skills).toEqual([{ name: "search", digest: "a".repeat(64) }]); expect(h.draft().pendingSkills).toBeUndefined();
});

// --- Editor layout (V1, spec §6.1) ---
const inFold = (node: TestNode) => node.ancestors().some(parent => parent.className.split(" ").includes("vl-fold"));
const foldBody = (node: TestNode) => node.ancestors().find(parent => parent.className.split(" ").includes("vl-fold-body"));
test("studio: the participant editor is the same single-screen layout without platform or intro", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { operator: false, enabled: () => true, toggle() {} });
  const nav = h.document.body.querySelectorAll("nav").find((node: TestNode) => node.className.split(" ").includes("as-nav"))!;
  expect(nav.querySelectorAll("button").map((node: TestNode) => node.dataset.target)).toEqual(["basic", "model", "instructions", "capabilities", "workspaces", "limits"]);
  const visible = () => h.document.body.querySelectorAll("section").filter((node: TestNode) => node.className.split(" ").includes("as-panel") && !node.hidden).map((node: TestNode) => node.dataset.panel);
  expect(visible()).toEqual(["basic"]);
  nav.querySelectorAll("button").find((node: TestNode) => node.dataset.target === "limits")!.click();
  expect(visible()).toEqual(["limits"]);
  expect(h.byId("section-basic").hidden).toBe(true);
  expect(h.document.body.querySelectorAll("*").some((node: TestNode) => node.className.split(" ").includes("vl-fold"))).toBe(false);
  expect(h.document.body.querySelectorAll("*").some((node: TestNode) => node.id === "section-platform" || node.id === "section-intro")).toBe(false);
  for (const label of ["试一试", "停用 Agent"]) expect(h.document.body.querySelectorAll("button").some((node: TestNode) => node.textContent === label), label).toBe(true);
});
test("operator studio: grouped nav, one visible panel, no folds; 指令 keeps 12 rows in its own panel", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const nav = h.document.body.querySelectorAll("nav").find((node: TestNode) => node.className.split(" ").includes("as-nav"))!;
  expect(nav.querySelectorAll("button").map((node: TestNode) => node.dataset.target)).toEqual(["basic", "model", "platform", "instructions", "capabilities", "workspaces", "intro", "limits"]);
  const visible = () => h.document.body.querySelectorAll("section").filter((node: TestNode) => node.className.split(" ").includes("as-panel") && !node.hidden).map((node: TestNode) => node.dataset.panel);
  expect(visible()).toEqual(["basic"]);
  nav.querySelectorAll("button").find((node: TestNode) => node.dataset.target === "instructions")!.click();
  expect(visible()).toEqual(["instructions"]);
  expect(h.byId("section-basic").hidden).toBe(true);
  const instruction = h.byId("field-instructions");
  expect(inFold(instruction)).toBe(false); expect((instruction as any).rows).toBe(12);
  expect(instruction.closest("#section-instructions")).toBeTruthy();
  expect(h.document.body.querySelectorAll("*").some((node: TestNode) => node.className.split(" ").includes("vl-fold"))).toBe(false);
  expect(h.document.body.querySelectorAll("*").some((node: TestNode) => node.id === "section-capabilities")).toBe(true);
});
test("operator studio: platform options and chat access leave the advanced fold; model fields have their own panel", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const inSection = (section: string, id: string) => h.byId("section-" + section).querySelectorAll("*").some((node: TestNode) => node.id === id);
  for (const id of ["field-displayName", "field-service-portrait", "field-continuousTask"]) expect(inSection("basic", id), id).toBe(true);
  expect(h.byId("section-basic").textContent).toContain("所属团队");
  for (const id of ["field-modelId", "field-backupModelId", "field-thinkingEffort"]) expect(inSection("model", id), id).toBe(true);
  for (const id of ["field-kind", "field-a2aPublished"]) expect(inSection("platform", id), id).toBe(true);
  for (const id of ["field-maxConcurrentTasks", "field-maxChildAgentsPerTask", "field-maxTaskRuntimeSeconds", "field-maxChildRuntimeSeconds", "field-maxToolCallsPerTask", "field-dreamTime", "field-pzoneAccess"]) expect(inSection("limits", id), id).toBe(true);
  expect(h.byId("section-limits").querySelectorAll("div").some((node: TestNode) => node.className === "va-grid3")).toBe(true);
  for (const id of ["field-kind", "field-a2aPublished", "field-pzoneAccess"]) expect(inSection("basic", id), id).toBe(false);
  expect(inSection("capabilities", "field-discloseCodePaths")).toBe(true);
});
test("a participant's Agent is a local Agent: none of kind, QCA/A2A, publish, chat access, coding mode, code-path disclosure or the service profile is shown", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { operator: false });
  const present = (id: string) => h.document.body.querySelectorAll("*").some((node: TestNode) => node.id === id);
  for (const id of ["field-kind", "field-qcaAgentId", "field-qcaEnvironmentId", "field-a2aCardUrl", "field-a2aAuth", "field-a2aPublished", "field-pzoneAccess", "field-codingExecutionMode", "field-discloseCodePaths", "field-service-portrait"]) expect(present(id), id).toBe(false);
  // The personal Agent keeps its name, model, limits and dream time; 介绍 is not a section.
  for (const id of ["field-displayName", "field-modelId", "field-maxConcurrentTasks", "field-dreamTime", "field-discloseKnowledgeSources"]) expect(present(id), id).toBe(true);
  expect(h.byId("section-limits").textContent).not.toContain("所属团队");
  expect(h.document.body.querySelectorAll("nav")[0]!.querySelectorAll("button").map((node: TestNode) => node.dataset.target)).toEqual(["basic", "model", "instructions", "capabilities", "workspaces", "limits"]);
});
test("operator studio: panel summaries replace the fold summaries", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const summary = (id: string) => h.byId("section-" + id).querySelector(".as-summary")!;
  expect(summary("limits").textContent).toContain("非默认 0 项"); expect(summary("intro").textContent).toContain("未填写");
  h.input("field-maxConcurrentTasks", "3"); h.input("field-maxToolCallsPerTask", "9");
  expect(summary("limits").textContent).toContain("非默认 2 项");
  h.input("field-maxConcurrentTasks", ""); expect(summary("limits").textContent).toContain("非默认 1 项");
  h.input("field-service-specialty", "客服"); h.input("field-service-intro", "说明");
  expect(summary("intro").textContent).toContain("擅长方向"); expect(summary("intro").textContent).toContain("能力说明"); expect(summary("intro").textContent).not.toContain("一句话介绍");
});
test("operator studio: dirty fields mark their section and the save state counts them", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  const navClass = (id: string) => h.document.body.querySelectorAll("button").find((node: TestNode) => node.dataset.target === id)!.className;
  expect(navClass("model")).not.toContain("as-dirty");
  h.input("field-modelId-manual", "fixture:other");
  expect(navClass("model")).toContain("as-dirty");
  expect(h.ui.node.textContent).toContain("未保存 1 项");
  h.input("field-displayName", "B");
  expect(h.ui.node.textContent).toContain("未保存 2 项");
  expect(navClass("basic")).toContain("as-dirty");
  expect(h.byId("field-displayName").closest(".field")!.className).toContain("as-dirty");
  expect(h.byId("field-displayName").closest(".field")!.className).not.toContain("as-dirty as-dirty");
});
test("header row: name, revision, state, model, session count, and the 试一试 / 配置助手 / 保存配置 buttons", async () => {
  const calls: string[] = [];
  const catalog = { options: [{ id: "fixture:model", label: "fixture.model" }], efforts: {}, qca: qcaReady } as ModelChoices;
  const h = await editorHarness({ displayName: "小王的助手", instructions: "x", modelId: "fixture:model" }, catalog, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
    sessions: { count: () => 2, manage: () => calls.push("sessions") }, schedules: () => calls.push("schedules"), tryIt: () => calls.push("try"), openAssistant: () => calls.push("assistant"), enabled: () => true, toggle: () => calls.push("toggle"),
  });
  const head = h.document.body.querySelectorAll("header")[0]!.textContent;
  for (const part of ["小王的助手", "v2", "已启用", "fixture.model", "已用于 2 个会话", "管理会话", "定时任务", "试一试", "配置助手", "取消修改", "保存配置"]) expect(head).toContain(part);
  h.button("试一试").click(); h.button("配置助手").click(); h.button("管理会话").click(); h.button("定时任务").click(); h.button("停用 Agent").click();
  expect(calls).toEqual(["try", "assistant", "sessions", "schedules", "toggle"]);
});
test("试一试 is disabled with a tooltip when the host has no route for it", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  expect(h.button("试一试").disabled).toBe(true); expect((h.button("试一试") as any).title).toContain("暂不支持");
});
test("the editor no longer carries the session-binding block or the schedule card, and shows no absolute path or CLI command", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  const text = h.ui.node.textContent;
  for (const gone of ["会话与代码仓库", "添加会话", "保存后，即可在这里绑定", "Agent Skill sources", "编程工作区"]) expect(text).not.toContain(gone);
  expect(text).not.toContain(h.root); expect(text).not.toContain("agent-homes"); expect(text).not.toContain("voxloom config");
  expect(text).not.toMatch(/\/(home|tmp|var|root)\//);
});
test("a revision conflict shows the conflict bar with 查看差异 and 载入最新, not a raw error", async () => {
  let reloaded = 0;
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const view = h.controller.view();
  h.input("field-displayName", "改过的名字");
  h.ui.update({ ...h.controller.view(), status: "conflict", error: "内容已变化，请核对最新版本。" });
  const text = h.document.body.textContent;
  expect(text).toContain("内容已在别处更新"); expect(h.button("查看差异")).toBeTruthy(); expect(h.button("载入最新")).toBeTruthy();
  h.button("查看差异").click(); expect(h.document.body.textContent).toContain("你的未保存修改：名称");
  expect(view.status).toBe("editing"); void reloaded;
});
test("validation messages appear as a bar and nothing is sent", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  h.input("field-displayName", ""); h.button("保存配置").click(); expect(await h.saved()).toBe(false);
  expect(h.ui.node.textContent).toContain("请填写名称"); expect(h.calls.filter(call => (call.options as any)?.method === "PATCH")).toHaveLength(0);
});

// ---- R13: the read-only flag and the group-memory fields ----
test("S4: the editor has no read-only switch; 「仅问答」 is pointed at the conversation's task mode", async () => {
  const h = await persistedEditor({}, { catalog: { "fixture:model": {} } });
  await h.ui.load();
  expect(h.document.body.querySelectorAll("*").some((node: TestNode) => node.id === "field-readOnly")).toBe(false);
  expect(h.ui.node.textContent).toContain("在「会话」详情的任务模式里选择「仅问答」");
  expect(h.ui.node.textContent).not.toContain("只读问答 Agent");
});

test("S4: validateAgentDraft no longer ties readOnly to the working directories; the preset template still matches the server", async () => {
  const m = await model();
  const draft = { ...m.emptyAgentDraft(), displayName: "A", instructions: "x", modelId: "fixture:model", readOnly: true };
  expect(m.validateAgentDraft(draft, true)).toBeNull();
  expect(m.KB_QA_INSTRUCTIONS).toBe((await import("../../src/domain.ts")).KB_QA_INSTRUCTIONS);
});

test("R13: the dream-time field is offered only with the group-memory feature (the stored value is kept either way)", async () => {
  const present = (h: any, id: string) => h.document.body.querySelectorAll("*").some((node: TestNode) => node.id === id);
  const off = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", dreamTime: "03:00" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { features: ["teams"] });
  expect(present(off, "field-dreamTime")).toBe(false);
  expect(off.draft().dreamTime).toBe("03:00");
  const on = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { features: ["group-memory"] });
  expect(present(on, "field-dreamTime")).toBe(true);
});

test("continuous task capability is explicit in the Agent editor and survives draft round trips", async () => {
  const m = await model();
  expect(m.emptyAgentDraft()).toHaveProperty("continuousTask", { enabled: false });
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" });
  const toggle = h.byId("field-continuousTask");
  expect(toggle.checked).toBe(false);
  toggle.checked = true; toggle.dispatch("change");
  expect(h.draft()).toHaveProperty("continuousTask", { enabled: true });
  expect(m.agentDraft(h.draft())).toHaveProperty("continuousTask", { enabled: true });
  expect(m.validateAgentDraft({ ...h.draft(), kind: "qca" }, false)).toContain("持续任务");
});

test("an unavailable QCA choice preserves the local continuous-task capability", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model", continuousTask: { enabled: true } }, { options: [], efforts: {}, qca: null });
  const kind = h.byId("field-kind"); kind.value = "qca"; kind.dispatch("change");
  expect(h.draft()).toMatchObject({ kind: "local", continuousTask: { enabled: true } });
});

test("协作记录 section: owner-only, read-only, aggregate plus recent delegated tasks, and only openable rows link", async () => {
  const requests: string[] = [], opened: string[] = [];
  const payload = {
    record: { windowDays: 30, handled: 12, completed: 10, failed: 2, medianSeconds: 240, lastActiveAt: "2026-11-10T08:00:00.000Z" },
    recent: [
      { callId: "c1", at: Date.UTC(2026, 10, 10, 8, 0, 0), state: "completed", durationSeconds: 240, callerAgentName: "项目协调", taskId: "task-1" },
      { callId: "c2", at: Date.UTC(2026, 10, 9, 8, 0, 0), state: "failed", durationSeconds: 5400, callerAgentName: null, taskId: null },
      { callId: "c3", at: Date.UTC(2026, 10, 8, 8, 0, 0), state: "running", durationSeconds: null, callerAgentName: null, taskId: "task-3" },
    ],
  };
  const record = { isCurrent: () => true, guard() {}, request: async (path: string) => { requests.push(path); return payload; }, openTask: (id: string) => { opened.push(id); } };
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { operator: false, record });
  await h.ui.load(); await flush();
  expect(requests).toEqual(["/api/auth/v1/agents/existing/record"]);
  const text = h.document.body.textContent as string;
  for (const part of ["协作记录", "近 30 天被委派 12 次，完成 10，失败 2，完成任务的中位耗时 4 分钟", "项目协调", "已完成", "失败", "进行中", "1.5 小时", "其他账号"]) expect(text).toContain(part);
  const links = h.document.body.querySelectorAll("button").filter((node: TestNode) => node.textContent === "查看协作");
  expect(links).toHaveLength(2);
  links[0]!.click(); expect(opened).toEqual(["task-1"]);
  expect(h.document.body.querySelectorAll("button").filter((node: TestNode) => node.textContent === "协作记录")).toHaveLength(1);
});

test("协作记录 section is absent without the owner action or for an unsaved Agent, and a failed read says so", async () => {
  const without = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { operator: false });
  await without.ui.load();
  expect(without.document.body.querySelectorAll("button").some((node: TestNode) => node.textContent === "协作记录")).toBe(false);
  const fresh = await editorHarness({ displayName: "A" }, undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { operator: false, record: { isCurrent: () => true, guard() {}, request: async () => { throw new Error("must not be asked"); }, openTask() {} } });
  await fresh.ui.load();
  expect(fresh.document.body.querySelectorAll("button").some((node: TestNode) => node.textContent === "协作记录")).toBe(false);
  const failing = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { operator: false, record: { isCurrent: () => true, guard() {}, request: async () => { throw new Error("boom"); }, openTask() {} } });
  await failing.ui.load(); await flush();
  expect(failing.document.body.textContent as string).toContain("协作记录读取失败");
  const empty = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { operator: false, record: { isCurrent: () => true, guard() {}, request: async () => ({ record: null, recent: [] }), openTask() {} } });
  await empty.ui.load(); await flush();
  expect(empty.document.body.textContent as string).toContain("近 30 天没有被其他 Agent 委派并结束的任务");
  expect(empty.document.body.textContent as string).toContain("还没有被委派过的任务");
});
