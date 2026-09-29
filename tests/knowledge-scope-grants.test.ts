import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isScopeServerId, ScopeGrantStore, type ScopeGrant } from "../src/knowledge/scope-grants.ts";

const roots: string[] = [];
const stores: ScopeGrantStore[] = [];
function root() {
  const value = mkdtempSync(join(tmpdir(), "vox-scope-grants-"));
  roots.push(value);
  return value;
}
function open(path: string) {
  const store = ScopeGrantStore.open(path);
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const grant: ScopeGrant = { scopeId: "run-1", agentId: "agent-a", revision: 1, installationId: "install-1", kbIds: ["kb_a", "kb_b"] };

test("the private id shape both foreign-mislabel backstops match is the shape the mint produces", () => {
  const store = open(root());
  // run-knowledge-scope and runtime-host both key their "a private-shaped id
  // labelled public is a contract fault" backstop on isScopeServerId. If the
  // mint ever changes, that predicate must change with it or the backstop
  // silently stops recognising our own servers.
  for (let index = 0; index < 100; index++) {
    expect(isScopeServerId(store.issueScope({ ...grant, scopeId: `run-${index}` }).serverId)).toBe(true);
  }
  expect(isScopeServerId("knowloom-scope-" + "ab".repeat(18))).toBe(true);
  expect(isScopeServerId("knowloom-scope-" + "ab".repeat(17))).toBe(false);
  expect(isScopeServerId("knowloom-scope-" + "AB".repeat(18))).toBe(false);
  expect(isScopeServerId("other-private")).toBe(false);
  expect(isScopeServerId(null)).toBe(false);
});

test("stable scope tokens and private server identities survive real SQLite reopen", () => {
  const path = root();
  const store = open(path);
  const issued = store.issueScope(grant);
  expect(issued.scopeId).toBe(grant.scopeId);
  expect(issued.token.length).toBeGreaterThanOrEqual(43);
  expect(issued.serverId).not.toContain(grant.agentId);
  expect(store.issueScope({ ...grant, kbIds: ["kb_b", "kb_a", "kb_a"] })).toEqual(issued);
  store.setPort(43129);
  store.close();
  const reopened = open(path);
  expect(reopened.issueScope(grant)).toEqual(issued);
  expect(reopened.findByToken(issued.token)).toEqual(grant);
  expect(reopened.getPort()).toBe(43129);
  expect(() => reopened.setPort(43130)).toThrow("port conflict");
  const db = new Database(join(path, "knowledge-scope-grants.sqlite3"), { readonly: true });
  expect(db.query("SELECT count(*) AS n FROM scope_grants").get()).toEqual({ n: 1 });
  db.close();
});

test("same correlation with changed immutable authority conflicts, not token reuse", () => {
  const store = open(root());
  const original = store.issueScope(grant);
  for (const patch of [{ agentId: "other" }, { revision: 2 }, { installationId: "other" }, { kbIds: ["kb_a"] }]) {
    expect(() => store.issueScope({ ...grant, ...patch })).toThrow("scope grant conflict");
  }
  expect(store.issueScope({ ...grant, scopeId: "run-2" }).token).not.toBe(original.token);
  expect(store.issueScope({ ...grant, scopeId: "run-2" }).serverId).not.toBe(original.serverId);
});

test("deny empty or malformed captured IDs and persist only explicitly allowed metadata", () => {
  const path = root();
  const store = open(path);
  for (const kbIds of [[], [""], ["../workspace"], [" kb_a"], ["My KB"]]) {
    expect(() => store.issueScope({ ...grant, kbIds })).toThrow();
  }
  store.issueScope({ ...grant, providerToken: "provider-NEVER-PERSIST", token: "upstream-NEVER-PERSIST" } as ScopeGrant);
  for (const file of readdirSync(path)) {
    expect(readFileSync(join(path, file)).includes(Buffer.from("NEVER-PERSIST"))).toBe(false);
  }
});

test("sparse captured KB arrays are rejected before durable issuance", () => {
  const path = root();
  const store = open(path);
  const sparse: string[] = ["kb_a"];
  sparse.length = 2;
  for (const kbIds of [new Array<string>(1), sparse]) {
    expect(() => store.issueScope({ ...grant, kbIds })).toThrow("invalid scope grant");
  }
  const db = new Database(join(path, "knowledge-scope-grants.sqlite3"), { readonly: true });
  expect(db.query("SELECT count(*) AS n FROM scope_grants").get()).toEqual({ n: 0 });
  db.close();
});

test("new secret files are private without changing existing account root permissions", () => {
  const path = root();
  chmodSync(path, 0o755);
  const store = open(path);
  store.issueScope(grant);
  expect(statSync(path).mode & 0o777).toBe(0o755);
  for (const file of readdirSync(path)) expect(statSync(join(path, file)).mode & 0o777).toBe(0o600);
  const nested = join(path, "new-account");
  open(nested).issueScope(grant);
  expect(statSync(nested).mode & 0o777).toBe(0o700);
});

test("grant input and lookup cannot mutate durable authority; close rejects use", () => {
  const store = open(root());
  const input = { ...grant, kbIds: ["kb_a"] };
  const issued = store.issueScope(input);
  input.kbIds.push("kb_secret");
  const found = store.findByToken(issued.token)!;
  expect(found.kbIds).toEqual(["kb_a"]);
  expect(Object.isFrozen(found)).toBe(true);
  expect(Object.isFrozen(found.kbIds)).toBe(true);
  expect(store.findByToken("wrong")).toBeNull();
  store.close();
  expect(() => store.issueScope(grant)).toThrow();
  expect(() => store.findByToken(issued.token)).toThrow();
});
