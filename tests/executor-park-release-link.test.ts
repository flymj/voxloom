// C1.1: run.release, run.parkSupport and dispatch `continuation` on the parent side of the executor link.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { startExecutorLinkServer } from "../src/executor/link-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error("park_release_timeout"); await tick(5); }
}
const SECRET = "synthetic-park-release-secret-0123456789";
const empty = z.object({}).strict();

async function fixture() {
  const linkDir = mkdtempSync(join(tmpdir(), "vox-park-")); chmodSync(linkDir, 0o750);
  cleanup.push(() => rmSync(linkDir, { recursive: true, force: true }));
  const revoked: string[] = [];
  const server = await startExecutorLinkServer({
    linkDir, linkGroupGid: process.getgid!(), secret: SECRET,
    parentPort: { async bindRun() {}, async authorize() { return { status: "deny", code: "synthetic_denied" }; }, async *execute() {} },
    endRun() {}, readiness: () => ({ state: "unknown", capabilityReady: false, reason: null }),
    modelToken: () => ({ token: "synthetic-unused-token", url: "http://127.0.0.1:9" }),
    grantPrivateModel: () => "grant-1", revokePrivateModel: id => { revoked.push(id); },
  });
  cleanup.push(() => server.stop());
  const calls = { dispatch: [] as Array<Record<string, unknown>>, release: [] as string[], cancelParked: [] as string[] };
  const connect = async (options: { park: boolean; release?: (runRef: string) => unknown }) => {
    let channel!: LinkChannel;
    const socket = await Bun.connect({ unix: join(linkDir, "executor.sock"), socket: bunLinkSocketHandlers(transport => {
      channel = new LinkChannel({ side: "client", secret: SECRET, transport });
      channel.register("run.dispatch", { params: z.object({ runRef: z.string() }).passthrough(), codes: [],
        handler: p => { calls.dispatch.push(p); return { runtimeRunId: "rt-1", taskId: "task-1" }; } });
      if (options.park) {
        channel.register("run.parkSupport", { params: empty, result: z.object({ supported: z.literal(true) }).strict(), codes: [], handler: () => ({ supported: true }) });
        channel.register("run.cancelParked", { params: z.object({ runtimeRunId: z.string() }).strict(), result: empty, codes: ["run_unknown", "run_failed"],
          handler: p => { calls.cancelParked.push(p.runtimeRunId); if (p.runtimeRunId === "unknown-run") throw new Error("run_unknown"); return {}; } });
        channel.register("run.classifyParked", { params: z.object({ runtimeRunId: z.string(), followup: z.any() }).strict(), result: z.any(), codes: ["run_unknown"],
          handler: p => ({ status: "accepted", followupId: p.followup.id, route: { followup_id: p.followup.id, kind: "steer", steer_text: "x" } }) });
        channel.register("run.followupSupport", { params: empty, result: z.object({ supported: z.boolean() }).strict(), codes: [], handler: () => ({ supported: true }) });
        channel.register("run.release", { params: z.object({ runRef: z.string() }).strict(), result: empty, codes: ["run_unknown", "run_not_parked"],
          handler: p => { calls.release.push(p.runRef); options.release?.(p.runRef); return {}; } });
      }
      return channel;
    }) });
    cleanup.push(() => socket.end());
    await channel.ready; await until(() => server.isLive());
    return channel;
  };
  const dispatch = () => server.dispatchRun({ input: { message: "hi" }, personal: { policyInput: {}, deadlineAt: null, bind: async () => "admission-ref-0000000000000000" } });
  return { server, connect, calls, revoked, dispatch };
}

test("parkSupport is pending, then true for a new executor and false when the peer does not know the method", async () => {
  const a = await fixture();
  expect(a.server.parkSupport()).toBeNull();
  await a.connect({ park: true });
  await until(() => a.server.parkSupport() === true);
  const b = await fixture();
  await b.connect({ park: false });
  await until(() => b.server.parkSupport() === false);
});

