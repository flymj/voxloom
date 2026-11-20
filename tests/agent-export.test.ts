// E1: Agent export to the operator — snapshot (model three-state, skill archives, MCP without secrets, KBs opt-in),
// owner list/withdraw, operator list/import/reject, control tools, and a dispatcher run of the imported platform Agent.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentExportError, AgentExportService, type ModelResolution } from "../src/agents/agent-export.ts";
import { AgentExportsHttp, createAgentExportAdminHandler } from "../src/agents/agent-export-http.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { CHAT_NAMESPACE_MAX_OPERATIONS, chatControlNamespaces } from "../src/control/catalog.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { KnowledgeShareService } from "../src/knowledge/knowledge-shares.ts";
import { addMcpServer, getMcpServer } from "../src/mcp/servers.ts";
import { credentialStateOf } from "../src/mcp/server-status.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const BEARER = "BEARER-SECRET-".padEnd(40, "B");
const PRIVATE_KEY = "PRIVATE-ROUTE-KEY-".padEnd(40, "P");
const SKILL_MD = "---\nname: shout\ndescription: Shouts things.\n---\n\n# shout\n";

async function fixture(options: { registry?: Registry; workspaces?: WorkspaceManager } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-ae-")));
  const paths = resolvePaths(root);
  const registry = options.registry ?? Registry.open(join(root, "registry.db"));
  const accounts = registry.accounts();
  const owner = (await accounts.register({ username: "owner", password: "Password-123456" })).user.userId;
  const other = (await accounts.register({ username: "other", password: "Password-123456" })).user.userId;
  const tenant = prepareAccountTenant(paths, owner);
  const tenantRegistry = Registry.open(join(tenant.root, "registry.sqlite"));
  cleanups.push(() => {
    tenantRegistry.close();
    if (options.registry === undefined) registry.close();
    rmSync(root, { recursive: true, force: true });
  });

  // The owner's Agent: a skill snapshot, one bearer-authenticated MCP server (secret in the tenant credential store),
  // one unauthenticated one, and a private model route whose key sits in the tenant runtime credentials.
  const agent = tenantRegistry.createAgent({ displayName: "我的助手", instructions: "你是一个乐于助人的助手。", modelId: "my-private-model", thinkingEffort: "high",
    serviceProfile: { portrait: "robot", specialty: "助手", tagline: "", intro: "通用助手", example: "", strengths: ["答疑"], whenToCall: "日常问题", notFor: "不做法务", examples: ["解释一下"], cardFacts: "profile" } });
  const skillSource = join(root, "skill-src", "shout");
  mkdirSync(join(skillSource, "bin"), { recursive: true });
  writeFileSync(join(skillSource, "SKILL.md"), SKILL_MD);
  writeFileSync(join(skillSource, "bin", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  const skillStore = new AgentSkillStore(tenant.root);
  const installed = skillStore.install(agent.agentId, skillSource);
  const tenantCredentials = CredentialStore.open(tenant.paths.credentialsFile);
  addMcpServer(tenant.paths, tenantCredentials, { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/gitlab", auth: { kind: "bearer" }, bearerToken: BEARER });
  addMcpServer(tenant.paths, tenantCredentials, { serverId: "docs", label: "Docs", url: "https://mcp.example.test/docs" });
  mkdirSync(join(tenant.root, "runtime"), { recursive: true });
  writeFileSync(join(tenant.root, "runtime", "runtime-credentials.json"), JSON.stringify({ providers: { mine: { apiKey: PRIVATE_KEY } } }));
  const source = tenantRegistry.updateAgent(agent.agentId, agent.revision, { skills: [{ name: installed.name, digest: installed.digest }], mcpServers: ["gitlab", "docs"] });

  const credentials = CredentialStore.open(paths.credentialsFile);
  const issued: string[] = [];
  const shares = new KnowledgeShareService({
    registry, paths, credentials, listOwnKbs: async () => ["kb1", "kb2"],
    supervise: { issue: async (_account, principal) => { issued.push(principal); return `share-token-${issued.length}-`.padEnd(48, "t"); }, revoke: async () => true },
  });
  const admin = new AdminService({ registry, workspaces: options.workspaces ?? new WorkspaceManager(join(root, "workspaces")), credentials, paths });
  let model: ModelResolution = { kind: "model_missing" };
  const service = new AgentExportService({
    registry, paths, knowledgeShares: shares, admin, credentials,
    resolveModel: () => model, platformModelIds: () => ["fixture:model"],
    listOwnKbs: async () => [{ kbId: "kb1", name: "手册" }, { kbId: "kb2", name: "FAQ" }],
  });
  return { root, paths, registry, owner, other, tenant, source, skill: installed, credentials, shares, admin, service, issued, setModel: (value: ModelResolution) => { model = value; } };
}

const codeOf = async (promise: Promise<unknown> | (() => unknown)) => {
  try { await (typeof promise === "function" ? promise() : promise); return "ok"; } catch (error) { return error instanceof AgentExportError ? error.code : `other:${(error as Error).message}`; }
};
const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]);

test("backup export preserves its resolution and private backups require explicit import mapping or removal", async () => {
  const f = await fixture();
  const ownerRegistry = Registry.open(join(f.tenant.root, "registry.sqlite"));
  ownerRegistry.updateAgent(f.source.agentId, f.source.revision, { backupModelId: "private-backup" }); ownerRegistry.close();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId });
  expect(view.backupModel).toEqual({ modelId: "private-backup", resolved: { kind: "model_missing" } });
  expect(view.missing).toContainEqual({ kind: "model", id: "private-backup" });
  expect(await codeOf(() => f.service.import(view.exportId, { modelId: "fixture:model" }))).toBe("backup_model_required");
  const result = f.service.import(view.exportId, { modelId: "fixture:model", backupModelId: null });
  expect(f.registry.getAgent(result.agent.agentId)?.backupModelId).toBeNull();
});

