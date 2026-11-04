import { expect, test } from "bun:test";
import type { PersonalAuthSessionView } from "../src/accounts/personal-tools/http-contract.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";

const view: PersonalAuthSessionView = {
  sessionId: "s1", provider: "github" as never, status: "awaiting_user", expiresAt: 1234,
  step: { kind: "github_device", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" }, errorCode: null,
};

function context(over: Partial<ControlContext> = {}, calls: string[] = []): ControlContext {
  return {
    principal: { userId: "alice", displayName: "Alice", preset: "management" },
    service: {} as never, agents: {} as never,
    accounts: {
      authorize: async (userId, provider) => { calls.push(`authorize:${userId}:${provider}`); return view; },
      check: async (userId, provider) => { calls.push(`check:${userId}:${provider}`); return { provider, state: "connected", checkedAt: 99, identity: { subjectId: "u", displayName: "Octo", organizationId: null }, capabilities: [] }; },
      revoke: async (userId, provider) => { calls.push(`revoke:${userId}:${provider}`); return { provider, state: "not_connected", checkedAt: null, identity: null }; },
    },
    ...over,
  } as ControlContext;
}

test("begin returns the step verbatim, check returns the state, revoke disconnects", async () => {
  const calls: string[] = [];
  const begin = await executeControlTool("connect_account", { provider: "github", action: "begin" }, context({}, calls));
  expect(begin.isError).toBe(false);
  expect(begin.payload).toMatchObject({ sessionId: "s1", status: "awaiting_user", expiresAt: 1234, step: view.step });
  expect(await executeControlTool("connect_account", { provider: "github", action: "check" }, context({}, calls)))
    .toEqual({ isError: false, payload: { provider: "github", action: "check", state: "connected", checkedAt: 99, identity: "Octo" } });
  expect((await executeControlTool("connect_account", { provider: "dws", action: "revoke" }, context({}, calls))).payload).toMatchObject({ state: "not_connected" });
  expect(calls).toEqual(["authorize:alice:github", "check:alice:github", "revoke:alice:dws"]);
});

test("anonymous and guest callers are refused; bad input and a missing port have stable codes", async () => {
  const anon = { userId: "", displayName: "anonymous", anonymous: true as const };
  expect((await executeControlTool("connect_account", { provider: "dws", action: "begin" }, context({ principal: anon }))).payload).toMatchObject({ code: "auth_required" });
  const guest = { userId: "g1", displayName: "anonymous", guest: true as const, preset: "usage" as const };
  expect((await executeControlTool("connect_account", { provider: "dws", action: "begin" }, context({ principal: guest }))).payload).toMatchObject({ code: "scope_required" });
  expect((await executeControlTool("connect_account", { provider: "slack", action: "begin" }, context())).payload).toMatchObject({ code: "invalid_arguments" });
  expect((await executeControlTool("connect_account", { provider: "dws", action: "x" }, context())).payload).toMatchObject({ code: "invalid_arguments" });
  expect((await executeControlTool("connect_account", { provider: "dws", action: "begin" }, ({ ...context(), accounts: undefined } as unknown as ControlContext))).payload).toMatchObject({ code: "unavailable" });
  const failing = context({ accounts: { authorize: async () => { throw new PersonalControlError("UNAVAILABLE", "x"); }, check: async () => ({}), revoke: async () => ({}) } });
  expect((await executeControlTool("connect_account", { provider: "dws", action: "begin" }, failing)).payload).toMatchObject({ code: "unavailable" });
});
