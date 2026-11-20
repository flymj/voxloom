import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempRoot(prefix = "vlnwu-"): string {
  const dir = realpathSync(mkdtempSync(join("/tmp", prefix)));
  cleanups.push(() => removeAccountTestRoot(dir));
  return dir;
}

test("startAdminConsole serveWebUi:false disables Console/Workbench UI routes and login links while keeping Agent API and MCP alive", async () => {
  const root = tempRoot();
  const paths = resolvePaths(root);
  const host = await startAdminConsole({
    paths,
    hostname: "127.0.0.1",
    port: 0,
    registration: "closed",
    serveWebUi: false,
  });
  cleanups.push(() => host.stop());

  for (const pathname of ["/", "/assets/console.css", "/assets/console.js", "/workbench", "/workbench/team", "/login/link/fake-token"]) {
    const res = await fetch(`${host.origin}${pathname}`);
    expect(res.status, pathname).toBe(404);
  }
  const loginLinkPost = await fetch(`${host.origin}/api/admin/v1/personal-login-link`, {
    method: "POST",
    headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(loginLinkPost.status).toBe(404);

  const meta = await fetch(`${host.origin}/api/agent/v1/meta`);
  expect(meta.status).toBe(200);
  const metaJson = (await meta.json()) as { api: { agent: { major: number } }; capabilities: Record<string, unknown> };
  expect(metaJson.api.agent.major).toBe(1);
  expect(metaJson.capabilities.providers).toBe(true);
  expect(metaJson.capabilities.schedules).toBe(true);

  const mcpUnauth = await fetch(`${host.origin}/api/mcp/v1`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  expect(mcpUnauth.status).not.toBe(404);
});

test("startAdminConsole respects VOXLOOM_NO_WEB_UI=1 when serveWebUi option is omitted", async () => {
  const previous = process.env.VOXLOOM_NO_WEB_UI;
  process.env.VOXLOOM_NO_WEB_UI = "1";
  cleanups.push(() => {
    if (previous === undefined) delete process.env.VOXLOOM_NO_WEB_UI;
    else process.env.VOXLOOM_NO_WEB_UI = previous;
  });

  const root = tempRoot("voxloom-nowebui-env-");
  const host = await startAdminConsole({ paths: resolvePaths(root), hostname: "127.0.0.1", port: 0 });
  cleanups.push(() => host.stop());

  expect((await fetch(`${host.origin}/`)).status).toBe(404);
  expect((await fetch(`${host.origin}/assets/console.js`)).status).toBe(404);
  expect((await fetch(`${host.origin}/api/agent/v1/meta`)).status).toBe(200);
});

test("runUp with serveWebUi:false and VOXLOOM_NO_WEB_UI=1 hides console URL, disables Web UI, and serves /api/agent/v1/meta", async () => {
  const root = tempRoot("voxloom-up-nowebui-");
  const paths = resolvePaths(root);
  const output: string[] = [];
  const errors: string[] = [];
  let stop!: () => void;
  const shutdown = new Promise<void>((resolve) => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();

  const done = runUp({
    paths,
    port: 0,
    serveWebUi: false,
    env: { ...process.env, VOXLOOM_NO_WEB_UI: "1" },
    shutdown: () => shutdown,
    out: (text) => output.push(text),
    err: (text) => errors.push(text),
    onReady: (value) => ready.resolve(value),
  });
  cleanups.push(async () => {
    stop();
    await done.catch(() => {});
  });
  void done.then((result) => {
    if (result.code !== UP_EXIT.ok) ready.reject(new Error(`up exited ${result.code}: ${errors.join("")}`));
  });

  const report = await ready.promise;
  expect((await fetch(`${report.origin}/`)).status).toBe(404);
  expect((await fetch(`${report.origin}/assets/console.css`)).status).toBe(404);
  expect((await fetch(`${report.origin}/workbench`)).status).toBe(404);
  expect((await fetch(`${report.origin}/api/agent/v1/meta`)).status).toBe(200);
  const printed = output.join("");
  expect(printed).toContain("web ui:   disabled");
  expect(printed).not.toContain("/#token=");

  stop();
  expect((await done).code).toBe(UP_EXIT.ok);
});
