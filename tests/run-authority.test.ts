import { expect, test } from "bun:test";
import { authorityForAccount, describeAuthority, principalAccountId, requesterAccountId, type RunAuthority } from "../src/accounts/run-authority.ts";

const sender = { clientId: "c", corpId: "k", subjectKind: "staff" as never, subjectId: "s-1", displayName: "Sam" };

test("an account's own authority has the same principal and requester", () => {
  const a = authorityForAccount("u1");
  expect(principalAccountId(a)).toBe("u1");
  expect(requesterAccountId(a)).toBe("u1");
  expect(a.delegation).toBeNull();
  expect(describeAuthority(a)).toBe("principal=account:u1 requester=account:u1 delegation=none");
});

test("a host principal has no account id", () => {
  const a: RunAuthority = { principal: { kind: "host", hostAccountId: "h" }, requester: { kind: "account", accountId: "u1" }, delegation: null };
  expect(() => principalAccountId(a)).toThrow("run_authority_principal_not_account");
  expect(describeAuthority(a)).toContain("principal=host:h");
});

test("requesterAccountId is null for requesters without an account", () => {
  const base = authorityForAccount("x");
  expect(requesterAccountId({ ...base, requester: { kind: "channel_member", sender, accountId: null } })).toBeNull();
  expect(requesterAccountId({ ...base, requester: { kind: "channel_member", sender, accountId: "u2" } })).toBe("u2");
  expect(requesterAccountId({ ...base, requester: { kind: "a2a_key", tokenId: "t" } })).toBeNull();
  expect(requesterAccountId({ ...base, requester: { kind: "schedule", scheduleId: "s" } })).toBeNull();
  expect(requesterAccountId({ ...base, requester: { kind: "parent_task", requestId: "r" } })).toBeNull();
});

test("describeAuthority names each requester kind and omits display names", () => {
  const base = authorityForAccount("x");
  expect(describeAuthority({ ...base, requester: { kind: "channel_member", sender, accountId: null } })).toBe("principal=account:x requester=channel_member:staff:s-1:unbound delegation=none");
  expect(describeAuthority({ ...base, requester: { kind: "a2a_key", tokenId: "t" } })).toContain("requester=a2a_key:t");
  expect(describeAuthority({ ...base, requester: { kind: "schedule", scheduleId: "s" } })).toContain("requester=schedule:s");
  expect(describeAuthority({ ...base, requester: { kind: "parent_task", requestId: "r" } })).toContain("requester=parent_task:r");
  expect(describeAuthority({ ...base, requester: { kind: "channel_member", sender, accountId: null } })).not.toContain("Sam");
});
