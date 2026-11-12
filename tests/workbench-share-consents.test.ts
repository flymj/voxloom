// The requester's consent for a shared Agent to consult their own Agents: what it stores and every condition under which it reads as none.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { WorkbenchShareConsents, CONSENT_LIMIT } from "../src/channels/workbench/share-consents.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-consent-"));
  const registry = Registry.open(join(root, "registry.db"));
  cleanup.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const owner = await register("owner"), member = await register("member"), outsider = await register("outsider");
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [owner, member]);
  const shared = { ownerAccountId: owner, agentId: "shared-agent" };
  accounts.setWorkbenchAgentShare(owner, shared.agentId, [group.groupId], []);
  // The member's own Agents; the owner has one too, and the member has a remote one.
  const rows = new Map<string, { ownerAccountId: string; agentId: string; name: string; enabled: boolean; kind: string }>();
  const add = (ownerAccountId: string, agentId: string, over: Partial<{ enabled: boolean; kind: string }> = {}) => rows.set(`${ownerAccountId}/${agentId}`, { ownerAccountId, agentId, name: agentId, enabled: true, kind: "local", ...over });
  add(member, "m1"); add(member, "m2"); add(member, "remote", { kind: "a2a" }); add(owner, "o1");
  const catalog = { get: (ref: { ownerAccountId: string; agentId: string }) => (rows.get(`${ref.ownerAccountId}/${ref.agentId}`) ?? null) as never,
    rowsOf: (id: string) => [...rows.values()].filter(row => row.ownerAccountId === id) as never[] };
  const consents = new WorkbenchShareConsents({ registry, accounts, catalog });
  return { registry, accounts, owner, member, outsider, group, shared, rows, add, consents };
}
const tick = () => Bun.sleep(5);

test("a consent stores the requester's choice, bumps its revision on every write and reads back exactly that", async () => {
  const f = await fixture();
  expect(f.consents.read(f.member, f.shared)).toBeNull();
  expect(f.consents.write(f.member, f.shared, ["m1", "m1"])).toMatchObject({ agentIds: ["m1"], revision: 1 });
  expect(f.consents.read(f.member, f.shared)).toMatchObject({ agentIds: ["m1"], revision: 1 });
  expect(f.consents.allows(f.member, f.shared, "m1")).toBe(true);
  expect(f.consents.allows(f.member, f.shared, "m2")).toBe(false);
  expect(f.consents.write(f.member, f.shared, ["m1", "m2"])?.revision).toBe(2);
  expect(f.consents.write(f.member, f.shared, [])?.revision).toBe(3);
  expect(f.consents.read(f.member, f.shared)).toMatchObject({ agentIds: [], revision: 3 });
  // Nobody else has it: not the owner, not an outsider.
  expect(f.consents.read(f.owner, f.shared)).toBeNull();
  expect(f.consents.read(f.outsider, f.shared)).toBeNull();
});

test("only the requester's own enabled local Agents can be chosen, at most sixteen, and a refused write stores nothing", async () => {
  const f = await fixture();
  f.consents.write(f.member, f.shared, ["m1"]);
  for (const bad of [["o1"], ["nope"], ["remote"], ["m1", "o1"]]) expect(f.consents.write(f.member, f.shared, bad)).toBeNull();
  f.rows.get(`${f.member}/m2`)!.enabled = false;
  expect(f.consents.write(f.member, f.shared, ["m2"])).toBeNull();
  for (let i = 0; i <= CONSENT_LIMIT; i += 1) f.add(f.member, `bulk${i}`);
  expect(f.consents.write(f.member, f.shared, Array.from({ length: CONSENT_LIMIT + 1 }, (_, i) => `bulk${i}`))).toBeNull();
  expect(f.consents.write(f.member, f.shared, Array.from({ length: CONSENT_LIMIT }, (_, i) => `bulk${i}`))?.agentIds).toHaveLength(CONSENT_LIMIT);
  f.consents.write(f.member, f.shared, ["m1"]);
  expect(f.consents.read(f.member, f.shared)?.agentIds).toEqual(["m1"]);
  // Nothing can be written for a requester the share does not reach.
  expect(f.consents.write(f.outsider, f.shared, [])).toBeNull();
  expect(f.consents.choices(f.member).map(row => row.agentId).sort()).toEqual(["bulk0", "bulk1", "bulk10", "bulk11", "bulk12", "bulk13", "bulk14", "bulk15", "bulk16", "bulk2", "bulk3", "bulk4", "bulk5", "bulk6", "bulk7", "bulk8", "bulk9", "m1"].filter(id => f.rows.get(`${f.member}/${id}`)?.enabled !== false));
});

test("the consent reads as none once the share is withdrawn, and does not come back when the Agent is shared again", async () => {
  const f = await fixture();
  f.consents.write(f.member, f.shared, ["m1"]);
  f.accounts.setWorkbenchAgentShare(f.owner, f.shared.agentId, [], []);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
  expect(f.consents.allows(f.member, f.shared, "m1")).toBe(false);
  f.accounts.setWorkbenchAgentShare(f.owner, f.shared.agentId, [f.group.groupId], []);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
  // A fresh choice under the new share works and keeps counting up.
  expect(f.consents.write(f.member, f.shared, ["m1"])?.revision).toBe(2);
  expect(f.consents.allows(f.member, f.shared, "m1")).toBe(true);
  // Any change the owner makes to the share is a new share: the requester agrees again.
  f.accounts.setWorkbenchAgentShare(f.owner, f.shared.agentId, [f.group.groupId], ["github"]);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
});

test("the consent reads as none when the requester left the group, and a later return does not bring it back", async () => {
  const f = await fixture();
  await tick();
  f.consents.write(f.member, f.shared, ["m1"]);
  await tick();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner]);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
  await tick();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner, f.member]);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
  await tick();
  expect(f.consents.write(f.member, f.shared, ["m1"])?.agentIds).toEqual(["m1"]);
  // The shared Agent's owner leaving the group ends the share, and the consent with it.
  f.accounts.setGroupMembers(f.group.groupId, [f.member]);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
});

test("an Agent that is no longer the requester's enabled local Agent drops out alone", async () => {
  const f = await fixture();
  f.consents.write(f.member, f.shared, ["m1", "m2"]);
  f.rows.get(`${f.member}/m1`)!.enabled = false;
  expect(f.consents.read(f.member, f.shared)?.agentIds).toEqual(["m2"]);
  f.rows.delete(`${f.member}/m2`);
  expect(f.consents.read(f.member, f.shared)?.agentIds).toEqual([]);
  f.rows.get(`${f.member}/m1`)!.enabled = true;
  expect(f.consents.read(f.member, f.shared)?.agentIds).toEqual(["m1"]);
  f.rows.get(`${f.member}/m1`)!.kind = "a2a";
  expect(f.consents.read(f.member, f.shared)?.agentIds).toEqual([]);
});

test("a requester who is disabled has no consent", async () => {
  const f = await fixture();
  f.consents.write(f.member, f.shared, ["m1"]);
  f.accounts.setUserEnabled(f.member, false);
  expect(f.consents.read(f.member, f.shared)).toBeNull();
});
