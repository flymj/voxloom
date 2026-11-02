// The host (Aerie TUI) spawns this exact command. This test runs the shipped entry point as a child process,
// with a saved login profile and a real HTTP peer, so argument parsing and stdio framing are covered too.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeMcpSession } from "../src/cli/mcp-bridge/session.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const TOKEN = `vlu_${"f".repeat(43)}`;

test("voxloom mcp serve runs from the shipped entry point and speaks newline-delimited JSON-RPC", async () => {
  const seen: Array<{ authorization: string | null; body: unknown }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async request => {
      if (new URL(request.url).pathname !== "/api/mcp/v1") return new Response("no", { status: 404 });
      const body = await request.json() as { id?: number; method?: string };
      seen.push({ authorization: request.headers.get("authorization"), body });
      return Response.json({
        jsonrpc: "2.0", id: body.id,
        result: { tools: [{ name: "list_agents" }], protocolVersion: "2024-11-05" },
      });
    },
  });
  cleanups.push(() => upstream.stop(true));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-serve-process-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const origin = `http://127.0.0.1:${upstream.port}`;
  writeMcpSession(paths, origin, { token: TOKEN, accountId: "user-1" });
  const before = readdirSync(paths.root).sort();

  const child = Bun.spawn([process.execPath, "src/main.ts", "--data-dir", paths.root, "mcp", "serve", "--server", origin], {
    cwd: join(import.meta.dir, ".."),
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  cleanups.push(() => { child.kill(); });
  const writer = child.stdin;
  writer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`);
  await writer.flush();

  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 10_000;
  while (!buffer.includes("\n") && Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const line = buffer.split("\n")[0]!;
  const response = JSON.parse(line);
  expect(response).toMatchObject({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "list_agents" }] } });
  expect(seen).toEqual([{ authorization: `Bearer ${TOKEN}`, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } }]);
  expect(buffer).not.toContain(TOKEN);
  expect(existsSync(paths.registryDb)).toBe(false);
  expect(readdirSync(paths.root).sort()).toEqual(before);
}, 20_000);
