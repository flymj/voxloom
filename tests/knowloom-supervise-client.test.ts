import { afterEach, expect, spyOn, test } from "bun:test";
import * as runtimeCore from "@aerie/agent-core";

import { ensureKnowLoomTenant, stopKnowLoomTenant } from "../src/knowledge/supervise-client.ts";

const previousUrl = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
const previousToken = process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;

afterEach(() => {
  if (previousUrl === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = previousUrl;
  if (previousToken === undefined) delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  else process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = previousToken;
});

test("ensure posts to loopback supervise without returning the tenant token", async () => {
  const seen: { path: string; token: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({
        path: new URL(request.url).pathname,
        token: request.headers.get("x-knowloom-supervise-token"),
      });
      return Response.json({ url: "http://127.0.0.1:9/mcp/" });
    },
  });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = `http://127.0.0.1:${server.port}`;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  try {
    await ensureKnowLoomTenant("11111111-1111-4111-8111-111111111111");
    expect(seen).toEqual([{
      path: "/v1/tenants/11111111-1111-4111-8111-111111111111/ensure",
      token: "t".repeat(32),
    }]);
  } finally {
    server.stop(true);
  }
});

test("ensure ignores a non-loopback supervise URL", async () => {
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://10.0.0.8:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  await ensureKnowLoomTenant("11111111-1111-4111-8111-111111111111");
});

const accountId = "11111111-1111-4111-8111-111111111111";

test("concurrent ensures for an account share one supervisor request", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    requests += 1;
    entered.resolve();
    await release.promise;
    return new Response(null, { status: 204 });
  } });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const pending = Array.from({ length: 8 }, () => ensureKnowLoomTenant(accountId));
  try {
    await entered.promise;
    await Bun.sleep(30);
    expect(requests).toBe(1);
  } finally {
    release.resolve();
    await Promise.all(pending);
    server.stop(true);
  }
});

test("supervisor redirects never forward the supervisor token", async () => {
  const forwarded: string[] = [];
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    forwarded.push(request.headers.get("x-knowloom-supervise-token") ?? "missing");
    return new Response(null, { status: 204 });
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(target.url.href, 307) });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(forwarded).toEqual([]);
  } finally { server.stop(true); target.stop(true); }
});

test("transport errors do not expose request credentials", async () => {
  const secret = "private-supervisor-token";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://127.0.0.1:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = secret;
  const transport = spyOn(runtimeCore, "fetchDirectLoopback").mockRejectedValue(new Error(`request failed with ${secret}`));
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(warnings.mock.calls.flat().join("")).not.toContain(secret);
  } finally { transport.mockRestore(); warnings.mockRestore(); }
});

test("stop rejects malformed tenant identifiers before making a request", async () => {
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "http://127.0.0.1:8110";
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const transport = spyOn(runtimeCore, "fetchDirectLoopback").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await stopKnowLoomTenant("../../admin");
    expect(transport).not.toHaveBeenCalled();
  } finally { transport.mockRestore(); }
});

test("a stalled supervisor request ends at the five-second deadline", async () => {
  const release = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    await release.promise;
    return new Response(null, { status: 204 });
  } });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = server.url.origin;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = "t".repeat(32);
  const setTimeout = globalThis.setTimeout;
  let deadline = 0;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 5_000) { deadline = args[1]; return setTimeout(args[0], 20); }
    return setTimeout(...args);
  }, { __promisify__: setTimeout.__promisify__ }));
  const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await ensureKnowLoomTenant(accountId);
    expect(deadline).toBe(5_000);
    expect(warnings.mock.calls.flat().join("")).toContain("request timed out");
  } finally { release.resolve(); clock.mockRestore(); warnings.mockRestore(); server.stop(true); }
});

test("loopback supervisor credentials bypass inherited HTTP proxies", async () => {
  let supervisorCalls = 0;
  const proxyTokens: Array<string | null> = [];
  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    supervisorCalls += 1;
    return new Response(null, { status: 204 });
  } });
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    proxyTokens.push(request.headers.get("x-knowloom-supervise-token"));
    return new Response(null, { status: 204 });
  } });
  try {
    const modulePath = new URL("../src/knowledge/supervise-client.ts", import.meta.url).pathname;
    const child = Bun.spawn({
      cmd: [process.execPath, "--eval", `import { ensureKnowLoomTenant } from ${JSON.stringify(modulePath)}; await ensureKnowLoomTenant(${JSON.stringify(accountId)});`],
      env: {
        ...process.env,
        HTTP_PROXY: proxy.url.origin, HTTPS_PROXY: proxy.url.origin, ALL_PROXY: proxy.url.origin,
        http_proxy: proxy.url.origin, https_proxy: proxy.url.origin, all_proxy: proxy.url.origin,
        NO_PROXY: "", no_proxy: "",
        VOXLOOM_KNOWLOOM_SUPERVISE_URL: supervisor.url.origin,
        VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN: "private-supervisor-proxy-regression",
      },
      stdout: "ignore", stderr: "ignore",
    });
    expect(await child.exited).toBe(0);
    expect(proxyTokens).toEqual([]);
    expect(supervisorCalls).toBe(1);
  } finally { supervisor.stop(true); proxy.stop(true); }
});
