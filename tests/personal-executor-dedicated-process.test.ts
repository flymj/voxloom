// M3: two REAL executor children on two link dirs, one per user. They share this test's OS uid
// (VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK), so this proves ROUTING between executors, NOT OS-level isolation.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const REPO = join(import.meta.dir, "..");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
// Only the run workspace: startup files (databases, state) differ between executors at any time.
const listing = (dir: string): string[] => { try { return readdirSync(join(dir, "runtime", "workspace"), { recursive: true }).map(String).sort(); } catch { return []; } };

test("ROUTING only (same OS uid): each user's task runs in its own executor child and leaves the other's root untouched", async () => {
  const root = tmp("personal-dedicated-proc-");
  const paths = resolvePaths(root);
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const body = await request.json() as { stream?: boolean };
    const message = { role: "assistant", content: "Done." };
    if (body.stream === false) return Response.json({ id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
    const chunk = (delta: object, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
    return new Response(`data: ${JSON.stringify(chunk(message, null))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => upstream.stop(true));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: `http://127.0.0.1:${upstream.port}`, apiKey: "sk-test-upstream-key-0123456789", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const servers = new Map<string, ExecutorLinkServer>();
  const roots = new Map<string, string>();
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: {
      link: () => null, boundaryVerified: () => true, requireDedicated: () => true,
      dedicated: (userId) => servers.has(userId) ? { link: () => servers.get(userId) ?? null, boundaryVerified: () => true } : null,
    } },
  });
  cleanups.push(() => service.close());
  for (const userId of [A, B]) {
    const linkDir = tmp("dedicated-link-"); chmodSync(linkDir, 0o750);
    const executorRoot = tmp("dedicated-root-"); chmodSync(executorRoot, 0o700);
    const secretFile = join(tmp("dedicated-sec-"), "secret"); writeFileSync(secretFile, `secret-for-${userId}-0123456789abcdef\n`, { mode: 0o600 });
    const server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: process.getgid!(), secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root, principal: `agent-executor:${userId}` });
    expect(server).not.toBeNull();
    cleanups.push(() => server!.stop());
    servers.set(userId, server!); roots.set(userId, executorRoot);
    const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc.kill("SIGKILL"); });
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect"); await Bun.sleep(25); }
  }
  const input = () => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() });
  const finish = async (userId: string) => {
    const id = (await service.createTask(userId, input())).request.requestId;
    for (let i = 0; i < 3600; i += 1) {
      const status = (await service.task(userId, id)).status;
      if (status === "completed") return;
      if (status === "failed" || status === "unavailable") throw new Error(`task ${status}`);
      await Bun.sleep(25);
    }
    throw new Error("timeout");
  };
  const before = { a: listing(roots.get(A)!), b: listing(roots.get(B)!) };
  await finish(A);
  const afterA = { a: listing(roots.get(A)!), b: listing(roots.get(B)!) };
  expect(afterA.a).not.toEqual(before.a);
  expect(afterA.b).toEqual(before.b);
  await finish(B);
  expect(listing(roots.get(B)!)).not.toEqual(afterA.b);
  expect(listing(roots.get(A)!)).toEqual(afterA.a);
}, 180_000);
