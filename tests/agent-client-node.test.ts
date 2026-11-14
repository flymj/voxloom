import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../sdk/agent-client/src/node.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.VOXLOOM_TOKEN; delete process.env.SDK_TEST_SECRET; });

/** A data dir whose endpoint.json names this (live) process and a server that answers `meta`, plus a fake `voxloom` script. */
function setup(script: string): { dataDir: string; bin: string; server: ReturnType<typeof Bun.serve>; seen: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "sdk-node-"));
  dirs.push(dir);
  const seen: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
    seen.push(request.headers.get("authorization") ?? "");
    return Response.json({ product: "voxloom", version: "t", api: { agent: { major: 1, revision: 3 } }, capabilities: {} });
  } });
  writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ schema: "voxloom.endpoint.v1", origin: `http://127.0.0.1:${server.port}`, pid: process.pid, startedAt: 1, api: { agent: { major: 1, revision: 3 } } }));
  const bin = join(dir, "voxloom");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return { dataDir: dir, bin, server, seen };
}

test("connect reads the key from the CLI with a minimal environment", async () => {
  process.env.SDK_TEST_SECRET = "ambient-secret";
  const { dataDir, bin, server } = setup(`if [ -n "$SDK_TEST_SECRET" ] || [ -n "$VOXLOOM_TOKEN" ]; then echo leaked >&2; exit 1; fi\necho '{"token":"vlu_from_cli"}'`);
  try {
    const client = await connect({ dataDir, bin });
    expect((await client.meta()).api.agent?.major).toBe(1);
  } finally { server.stop(true); }
});

test("a CLI failure never repeats the CLI's output, and exit 5 says what to do", async () => {
  const { dataDir, bin, server } = setup(`echo "secret detail /home/someone vlu_abc" >&2; exit 5`);
  try {
    const error = await connect({ dataDir, bin }).then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("voxloom up");
    expect(error?.message).not.toContain("secret detail");
    expect(error?.message).not.toContain("vlu_abc");
  } finally { server.stop(true); }
});

test("a CLI that never answers is abandoned within the bound", async () => {
  const { dataDir, bin, server } = setup(`sleep 30`);
  try {
    const started = Date.now();
    const error = await connect({ dataDir, bin, timeoutMs: 300 }).then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("did not answer in time");
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally { server.stop(true); }
});

test("a missing command is named as such", async () => {
  const { dataDir, server } = setup(`exit 0`);
  try {
    const error = await connect({ dataDir, bin: join(dataDir, "absent") }).then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("not found");
  } finally { server.stop(true); }
});
