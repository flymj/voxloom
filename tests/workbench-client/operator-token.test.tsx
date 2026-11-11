import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { setAuthScreen, submitLogin } from "../../src/channels/workbench/client/state/actions.ts";
import { mockFetch, useClientDom } from "../helpers/workbench-client-app.tsx";
import { directAgent, sessionOf } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
const KEY = "voxloom.workbench.token";
type Start = (api: unknown) => Promise<unknown>;
const seen: Array<string | null> = [];
afterEach(() => { delete (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme; seen.length = 0; });

/** The bridge reads the stored token the moment it starts, as the IME bundle does for its own requests. */
function bridge(): void {
  const start: Start = () => { seen.push(app.dom().window.localStorage.getItem(KEY)); return Promise.resolve(true); };
  (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme = { start };
}
const operatorSession = () => sessionOf([directAgent("a", "甲"), directAgent("b", "乙")], { operator: true, user: null });

describe("the operator token and the IME bundle", () => {
  test("a token from the URL hash is in localStorage by the time the bundle starts", async () => {
    bridge();
    await app.mount(mockFetch((call) => (call.path.endsWith("/session") ? Response.json(operatorSession()) : Response.json({}, { status: 404 }))).fetch, { url: "http://127.0.0.1/#token=root" });
    expect(seen).toEqual(["root"]);
    expect(app.dom().window.localStorage.getItem(KEY)).toBe("root");
  });

  test("a token typed on the operator screen is stored before the bundle starts", async () => {
    bridge();
    const runtime = await app.mount(mockFetch((call) => (call.headers["Authorization"] === "Bearer typed" && call.path.endsWith("/session") ? Response.json(operatorSession()) : Response.json({}, { status: 401 }))).fetch);
    expect(seen).toEqual([]);
    act(() => setAuthScreen(runtime.context, "operator"));
    await act(async () => { await submitLogin(runtime.context, { username: "", password: "", displayName: "", token: " typed " }); });
    await app.settle();
    expect(seen).toEqual(["typed"]);
    expect(app.dom().window.localStorage.getItem(KEY)).toBe("typed");
  });

  test("a rejected token is never stored and the bundle never starts", async () => {
    bridge();
    await app.mount(mockFetch(() => Response.json({ code: "unauthorized" }, { status: 401 })).fetch, { url: "http://127.0.0.1/#token=wrong" });
    expect(seen).toEqual([]);
    expect(app.dom().window.localStorage.getItem(KEY)).toBeNull();
  });

  test("an account session leaves the key alone", async () => {
    bridge();
    await app.mount(mockFetch((call) => (call.path.endsWith("/session") ? Response.json(sessionOf([])) : Response.json({}, { status: 404 }))).fetch);
    expect(seen).toEqual([null]);
    expect(app.dom().window.localStorage.getItem(KEY)).toBeNull();
  });
});