test("registry v85 upgrades and creates agent_exports", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ae-migrate-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.db");
  Registry.open(path).close();
  const previous = new Database(path);
  try {
    previous.exec("DROP TABLE agent_exports");
    previous.exec("UPDATE schema_meta SET version=85 WHERE singleton=1");
  } finally { previous.close(); }
  const upgraded = Registry.open(path);
  cleanups.push(() => upgraded.close());
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.agentExports().list()).toEqual([]);
  const record = upgraded.agentExports().create({ exportId: "e1", ownerAccountId: "o", sourceAgentId: "a", displayName: "A", note: "", knowledgeShareId: null, snapshotPath: "agent-exports/e1/snapshot.json", now: 1 });
  expect(record.state).toBe("submitted");
  expect(upgraded.agentExports().transition("e1", "submitted", "imported", { now: 2, platformAgentId: "p" })).toBe(true);
  expect(upgraded.agentExports().transition("e1", "submitted", "rejected", { now: 3 })).toBe(false);
  expect(upgraded.agentExports().get("e1")).toMatchObject({ state: "imported", platformAgentId: "p", updatedAt: 2 });
});

test("snapshot: private-route model is model_missing, knowledge defaults to none, secrets never enter the package", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId, note: "  请看看  " });
  expect(view).toMatchObject({ state: "submitted", displayName: "我的助手", note: "请看看", knowledge: [], knowledgeShareId: null, readable: true });
  expect(view.model).toEqual({ modelId: "my-private-model", resolved: { kind: "model_missing" } });
  expect(view.skills).toEqual([{ name: "shout", digest: f.skill.digest, archived: true }]);
  expect(view.mcp).toEqual([
    { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/gitlab", authKind: "bearer", readOnly: true, credentialState: "credential_missing" },
    { serverId: "docs", label: "Docs", url: "https://mcp.example.test/docs", authKind: "none", readOnly: true, credentialState: "none" },
  ]);
  expect(view.missing).toEqual([{ kind: "model", id: "my-private-model" }, { kind: "credential", id: "gitlab" }]);
  expect(f.issued).toEqual([]); // no KB selected: no share, no token

  const dir = join(f.root, "agent-exports", view.exportId);
  const files = filesUnder(dir).map(file => file.slice(dir.length + 1)).sort();
  expect(files).toEqual(["skills/shout.zip", "snapshot.json"]);
  const snapshot = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
  expect(snapshot).toMatchObject({ schema: "voxloom.agent-export.v1", instructions: "你是一个乐于助人的助手。", thinkingEffort: "high", knowledge: [] });
  // Known secret values of the fixture, plus the whole platform credential/secret surface, are absent from every file.
  const secrets = [BEARER, PRIVATE_KEY, ...f.credentials.secretValues(), ...CredentialStore.open(f.tenant.paths.credentialsFile).secretValues()];
  for (const file of filesUnder(dir)) {
    const bytes = readFileSync(file);
    for (const secret of secrets) expect(bytes.includes(secret)).toBe(false);
  }
  expect(JSON.stringify(view)).not.toContain(BEARER);
  expect(lstatSync(dir).mode & 0o077).toBe(0);
});

