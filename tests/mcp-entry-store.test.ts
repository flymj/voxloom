import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpEntryStore } from "../src/accounts/personal-tools/mcp-entry-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const owner = "11111111-1111-4111-8111-111111111111", agentId = "22222222-2222-4222-8222-222222222222";
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-entries-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = McpEntryStore.open(root); cleanups.push(() => store.close());
  return { root, store };
}
const input = { agentId, agentRevision: 3, audience: "registered" as const, anonymousExecution: false,
  capabilities: { plugins: [{ pluginId: "gerrit", level: "read" as const }], mcp: [{ serverId: "gitlab", tools: [{ name: "read_file", level: "read" as const }] }] } };

test("publish is revisioned, canonical and persists only the declared capabilities", () => {
  const { store } = fixture();
  const first = store.publish(owner, input);
  expect(first).toMatchObject({ ownerAccountId: owner, agentId, agentRevision: 3, audience: "registered", revision: 1, enabled: true });
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  const replay = store.publish(owner, input);
  expect(replay.entryId).toBe(first.entryId);
  expect(replay.revision).toBe(1);
  expect(replay.fingerprint).toBe(first.fingerprint);
  const widened = store.publish(owner, { ...input, capabilities: { ...input.capabilities, plugins: [{ pluginId: "gerrit", level: "write" }] } });
  expect(widened.revision).toBe(2);
  expect(widened.fingerprint).not.toBe(first.fingerprint);
  expect(store.get(owner, agentId)).toEqual(widened);
});

test("knowledge declarations are canonical, persisted and bound into the fingerprint", () => {
  const { store } = fixture();
  const first = store.publish(owner, { ...input, knowledge: ["self:zeta", "self:alpha"] });
  expect(first.knowledge).toEqual(["self:alpha", "self:zeta"]);
  // Declaration order is not a change; the same set keeps the revision and entry.
  const replay = store.publish(owner, { ...input, knowledge: ["self:alpha", "self:zeta"] });
  expect(replay).toMatchObject({ entryId: first.entryId, revision: 1, fingerprint: first.fingerprint });
  const narrowed = store.publish(owner, { ...input, knowledge: ["self:alpha"] });
  expect(narrowed).toMatchObject({ entryId: first.entryId, revision: 2, knowledge: ["self:alpha"] });
  expect(narrowed.fingerprint).not.toBe(first.fingerprint);
  expect(() => store.publish(owner, { ...input, knowledge: ["self:alpha", "self:alpha"] })).toThrow("duplicate knowledge reference");
  expect(store.get(owner, agentId)).toEqual(narrowed);
});

test("one entry per owner Agent, disable is CAS and other owners cannot read it", () => {
  const { store } = fixture();
  const entry = store.publish(owner, input);
  expect(store.get("33333333-3333-4333-8333-333333333333", agentId)).toBeNull();
  expect(() => store.disable(owner, agentId, 99)).toThrow("revision_conflict");
  expect(store.disable(owner, agentId, entry.revision)).toMatchObject({ enabled: false, revision: 2 });
  expect(store.get(owner, agentId)?.enabled).toBe(false);
});

test("malformed or duplicate capabilities never create a durable entry", () => {
  const { store } = fixture();
  for (const value of [
    { ...input, capabilities: { plugins: [{ pluginId: "gerrit", level: "admin" }], mcp: [] } },
    { ...input, capabilities: { plugins: [{ pluginId: "gerrit", level: "read" }, { pluginId: "gerrit", level: "write" }], mcp: [] } },
    { ...input, capabilities: { plugins: [], mcp: [{ serverId: "x", tools: [{ name: "a", level: "read" }, { name: "a", level: "write" }] }] } },
  ]) expect(() => store.publish(owner, value as never)).toThrow();
  expect(store.list()).toEqual([]);
});