test("releaseParkedRun asks the executor, then drops the parent entry; repeating is a no-op", async () => {
  const f = await fixture();
  await f.connect({ park: true });
  const run = await f.dispatch();
  await f.server.releaseParkedRun(run.runRef);
  expect(f.calls.release).toEqual([run.runRef]);
  await expect(f.server.runStatus(run.runRef)).rejects.toThrow("executor_run_unknown");
  await f.server.releaseParkedRun(run.runRef);
  expect(f.calls.release).toEqual([run.runRef]);
});

test("releaseParkedRun: run_not_parked is surfaced and keeps the parent entry; run_unknown counts as released", async () => {
  const f = await fixture();
  let answer: "run_not_parked" | "run_unknown" = "run_not_parked";
  await f.connect({ park: true, release: () => { throw new Error(answer); } });
  const run = await f.dispatch();
  await expect(f.server.releaseParkedRun(run.runRef)).rejects.toThrow("executor_run_not_parked");
  answer = "run_unknown";
  await f.server.releaseParkedRun(run.runRef); // the entry was kept, so this reaches the executor again
  expect(f.calls.release).toEqual([run.runRef, run.runRef]);
  await expect(f.server.awaitRun(run.runRef)).rejects.toThrow("executor_run_unknown");
});

test("continuation travels on run.dispatch only when given", async () => {
  const f = await fixture();
  await f.connect({ park: true });
  await f.dispatch();
  expect("continuation" in f.calls.dispatch[0]!).toBe(false);
  await f.server.dispatchRun({ input: { message: "hi" }, continuation: { baseCorrelationId: "base-1", instructionRevision: 3 },
    personal: { policyInput: {}, deadlineAt: null, bind: async () => "admission-ref-0000000000000000" } });
  expect(f.calls.dispatch[1]!.continuation).toEqual({ baseCorrelationId: "base-1", instructionRevision: 3 });
});

test("a continuation may ask for the reference of the round that parked; it is never sent as a continuation field and is refused while live", async () => {
  const f = await fixture();
  await f.connect({ park: true });
  const first = await f.dispatch();
  const again = { input: { message: "hi" }, continuation: { baseCorrelationId: "base-1", runRef: first.runRef },
    personal: { policyInput: {}, deadlineAt: null, bind: async () => "admission-ref-0000000000000000" } };
  // Live on this side: refused before anything is sent.
  await expect(f.server.dispatchRun(again)).rejects.toThrow("executor_call_failed");
  expect(f.calls.dispatch).toHaveLength(1);
  await f.server.releaseParkedRun(first.runRef);
  const second = await f.server.dispatchRun(again);
  expect(second.runRef).toBe(first.runRef);
  expect(f.calls.dispatch[1]!.runRef).toBe(first.runRef);
  expect(f.calls.dispatch[1]!.continuation).toEqual({ baseCorrelationId: "base-1" });
  // A malformed reference is refused without being sent.
  await expect(f.server.dispatchRun({ ...again, continuation: { baseCorrelationId: "base-1", runRef: "not a ref!" } })).rejects.toThrow("executor_call_failed");
  expect(f.calls.dispatch).toHaveLength(2);
});

test("cancelParkedRun asks the executor by Runtime run id and maps run_unknown", async () => {
  const f = await fixture();
  await f.connect({ park: true });
  await f.server.cancelParkedRun("rt-1");
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  await expect(f.server.cancelParkedRun("unknown-run")).rejects.toThrow("executor_run_unknown");
});

test("classifyParkedFollowup asks the executor by Runtime run id and requires a route", async () => {
  const f = await fixture();
  await f.connect({ park: true });
  const receipt = await f.server.classifyParkedFollowup("rt-1", { id: "fu-1", text: "hello" });
  expect(receipt).toMatchObject({ status: "accepted", followupId: "fu-1", route: { kind: "steer" } });
});
