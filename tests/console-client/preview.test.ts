import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });
async function preview(upstream: string) {
  expect(await Bun.file(resolve(import.meta.dir, "../../scripts/lib/console-preview.ts")).exists()).toBe(true);
  const { startConsolePreview } = await import("../../scripts/lib/console-preview.ts");
  const server = await startConsolePreview({ upstream, assets: { html: "<main>Generated fixture</main>", css: "body{color:black}", js: "void 0;" } });
  stops.push(server.stop); return server;
}
function upstream(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  stops.push(async () => { await server.stop(true); }); return server.url.origin;
}

test("preview serves embedded assets with self-only CSP and no backend request", async () => {
  let calls = 0; const source = upstream(() => { calls++; return Response.json({}); }); const p = await preview(source);
  const html = await fetch(p.origin + "/"); expect(await html.text()).toBe("<main>Generated fixture</main>");
  expect(html.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(html.headers.get("content-security-policy")).not.toContain("unsafe-inline");
  // Cross-origin isolation headers must rehearse production (console-server.ts
  // SECURITY_HEADERS) exactly; only the CSP stays stricter in the preview.
  expect(html.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(html.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  const css = await fetch(p.origin + "/assets/console.css");
  expect(await css.text()).toBe("body{color:black}");
  expect(css.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(css.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(await (await fetch(p.origin + "/assets/console.js")).text()).toBe("void 0;"); expect(calls).toBe(0);
});

for (const url of ["https://example.com:47821", "http://192.168.1.2:47821", "http://user:pass@127.0.0.1:47821", "http://127.0.0.1:47821/path", "http://127.0.0.1:47821/?token=value", "http://127.0.0.1", "http://2130706433:47821", "http://127.1:47821", "http://0x7f000001:47821", "http://127.0.0.1:47821/a/..", "http://@127.0.0.1:47821"]) {
  test("preview rejects non-loopback or credential-bearing upstream " + url.replace("user:pass@", "[userinfo]@"), async () => { await expect(preview(url)).rejects.toThrow(); });
}

test("preview forwards account fences and cookies without inventing authority", async () => {
  const seen: Array<{ path: string; account: string | null; cookie: string | null; authorization: string | null; origin: string | null; extra: string | null }> = [];
  const source = upstream(request => { seen.push({ path: new URL(request.url).pathname, account: request.headers.get("x-voxloom-account-id"), cookie: request.headers.get("cookie"), authorization: request.headers.get("authorization"), origin: request.headers.get("origin"), extra: request.headers.get("x-unrelated") }); return new Response('{"operator":false}', { headers: { "content-type": "application/json", "set-cookie": "voxloom_session=fixture-session; HttpOnly; Path=/; SameSite=Strict" } }); });
  const p = await preview(source);
  const response = await fetch(p.origin + "/api/admin/v1/session", { headers: { cookie: "voxloom_session=fixture-session", "x-voxloom-account-id": "alice", "x-unrelated": "drop" } });
  expect(await response.json()).toEqual({ operator: false });
  expect(seen).toEqual([{ path: "/api/admin/v1/session", account: "alice", cookie: "voxloom_session=fixture-session", authorization: null, origin: source, extra: null }]);
  expect(response.headers.get("set-cookie")).toContain("HttpOnly"); expect(response.headers.get("cache-control")).toBe("no-store");
});

test("preview rejects foreign mutations before contacting upstream", async () => {
  let calls = 0; const source = upstream(() => { calls++; return Response.json({}); }); const p = await preview(source);
  expect((await fetch(p.origin + "/api/admin/v1/agents", { method: "POST", headers: { origin: "http://evil.invalid", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  expect((await fetch(p.origin + "/api/admin/v1/agents", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  expect((await fetch(p.origin + "/api/admin/v1/agents", { method: "POST", headers: { origin: p.origin, "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
  expect(calls).toBe(0);
});

test("preview forwards an explicit same-origin mutation with unchanged body and captured account", async () => {
  let received: unknown;
  const source = upstream(async request => { received = { method: request.method, body: await request.json(), account: request.headers.get("x-voxloom-account-id"), authorization: request.headers.get("authorization") }; return new Response(null, { status: 204 }); });
  const p = await preview(source);
  const response = await fetch(p.origin + "/api/auth/v1/logout", { method: "POST", headers: { origin: p.origin, "content-type": "application/json", "x-voxloom-account-id": "alice" }, body: "{}" });
  expect(response.status).toBe(204); expect(await response.text()).toBe(""); expect(received).toEqual({ method: "POST", body: {}, account: "alice", authorization: null });
});

test("preview does not follow upstream redirects or forward credentials to another destination", async () => {
  let destinationCalls = 0; const destination = upstream(() => { destinationCalls++; return Response.json({}); });
  const source = upstream(() => Response.redirect(destination, 302)); const p = await preview(source);
  const response = await fetch(p.origin + "/api/admin/v1/agents", { headers: { authorization: "Bearer fixture-only" } });
  expect(response.status).toBe(502); expect(destinationCalls).toBe(0); expect(await response.text()).not.toContain("fixture-only");
});

test("preview caps request bodies and rejects unsupported methods before upstream", async () => {
  let calls = 0; const source = upstream(() => { calls++; return Response.json({}); }); const p = await preview(source);
  const large = await fetch(p.origin + "/api/admin/v1/agents", { method: "POST", headers: { origin: p.origin, "content-type": "application/json" }, body: "x".repeat(1024 * 1024 + 1) });
  expect(large.status).toBe(413);
  expect((await fetch(p.origin + "/api/admin/v1/session", { method: "OPTIONS" })).status).toBe(405);
  expect(calls).toBe(0);
});

test("preview command arguments are explicit and importing it never starts a server", async () => {
  expect(await Bun.file(resolve(import.meta.dir, "../../scripts/preview-console.ts")).exists()).toBe(true);
  const { parsePreviewOptions } = await import("../../scripts/preview-console.ts");
  const pkg = await Bun.file(resolve(import.meta.dir, "../../package.json")).json();
  expect(pkg.scripts["console:preview"]).toBe("bun scripts/preview-console.ts");
  expect(parsePreviewOptions([])).toEqual({ upstream: "http://127.0.0.1:47821", port: 47825 });
  expect(parsePreviewOptions(["--port", "47826", "--upstream", "http://127.0.0.1:49000"])).toEqual({ upstream: "http://127.0.0.1:49000", port: 47826 });
  for (const args of [["--port"], ["--port", "-1"], ["--port", "65536"], ["--unknown", "x"], ["--port", "1234", "--port", "1235"]]) expect(() => parsePreviewOptions(args)).toThrow();
});

test("preview rejects retired legacy and unknown routes without redirects", async () => {
  let calls = 0;
  const source = upstream(() => { calls++; return Response.json({}); }); const p = await preview(source);
  const response = await fetch(p.origin + "/legacy?token=ignored", { redirect: "manual" });
  expect(response.status).toBe(404); expect(response.headers.get("location")).toBeNull();
  expect((await fetch(p.origin + "/outside")).status).toBe(404);
  expect((await fetch(p.origin + "/api/workbench/v1/session")).status).toBe(404);
  expect(calls).toBe(0);
});
