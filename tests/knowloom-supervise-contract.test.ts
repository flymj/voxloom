import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  createKnowledgeProvisionIssuer,
  type KnowledgeTokenAuthority,
} from "../src/knowledge/supervise-client.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const UNKNOWN_ACCOUNT = "22222222-2222-4222-8222-222222222222";
const SUPERVISOR_TOKEN = "supervise-contract-" + "s".repeat(40);
const UPSTREAM = process.env.VOXLOOM_KNOWLOOM_UPSTREAM_ROOT
  ?? resolve(import.meta.dir, "../../knowloom-platform-token-authority");

// Only the selected upstream modules are imported. The process prints its port,
// never its supervisor credential or any issued token, and exits on stdin EOF.
const PYTHON_SERVER = String.raw`
import os
import sys
import threading
from pathlib import Path
from knowloom.core.supervise.http import serve_supervisor
from knowloom.core.supervise.runtime import TenantSupervisor

root = Path(sys.argv[1])
supervisor = TenantSupervisor(
    root,
    platform_token_file=root / "platform" / "endpoint.token",
    platform_mcp_url="http://127.0.0.1:80/mcp",
)
server = serve_supervisor(
    supervisor,
    token=os.environ["VOXLOOM_TEST_REAL_SUPERVISE_TOKEN"],
    host="127.0.0.1",
    port=0,
)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
print(server.server_address[1], flush=True)
try:
    sys.stdin.buffer.read()
finally:
    server.shutdown()
    server.server_close()
    supervisor.close()
    thread.join(3)
`;

interface RealSupervisor {
  origin: string;
  registryPath(source: KnowledgeProvisionSource): string;
  close(): Promise<void>;
}

async function startRealSupervisor(): Promise<RealSupervisor> {
  if (!existsSync(join(UPSTREAM, "knowloom", "core", "supervise", "runtime.py"))) {
    throw new Error("Real KnowLoom upstream worktree is required for supervise contract tests");
  }
  const root = mkdtempSync(join(tmpdir(), "voxloom-real-supervise-"));
  mkdirSync(join(root, "platform"), { mode: 0o700 });
  writeFileSync(join(root, "platform", "endpoint.token"), `${"r".repeat(43)}\n`, { mode: 0o600 });
  mkdirSync(join(root, "users", ACCOUNT, "knowloom"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "users", ACCOUNT, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1",
    url: "http://127.0.0.1:80/mcp",
    token: "t".repeat(43),
  }), { mode: 0o600 });

  const child = Bun.spawn({
    cmd: ["python3", "-c", PYTHON_SERVER, root],
    env: {
      ...process.env,
      PYTHONPATH: UPSTREAM,
      VOXLOOM_TEST_REAL_SUPERVISE_TOKEN: SUPERVISOR_TOKEN,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { child.stdin.end(); } catch { child.kill("SIGKILL"); }
    const exit = await Promise.race([child.exited, Bun.sleep(3_000).then(() => null)]);
    if (exit === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const reader = child.stdout.getReader();
    const first = await Promise.race([
      reader.read(),
      child.exited.then(() => null),
      Bun.sleep(5_000).then(() => null),
    ]);
    if (first === null || first.done) throw new Error("Real KnowLoom supervisor did not start");
    const port = Number(new TextDecoder().decode(first.value).trim());
    if (!Number.isInteger(port) || port <= 0) throw new Error("Real KnowLoom supervisor returned no port");
    return {
      origin: `http://127.0.0.1:${port}`,
      registryPath(source) {
        return source.kind === "platform"
          ? join(root, "platform", "endpoint.tokens.json")
          : join(root, "users", source.accountId, "knowloom", "endpoint.tokens.json");
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function registryRows(path: string): Array<Record<string, unknown>> {
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as { tokens?: Array<Record<string, unknown>> };
  expect(parsed.tokens).toBeArray();
  expect(raw).not.toContain(SUPERVISOR_TOKEN);
  return parsed.tokens!;
}

async function exerciseLifecycle(source: KnowledgeProvisionSource): Promise<void> {
  const upstream = await startRealSupervisor();
  const previousUrl = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  const previousToken = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = upstream.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = SUPERVISOR_TOKEN;
  try {
    const issuer = createKnowledgeProvisionIssuer();
    const principal = source.kind === "platform" ? "agent:platform" : "agent:account";
    const kbIds = source.kind === "platform" ? ["kb_platform", "kb_shared"] : ["kb_account", "kb_shared"];
    const described = await issuer.describe(source);
    expect(described).not.toBeNull();
    if (described === null) throw new Error("Real authority was not described");
    const authority: KnowledgeTokenAuthority = described;
    expect(authority.source).toEqual(source);

    // A real 404 is absent, while a real authority mismatch remains unavailable.
    expect(await issuer.inspect(authority, principal)).toEqual({ status: "absent" });
    expect(await issuer.issue({ ...authority, authorityId: "wrong-authority" }, principal, kbIds)).toBeNull();

    const issued = await issuer.issue(authority, principal, kbIds);
    expect(typeof issued).toBe("string");
    if (issued === null) throw new Error("Real conditional issuance was hidden by the client");
    const tokenDigest = createHash("sha256").update(issued).digest("hex");
    const registry = upstream.registryPath(source);
    const rawRegistry = readFileSync(registry, "utf8");
    expect(rawRegistry).not.toContain(issued);
    expect(registryRows(registry)).toEqual([
      expect.objectContaining({ principal, kb_ids: kbIds, token_digest: tokenDigest }),
    ]);
    expect(await issuer.inspect(authority, principal)).toEqual({ status: "found", tokenDigest, kbIds });

    // The real upstream returns 409 for drift and must retain the live token.
    expect(await issuer.revoke({ ...authority, authorityId: "wrong-authority" }, principal)).toBe("drift");
    expect(registryRows(registry)).toHaveLength(1);
    expect(await issuer.revoke(authority, principal)).toBe("revoked");
    expect(registryRows(registry)).toEqual([]);
    expect(await issuer.inspect(authority, principal)).toEqual({ status: "absent" });
    expect(await issuer.revoke(authority, principal)).toBe("absent");
    expect(authority.mcpUrl).toBe("http://127.0.0.1:80/mcp/");
  } finally {
    if (previousUrl === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = previousToken;
    await upstream.close();
  }
}

test("real platform supervisor supports describe, conditional issue, inspect, revoke and registry reconciliation", async () => {
  await exerciseLifecycle({ kind: "platform" });
}, 20_000);

test("real account supervisor preserves its tenant response shapes and query-only conditional revoke", async () => {
  await exerciseLifecycle({ kind: "account", accountId: ACCOUNT });
}, 20_000);

test("real account authority describe maps an unknown tenant's 404 to null", async () => {
  const upstream = await startRealSupervisor();
  const previousUrl = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  const previousToken = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = upstream.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = SUPERVISOR_TOKEN;
  try {
    expect(await createKnowledgeProvisionIssuer().describe({ kind: "account", accountId: UNKNOWN_ACCOUNT })).toBeNull();
  } finally {
    if (previousUrl === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
    else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = previousToken;
    await upstream.close();
  }
}, 20_000);
