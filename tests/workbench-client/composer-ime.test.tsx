import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { boot, logout, submitLogin } from "../../src/channels/workbench/client/state/actions.ts";
import { mockFetch, useClientDom } from "../helpers/workbench-client-app.tsx";
import { directAgent, sessionOf } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
type Api = (path: string, options?: { stream?: boolean }) => Promise<unknown>;
const starts: Api[] = [];
afterEach(() => { delete (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme; starts.length = 0; });

function stubBridge(result: () => Promise<unknown> = () => Promise.resolve(true)) {
  (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme = { start: (api: Api) => { starts.push(api); return result(); } };
}

const handler = (call: { path: string; method: string }) => {
  if (call.path.endsWith("/session")) return Response.json(sessionOf([directAgent("a", "甲"), directAgent("b", "乙")]));
  if (call.path.endsWith("/ime/config")) return Response.json({ mode: "off" });
  if (call.path.includes("/ime/index/")) return new Response("a\tb\n", { status: 200, headers: { "x-voxloom-ime-sha256": "abc" } });
  if (call.path === "/api/auth/v1/logout") return new Response(null, { status: 204 });
  if (call.path === "/api/auth/v1/login") return Response.json({ user: { userId: "alice" } });
  return Response.json({}, { status: 404 });
};

describe("the bridge to window.voxloomWorkbenchIme", () => {
  test("start runs once after sign-in with the page's api: JSON for plain calls, the raw Response for {stream:true}", async () => {
    stubBridge();
    const recorded = mockFetch(handler);
    await app.mount(recorded.fetch);
    expect(starts).toHaveLength(1);
    expect(typeof starts[0]).toBe("function");
    expect(await starts[0]!("/ime/config")).toEqual({ mode: "off" });
    expect(recorded.calls.at(-1)).toMatchObject({ path: "/api/workbench/v1/ime/config", method: "GET", credentials: "same-origin", cache: "no-store" });
    expect(recorded.calls.at(-1)!.headers["x-voxloom-account-id"]).toBe("alice");
    const response = await starts[0]!("/ime/index/pinyin?sha256=abc", { stream: true });
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).ok).toBe(true);
    expect(await (response as Response).text()).toBe("a\tb\n");
    expect((response as Response).headers.get("x-voxloom-ime-sha256")).toBe("abc");
  });

  test("a second boot, a logout and a new sign-in do not start it again", async () => {
    stubBridge();
    const recorded = mockFetch(handler);
    const runtime = await app.mount(recorded.fetch);
    await act(async () => { await boot(runtime.context, false); });
    await act(async () => { await logout(runtime.context); });
    await act(async () => { await submitLogin(runtime.context, { username: "alice", password: "x", displayName: "", token: "" }); });
    await app.settle();
    expect(runtime.store.getState().auth.phase).toBe("signed-in");
    expect(starts).toHaveLength(1);
  });

  test("a start that failed is offered again at the next boot", async () => {
    let fail = true;
    stubBridge(() => (fail ? Promise.reject(new Error("401")) : Promise.resolve(true)));
    const recorded = mockFetch(handler);
    const runtime = await app.mount(recorded.fetch);
    await app.settle();
    expect(starts).toHaveLength(1);
    fail = false;
    await act(async () => { await boot(runtime.context, false); });
    await app.settle();
    expect(starts).toHaveLength(2);
    await act(async () => { await boot(runtime.context, false); });
    expect(starts).toHaveLength(2);
  });

  test("operator sessions send the bearer token through the same function", async () => {
    stubBridge();
    const recorded = mockFetch((call) => (call.path.endsWith("/session") ? Response.json(sessionOf([], { operator: true, user: null })) : handler(call)));
    await app.mount(recorded.fetch, { url: "http://127.0.0.1/#token=root" });
    expect(starts).toHaveLength(1);
    await starts[0]!("/ime/config");
    expect(recorded.calls.at(-1)!.headers["Authorization"]).toBe("Bearer root");
    expect(recorded.calls.at(-1)!.headers["x-voxloom-account-id"]).toBeUndefined();
  });

  test("without the bundle nothing happens", async () => {
    const recorded = mockFetch(handler);
    const runtime = await app.mount(recorded.fetch);
    expect(runtime.store.getState().auth.phase).toBe("signed-in");
  });
});
