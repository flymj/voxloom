import { expect, test } from "bun:test";
import { adminRefusal } from "../src/accounts/personal-tools/admin-protocol.ts";

const authority = { principal: { kind: "account", accountId: "acc-1" }, requester: { kind: "account", accountId: "acc-1" } } as never;
const base = { authority, delegated: false, sharedPlugins: false, rehearsal: false, wired: true };

test("owner-interactive Agent API run gets the admin surface without the management marker", () => {
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: true })).toBeNull();
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: true, ownerInteractive: false })).toBeNull();
});

test("remote MCP, delegated and scheduled runs stay refused", () => {
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: false })).toBe("delegated_run");
  expect(adminRefusal({ ...base, provider: "agent", agentApiManagement: true, ownerInteractive: true })).toBe("delegated_run");
  expect(adminRefusal({ ...base, provider: "a2a", agentApiManagement: true, ownerInteractive: true })).toBe("delegated_run");
  expect(adminRefusal({ ...base, provider: "routine", agentApiManagement: true, ownerInteractive: true })).toBe("scheduled_run");
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: true, delegated: true })).toBe("delegated_run");
});

test("account ownership, group and rehearsal refusals are unchanged", () => {
  const other = { principal: { kind: "account", accountId: "acc-2" }, requester: { kind: "account", accountId: "acc-1" } } as never;
  expect(adminRefusal({ ...base, authority: other, provider: "mcp", agentApiManagement: false, ownerInteractive: true })).toBe("not_account_owner");
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: true, sharedPlugins: true })).toBe("shared_group_run");
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: true, rehearsal: true })).toBe("rehearsal");
  expect(adminRefusal({ ...base, provider: "mcp", agentApiManagement: false, ownerInteractive: true, wired: false })).toBe("unavailable");
});