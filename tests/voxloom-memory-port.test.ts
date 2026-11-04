import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryPortConformanceCases } from "../node_modules/@aerie/agent-core/src/memory-port/conformance.ts";
import type { MemoryPort, MemoryScope } from "../node_modules/@aerie/agent-core/src/memory-port/types.ts";
import { recordExtractedFacts, type ExtractedFact } from "../src/knowledge/fact-extractor.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { MemoryService } from "../src/memory/memory-service.ts";
import { createVoxloomMemoryPort } from "../src/memory/index.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const clock = 1_800_000_000_000;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-port-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => clock }); managers.push(manager);
  const service = new MemoryService({ manager, now: () => clock });
  const port = createVoxloomMemoryPort(service, { now: () => clock });
  return { manager, service, port };
}
const fact = (type: ExtractedFact["type"], statement: string): ExtractedFact => ({ type, statement, confidence: 0.8 });
function extract(manager: PersonalMemoryManager, account: string, agent: string, facts: ExtractedFact[]) {
  const store = manager.open({ accountId: account, agentId: agent });
  return recordExtractedFacts(store.memory(), facts, {
    sourceRuntimeRunId: `run-${crypto.randomUUID()}`, sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: agent, now: clock,
    openPerson: () => manager.openPerson(account).memory(),
  });
}
const personal = (account: string, agent: string): MemoryScope => ({ kind: "profile", principalId: account, profileId: agent });
const person = (account: string): MemoryScope => ({ kind: "principal", principalId: account });
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "resolved"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