test("snapshot: catalog and platform-default models are usable as exported", async () => {
  const f = await fixture();
  f.setModel({ kind: "catalog", modelId: "fixture:model" });
  const a = await f.service.create(f.owner, { agentId: f.source.agentId });
  expect(a.model?.resolved).toEqual({ kind: "catalog", modelId: "fixture:model" });
  expect(a.missing.map(item => item.kind)).toEqual(["credential"]);
  f.setModel({ kind: "platform-default", modelId: "platform:default" });
  const b = await f.service.create(f.owner, { agentId: f.source.agentId });
  expect(b.model?.resolved).toEqual({ kind: "platform-default", modelId: "platform:default" });
});

test("preview lists the assembly and the owner's KBs without writing anything", async () => {
  const f = await fixture();
  const preview = await f.service.preview(f.owner, f.source.agentId);
  expect(preview).toMatchObject({ displayName: "我的助手", thinkingEffort: "high", knowledgeAvailable: true });
  expect(preview.knowledgeBases).toEqual([{ kbId: "kb1", name: "手册" }, { kbId: "kb2", name: "FAQ" }]);
  expect(preview.skills).toEqual([{ name: "shout", digest: f.skill.digest, available: true }]);
  expect(preview.missing.map(item => item.kind)).toEqual(["model", "credential"]);
  expect(f.service.list(f.owner)).toEqual([]);
  expect(await codeOf(f.service.preview(f.owner, "nope"))).toBe("not_found");
});

test("selected KBs create ONE platform share and the snapshot records s: refs; withdraw takes the share back", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId, knowledgeKbIds: ["kb1", "kb2", "kb1"] });
  expect(f.issued).toHaveLength(1);
  const shares = f.shares.list(f.owner);
  expect(shares).toHaveLength(1);
  expect(shares[0]).toMatchObject({ audience: { kind: "platform" }, kbIds: ["kb1", "kb2"], label: "Agent export: 我的助手", state: "active" });
  expect(view.knowledgeShareId).toBe(shares[0]!.shareId);
  expect(view.knowledge).toEqual([{ kbId: "kb1", ref: `s:${shares[0]!.shareId}/kb1` }, { kbId: "kb2", ref: `s:${shares[0]!.shareId}/kb2` }]);
  expect(f.service.list(f.other)).toEqual([]);
  expect(await f.service.withdraw(f.other, view.exportId)).toBeNull();

  const withdrawn = await f.service.withdraw(f.owner, view.exportId);
  expect(withdrawn?.state).toBe("withdrawn");
  expect(f.shares.list(f.owner)[0]!.state).toBe("withdrawn");
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  expect((await f.service.withdraw(f.owner, view.exportId))?.state).toBe("withdrawn"); // idempotent
  expect(await codeOf(() => f.service.import(view.exportId, { modelId: "fixture:model" }))).toBe("invalid_state");
});

test("a KB the owner does not own is refused and leaves nothing behind", async () => {
  const f = await fixture();
  let code = "ok";
  try { await f.service.create(f.owner, { agentId: f.source.agentId, knowledgeKbIds: ["kb_other"] }); } catch (error) { code = (error as { code: string }).code; }
  expect(code).toBe("kb_not_owned");
  expect(f.service.list(f.owner)).toEqual([]);
  expect(readdirSync(join(f.root, "agent-exports"))).toEqual([]);
});

test("only local Agents of the caller can be exported", async () => {
  const f = await fixture();
  expect(await codeOf(f.service.create(f.other, { agentId: f.source.agentId }))).toMatch(/^(not_found|unavailable)$/u);
  expect(await codeOf(f.service.create(f.owner, { agentId: "missing" }))).toBe("not_found");
  f.registry.accounts().setUserEnabled(f.owner, false);
  expect(await codeOf(f.service.create(f.owner, { agentId: f.source.agentId }))).toBe("owner_disabled");
});

