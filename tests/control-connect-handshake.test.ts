import { expect, test } from "bun:test";
import type { PersonalAuthSessionView } from "../src/accounts/personal-tools/http-contract.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";

const view: PersonalAuthSessionView = {
  sessionId: "s1", provider: "github" as never, status: "awaiting_user", expiresAt: Date.now() + 600_000,
  step: { kind: "github_device", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" }, errorCode: null,
};

/**
 * FAKE account host mirroring the real one: authorize is idempotent (returns the existing pending session) but the
 * provider claim is exclusive, so a concurrent authorize/check conflicts; check fails CONFLICT until connected.
 */
function harness() {
  const calls: string[] = [];
  let inFlight = 0;
  let state: "not_connected" | "awaiting_user" | "connected" = "not_connected";
  const accounts = {
    authorize: async (_userId: string, provider: string): Promise<PersonalAuthSessionView> => {
      calls.push(`authorize:${provider}`);
      if (inFlight > 0) throw new PersonalControlError("CONFLICT");
      inFlight += 1;
      try {
        await Bun.sleep(20);
        if (state === "not_connected") state = "awaiting_user";
        return { ...view };
      } finally { inFlight -= 1; }
    },
    check: async (_userId: string, provider: string) => {
      calls.push(`check:${provider}`);
      if (inFlight > 0) throw new PersonalControlError("CONFLICT");
      if (state !== "connected") throw new PersonalControlError("CONFLICT");
      return { provider, state: "connected", checkedAt: 99, identity: { subjectId: "u", displayName: "Octo", organizationId: null }, capabilities: [] };
    },
    revoke: async (_userId: string, provider: string) => {
      calls.push(`revoke:${provider}`);
      state = "not_connected";
      return { provider, state: "not_connected", checkedAt: null, identity: null };
    },
  };
  const context = (): ControlContext => ({
    principal: { userId: "alice", displayName: "Alice", preset: "management" },
    service: {} as never, agents: {} as never, accounts,
  } as ControlContext);
  const call = (action: string) => executeControlTool("connect_account", { provider: "github", action }, context());
  return { calls, call, connect: () => { state = "connected"; } };
}

test("concurrent begins are serialized and idempotent: one pending step, no self-conflict", async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.call("begin"), h.call("begin")]);
  expect(a.isError).toBe(false);
  expect(b.isError).toBe(false);
  expect(a.payload).toMatchObject({ sessionId: "s1", status: "awaiting_user", step: view.step });
  expect(b.payload).toMatchObject({ sessionId: "s1", status: "awaiting_user", step: view.step });
  expect(h.calls).toEqual(["authorize:github", "authorize:github"]);
});

test("begin then check while the user has not finished reports the pending step, not revision_conflict", async () => {
  const h = harness();
  expect((await h.call("begin")).isError).toBe(false);
  const checked = await h.call("check");
  expect(checked.isError).toBe(false);
  expect(checked.payload).toMatchObject({ provider: "github", action: "check", state: "pending", sessionId: "s1", step: view.step });
  expect(h.calls).toEqual(["authorize:github", "check:github"]);
});

test("a check conflict without a pending handshake names the refresh action (begin)", async () => {
  const h = harness();
  const checked = await h.call("check");
  expect(checked.isError).toBe(true);
  expect(checked.payload).toMatchObject({ code: "revision_conflict" });
  expect(JSON.stringify(checked.payload)).toContain("begin");
});

test("check after completion returns the connected state and clears the pending handshake", async () => {
  const h = harness();
  await h.call("begin");
  h.connect();
  const checked = await h.call("check");
  expect(checked).toEqual({ isError: false, payload: { provider: "github", action: "check", state: "connected", checkedAt: 99, identity: "Octo" } });
});

test("revoke clears the pending handshake: a later check conflict is a real conflict again", async () => {
  const h = harness();
  await h.call("begin");
  expect((await h.call("revoke")).payload).toMatchObject({ state: "not_connected" });
  const checked = await h.call("check");
  expect(checked.isError).toBe(true);
  expect(checked.payload).toMatchObject({ code: "revision_conflict" });
  expect(JSON.stringify(checked.payload)).toContain("begin");
});

test("a begin racing a check never overlaps the host calls", async () => {
  const h = harness();
  const [begin, check] = await Promise.all([h.call("begin"), h.call("check")]);
  expect(begin.isError).toBe(false);
  // The check ran after the begin settled: it sees the pending handshake instead of a claim conflict.
  expect(check.isError).toBe(false);
  expect(check.payload).toMatchObject({ state: "pending", sessionId: "s1" });
  expect(h.calls).toEqual(["authorize:github", "check:github"]);
});

test("the begin payload keeps its verbatim step and instruction", async () => {
  const h = harness();
  const begin = await h.call("begin");
  expect(begin.payload).toMatchObject({
    provider: "github", action: "begin", sessionId: "s1", status: "awaiting_user", expiresAt: view.expiresAt,
    step: view.step, errorCode: null,
  });
  expect(String((begin.payload as { instruction: unknown }).instruction)).toContain("check");
});