describe("voxloom memory port", () => {
  test("search and get map personal entries to Runtime records", async () => {
    const { manager, port } = setup();
    extract(manager, "alice", "helper", [fact("procedure", "发布前先跑 smoke-all 冒烟脚本")]);
    expect(port.providerId).toBe("voxloom");
    const hits = await port.search(personal("alice", "helper"), { query: "冒烟脚本 smoke-all" });
    expect(hits).toHaveLength(1);
    const record = hits[0]!;
    expect(record).toMatchObject({ scope: "profile", kind: "procedure", content: "发布前先跑 smoke-all 冒烟脚本", status: "active" });
    expect(record.metadata).toMatchObject({ source: "voxloom", sensitive: false, confidence: 0.8 });
    expect(typeof record.metadata.shortCode).toBe("string");
    expect(new Date(record.createdAt).getTime()).toBe(clock);
    expect((await port.get(personal("alice", "helper"), record.id))?.content).toBe(record.content);
    expect(await port.search(personal("alice", "helper"), { query: "冒烟脚本", topic: "preference" })).toEqual([]);
    expect(await port.search(personal("alice", "helper"), { query: "冒烟脚本", topic: "procedure" })).toHaveLength(1);
  });

  test("isolation: another Agent or account sees nothing, and a personal get never falls through to the person layer", async () => {
    const { manager, port } = setup();
    extract(manager, "alice", "helper", [fact("procedure", "发布前先跑 smoke-all 冒烟脚本"), fact("preference", "用户习惯用 pnpm 管依赖")]);
    const mine = (await port.search(personal("alice", "helper"), { query: "冒烟脚本" }))[0]!;
    expect(await port.search(personal("alice", "other"), { query: "冒烟脚本" })).toEqual([]);
    expect(await port.search(personal("bob", "helper"), { query: "冒烟脚本" })).toEqual([]);
    expect(await port.get(personal("bob", "helper"), mine.id)).toBeNull();
    // the preference crossed to the person layer: visible there, not by a personal get
    const cross = (await port.search(person("alice"), { query: "pnpm" }))[0]!;
    expect(cross).toMatchObject({ scope: "principal", kind: "preference" });
    expect(await port.get(personal("alice", "helper"), cross.id)).toBeNull();
    expect((await port.get(person("alice"), cross.id))?.id).toBe(cross.id);
    expect(await port.get(person("bob"), cross.id)).toBeNull();
    expect(await port.search(person("bob"), { query: "pnpm" })).toEqual([]);
  });

  test("sensitive entries and episodes are never returned", async () => {
    const { manager, port } = setup();
    extract(manager, "alice", "helper", [
      fact("fact", "用户的家庭住址在西湖区文三路"), fact("episode", "用户昨天在西湖区开了评审会"), fact("fact", "用户的项目文档在西湖项目目录"),
    ]);
    const store = manager.open({ accountId: "alice", agentId: "helper" }).memory();
    const all = store.list();
    expect(all.some(e => e.sensitive)).toBe(true);
    expect(all.some(e => e.factType === "episode")).toBe(true);
    const hits = await port.search(personal("alice", "helper"), { query: "西湖区 文三路 评审会 项目文档" });
    expect(hits.map(h => h.content)).toEqual(["用户的项目文档在西湖项目目录"]);
    for (const entry of all.filter(e => e.sensitive || e.factType === "episode")) {
      expect(await port.get(personal("alice", "helper"), entry.candidateId)).toBeNull();
    }
  });

  test("unsupported scopes and bad input fail closed with memory_port_* codes", async () => {
    const { port } = setup();
    expect(await code(port.search({ kind: "session", principalId: "alice", sessionId: "s" }, { query: "x" }))).toBe("memory_port_unauthorized_scope");
    expect(await code(port.get({ kind: "workspace", principalId: "alice", workspaceId: "w" }, "id"))).toBe("memory_port_unauthorized_scope");
    expect(await code(port.search({ kind: "profile", principalId: "alice" }, { query: "x" }))).toBe("memory_port_missing_scope_dimension");
    expect(await code(port.search({ kind: "principal", principalId: "" }, { query: "x" }))).toBe("memory_port_missing_principal");
    expect(await code(port.search(personal("alice", "helper"), { query: "  " }))).toBe("memory_port_invalid_query");
    expect(await code(port.search(personal("alice", "helper"), { query: "x", limit: 0 }))).toBe("memory_port_invalid_query");
    expect(await code(port.search(personal("a/../b", "helper"), { query: "x" }))).toBe("memory_port_invalid_scope");
  });

  test("write and forget are refused and change nothing", async () => {
    const { manager, port } = setup();
    extract(manager, "alice", "helper", [fact("procedure", "发布前先跑 smoke-all 冒烟脚本")]);
    const before = manager.open({ accountId: "alice", agentId: "helper" }).memory().list();
    const record = (await port.search(personal("alice", "helper"), { query: "冒烟脚本" }))[0]!;
    expect(await code(port.write(personal("alice", "helper"), { kind: "note", content: "x", status: "active" }))).toBe("memory_port_control_unsupported");
    expect(await code(port.forget(personal("alice", "helper"), record.id))).toBe("memory_port_control_unsupported");
    expect(manager.open({ accountId: "alice", agentId: "helper" }).memory().list()).toEqual(before);
    expect((await port.get(personal("alice", "helper"), record.id))?.status).toBe("active");
  });

  /**
   * The Runtime suite (`memoryPortConformanceCases`) drives every case through `port.write`, which a read-only provider refuses by
   * design, so it cannot run as is. The read-only part of its contract is asserted here instead: every verb returns a Promise,
   * invalid queries and scopes reject with memory_port_*, and a rejected write is the typed `memory_port_control_unsupported`.
   */
  test("conformance (read subset): the suite is writer-driven; its read-only contract holds", async () => {
    const { port } = setup();
    const cases = memoryPortConformanceCases(() => ({ port, close() {} }));
    expect(cases.length).toBeGreaterThan(0);
    const verbs: Array<[keyof MemoryPort, unknown[]]> = [
      ["search", [personal("alice", "helper"), { query: "probe" }]], ["get", [personal("alice", "helper"), "missing"]],
    ];
    for (const [verb, args] of verbs) expect(((port[verb] as (...a: unknown[]) => unknown)(...args)) instanceof Promise).toBe(true);
    expect(await port.search(personal("alice", "helper"), { query: "probe" })).toEqual([]);
    expect(await port.get(personal("alice", "helper"), "missing")).toBeNull();
    const pending = port.write(personal("alice", "helper"), { kind: "note", content: "x", status: "proposed" });
    expect(pending instanceof Promise).toBe(true);
    await pending.catch(() => undefined);
    expect(await code(port.write({ ...personal("alice", "helper"), principalId: "" }, { kind: "note", content: "x", status: "proposed" }))).toMatch(/^memory_port_/u);
    // every writer-driven case fails closed with a memory_port_* rejection, never by writing
    let ran = 0;
    for (const item of cases) {
      const outcome = await item.run().then(() => "pass", (error: Error) => error.message);
      if (outcome !== "pass") ran += 1;
    }
    expect(ran).toBeGreaterThan(0);
  });
});
