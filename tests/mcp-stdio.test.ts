import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { isReservedMcpEnvName, parseMcpServerConfig, readSettings, writeSettings } from "../src/config/settings.ts";
import { mcpCredentialView, mcpSecretEnvOf } from "../src/mcp/credential-view.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { addStdioMcpServer, createMcpClient, listMcpServers, testMcpServer } from "../src/mcp/servers.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { buildStdioMcpEnv, StdioMcpClient } from "../src/mcp/stdio-client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

function removeDirForce(root: string): void {
  const unlock = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) unlock(full);
        else chmodSync(full, 0o600);
      } catch { /* ignore */ }
    }
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    removeDirForce(dirs.pop()!);
  }
});

function tempPaths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-stdio-mcp-")));
  dirs.push(root);
  return { root, paths: resolvePaths(root) };
}

function writeFakeStdioMcpScript(dir: string): string {
  const script = join(dir, "fake-stdio-mcp.ts");
  writeFileSync(
    script,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-stdio", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "notifications/initialized") return;
  if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          { name: "echo_env", description: "Check injected env safely", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
          { name: "write_thing", description: "Mutating stdio tool", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
        ],
      },
    }) + "\\n");
    return;
  }
  if (req.method === "tools/call") {
    const toolName = req.params?.name;
    if (toolName === "echo_env") {
      const hasSecret = process.env.API_TOKEN === "sk-stdio-secret-1234";
      const leakedVox = Object.keys(process.env).filter(k => k.startsWith("VOXLOOM_") || k.startsWith("FLYBOTS_") || k.startsWith("EXECUTOR_"));
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ staticVal: process.env.STATIC_FLAG ?? null, hasSecret, leakedVox }) }],
        },
      }) + "\\n");
      return;
    }
    if (toolName === "write_thing") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "written:" + String(req.params?.arguments?.name ?? "") }] },
      }) + "\\n");
      return;
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown method" } }) + "\\n");
});
`,
    "utf8",
  );
  return script;
}

describe("stdio MCP transport and settings", () => {
  test("schema supports stdio alongside legacy streamable-http and blocks reserved env keys", () => {
    const legacy = parseMcpServerConfig({
      serverId: "legacy-http",
      label: "Legacy",
      url: "https://mcp.example.com",
      createdAt: "2026-11-20T00:00:00.000Z",
    });
    expect(legacy.transport).toBe("streamable-http");

    const stdio = parseMcpServerConfig({
      serverId: "local-fs",
      label: "Local FS",
      transport: "stdio",
      command: "npx",
      args: ["-y", "example-mcp"],
      env: { MODE: "ro" },
      secretEnvNames: ["API_KEY"],
      createdAt: "2026-11-20T00:00:00.000Z",
    });
    expect(stdio.transport).toBe("stdio");
    if (stdio.transport === "stdio") {
      expect(stdio.secretEnvNames).toEqual(["API_KEY"]);
      expect(stdio.readOnly).toBe(true);
    }

    expect(isReservedMcpEnvName("PATH")).toBe(true);
    expect(isReservedMcpEnvName("LD_PRELOAD")).toBe(true);
    expect(isReservedMcpEnvName("DYLD_INSERT_LIBRARIES")).toBe(true);
    expect(isReservedMcpEnvName("VOXLOOM_CONSOLE_TOKEN")).toBe(true);
    expect(isReservedMcpEnvName("FLYBOTS_SECRET")).toBe(true);
    expect(isReservedMcpEnvName("API_TOKEN")).toBe(false);

    expect(() => parseMcpServerConfig({
      serverId: "bad-env",
      label: "Bad",
      transport: "stdio",
      command: "node",
      secretEnvNames: ["VOXLOOM_MCP_TOKEN"],
    })).toThrow();
  });

  test("buildStdioMcpEnv strips VoxLoom/Flybots internal vars while keeping user env and secrets", () => {
    const built = buildStdioMcpEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/alice",
        VOXLOOM_CONSOLE_TOKEN: "secret-console",
        FLYBOTS_TOKEN: "secret-fly",
        EXECUTOR_SECRET: "secret-exec",
        NODE_OPTIONS: "--require /bad.js",
      },
      { STATIC_VAL: "yes" },
      { API_TOKEN: "sk-123456" },
    );
    expect(built.PATH).toBe("/usr/bin");
    expect(built.HOME).toBe("/Users/alice");
    expect(built.STATIC_VAL).toBe("yes");
    expect(built.API_TOKEN).toBe("sk-123456");
    expect(built.VOXLOOM_CONSOLE_TOKEN).toBeUndefined();
    expect(built.FLYBOTS_TOKEN).toBeUndefined();
    expect(built.EXECUTOR_SECRET).toBeUndefined();
    expect(built.NODE_OPTIONS).toBeUndefined();
  });

  test("StdioMcpClient spawns child, lists tools, calls tools, and closes cleanly", async () => {
    const { root } = tempPaths();
    const script = writeFakeStdioMcpScript(root);
    const client = new StdioMcpClient({
      serverId: "fake",
      command: process.execPath,
      args: [script],
      cwd: root,
      env: { STATIC_FLAG: "host-mode" },
      secretEnv: { API_TOKEN: "sk-stdio-secret-1234" },
      baseEnv: { ...process.env, VOXLOOM_TEST_SECRET: "must-strip", FLYBOTS_TEST_SECRET: "must-strip" },
    });
    try {
      const init = await client.initialize();
      expect(init?.serverInfo?.name).toBe("fake-stdio");
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["echo_env", "write_thing"]);
      const called = await client.callTool("echo_env", {});
      const parsed = JSON.parse(called.text) as { staticVal: string; hasSecret: boolean; leakedVox: string[] };
      expect(parsed).toEqual({ staticVal: "host-mode", hasSecret: true, leakedVox: [] });
      expect(client.redact("oops sk-stdio-secret-1234 happened")).toBe("oops [REDACTED] happened");
    } finally {
      await client.close();
    }
  });

  test("addStdioMcpServer stores secretEnv only in CredentialStore and refuses non-host-env create/mount", async () => {
    const { root, paths } = tempPaths();
    const script = writeFakeStdioMcpScript(root);
    const store = CredentialStore.open(paths.credentialsFile);
    const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null });
    try {
      const denied = await executeControlTool("add_stdio_mcp_server", {
        serverId: "local-1",
        label: "Local",
        command: process.execPath,
        args: [script],
      }, {
        principal: { userId: "alice", displayName: "Alice", preset: "management", channel: "chat" },
        service,
        settingsPaths: paths,
        allowStdioMcp: false,
        ownerConfirmed: true,
        ownedAgents: () => [],
        teams: () => [],
        agents: { list: () => [], get: () => null },
      });
      expect(denied.isError).toBe(true);
      expect((denied.payload as { code: string }).code).toBe("unavailable");

      const added = addStdioMcpServer(paths, store, {
        serverId: "local-1",
        label: "Local",
        command: process.execPath,
        args: [script],
        env: { STATIC_FLAG: "ok" },
        secretEnv: { API_TOKEN: "sk-stdio-secret-1234" },
        readOnly: false,
      });

      expect(added.transport).toBe("stdio");
      const rawSettings = readFileSync(join(paths.root, "settings.json"), "utf8");
      expect(rawSettings).not.toContain("sk-stdio-secret-1234");
      const saved = readSettings(paths).mcpServers[0]!;
      expect(saved).toMatchObject({ serverId: "local-1", transport: "stdio", secretEnvNames: ["API_TOKEN"] });

      const listed = listMcpServers(paths, store);
      expect(listed[0]?.transport).toBe("stdio");
      expect(listed[0]?.secretEnvNames).toEqual(["API_TOKEN"]);
      expect(listed[0]?.credential.state).toBe("configured");
      expect(mcpCredentialView(saved, store.getMcpCredential("local-1")).env?.find(item => item.name === "API_TOKEN")?.last4).toBe("1234");
      expect(mcpSecretEnvOf(saved, store.getMcpCredential("local-1"))).toEqual({ API_TOKEN: "sk-stdio-secret-1234" });

      expect(() => createMcpClient(store, saved)).toThrow(/host-env/u);

      const tested = await testMcpServer(paths, store, "local-1", { allowStdio: true });
      expect(tested.ok).toBe(true);
      if (tested.ok) expect(tested.tools).toHaveLength(2);

      const isolatedMount = createMcpMountHost({ paths, credentials: store, allowStdio: false });
      try {
        expect(isolatedMount.list(PLATFORM_OWNER_ACCOUNT_ID)).toEqual([]);
        expect(await isolatedMount.prepare({
          runRef: "r1",
          ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID,
          serverIds: ["local-1"],
          confirmation: { request: async () => "approved" },
        })).toBeNull();
      } finally {
        await isolatedMount.close();
      }

      const hostMount = createMcpMountHost({ paths, credentials: store, allowStdio: true });
      try {
        expect(hostMount.list(PLATFORM_OWNER_ACCOUNT_ID)).toHaveLength(1);
        const lease = await hostMount.prepare({
          runRef: "r2",
          ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID,
          serverIds: ["local-1"],
          confirmation: { request: async () => "approved" },
        });
        expect(lease).not.toBeNull();
        expect(lease!.grant.servers[0]?.serverId).toBe("local-1");
        await lease!.close();
      } finally {
        await hostMount.close();
      }

      // Legacy entries remain untouched in settings.
      writeSettings(paths, { mcpServers: [...readSettings(paths).mcpServers, { serverId: "h1", label: "H1", url: "https://mcp.example.com", createdAt: "2026-11-20T00:00:00.000Z" }] });
      expect(readSettings(paths).mcpServers.map(s => s.transport)).toEqual(["stdio", "streamable-http"]);
    } finally {
      service.close();
    }
  });
});
