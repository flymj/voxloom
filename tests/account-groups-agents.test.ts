import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountError } from "../src/accounts/store.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });
function open() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-group-agents-"));
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  return registry;
}
async function user(registry: Registry, username: string) {
  const accounts = registry.accounts();
  return (await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 9 }).code, username, password: "Password-123456" })).user.userId;
}
const ref = (ownerAccountId: string, agentId: string) => ({ ownerAccountId, agentId });
const code = (fn: () => unknown) => { try { fn(); return null; } catch (error) { return error instanceof AccountError ? error.code : "other"; } };

test("setGroupAgents replaces the grants, dedupes and lists them in a stable order", async () => {
  const registry = open(), accounts = registry.accounts();
  const owner = await user(registry, "owner");
  const group = accounts.createGroup({ name: "Team" });
  accounts.setGroupAgents(group.groupId, [ref(owner, "b"), ref(owner, "a"), ref(owner, "a")]);
  expect(accounts.listGroupAgents(group.groupId)).toEqual([ref(owner, "a"), ref(owner, "b")]);
  accounts.setGroupAgents(group.groupId, [ref(owner, "c")]);
  expect(accounts.listGroupAgents(group.groupId)).toEqual([ref(owner, "c")]);
  accounts.setGroupAgents(group.groupId, []);
  expect(accounts.listGroupAgents(group.groupId)).toEqual([]);
});
test("limits and unknown groups are refused without changing anything", async () => {
  const registry = open(), accounts = registry.accounts();
  const owner = await user(registry, "owner");
  const group = accounts.createGroup({ name: "Team" });
  accounts.setGroupAgents(group.groupId, [ref(owner, "keep")]);
  expect(code(() => accounts.setGroupAgents("nope", [ref(owner, "a")]))).toBe("GROUP_NOT_FOUND");
  expect(code(() => accounts.setGroupAgents(group.groupId, Array.from({ length: 65 }, (_, i) => ref(owner, `a${i}`))))).toBe("INVALID_INPUT");
  expect(code(() => accounts.setGroupAgents(group.groupId, [ref("", "a")]))).toBe("INVALID_INPUT");
  expect(code(() => accounts.setGroupAgents(group.groupId, "x" as never))).toBe("INVALID_INPUT");
  expect(accounts.listGroupAgents(group.groupId)).toEqual([ref(owner, "keep")]);
  accounts.setGroupAgents(group.groupId, Array.from({ length: 64 }, (_, i) => ref(owner, `a${i}`)));
  expect(accounts.listGroupAgents(group.groupId)).toHaveLength(64);
});
test("agentsGrantedTo is the distinct union over the user's memberships and follows membership", async () => {
  const registry = open(), accounts = registry.accounts();
  const owner = await user(registry, "owner"), member = await user(registry, "member"), outsider = await user(registry, "outsider");
  const one = accounts.createGroup({ name: "One" }), two = accounts.createGroup({ name: "Two" }), three = accounts.createGroup({ name: "Three" });
  accounts.setGroupAgents(one.groupId, [ref(owner, "a"), ref(owner, "b")]);
  accounts.setGroupAgents(two.groupId, [ref(owner, "b"), ref(owner, "c")]);
  accounts.setGroupAgents(three.groupId, [ref(owner, "z")]);
  accounts.setGroupMembers(one.groupId, [member]); accounts.setGroupMembers(two.groupId, [member]);
  expect(accounts.agentsGrantedTo(member)).toEqual([ref(owner, "a"), ref(owner, "b"), ref(owner, "c")]);
  expect(accounts.agentsGrantedTo(outsider)).toEqual([]);
  accounts.setGroupMembers(two.groupId, []);
  expect(accounts.agentsGrantedTo(member)).toEqual([ref(owner, "a"), ref(owner, "b")]);
});
test("groupsGrantedAgent and removeAgentGrants", async () => {
  const registry = open(), accounts = registry.accounts();
  const owner = await user(registry, "owner");
  const one = accounts.createGroup({ name: "One" }), two = accounts.createGroup({ name: "Two" });
  accounts.setGroupAgents(one.groupId, [ref(owner, "a")]); accounts.setGroupAgents(two.groupId, [ref(owner, "a"), ref(owner, "b")]);
  expect(accounts.groupsGrantedAgent(ref(owner, "a"))).toEqual([{ groupId: one.groupId, name: "One" }, { groupId: two.groupId, name: "Two" }]);
  expect(accounts.groupsGrantedAgent(ref(owner, "none"))).toEqual([]);
  expect(accounts.removeAgentGrants(ref(owner, "a"))).toBe(2);
  expect(accounts.listGroupAgents(one.groupId)).toEqual([]);
  expect(accounts.listGroupAgents(two.groupId)).toEqual([ref(owner, "b")]);
});
test("deleting a group removes its grants", async () => {
  const registry = open(), accounts = registry.accounts();
  const owner = await user(registry, "owner");
  const group = accounts.createGroup({ name: "Team" });
  accounts.setGroupAgents(group.groupId, [ref(owner, "a")]);
  accounts.deleteGroup(group.groupId);
  expect(accounts.groupsGrantedAgent(ref(owner, "a"))).toEqual([]);
});
