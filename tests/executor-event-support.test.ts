import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { startExecutorLinkServer, type ExecutorLinkServer } from "../src/executor/link-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error("event_support_timeout"); await tick(5); }
}
const supportOf = (server: ExecutorLinkServer) => server.eventSupport();

async function fixture() {
  const linkDir = mkdtempSync(join(tmpdir(), "vox-support-")); chmodSync(linkDir, 0o750);
  cleanup.push(() => rmSync(linkDir, { recursive: true, force: true }));
  const secret = "synthetic-event-support-secret-0123456789";
  const server = await startExecutorLinkServer({
    linkDir, linkGroupGid: process.getgid!(), secret,
    parentPort: { async bindRun() {}, async authorize() { return { status: "deny", code: "synthetic_denied" }; }, async *execute() {} },
    endRun() {}, readiness: () => ({ state: "unknown", capabilityReady: false, reason: null }),
    modelToken: () => ({ token: "synthetic-unused-token", url: "http://127.0.0.1:9" }),
  });
  cleanup.push(() => server.stop());
  const connect = async (handler?: () => unknown) => {
    let channel!: LinkChannel;
    const socket = await Bun.connect({ unix: join(linkDir, "executor.sock"), socket: bunLinkSocketHandlers(transport => {
      channel = new LinkChannel({ side: "client", secret, transport });
      if (handler !== undefined) channel.register("run.eventSupport", { params: z.object({}).strict(), result: z.object({ supported: z.literal(true) }).strict(), codes: [], handler });
      return channel;
    }) });
    cleanup.push(() => socket.end());
    await channel.ready; await until(() => server.isLive());
    return channel;
  };
  return { server, connect };
}

test("event support stays pending before authentication then caches a verified executor response", async () => {
  const { server, connect } = await fixture();
  expect(supportOf(server)).toBeNull();
  let calls = 0;
  await connect(() => { calls++; return { supported: true }; });
  await until(() => supportOf(server) === true);
  expect(supportOf(server)).toBe(true);
  await tick(1100);
  expect(calls).toBe(1);
});

test("an old executor without the optional method selects legacy compatibility", async () => {
  const { server, connect } = await fixture();
  expect(supportOf(server)).toBeNull();
  await connect();
  await until(() => supportOf(server) === false);
  expect(supportOf(server)).toBe(false);
});

test("a transient capability failure remains pending and retries instead of declaring legacy support", async () => {
  const { server, connect } = await fixture();
  expect(supportOf(server)).toBeNull();
  let calls = 0;
  await connect(() => { calls++; if (calls === 1) throw new Error("synthetic_temporary_failure"); return { supported: true }; });
  await until(() => calls === 1);
  expect(supportOf(server)).toBeNull();
  await until(() => supportOf(server) === true);
  expect(calls).toBe(2);
});

test("capability cache belongs to one connection and resets when an old executor replaces it", async () => {
  const { server, connect } = await fixture();
  expect(supportOf(server)).toBeNull();
  const current = await connect(() => ({ supported: true }));
  await until(() => supportOf(server) === true);
  current.close(); await until(() => !server.isLive());
  expect(supportOf(server)).toBeNull();
  await connect(); await until(() => supportOf(server) === false);
  expect(supportOf(server)).toBe(false);
});

test("a stalled capability probe times out and retries without blocking execution support discovery", async () => {
  const { server, connect } = await fixture();
  let calls = 0;
  await connect(() => { calls++; return calls === 1 ? new Promise<never>(() => {}) : { supported: true }; });
  await until(() => calls === 1);
  expect(supportOf(server)).toBeNull();
  await until(() => supportOf(server) === true);
  expect(calls).toBe(2);
});
