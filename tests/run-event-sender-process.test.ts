import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { linkSchemas, startExecutorLinkServer } from "../src/executor/link-server.ts";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
// Exercise transport bounds with a valid literal payload, rather than prose
// that the Runtime correctly rejects as degenerate model output.
const largeLiteralAnswer = (char: string, count: number) => "Done. \n```text\n" + char.repeat(count) + "\n```";
type Batch = { runRound: number; batchSeq: number; events: unknown[] };

function oldParent(linkDir: string, secret: string, modelToken: () => { token: string; url: string }) {
  let channel: LinkChannel | null = null;
  const listener = Bun.listen({ unix: join(linkDir, "executor.sock"), socket: bunLinkSocketHandlers(transport => {
    channel = new LinkChannel({ side: "server", secret, transport });
    channel.register("model.token", { params: z.object({}).strict(), result: linkSchemas.modelToken, codes: [], handler: modelToken });
    return channel;
  }) });
  const final = z.object({ status: z.string(), waitingStatus: z.string().optional(), resultText: z.string().max(400_000).optional() }).strict()
    .refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") < 1024 * 1024, "legacy_frame_too_large");
  return {
    isLive: () => channel !== null && !channel.isClosed,
    eventSupport: () => null,
    stop: () => { channel?.close(); listener.stop(true); },
    async dispatchRun(input: { input: Record<string, unknown>; personal: null; events: (batch: Batch) => Promise<void> | void }) {
      await channel!.ready;
      const runRef = "synthetic-old-parent-run";
      const started = await channel!.call("run.dispatch", { runRef, input: input.input, personal: null }, { result: linkSchemas.dispatched });
      return { runRef, ...linkSchemas.dispatched.parse(started) };
    },
    async awaitRun(runRef: string) { return final.parse(await channel!.call("run.await", { runRef }, { result: final })); },
  };
}

async function fixture(legacyParent = false, answer = "Done.", splitOutput = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-sender-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const linkDir = join(root, "link"); mkdirSync(linkDir, { mode: 0o750 });
  const secret = "synthetic-sender-secret-0123456789abcdef";
  const secretFile = join(root, "secret"); writeFileSync(secretFile, secret, { mode: 0o400 });
  const llm = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer synthetic-sender-token") return new Response("no", { status: 401 });
      const body = await request.json() as { stream?: boolean };
      if (body.stream === false) return Response.json({ id: "sender", object: "chat.completion", created: 1, model: "model", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }] });
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
        id: "sender", object: "chat.completion.chunk", created: 1, model: "model",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const chunks = splitOutput
        ? [...Array.from({ length: Math.ceil(answer.length / 262_144) }, (_, index) => chunk({ content: answer.slice(index * 262_144, (index + 1) * 262_144) }, null)), chunk({}, "stop")]
        : [chunk({ role: "assistant", content: answer.slice(0, -1) }, null), chunk({ content: answer.slice(-1) }, null), chunk({}, "stop")];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanup.push(() => llm.stop(true));
  const modelToken = () => ({ token: "synthetic-sender-token", url: `http://127.0.0.1:${llm.port}` });
  const server = legacyParent ? oldParent(linkDir, secret, modelToken) : await startExecutorLinkServer({
    linkDir, linkGroupGid: process.getgid!(), secret,
    parentPort: {
      async bindRun() {}, async authorize() { return { status: "deny", code: "synthetic_denied" }; },
      async *execute() { yield { kind: "failed", payload: { error_code: "synthetic_denied" } }; },
    },
    endRun() {}, readiness: () => ({ state: "connected", capabilityReady: true, reason: null }),
    modelToken,
  });
  cleanup.push(() => server.stop());
  mkdirSync(join(root, "runtime"), { mode: 0o700 });
  writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture", base_url: "http://127.0.0.1:9/p/fixture", api_format: "openai" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", model: "model", api_format: "openai", label: "Fixture", capabilities: ["text_generation", "streaming", "tool_use"] } },
  }));
  writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", apiFormat: "openai", models: ["model"] }] });
  writeProvisionsStateRoot(root, { digest: "d", appliedAt: "now", errors: [], channels: {}, providers: { fixture: { digest: "d", models: ["model"] } } });
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "agent-executor", "--data-dir", root, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile], {
    cwd: join(import.meta.dir, ".."), env: { PATH: process.env.PATH ?? "", VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "ignore", stderr: "pipe",
  });
  cleanup.push(async () => { proc.kill("SIGKILL"); await proc.exited; });
  const stderr = { text: "" };
  void (async () => { for await (const bytes of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(bytes); })();
  const end = Date.now() + 20_000;
  while (!server.isLive()) { if (Date.now() >= end) throw new Error(`sender fixture failed: ${stderr.text}`); await tick(10); }
  if (!legacyParent) while (server.eventSupport() === null) { if (Date.now() >= end) throw new Error("new_executor_capability_pending"); await tick(10); }
  const run = async (events: (batch: Batch) => Promise<void> | void, maxWallSeconds = 30) => {
    const started = await server.dispatchRun({
      personal: null, events,
      input: { correlationId: "sender-run", runRound: 3, instructionRevision: 1, telemetry: { source: "analysis" }, modelId: "fixture:model", message: "Reply briefly.", instructions: ["Be brief."], requestedCapabilities: ["read"], limits: { max_wall_seconds: maxWallSeconds }, intentMode: "fast" },
    });
    return server.awaitRun(started.runRef);
  };
  return { run, eventSupport: () => server.eventSupport() };
}

