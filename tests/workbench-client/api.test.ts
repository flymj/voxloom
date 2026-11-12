import { describe, expect, test } from "bun:test";

import { createWorkbenchApi, isAbortError, WorkbenchApiError, type ApiHost } from "../../src/channels/workbench/client/transport/api.ts";
import { mockFetch } from "../helpers/workbench-client-app.tsx";

function host(over: Partial<ApiHost> & { state?: { mode: "account" | "operator"; token: string; account: string | null; generation: number } } = {}) {
  const state = over.state ?? { mode: "account" as const, token: "", account: "alice", generation: 0 };
  const events: string[] = [];
  const value: ApiHost = {
    mode: () => state.mode,
    token: () => state.token,
    accountId: () => state.account,
    generation: () => state.generation,
    unauthorized: (mode, message) => { events.push(`401:${mode}:${message}`); state.generation += 1; },
    accountChanged: (message) => { events.push(`409:${message}`); state.generation += 1; },
    ...over,
  };
  return { value, state, events };
}

describe("workbench api", () => {
  test("account mode: base path, credentials, no-store, account header, no bearer", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({ ok: 1 }));
    const { value } = host({ state: { mode: "account", token: "ignored", account: "alice", generation: 0 } });
    const api = createWorkbenchApi(value, { fetch });
    expect(await api.request<{ ok: number }>("/session")).toEqual({ ok: 1 });
    expect(calls[0]).toMatchObject({ path: "/api/workbench/v1/session", method: "GET", credentials: "same-origin", cache: "no-store" });
    expect(calls[0]!.headers).toEqual({ "x-voxloom-account-id": "alice" });
  });

  test("operator mode sends only the bearer token; JSON content type on bodies", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({}));
    const { value } = host({ state: { mode: "operator", token: "root", account: "alice", generation: 0 } });
    const api = createWorkbenchApi(value, { fetch });
    await api.request("/threads", { method: "POST", body: { agentId: "a" } });
    expect(calls[0]!.headers).toEqual({ Authorization: "Bearer root", "Content-Type": "application/json" });
    expect(calls[0]!.body).toEqual({ agentId: "a" });
    expect(calls[0]!.method).toBe("POST");
  });

  test("absolute /api/ paths are not re-prefixed; an explicit account id overrides the store", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({}));
    const { value } = host({ state: { mode: "account", token: "", account: null, generation: 0 } });
    const api = createWorkbenchApi(value, { fetch });
    await api.request("/api/auth/v1/logout", { method: "POST", body: {}, accountId: "bob" });
    expect(calls[0]!.path).toBe("/api/auth/v1/logout");
    expect(calls[0]!.headers["x-voxloom-account-id"]).toBe("bob");
    expect(calls[0]!.body).toEqual({});
  });

  test("baseUrl is prepended for non-browser callers", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({}));
    const api = createWorkbenchApi(host().value, { fetch, baseUrl: "http://127.0.0.1:9" });
    await api.request("/session");
    expect(calls[0]!.path).toBe("http://127.0.0.1:9/api/workbench/v1/session");
  });

  test("401 signs out with the mode's message", async () => {
    for (const [mode, text] of [["account", "登录已失效，或帐号密码不正确，请重新登录"], ["operator", "访问令牌无效或已失效"]] as const) {
      const { value, events } = host({ state: { mode, token: "t", account: "alice", generation: 0 } });
      const { fetch } = mockFetch(() => Response.json({}, { status: 401 }));
      const error = await createWorkbenchApi(value, { fetch }).request("/session").catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkbenchApiError);
      expect(error).toMatchObject({ status: 401, message: text });
      expect(events).toEqual([`401:${mode}:${text}`]);
    }
  });

  test("409 account_changed clears the session; another 409 is an ordinary error", async () => {
    const changed = host();
    const first = await createWorkbenchApi(changed.value, { fetch: mockFetch(() => Response.json({ code: "account_changed" }, { status: 409 })).fetch })
      .request("/conversations/a/events", { }).catch((cause: unknown) => cause);
    expect(first).toMatchObject({ status: 409, code: "account_changed", message: "帐号已在其他窗口切换，请刷新或重新登录后继续。" });
    expect(changed.events).toHaveLength(1);
    const plain = host();
    const second = await createWorkbenchApi(plain.value, { fetch: mockFetch(() => Response.json({ code: "x", message: "busy" }, { status: 409 })).fetch })
      .request("/threads").catch((cause: unknown) => cause);
    expect(second).toMatchObject({ status: 409, message: "busy", code: "x" });
    expect(plain.events).toEqual([]);
  });

  test("account error codes get their own wording, others fall back to the server message", async () => {
    const cases: Array<[number, Record<string, string>, string]> = [
      [409, { code: "USERNAME_TAKEN", message: "Username is unavailable." }, "用户名已被使用，请换一个"],
      [400, { code: "INVALID_INPUT", message: "Invalid account input." }, "请检查输入：用户名需为 3–64 位字母、数字、下划线、点或连字符，密码需为 10–256 个字符"],
      [400, { code: "INVALID_CREDENTIALS", message: "x" }, "用户名或密码不正确"],
      [429, { code: "rate_limited", message: "Too many attempts. Try again later." }, "尝试次数过多，请稍后再试"],
      [500, { message: "boom" }, "boom"],
      [500, {}, "请求失败"],
    ];
    for (const [status, payload, text] of cases) {
      const error = await createWorkbenchApi(host().value, { fetch: mockFetch(() => Response.json(payload, { status })).fetch }).request("/x").catch((cause: unknown) => cause);
      expect(error).toMatchObject({ status, message: text });
    }
  });

  test("a body that is not JSON still yields a typed error", async () => {
    const { fetch } = mockFetch(() => new Response("<html>", { status: 502 }));
    const error = await createWorkbenchApi(host().value, { fetch }).request("/x").catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 502, message: "请求失败" });
  });

  test("a response that arrives after the session was cleared is dropped, in every phase", async () => {
    let finish!: (response: Response) => void;
    const slow = host();
    const { fetch } = mockFetch(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const pending = createWorkbenchApi(slow.value, { fetch }).request("/session");
    slow.state.generation += 1;
    finish(Response.json({ user: "former" }));
    const error = await pending.catch((cause: unknown) => cause);
    expect(isAbortError(error)).toBe(true);

    const parsing = host();
    let release!: (value: object) => void;
    const delayed = createWorkbenchApi(parsing.value, {
      fetch: (async () => ({ status: 200, ok: true, json: () => new Promise((resolve) => { release = resolve; }) })) as unknown as typeof fetch,
    }).request("/session");
    await Promise.resolve();
    await Promise.resolve();
    parsing.state.generation += 1;
    release({ user: "former" });
    expect(isAbortError(await delayed.catch((cause: unknown) => cause))).toBe(true);

    const failing = host();
    const rejected = createWorkbenchApi(failing.value, { fetch: (async () => { failing.state.generation += 1; throw new Error("network"); }) as unknown as typeof fetch }).request("/x");
    expect(isAbortError(await rejected.catch((cause: unknown) => cause))).toBe(true);
  });

  test("a late 401 of a former session does not sign the next one out", async () => {
    let finish!: (response: Response) => void;
    const state = host();
    const { fetch } = mockFetch(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const pending = createWorkbenchApi(state.value, { fetch }).request("/session");
    state.state.generation += 1;
    finish(Response.json({}, { status: 401 }));
    expect(isAbortError(await pending.catch((cause: unknown) => cause))).toBe(true);
    expect(state.events).toEqual([]);
  });

  test("stream mode returns the Response; call() has the shape the IME bundle expects", async () => {
    const { fetch, calls } = mockFetch((call) => (call.path.includes("/ime/index") ? new Response("index-bytes") : Response.json({ config: true })));
    const api = createWorkbenchApi(host().value, { fetch });
    const response = (await api.call("/ime/index/pinyin?sha256=abc", { stream: true })) as Response;
    expect(response).toBeInstanceOf(Response);
    expect(await response.text()).toBe("index-bytes");
    expect(await api.call("/ime/config")).toEqual({ config: true });
    expect(calls.map((call) => call.path)).toEqual(["/api/workbench/v1/ime/index/pinyin?sha256=abc", "/api/workbench/v1/ime/config"]);
    expect(await (await api.stream("/ime/index/x")).text()).toBe("index-bytes");
  });

  test("a failing stream request throws instead of returning a body", async () => {
    const { fetch } = mockFetch(() => Response.json({ message: "gone" }, { status: 404 }));
    const error = await createWorkbenchApi(host().value, { fetch }).stream("/conversations/a/events").catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 404, message: "gone" });
  });
});
