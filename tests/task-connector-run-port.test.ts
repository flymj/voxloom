import { describe, expect, test } from "bun:test";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { createPersonalRunPort } from "../src/task-connector/personal-run-port.ts";
import { RunAdmissionError } from "../src/task-connector/ports.ts";

const origin = { instanceId: "ref", taskId: "t1", runSeq: 1, externalUrl: null };
const admitInput = { userId: "u", agentId: "a", idempotencyKey: "k", text: "do it", origin };

function port(overrides: Record<string, unknown> = {}) {
  const calls: unknown[] = [];
  const service = {
    admitConnectorTask: async (...args: unknown[]) => { calls.push(args); return { request: { requestId: "req-1" } }; },
    task: async () => ({}),
    channelTaskOutcome: async () => ({ status: "running", reason: null, question: null, resultText: null }),
    taskEventsPage: () => ({ events: [], next: null, expired: false }),
    replyChannelTask: async () => ({}),
    cancelTask: async () => undefined,
    ...overrides,
  };
  return { run: createPersonalRunPort(service as never), calls };
}
const outcome = (status: string, extra: Record<string, unknown> = {}) => ({ channelTaskOutcome: async () => ({ status, reason: null, question: null, resultText: null, ...extra }) });

describe("personal run port", () => {
  test("admit returns the personal task id and forwards origin", async () => {
    const { run, calls } = port();
    expect(await run.admit(admitInput)).toEqual({ requestId: "req-1" });
    expect(calls[0]).toEqual(["u", { agentId: "a", input: "do it", idempotencyKey: "k", origin }]);
  });
  test("admission errors carry a retry verdict", async () => {
    const code = async (c: "NOT_FOUND" | "UNAVAILABLE" | "INVALID_INPUT") => {
      const { run } = port({ admitConnectorTask: async () => { throw new PersonalControlError(c); } });
      return (await run.admit(admitInput).catch(e => e)) as RunAdmissionError;
    };
    const missing = await code("NOT_FOUND"), busy = await code("UNAVAILABLE"), bad = await code("INVALID_INPUT");
    expect(missing).toBeInstanceOf(RunAdmissionError);
    expect([missing.code, missing.retryable]).toEqual(["NOT_FOUND", false]);
    expect([busy.code, busy.retryable]).toEqual(["UNAVAILABLE", true]);
    expect(bad.retryable).toBe(false);
    const { run } = port({ admitConnectorTask: async () => { throw new Error("boom"); } });
    expect(((await run.admit(admitInput).catch(e => e)) as RunAdmissionError).retryable).toBe(true);
  });
  test("inspect maps task status to run phase", async () => {
    const phase = async (status: string, extra: Record<string, unknown> = {}) => (await port(outcome(status, extra)).run.inspect("u", "r"));
    expect(await phase("waiting_for_input", { question: "which?" })).toMatchObject({ phase: "waiting_input", question: "which?" });
    expect(await phase("completed", { resultText: "done" })).toMatchObject({ phase: "completed", resultText: "done" });
    expect((await phase("failed", { reason: "console_restarted" })).phase).toBe("interrupted");
    expect((await phase("failed", { reason: "interrupted_by_restart" })).phase).toBe("interrupted");
    expect((await phase("failed", { reason: "stream_lost" })).phase).toBe("interrupted");
    expect(await phase("failed", { reason: "model_error" })).toMatchObject({ phase: "failed", reason: "model_error" });
    expect((await phase("cancelled")).phase).toBe("cancelled");
    expect((await phase("unknown")).phase).toBe("unknown");
    expect((await phase("unavailable")).phase).toBe("unknown");
    for (const status of ["queued", "running", "waiting_for_approval", "waiting_for_account"]) expect((await phase(status)).phase).toBe("active");
  });
  test("inspect of a missing task is unknown; other failures propagate", async () => {
    const gone = port({ channelTaskOutcome: async () => { throw new PersonalControlError("NOT_FOUND"); } });
    expect((await gone.run.inspect("u", "r")).phase).toBe("unknown");
    const down = port({ channelTaskOutcome: async () => { throw new PersonalControlError("UNAVAILABLE"); } });
    await expect(down.run.inspect("u", "r")).rejects.toThrow();
  });
  test("progress keeps only progress commits and advances the cursor", async () => {
    const ev = (readSeq: number, event: unknown) => ({ readSeq, event, source: {}, at: 0 });
    const { run } = port({ taskEventsPage: () => ({ expired: false, next: null, events: [
      ev(4, { kind: "body.commit", outputId: "a", text: "step one", purpose: "progress" }),
      ev(5, { kind: "stage", code: "reply_started" }),
      ev(6, { kind: "body.commit", outputId: "b", text: "final answer" }),
      ev(7, { kind: "body.commit", outputId: "c", text: "step two", purpose: "progress" }),
    ] }) });
    expect(await run.progress("u", "r", 3)).toEqual({ lines: ["step one", "step two"], cursor: 7 });
    const expired = port({ taskEventsPage: () => ({ events: [], next: null, expired: true }) });
    expect(await expired.run.progress("u", "r", 3)).toEqual({ lines: [], cursor: 3 });
  });
  test("reply is false on CONFLICT", async () => {
    expect(await port().run.reply("u", "r", "m")).toBe(true);
    const { run } = port({ replyChannelTask: async () => { throw new PersonalControlError("CONFLICT"); } });
    expect(await run.reply("u", "r", "m")).toBe(false);
  });
  test("cancel delegates", async () => {
    const seen: string[] = [];
    const { run } = port({ cancelTask: async (_u: string, r: string) => { seen.push(r); } });
    await run.cancel("u", "r1");
    expect(seen).toEqual(["r1"]);
  });
});