test("import: model_missing needs a platform model; the Agent gets skills, MCP and s: refs; state becomes imported", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId, knowledgeKbIds: ["kb1"] });
  expect(f.service.listSubmitted("submitted").map(item => item.exportId)).toEqual([view.exportId]);
  expect(await codeOf(() => f.service.import(view.exportId))).toBe("model_required");
  expect(await codeOf(() => f.service.import(view.exportId, { modelId: "not-a-platform-model" }))).toBe("model_invalid");

  const result = f.service.import(view.exportId, { modelId: "fixture:model", displayName: "导入的助手" });
  expect(result.agent).toMatchObject({ displayName: "导入的助手", modelId: "fixture:model" });
  const agent = f.admin.agent(result.agent.agentId);
  expect(agent).toMatchObject({ instructions: "你是一个乐于助人的助手。", thinkingEffort: "high", modelId: "fixture:model" });
  expect(agent.skills).toEqual([{ name: "shout", digest: f.skill.digest }]);
  expect(new AgentSkillStore(f.paths.root).list(agent.agentId).map(item => item.digest)).toEqual([f.skill.digest]);
  expect(agent.knowloomKbs).toEqual(view.knowledge.map(entry => entry.ref));
  expect(agent.mcpServers).toEqual(["gitlab", "docs"]);
  // The card fields travel with the package and come back unchanged.
  expect(agent.serviceProfile).toEqual({ portrait: "robot", specialty: "助手", tagline: "", intro: "通用助手", example: "", strengths: ["答疑"], whenToCall: "日常问题", notFor: "不做法务", examples: ["解释一下"], cardFacts: "profile" });

  // MCP: created on the platform with the same non-secret config; the bearer server has no credential => missing, and no bearer value exists.
  const servers = readSettings(f.paths).mcpServers;
  expect(servers.map(server => server.serverId).sort()).toEqual(["docs", "gitlab"]);
  expect(getMcpServer(f.paths, "gitlab")).toMatchObject({ url: "https://mcp.example.test/gitlab", readOnly: true, auth: { kind: "bearer" } });
  expect(credentialStateOf(getMcpServer(f.paths, "gitlab"), f.credentials)).toBe("missing");
  expect(credentialStateOf(getMcpServer(f.paths, "docs"), f.credentials)).toBe("not_needed");
  expect(f.credentials.secretValues()).not.toContain(BEARER);
  expect(result.mcp.map(item => [item.serverId, item.created, item.credentialState])).toEqual([["gitlab", true, "credential_missing"], ["docs", true, "none"]]);

  const after = f.service.get(view.exportId)!;
  expect(after).toMatchObject({ state: "imported", platformAgentId: agent.agentId });
  expect(await codeOf(() => f.service.import(view.exportId, { modelId: "fixture:model" }))).toBe("invalid_state");
  expect(await codeOf(f.service.reject(view.exportId))).toBe("invalid_state");
  // The owner keeps the share after import: the export cannot be withdrawn, the share can be (K1).
  expect(await codeOf(f.service.withdraw(f.owner, view.exportId))).toBe("invalid_state");
  expect(f.shares.list(f.owner)[0]!.state).toBe("active");
});

test("import reuses a platform MCP server with the same URL and never attaches a different one under the same id", async () => {
  const f = await fixture();
  addMcpServer(f.paths, f.credentials, { serverId: "docs", label: "Platform docs", url: "https://mcp.example.test/docs" });
  addMcpServer(f.paths, f.credentials, { serverId: "gitlab", label: "Other", url: "https://elsewhere.example.test/mcp" });
  const view = await f.service.create(f.owner, { agentId: f.source.agentId });
  const result = f.service.import(view.exportId, { modelId: "fixture:model" });
  const byId = Object.fromEntries(result.mcp.map(item => [item.serverId, item]));
  expect(byId.docs).toMatchObject({ platformServerId: "docs", created: false });
  expect(byId.gitlab!.created).toBe(true);
  expect(byId.gitlab!.platformServerId).not.toBe("gitlab");
  const gitlabCfg = getMcpServer(f.paths, "gitlab");
  expect(gitlabCfg.transport === "streamable-http" ? gitlabCfg.url : undefined).toBe("https://elsewhere.example.test/mcp");
  expect(f.admin.agent(result.agent.agentId).mcpServers).toEqual([byId.gitlab!.platformServerId, "docs"]);
});

