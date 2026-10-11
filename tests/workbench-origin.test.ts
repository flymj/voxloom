import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as app from "../src/app.ts";
import { WorkbenchAdapter, type WorkbenchListenOptions } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const password = "correct horse battery staple";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-workbench-origin-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(listen: WorkbenchListenOptions) {
  const paths = resolvePaths(temporaryRoot());
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials, registry, listen,
    accountWorkers: { ensure: async () => { throw new Error("No test worker"); }, reconcile: async () => {}, close: async () => {} },
    acceptInbound: async () => ({ inboxId: "unused", duplicate: false }),
  });
  cleanups.push(async () => {
    await adapter.disconnect(connection.connectionId);
    registry.close();
  });
  const invitation = registry.accounts().createInvitation({ maxUses: 2 });
  const registration = { username: "alice", password, invitationCode: invitation.code };
  return { adapter, connection, registration };
}

async function availablePort() {
  const probe = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

function post(endpoint: string, path: string, origin: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(new Request(`${endpoint}${path}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}

test("declared public origin enables registration on bind-all and ignores hostile origin headers", async () => {
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const value = fixture({ hostname: "0.0.0.0", port, publicOrigin: origin });
  await value.adapter.connect(value.connection);
  const registered = await post(origin, "/api/auth/v1/register", origin, value.registration);
  expect(registered.status).toBe(201);
  expect(new URL(value.adapter.openUrl()!).origin).toBe(origin);
  const setCookie = registered.headers.get("set-cookie")!;
  expect(setCookie).toContain("HttpOnly; SameSite=Strict");
  expect(setCookie).not.toContain("Secure");
  const cookie = setCookie.split(";")[0]!;
  const logout = await post(origin, "/api/auth/v1/logout", "https://hostile.example", {}, {
    cookie, host: "hostile.example", "x-forwarded-host": "hostile.example",
    "x-forwarded-proto": "https", forwarded: "host=hostile.example;proto=https",
  });
  expect(logout.status).toBe(204);
  const agent = { displayName: "My assistant", modelId: "fixture:model" };
  expect((await post(origin, "/api/user/v1/agents", origin, agent, { cookie })).status).toBe(404);
});

test("HTTPS public origin issues Secure cookies over a local proxy request", async () => {
  const port = await availablePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const origin = "https://workbench.example";
  const value = fixture({ hostname: "127.0.0.1", port, publicOrigin: `${origin}/` });
  await value.adapter.connect(value.connection);
  const registered = await post(endpoint, "/api/auth/v1/register", origin, value.registration);
  expect(registered.status).toBe(201);
  expect(registered.headers.get("set-cookie")).toContain("; Secure");
  expect(new URL(value.adapter.openUrl()!).origin).toBe(origin);
  expect((await post(endpoint, "/api/auth/v1/login", endpoint, { username: "alice", password })).status).toBe(200);
  const cookie = registered.headers.get("set-cookie")!.split(";")[0]!;
  const logout = await post(endpoint, "/api/auth/v1/logout", origin, {}, { cookie });
  expect(logout.status).toBe(204);
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0; Secure");
});

test("unconfigured loopback origin keeps registration and non-Secure cookies", async () => {
  const value = fixture({ hostname: "127.0.0.1", port: 0 });
  await value.adapter.connect(value.connection);
  const origin = new URL(value.adapter.openUrl()!).origin;
  const registered = await post(origin, "/api/auth/v1/register", origin, value.registration);
  expect(registered.status).toBe(201);
  expect(registered.headers.get("set-cookie")).not.toContain("Secure");
});

for (const publicOrigin of [
  "", "/relative", "workbench.example", "ftp://workbench.example", "https:workbench.example",
  "https://user:password@workbench.example", "https://user@workbench.example", "https://@workbench.example",
  "https://workbench.example/path", "https://workbench.example/./", "https://workbench.example/?query=1",
  "https://workbench.example?", "https://workbench.example/#fragment", "https://workbench.example#",
  " https://workbench.example", "https://workbench.example\n", "https://*.example", "http://0.0.0.0:8080",
  "http://0", "http://[::]:8080", "http://[0:0:0:0:0:0:0:0]",
]) {
  test(`invalid public origin ${JSON.stringify(publicOrigin)} is rejected before creating a listener`, async () => {
    const value = fixture({ hostname: "127.0.0.1", port: 0, publicOrigin });
    const serve = spyOn(Bun, "serve");
    try {
      await expect(value.adapter.connect(value.connection)).rejects.toThrow("public origin");
      expect(serve).not.toHaveBeenCalled();
      expect(value.adapter.openUrl()).toBeNull();
    } finally {
      serve.mockRestore();
    }
  });
}

test("AppHost forwards workbench publicOrigin to its listener", async () => {
  const paths = resolvePaths(temporaryRoot(), { VOXLOOM_CODING_EXECUTOR: "runtime" });
  const host = await app.AppHost.start(paths, {
    workbench: { hostname: "127.0.0.1", port: 0, publicOrigin: "https://workbench.example" },
  });
  try {
    expect(new URL(host.workbenchOpenUrl!).origin).toBe("https://workbench.example");
  } finally {
    await host.close();
  }
});

for (const command of ["app", "serve"]) {
  test(`CLI ${command} forwards --public-origin without changing bind options`, async () => {
    const root = temporaryRoot();
    const serve = spyOn(app, "serveApp").mockResolvedValue(undefined);
    try {
      const result = await runCli([
        "--data-dir", root, command,
        command === "app" ? "--host" : "--workbench-host", "0.0.0.0",
        command === "app" ? "--port" : "--workbench-port", "47823",
        "--public-origin", "https://workbench.example",
      ]);
      expect(result.code).toBe(0);
      expect(serve).toHaveBeenCalledTimes(1);
      expect(serve.mock.calls[0]![2]).toMatchObject({
        workbench: { hostname: "0.0.0.0", port: 47823, publicOrigin: "https://workbench.example" },
      });
    } finally {
      serve.mockRestore();
    }
  });
}

test("CLI help documents public origin for app and serve", async () => {
  const result = await runCli(["--help"]);
  for (const command of ["app", "serve"]) {
    expect(result.stdout.split("\n").find((line) => line.includes(`] ${command} [`))).toContain("[--public-origin ORIGIN]");
  }
});

test("workbench startup lines never carry the login token", () => {
  const token = "70dfc12de1d44286b32ef8b76c6e55dc";
  const lines = app.workbenchStartupLines(
    "VoxLoom workbench",
    `http://30.21.200.104:47823/#token=${token}`,
    "/home/flymj/.voxloom/data/console-token",
  );
  const joined = lines.join("\n");
  // The log is tailed, copied and backed up; the bearer token must never land
  // in it. The operator gets the origin plus a pointer to the 0600 token file.
  expect(joined).not.toContain(token);
  expect(joined).not.toContain("#token=70df");
  expect(lines[0]).toBe("VoxLoom workbench: http://30.21.200.104:47823/");
  expect(joined).toContain("/home/flymj/.voxloom/data/console-token");
});
