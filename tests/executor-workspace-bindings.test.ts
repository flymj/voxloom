import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorWorkspaceBindings, type ExecutorWorkspaceScope } from "../src/executor/workspace-bindings.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "workspace-bindings-"))); roots.push(path); return path; };
const scope = (over: Partial<ExecutorWorkspaceScope> = {}): ExecutorWorkspaceScope => ({ version: 1, accountId: "account-a", agentOwnerId: "owner-a", agentId: "agent-a", contextKey: "a".repeat(64), ...over });
test("stable account, Agent and group identities persist independently of sessions", () => {
  const dir = root(); let store = new ExecutorWorkspaceBindings(dir);
  const first = store.resolve(scope());
  writeFileSync(join(first.path, "baseline.json"), "baseline");
  store.close(); store = new ExecutorWorkspaceBindings(dir);
  expect(store.resolve(scope()).path).toBe(first.path);
  expect(readFileSync(join(first.path, "baseline.json"), "utf8")).toBe("baseline");
  const paths = [first.path, store.resolve(scope({ accountId: "account-b" })).path, store.resolve(scope({ agentId: "agent-b" })).path, store.resolve(scope({ agentOwnerId: "owner-b" })).path, store.resolve(scope({ contextKey: "b".repeat(64) })).path];
  expect(new Set(paths).size).toBe(5); store.close();
});
test("adopts legacy session directory in place and rejects conflicting owner", () => {
  const dir = root(); const legacy = join(dir, "workspaces", "personal", `s-${"b".repeat(64)}`);
  mkdirSync(legacy, { recursive: true }); writeFileSync(join(legacy, "dirty.txt"), "keep");
  const store = new ExecutorWorkspaceBindings(dir);
  expect(store.resolve(scope(), "b".repeat(64)).path).toBe(legacy);
  expect(readFileSync(join(legacy, "dirty.txt"), "utf8")).toBe("keep");
  expect(() => store.resolve(scope({ accountId: "other" }), "b".repeat(64))).toThrow("workspace_binding_conflict");
  expect(() => store.adopt(scope(), join(dir, "workspaces", "personal", "different"))).toThrow(); store.close();
});
test("trusted legacy read-only adoption binds the existing effective child root in place", () => {
  const dir = root(), key = "c".repeat(64), legacy = join(dir, "workspaces", "personal", `s-${key}`), child = join(legacy, "runtime-root");
  mkdirSync(child, { recursive: true }); writeFileSync(join(child, "baseline.txt"), "preserved");
  let store = new ExecutorWorkspaceBindings(dir);
  expect(store.resolve(scope(), key, { legacyReadOnly: true }).path).toBe(child);
  store.close(); store = new ExecutorWorkspaceBindings(dir);
  expect(store.resolve(scope(), key, { legacyReadOnly: true }).path).toBe(child);
  expect(readFileSync(join(child, "baseline.txt"), "utf8")).toBe("preserved"); store.close();
});
test("trusted legacy read-only adoption rejects missing child, symlinks and contradictory ownership", () => {
  const dir = root(), key = "d".repeat(64), legacy = join(dir, "workspaces", "personal", `s-${key}`), child = join(legacy, "runtime-root");
  mkdirSync(legacy, { recursive: true }); const store = new ExecutorWorkspaceBindings(dir);
  expect(() => store.resolve(scope(), key, { legacyReadOnly: true })).toThrow("workspace_binding_missing");
  expect(existsSync(child)).toBe(false);
  symlinkSync(root(), child);
  expect(() => store.resolve(scope(), key, { legacyReadOnly: true })).toThrow("workspace_binding_invalid");
  rmSync(child); mkdirSync(child);
  store.adopt(scope(), legacy);
  expect(() => store.resolve(scope(), key, { legacyReadOnly: true })).toThrow("workspace_binding_conflict");
  expect(store.resolve(scope()).path).toBe(legacy);
  expect(() => store.resolve(scope({ accountId: "other" }), key, { legacyReadOnly: true })).toThrow("workspace_binding_conflict");
  expect(() => store.resolve(scope(), undefined, { legacyReadOnly: true })).toThrow("workspace_binding_invalid");
  store.close();
});
test("operator adoption is restricted to executor workspaces and rejects symlink ancestors", () => {
  const dir = root(); const store = new ExecutorWorkspaceBindings(dir); const outside = root();
  expect(() => store.adopt(scope(), outside)).toThrow("workspace_binding_invalid");
  mkdirSync(join(dir, "workspaces", "personal"), { recursive: true }); symlinkSync(outside, join(dir, "workspaces", "personal", "linked"));
  expect(() => store.adopt(scope(), join(dir, "workspaces", "personal", "linked"))).toThrow("workspace_binding_invalid");
  store.close();
});
test("missing adopted baseline fails closed rather than allocating empty workspace", () => {
  const dir = root(); const store = new ExecutorWorkspaceBindings(dir); const legacy = join(dir, "workspaces", "personal", "run-old");
  mkdirSync(legacy, { recursive: true }); store.adopt(scope(), legacy); rmSync(legacy, { recursive: true });
  expect(() => store.resolve(scope())).toThrow("workspace_binding_missing"); store.close();
});

test("blocked migration persists without creating directories, explicit adoption clears it", () => {
  const dir = root(); let store = new ExecutorWorkspaceBindings(dir); store.block(scope()); store.close();
  store = new ExecutorWorkspaceBindings(dir);
  expect(() => store.resolve(scope())).toThrow("workspace_migration_required");
  expect(existsSync(join(dir, "workspaces", "accounts"))).toBe(false);
  const legacy = join(dir, "workspaces", "personal", "baseline-run"); mkdirSync(legacy, { recursive: true });
  store.adopt(scope(), legacy); expect(store.resolve(scope()).path).toBe(legacy);
  mkdirSync(join(legacy, "nested"));
  expect(() => store.adopt(scope({ accountId: "other" }), join(legacy, "nested"))).toThrow("workspace_binding_conflict");
  store.close();
});

test("lookup reports only existing bindings and never allocates a directory", () => {
  const dir = root(); const store = new ExecutorWorkspaceBindings(dir);
  expect(store.lookup(scope())).toBeNull();
  expect(existsSync(join(dir, "workspaces", "accounts"))).toBe(false);
  const bound = store.resolve(scope());
  expect(store.lookup(scope())).toBe(bound.path);
  expect(store.lookup(scope({ contextKey: "e".repeat(64) }))).toBeNull(); store.close();
});