test("a failed import removes the Agent and the MCP servers it created and leaves the export submitted", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId });
  // Corrupt the archive: the digest check (or the archive reader) must fail the import after the Agent was created.
  const archive = join(f.root, "agent-exports", view.exportId, "skills", "shout.zip");
  const original = readFileSync(archive);
  writeFileSync(archive, Buffer.concat([original.subarray(0, 40), Buffer.from("tampered"), original.subarray(48)]));
  const failure = await codeOf(() => f.service.import(view.exportId, { modelId: "fixture:model" })); expect(failure).toMatch(/^skill_/u);
  expect(f.service.get(view.exportId)!.state).toBe("submitted");
  expect(f.registry.listAgents()).toEqual([]);
  expect(readSettings(f.paths).mcpServers).toEqual([]);
  expect(readdirSync(join(f.root, "agent-exports", view.exportId)).filter(name => name.startsWith(".stage-"))).toEqual([]);
});

test("import refuses an archive whose content no longer matches the recorded digest", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { agentId: f.source.agentId });
  const file = join(f.root, "agent-exports", view.exportId, "snapshot.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(f.skill.digest, "0".repeat(64)));
  expect(await codeOf(() => f.service.import(view.exportId, { modelId: "fixture:model" }))).toBe("skill_digest_mismatch");
  expect(f.registry.listAgents()).toEqual([]);
  expect(f.service.get(view.exportId)!.state).toBe("submitted");
});

test("reject withdraws the KnowledgeShare and records the reason; a model-ready export imports without a model argument", async () => {
  const f = await fixture();
  f.setModel({ kind: "catalog", modelId: "fixture:model" });
  const a = await f.service.create(f.owner, { agentId: f.source.agentId, knowledgeKbIds: ["kb2"] });
  const rejected = await f.service.reject(a.exportId, "  先补充说明  ");
  expect(rejected).toMatchObject({ state: "rejected", reason: "先补充说明" });
  expect(f.shares.list(f.owner)[0]!.state).toBe("withdrawn");
  expect(await codeOf(() => f.service.import(a.exportId))).toBe("invalid_state");
  expect(await codeOf(f.service.withdraw(f.owner, a.exportId))).toBe("invalid_state");
  const b = await f.service.create(f.owner, { agentId: f.source.agentId });
  expect(f.service.import(b.exportId).agent.modelId).toBe("fixture:model");
  expect(await codeOf(f.service.reject("00000000-0000-4000-8000-000000000000"))).toBe("not_found");
});

