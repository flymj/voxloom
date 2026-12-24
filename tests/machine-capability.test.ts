import { expect, test } from "bun:test";
import { inProcess } from "@aerie/agent-core";
import { MachineExecutionError } from "../src/accounts/machine-protocol.ts";
import { LinkError } from "../src/executor/link-protocol.ts";
import { createMachineCapabilityProvider, machineBindingForDispatch, type MachineCapabilityRun } from "../src/executor/machine-capability.ts";

const clientId = "voxloom:machine-request";
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: "voxloom.machines", operations: ["list", "exec", "copy"] }],
};
const context = (extra: Partial<inProcess.HostCapabilityInvocationContext> = {}): inProcess.HostCapabilityInvocationContext => ({
  provider_id: "voxloom.machines", subject_id: binding.subject_id, subject_revision: 3,
  session_id: "session", run_id: "runtime-run", client_request_id: clientId, origin_client_request_id: clientId,
  call_id: "machine-call", signal: new AbortController().signal, ...extra,
});
const run = (extra: Partial<MachineCapabilityRun> = {}): MachineCapabilityRun => ({
  runRef: "opaque-run-ref", personal: {}, machinesEnabled: true, deadlineAt: Date.now() + 30_000,
  final: false, cancelled: false, machineBinding: binding, ...extra,
});
const result = { exitCode: 0, stdout: "ready\n", stderr: "", truncated: false, timedOut: false, cancelled: false };
const args = { targetId: "target-1", configVersion: 2, command: "hostname", timeoutMs: 1000 };

test("machine provider routes a Runtime continuation through the admitted run and propagates its cancellation", async () => {
  const record = run();
  const controller = new AbortController();
  const calls: Array<{ runRef: string; operation: string; args: Record<string, unknown>; signal: AbortSignal; deadlineAt: number | null }> = [];
  const provider = createMachineCapabilityProvider({
    runForClientRequestId: id => id === clientId ? record : undefined,
    async invoke(runRef, operation, received, invocation) {
      calls.push({ runRef, operation, args: received, ...invocation }); return result;
    },
  });
  expect(await provider.invoke(context({ client_request_id: "runtime-successor", signal: controller.signal }), "exec", args)).toEqual(result);
  expect(calls).toEqual([{ runRef: "opaque-run-ref", operation: "exec", args, signal: controller.signal, deadlineAt: record.deadlineAt }]);
  controller.abort();
  await expect(provider.invoke(context({ signal: controller.signal }), "list", {})).rejects.toMatchObject({ code: "machine_cancelled" });
  expect(calls).toHaveLength(1);
});

test("machine provider permits a run without a wall deadline and retains timed-out command output for recovery", async () => {
  const record = run({ deadlineAt: null });
  const timedOut = { ...result, exitCode: null, stdout: "sample-1\n", timedOut: true };
  let calls = 0;
  const provider = createMachineCapabilityProvider({
    runForClientRequestId: () => record,
    async invoke(_runRef, _operation, _args, invocation) {
      expect(invocation.deadlineAt).toBeNull();
      return ++calls === 1 ? timedOut : result;
    },
  });
  expect(await provider.invoke(context(), "exec", args)).toEqual(timedOut);
  expect(await provider.invoke(context(), "exec", args)).toEqual(result);
  expect(calls).toBe(2);
});

test("machine provider rejects unknown, disabled, finished and conflicting run identities without calling the host", async () => {
  let calls = 0;
  const current = run();
  const other = run({ runRef: "another-run" });
  const provider = createMachineCapabilityProvider({
    runForClientRequestId: id => id === clientId ? current : id === "other-client" ? other : undefined,
    async invoke() { calls++; return { machines: [] }; },
  });
  const refused = [
    context({ client_request_id: "unknown", origin_client_request_id: "unknown" }),
    context({ client_request_id: "other-client" }),
    context({ subject_id: "forged-subject" }),
    context({ subject_revision: 9 }),
    context({ provider_id: "other.provider" }),
  ];
  for (const call of refused) await expect(provider.invoke(call, "list", {})).rejects.toMatchObject({ code: "machine_unavailable" });
  for (const changed of [{ machinesEnabled: false }, { personal: null }, { final: true }, { machineBinding: null }]) {
    Object.assign(current, changed);
    await expect(provider.invoke(context(), "list", {})).rejects.toMatchObject({ code: "machine_unavailable" });
    Object.assign(current, run());
  }
  current.cancelled = true;
  await expect(provider.invoke(context(), "list", {})).rejects.toMatchObject({ code: "machine_cancelled" });
  current.cancelled = false; current.deadlineAt = Date.now() - 1;
  await expect(provider.invoke(context(), "list", {})).rejects.toMatchObject({ code: "machine_timed_out" });
  expect(calls).toBe(0);
});

test("machine provider validates model arguments and safe results before returning them", async () => {
  let calls = 0;
  const record = run();
  const provider = createMachineCapabilityProvider({
    runForClientRequestId: () => record,
    async invoke() { calls++; return { ...result, privateKeyPath: "/private/key" }; },
  });
  for (const [operation, input] of [["list", { accountId: "other" }], ["exec", { ...args, credentials: "private" }], ["exec", { ...args, command: "\0" }], ["exec", { ...args, timeoutMs: 0 }], ["delete", {}]] as const) {
    await expect(provider.invoke(context(), operation, input)).rejects.toMatchObject({ code: "machine_invalid_input" });
  }
  expect(calls).toBe(0);
  await expect(provider.invoke(context(), "exec", args)).rejects.toMatchObject({ code: "machine_execution_failed" });
});

test("machine provider turns host and link failures into fixed model-safe errors", async () => {
  const record = run();
  for (const [error, expected] of [
    [new MachineExecutionError("machine_config_changed"), "machine_config_changed"],
    [new LinkError("link_closed"), "machine_unavailable"],
    [Object.assign(new Error("/private/key secret"), { code: "machine_credentials_unavailable" }), "machine_credentials_unavailable"],
    [new Error("/private/key secret"), "machine_execution_failed"],
  ] as const) {
    const provider = createMachineCapabilityProvider({ runForClientRequestId: () => record, async invoke() { throw error; } });
    try { await provider.invoke(context(), "exec", args); throw new Error("expected refusal"); }
    catch (caught) {
      expect(caught).toBeInstanceOf(inProcess.HostCapabilityError);
      expect(caught).toMatchObject({ code: expected });
      expect(String(caught)).not.toContain("/private/key");
      expect(String(caught)).not.toContain("secret");
    }
  }
});

test("only a trusted personal dispatch with a positive revision receives a machine binding", () => {
  expect(machineBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })).toEqual(binding);
  for (const changed of [{ enabled: false }, { personal: null }, { instructionRevision: 0 }, { instructionRevision: 1.5 }]) {
    expect(machineBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3, ...changed })).toBeNull();
  }
});