test("executor retransmits the identical first batch after two failed ACKs before subsequent events", async () => {
  const { run, eventSupport } = await fixture();
  expect(eventSupport()).toBe(true);
  const attempts: Batch[] = [], accepted: unknown[] = [];
  const result = await run(batch => {
    attempts.push(batch);
    if (attempts.length <= 2) throw new Error("synthetic_log_unavailable");
    accepted.push(...batch.events);
  });
  expect(result.status).toBe("completed");
  expect(attempts.slice(0, 3)).toEqual([attempts[0]!, attempts[0]!, attempts[0]!]);
  expect(attempts.slice(2).map(batch => batch.batchSeq)).toEqual(attempts.slice(2).map((_, index) => index + 1));
  expect(attempts.every(batch => batch.runRound === 3)).toBe(true);
  expect(accepted.slice(0, 2)).toEqual([
    { kind: "stage", code: "run_started" },
    { kind: "stage", code: "reply_started" },
  ]);
  const starts = accepted.filter(event => (event as { kind: string }).kind === "body.start") as Array<{ outputId: string }>;
  expect(starts).toHaveLength(1);
  expect(starts[0]!.outputId).toMatch(/^coding-run-[a-f0-9]+:final-delivery-v1$/u);
  expect(accepted.filter(event => (event as { kind: string }).kind === "body.delta").map(event => (event as { delta: string }).delta).join("")).toBe("Done.");
  expect(accepted.at(-1)).toEqual({ kind: "body.commit", outputId: starts[0]!.outputId, text: "" });
}, 30_000);

test("permanent event-log failure reports stream loss without failing the completed execution", async () => {
  const { run } = await fixture();
  const attempts: Batch[] = [];
  const result = await run(batch => { attempts.push(batch); throw new Error("synthetic_log_unavailable"); });
  expect(result.status).toBe("completed");
  expect(result.resultText).toBe("Done.");
  expect(result).toHaveProperty("eventDelivery", { state: "lost", runRound: 3, batchSeq: 1, reasonCode: "run_event_delivery_lost" });
  expect(attempts.every(batch => JSON.stringify(batch) === JSON.stringify(attempts[0]))).toBe(true);
}, 30_000);

test("new executor completes against an old parent with no events method and its strict legacy final schema", async () => {
  const { run } = await fixture(true);
  const result = await run(() => { throw new Error("old_parent_has_no_event_sink"); });
  expect(result).toEqual({ status: "completed", resultText: "Done." });
}, 30_000);

test("old-parent compatibility retains its final-text bound for a result larger than its legacy schema", async () => {
  const { run } = await fixture(true, largeLiteralAnswer("x", 450_000));
  const result = await run(() => {});
  expect(result.status).toBe("completed");
  expect(result.resultText?.length).toBe(400_000);
  expect(result).not.toHaveProperty("eventDelivery");
}, 30_000);

test("stalled event persistence does not consume the Runtime execution deadline", async () => {
  const { run } = await fixture();
  const result = await run(() => new Promise<never>(() => {}), 1);
  expect(result.status).toBe("completed");
  expect(result.resultText).toBe("Done.");
  expect(result).toHaveProperty("eventDelivery.reasonCode", "run_event_delivery_lost");
}, 30_000);

test("new-parent final overflow reports loss and omits a truncated authoritative result", async () => {
  const { run } = await fixture(false, largeLiteralAnswer("x", 1_048_576));
  const result = await run(() => {});
  expect(result.status).toBe("completed");
  expect(result).toHaveProperty("eventDelivery.reasonCode", "run_event_delivery_lost");
  expect(result.resultText === undefined).toBe(true);
}, 30_000);

test("new-parent final overflow reports loss even when every individual output delta was acknowledged", async () => {
  const { run } = await fixture(false, largeLiteralAnswer("x", 1_048_576), true);
  const result = await run(() => {});
  expect(result.status).toBe("completed");
  expect(result).toHaveProperty("eventDelivery.reasonCode", "run_event_delivery_lost");
  expect(result.resultText === undefined).toBe(true);
}, 30_000);

test("legacy final text fits the old frame when UTF-8 bytes exceed its character bound", async () => {
  const { run } = await fixture(true, largeLiteralAnswer("中", 400_000));
  const result = await run(() => {});
  expect(result.status).toBe("completed");
  expect(result.resultText?.startsWith("Done. ")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result), "utf8") < 1024 * 1024).toBe(true);
  expect(result).not.toHaveProperty("eventDelivery");
}, 30_000);