test("control tools: owner export/list/withdraw and operator list/import/reject (confirmation required for import)", async () => {
  const f = await fixture();
  const owner = { userId: f.owner, displayName: "owner", preset: "management" as const, channel: "chat" as const };
  const operator = { userId: f.other, displayName: "other", preset: "management" as const, channel: "chat" as const, operator: true as const };
  const bridge = { list: (userId: string) => f.service.list(userId), create: (userId: string, input: any) => f.service.create(userId, input), withdraw: (userId: string, id: string) => f.service.withdraw(userId, id) };
  const platform = { agentExports: { list: (state?: any) => f.service.listSubmitted(state), get: (id: string) => f.service.get(id), platformModels: () => f.service.platformModels(),
    import: (id: string, input: any) => f.service.import(id, input), reject: (id: string, reason?: string) => f.service.reject(id, reason) } };
  const ctx = (principal: typeof owner | typeof operator, extra: Partial<ControlContext> = {}) => ({ principal, service: {}, agentExports: bridge, ...(principal === operator ? { platform } : {}), ...extra }) as unknown as ControlContext;
  const payload = (outcome: { payload: unknown }) => outcome.payload as Record<string, any>;

  // Without KBs the export needs no confirmation; with KBs the host must confirm (a disclosure beyond the definition).
  const exported = payload(await executeControlTool("export_agent_to_operator", { agentId: f.source.agentId, note: "hi" }, ctx(owner)));
  expect(exported.export).toMatchObject({ state: "submitted", note: "hi" });
  expect(exported.export.missing).toEqual([{ kind: "model", id: "my-private-model" }, { kind: "credential", id: "gitlab" }]);
  const needs = await executeControlTool("export_agent_to_operator", { agentId: f.source.agentId, knowledgeKbIds: ["kb1"] }, ctx(owner));
  expect(needs).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  expect(payload(needs).details.proposal.items[0].label).toContain("kb1");
  expect(f.issued).toEqual([]);
  const withKb = payload(await executeControlTool("export_agent_to_operator", { agentId: f.source.agentId, knowledgeKbIds: ["kb1"] }, { ...ctx(owner), ownerConfirmed: true }));
  expect(withKb.export.knowledge).toHaveLength(1);
  expect(payload(await executeControlTool("list_agent_exports", {}, ctx(owner))).exports).toHaveLength(2);
  const noAuth = await executeControlTool("export_agent_to_operator", { agentId: f.source.agentId }, { ...ctx(owner), agentExports: undefined } as unknown as ControlContext);
  expect(noAuth).toMatchObject({ isError: true, payload: { code: "unavailable" } });

  // Operator side.
  const listed = payload(await executeControlTool("list_submitted_agent_exports", { state: "submitted" }, ctx(operator)));
  expect(listed.exports).toHaveLength(2);
  expect(await executeControlTool("list_submitted_agent_exports", {}, ctx(owner))).toMatchObject({ isError: true, payload: { code: "operator_required" } });
  const id = exported.export.exportId as string;
  expect(await executeControlTool("import_agent_export", { exportId: id }, ctx(operator))).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  expect(await executeControlTool("import_agent_export", { exportId: id }, { ...ctx(operator), ownerConfirmed: true })).toMatchObject({ isError: true, payload: { code: "model_required" } });
  const imported = payload(await executeControlTool("import_agent_export", { exportId: id, modelId: "fixture:model" }, { ...ctx(operator), ownerConfirmed: true }));
  expect(imported.agent.modelId).toBe("fixture:model");
  expect(imported.mcp.find((item: any) => item.serverId === "gitlab").credentialState).toBe("credential_missing");
  // D3: rejecting an export cannot be put back, so from a chat door it first answers with the owner's proposal (it was applied directly before).
  expect(await executeControlTool("reject_agent_export", { exportId: withKb.export.exportId, reason: "no" }, ctx(operator))).toMatchObject({ isError: true, payload: { code: "confirmation_required", details: { proposal: { tool: "reject_agent_export" } } } });
  const rejected = payload(await executeControlTool("reject_agent_export", { exportId: withKb.export.exportId, reason: "no" }, { ...ctx(operator), ownerConfirmed: true }));
  expect(rejected.export.state).toBe("rejected");
  // withdraw is confirm tier from a chat door (D3); these two check the tool's own refusals once the owner has approved.
  expect(payload(await executeControlTool("withdraw_agent_export", { exportId: id }, { ...ctx(owner), ownerConfirmed: true }))).toMatchObject({ code: "invalid_state" });
  expect(await executeControlTool("withdraw_agent_export", { exportId: "00000000-0000-4000-8000-000000000000" }, { ...ctx(owner), ownerConfirmed: true })).toMatchObject({ isError: true, payload: { code: "not_found" } });
});

