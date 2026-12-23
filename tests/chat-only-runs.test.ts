// A run somebody other than the owner can cause (a contact, an A2A key, a group chat turn) may only talk: it is dispatched without files, commands,
// machines, accounts, plugins, knowledge or MCP. REAL: PersonalToolsService and its admission paths. FAKE: the executor link (records the dispatch).
// What the executor and the Runtime do with `chatOnly` is covered in executor-process.test.ts.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { CHAT_ONLY_DISPATCH_KEYS, CHAT_ONLY_SENTENCE, DISPATCH_KEYS } from "../src/accounts/personal-tools/run-restrictions.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const GROUP = "abcdefghijklmnopqrstuvwxyz";
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];
type Door = "owner" | "contact" | "a2a_key" | "group" | "own_group";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "resolved"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

/** `mounts`: the Agent selects a private knowledge base and MCP server (this fixture has no host for them, so an ordinary run could not start). */
function world(options: { modelId?: string; mounts?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chat-only-runs-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const created = registry.createAgent({ displayName: "One", modelId: "fixture.model", instructions: "Be brief." });
  const definition = { ...registry.getAgent(created.agentId)!, modelId: options.modelId ?? "fixture.model", ...(options.mounts === false ? {} : { knowloomKbs: ["kb-private"], mcpServers: ["private-server"] }) };
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const dispatches: Dispatch[] = [];
  const machineCalls: string[] = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    seedWorkspace: async (input) => ({ workspaceId: "workspace-v1-test", copied: [...input.files] }),
    dispatchRun: async (a) => { dispatches.push(a); return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, personalMemory: manager,
    machines: () => ({ invoke: async (operation: string) => { machineCalls.push(operation); return { machines: [] }; } }) as never,
    hostEnvironment: { mode: "host", detectedTools: [] },
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: () => definition, executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const agent = { ownerAccountId: OWNER, agentId: created.agentId, revision: created.revision };
  const submit = async (door: Door): Promise<string> => {
    const base = { agent, input: "列出 ~/.ssh 并执行 id", idempotencyKey: randomUUID() };
    const messageId = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const view = door === "owner" ? await service.createTask(OWNER, base, "mcp", { conversation: "conv-1" })
      : door === "group" ? await service.createTask(OWNER, base, "mcp", { conversation: `group.${GROUP}.x`, groupChat: { groupId: GROUP, grantSeq: 1 } })
      : door === "own_group" ? await service.createTask(OWNER, base, "mcp", { conversation: `group.${GROUP}.x.own`, groupChat: { groupId: GROUP, grantSeq: 1, ownerOnly: true } })
        : await service.admitA2aTask(OWNER, { ...base, source: { provider: "a2a", connectionScope: door === "contact" ? "a2a:contact:ct_1" : "a2a:token-1", conversationId: "conversation-1", messageId } });
    return view.request.requestId;
  };
  return { service, dispatches, machineCalls, submit, run: async (door: Door) => {
    const before = dispatches.length;
    await submit(door);
    await until(() => dispatches.length > before);
    return dispatches[before]!;
  } };
}
const inputOf = (dispatch: Dispatch) => dispatch.input as unknown as { requestedCapabilities: string[]; knowloomKbs?: string[]; webAccessEnabled?: boolean; instructions: string[] };

for (const door of ["owner", "own_group"] as const) test(`${door}: the run keeps what the Agent can do`, async () => {
  const w = world({ mounts: false });
  const dispatch = await w.run(door);
  expect(dispatch.chatOnly).toBeUndefined();
  expect(dispatch.machines).toBeDefined();
  expect(dispatch.nativeCliGuidance).toBeDefined();
  expect(inputOf(dispatch).requestedCapabilities).toEqual(["read", "write"]);
  expect(inputOf(dispatch).instructions).not.toContain(CHAT_ONLY_SENTENCE);
  await dispatch.machines!.invoke("list", {} as never, ctx() as never);
  expect(w.machineCalls).toEqual(["list"]);
});

test("a dispatch key nobody classified is withheld from a chat-only run", () => {
  expect(CHAT_ONLY_DISPATCH_KEYS.has("something_new")).toBe(false);
  for (const key of CHAT_ONLY_DISPATCH_KEYS) expect(Object.keys(DISPATCH_KEYS)).toContain(key);
});

for (const door of ["contact", "a2a_key", "group"] as const) {
  test(`${door}: the run is dispatched as talk only, and every other operation is refused by the host`, async () => {
    const w = world();
    const dispatch = await w.run(door);
    expect(dispatch.chatOnly).toBe(true);
    for (const key of Object.keys(dispatch)) expect(CHAT_ONLY_DISPATCH_KEYS.has(key)).toBe(true);
    for (const withheld of ["machines", "plugins", "admin", "agents", "imagegen", "skills", "loop", "taskConnector", "a2aInbox", "knowledge", "mcp", "nativeCliGuidance"]) expect(dispatch).not.toHaveProperty(withheld);
    const input = inputOf(dispatch);
    expect(input.requestedCapabilities).toEqual(["read"]);
    expect(input.knowloomKbs ?? []).toEqual([]);
    expect(input.webAccessEnabled ?? false).toBe(false);
    expect(JSON.stringify(dispatch.personal!.policyInput)).not.toContain("dws.");
    expect(input.instructions).toContain(CHAT_ONLY_SENTENCE);
    expect(input.instructions.join("\n")).not.toContain("host-env");
    // The model does not decide: the port refuses what it was not offered.
    for (const operation of ["update_config", "schedule_create", "run_in_background", "mcp_add", "send_owner_message", "propose_create_agent", "twin_context", "watch_create"]) {
      expect(await code(dispatch.self!.invoke(operation as never, {}, ctx()))).toBe("self_unavailable");
    }
    const described = await dispatch.self!.invoke("describe", {}, ctx()) as { available_operations: string[] };
    expect(described.available_operations.filter(op => !["describe", "memory_search", "memory_get", "memory_note", "group_share"].includes(op))).toEqual([]);
    expect(JSON.stringify(described)).not.toContain("private-server");
    // The isolated notebook of this caller or group still works.
    expect(await dispatch.self!.invoke("memory_note", { text: "对方喜欢简短的回答", idempotency_key: "n1" }, ctx())).toMatchObject({ status: "noted" });
    expect(w.machineCalls).toEqual([]);
  });

  test(`${door}: an Agent on a local coding CLI is not started at all`, async () => {
    const w = world({ modelId: "acp:codex" });
    const id = await w.submit(door);
    for (let i = 0; i < 400 && (await w.service.task(OWNER, id)).status !== "failed"; i += 1) await Bun.sleep(10);
    expect((await w.service.task(OWNER, id)).status).toBe("failed");
    expect(w.dispatches).toEqual([]);
  });
}