test("HTTP: owner API (session, origin, ownership) and operator API (preview models, import, reject)", async () => {
  const f = await fixture();
  const ORIGIN = "http://127.0.0.1:9";
  const user = (id: string) => ({ userId: id }) as never;
  let signedIn: string | null = f.owner;
  const owner = new AgentExportsHttp({ auth: { user: () => (signedIn === null ? null : user(signedIn)) }, service: f.service, origin: ORIGIN });
  const call = (method: string, path: string, body?: unknown, origin: string | null = ORIGIN) => owner.handle(new Request(`${ORIGIN}${path}`, {
    method, headers: { ...(origin === null ? {} : { origin }), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const json = async (response: Response | null) => (await response!.json()) as Record<string, any>;

  expect((await call("GET", "/api/auth/v1/other"))).toBeNull();
  signedIn = null;
  expect((await call("GET", "/api/auth/v1/agent-exports"))!.status).toBe(401);
  signedIn = f.owner;
  const preview = await json(await call("GET", `/api/auth/v1/agent-exports/preview/${f.source.agentId}`));
  expect(preview.preview.knowledgeBases.map((kb: any) => kb.kbId)).toEqual(["kb1", "kb2"]);
  expect((await call("POST", "/api/auth/v1/agent-exports", { agentId: f.source.agentId }, "http://evil.example"))!.status).toBe(403);
  expect((await call("POST", "/api/auth/v1/agent-exports", { agentId: f.source.agentId, knowledgeKbIds: "kb1" }))!.status).toBe(400);
  const created = await call("POST", "/api/auth/v1/agent-exports", { agentId: f.source.agentId, note: "x" });
  expect(created!.status).toBe(201);
  const exportId = (await json(created)).export.exportId as string;
  expect((await json(await call("GET", "/api/auth/v1/agent-exports"))).exports).toHaveLength(1);
  signedIn = f.other;
  expect((await call("POST", `/api/auth/v1/agent-exports/${exportId}/withdraw`, {}))!.status).toBe(404);
  expect((await json(await call("GET", "/api/auth/v1/agent-exports"))).exports).toEqual([]);

  const admin = createAgentExportAdminHandler(f.service);
  const adminCall = (method: string, path: string, body?: unknown) => admin(new Request(`${ORIGIN}${path}`, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  expect(await adminCall("GET", "/api/admin/v1/grants")).toBeNull();
  expect((await json(await adminCall("GET", "/api/admin/v1/agent-exports?state=submitted"))).exports.map((row: any) => row.exportId)).toEqual([exportId]);
  expect((await adminCall("GET", "/api/admin/v1/agent-exports?state=bogus"))!.status).toBe(400);
  expect((await json(await adminCall("GET", "/api/admin/v1/agent-exports/models"))).models).toEqual(["platform:default", "fixture:model"]);
  const refused = await adminCall("POST", `/api/admin/v1/agent-exports/${exportId}/import`, {});
  expect(refused!.status).toBe(400);
  expect((await json(refused)).code).toBe("model_required");
  const imported = await json(await adminCall("POST", `/api/admin/v1/agent-exports/${exportId}/import`, { modelId: "fixture:model" }));
  expect(imported.agent.modelId).toBe("fixture:model");
  expect((await json(await adminCall("GET", `/api/admin/v1/agent-exports/${exportId}`))).export.state).toBe("imported");
  expect((await adminCall("POST", `/api/admin/v1/agent-exports/${exportId}/reject`, {}))!.status).toBe(409);
  expect((await adminCall("GET", "/api/admin/v1/agent-exports/00000000-0000-4000-8000-000000000000"))!.status).toBe(404);
});

test("chat namespaces stay under the Runtime cap with the export tools in them", () => {
  const names = Object.fromEntries(chatControlNamespaces().map(group => [group.namespace, group.tools.map(tool => tool.name)]));
  expect(names.voxloom_admin).toEqual(expect.arrayContaining(["export_agent_to_operator", "list_agent_exports", "withdraw_agent_export"]));
  expect(names.voxloom_operator).toEqual(expect.arrayContaining(["list_submitted_agent_exports", "import_agent_export", "reject_agent_export"]));
  for (const group of Object.values(names)) expect(group.length).toBeLessThanOrEqual(CHAT_NAMESPACE_MAX_OPERATIONS);
});

test("dispatcher: the imported platform Agent binds to a conversation and answers with its skills and s: knowledge", async () => {
  const dispatch = makeDispatchFixture();
  const f = await fixture({ registry: dispatch.registry, workspaces: dispatch.workspaceManager });
  f.setModel({ kind: "catalog", modelId: "fixture:model" });
  const view = await f.service.create(f.owner, { agentId: f.source.agentId, knowledgeKbIds: ["kb1"] });
  const result = f.service.import(view.exportId);

  dispatch.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g-import", conversationKind: "group", displayName: "g-import", seenAt: 1 });
  dispatch.registry.bindGroup("c1", "g-import", result.agent.agentId, null, {});
  dispatch.acceptMention("g-import", "event-import", "你好");
  await new Dispatcher(dispatch.dependencies).tick();

  expect(dispatch.runtime.calls).toHaveLength(1);
  const call = dispatch.runtime.calls[0]!;
  expect(call.agentId).toBe(result.agent.agentId);
  expect(call.instructions[0]).toBe("你是一个乐于助人的助手。");
  expect(JSON.stringify(call)).toContain(view.knowledge[0]!.ref);
  expect(dispatch.channel.sent.length + dispatch.channel.starts.length).toBeGreaterThan(0);
});
