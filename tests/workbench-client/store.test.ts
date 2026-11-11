import { describe, expect, test } from "bun:test";

import {
  authenticationBody,
  boot,
  logout,
  openAgent,
  reportError,
  restoreSession,
  setAuthScreen,
  submitLogin,
  toggleRail,
} from "../../src/channels/workbench/client/state/actions.ts";
import { createWorkbenchRuntime } from "../../src/channels/workbench/client/state/StoreProvider.tsx";
import {
  activeAgent,
  activeConversation,
  conversationBusy,
  createWorkbenchStore,
  initialState,
  reducer,
  type WorkbenchState,
} from "../../src/channels/workbench/client/state/store.ts";
import { WorkbenchApiError } from "../../src/channels/workbench/client/transport/api.ts";
import type { OpenedThread, SessionAgent, SessionResponse, WorkbenchWorkspaceView } from "../../src/channels/workbench/client/transport/types.ts";
import { ALICE, mockFetch, useClientDom, type FetchCall } from "../helpers/workbench-client-app.tsx";

const dom = useClientDom();
const WORKSPACE: WorkbenchWorkspaceView = { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] };

function direct(id: string, name = id): SessionAgent {
  return { agentId: id, displayName: name, conversationId: `agent:${id}`, installationId: null, taskMode: "conversation", installationRevision: null, lastMessage: null, workspace: WORKSPACE };
}
function sessionOf(agents: SessionAgent[], over: Partial<SessionResponse> = {}): SessionResponse {
  return { connectionId: "c1", user: ALICE, operator: false, agents, teams: [], ...over };
}
function thread(id: string, over: Partial<OpenedThread> = {}): OpenedThread {
  return { conversationId: `agent:${id}`, installationId: `inst-${id}`, messages: [], taskMode: "private_task", installationRevision: 3, busy: null, task: null, stream: null, workspace: WORKSPACE, ...over };
}

type Routes = Record<string, (call: FetchCall) => Response | Promise<Response>>;
function runtimeFor(routes: Routes) {
  const recorded = mockFetch((call) => {
    const route = routes[`${call.method} ${call.path.replace("/api/workbench/v1", "")}`];
    return route ? route(call) : Response.json({ code: "not_found", message: "no route" }, { status: 404 });
  });
  const runtime = createWorkbenchRuntime(createWorkbenchStore(), { fetch: recorded.fetch });
  const calls = new Proxy(recorded.calls, { get: (list, key) => (key === "at" || key === "length" || typeof key === "symbol" || /^\d+$/.test(String(key)) || key in Array.prototype ? Reflect.get(list.filter((call) => !call.path.includes("/conversations/")), key) : undefined) });
  return { ...runtime, calls };
}

describe("reducer", () => {
  test("session/loaded sets mode and user from the response and drops a selection that no longer exists", () => {
    dom.dom();
    const base: WorkbenchState = { ...initialState(), activeAgentId: "gone", activeTeamId: "t" };
    const next = reducer(base, { type: "session/loaded", session: sessionOf([direct("a")], { sharingAvailable: true, consoleOrigin: "https://c.example/" }) });
    expect(next.auth).toMatchObject({ phase: "signed-in", mode: "account", token: "", user: ALICE });
    expect(next.session).toMatchObject({ connectionId: "c1", sharingAvailable: true, consoleOrigin: "https://c.example/" });
    expect(next.activeAgentId).toBeNull();
    expect(next.activeTeamId).toBeNull();
    const kept = reducer({ ...next, activeAgentId: "a" }, { type: "session/loaded", session: sessionOf([direct("a")]) });
    expect(kept.activeAgentId).toBe("a");
    const operator = reducer({ ...initialState(), auth: { ...initialState().auth, token: "root", mode: "operator" } }, { type: "session/loaded", session: sessionOf([], { operator: true, user: null }) });
    expect(operator.auth).toMatchObject({ mode: "operator", token: "root", user: null });
  });

  test("thread/opened stores the conversation by id and teaches the session entry", () => {
    const loaded = reducer(initialState(), { type: "session/loaded", session: sessionOf([direct("a")]) });
    const next = reducer(loaded, { type: "thread/opened", agentId: "a", teamId: "t1", thread: thread("a", { messages: [{ messageId: "m", direction: "inbound", actorId: "x", actorDisplayName: "x", text: "hi", messageType: "text", occurredAt: 1 }] }) });
    expect(next.activeAgentId).toBe("a");
    expect(next.activeTeamId).toBe("t1");
    expect(Object.keys(next.conversations)).toEqual(["agent:a"]);
    expect(next.conversations["agent:a"]).toMatchObject({ loaded: true, taskMode: "private_task", installationRevision: 3, stream: null, busy: null, task: null });
    expect(next.session!.agents[0]).toMatchObject({ installationId: "inst-a", taskMode: "private_task", installationRevision: 3 });
    expect(activeAgent(next)?.agentId).toBe("a");
    expect(activeConversation(next)?.messages).toHaveLength(1);
  });

  test("session/cleared bumps both fences, drops everything and keeps the folds", () => {
    let state = reducer(initialState(), { type: "session/loaded", session: sessionOf([direct("a")]) });
    state = reducer(state, { type: "rail/toggle", kind: "sections", id: "rooms" });
    state = reducer(state, { type: "rail/filter", filter: "x" });
    state = reducer(state, { type: "rail/drawer", open: true });
    state = reducer(state, { type: "toast/show", text: "boom" });
    const cleared = reducer(state, { type: "session/cleared", screen: "operator", error: "bye" });
    expect(cleared.generation).toBe(state.generation + 1);
    expect(cleared.selection).toBe(state.selection + 1);
    expect(cleared.session).toBeNull();
    expect(cleared.auth).toMatchObject({ phase: "signed-out", screen: "operator", error: "bye", user: null, token: "", mode: "account", busy: false });
    expect(cleared.rail).toEqual({ filter: "", collapsed: { sections: ["rooms"], teams: [] }, drawerOpen: false });
    expect(cleared.toast).toBeNull();
    expect(reducer(cleared, { type: "session/cleared" }).auth.screen).toBe("operator");
  });

  test("toast ids are unique and a stale dismissal is ignored", () => {
    let state = reducer(initialState(), { type: "toast/show", text: "a" });
    const first = state.toast!.id;
    state = reducer(state, { type: "toast/show", text: "b" });
    expect(state.toast!.id).not.toBe(first);
    expect(reducer(state, { type: "toast/dismiss", id: first })).toBe(state);
    expect(reducer(state, { type: "toast/dismiss", id: state.toast!.id }).toast).toBeNull();
  });

  test("rail/toggle folds and unfolds", () => {
    let state = reducer(initialState(), { type: "rail/toggle", kind: "teams", id: "t1" });
    expect(state.rail.collapsed.teams).toEqual(["t1"]);
    state = reducer(state, { type: "rail/toggle", kind: "teams", id: "t1" });
    expect(state.rail.collapsed.teams).toEqual([]);
  });

  test("conversationBusy: a task, an activity label, or a stream without a visible answer", () => {
    const base = { messages: [], stream: null, busy: null, task: null, submitting: false, approving: {}, localSeq: 0, taskMode: "conversation" as const, installationRevision: null, workspace: null, loaded: true };
    expect(conversationBusy(null)).toBe(false);
    expect(conversationBusy(base)).toBe(false);
    expect(conversationBusy({ ...base, busy: { label: "x", since: 1 } })).toBe(true);
    expect(conversationBusy({ ...base, task: { requestId: "r", state: "running", since: 1, step: "" } })).toBe(true);
    expect(conversationBusy({ ...base, stream: { streamId: "s", content: "  " } })).toBe(true);
    expect(conversationBusy({ ...base, stream: { streamId: "s", content: "正在整理答案…" } })).toBe(true);
    expect(conversationBusy({ ...base, stream: { streamId: "s", content: "partial" } })).toBe(false);
  });
});

describe("session restore", () => {
  test("cookie mode asks /session without credentials of its own, ignoring a stored operator token", async () => {
    dom.dom().window.localStorage.setItem("voxloom.workbench.token", "legacy-operator");
    const { store, context, calls } = runtimeFor({ "GET /session": () => Response.json(sessionOf([direct("a"), direct("b")])) });
    await restoreSession(context);
    expect(calls[0]).toMatchObject({ path: "/api/workbench/v1/session", credentials: "same-origin" });
    expect(calls[0]!.headers).toEqual({});
    const state = store.getState();
    expect(state.auth).toMatchObject({ phase: "signed-in", mode: "account", busy: false, user: ALICE });
    expect(state.session!.agents).toHaveLength(2);
    expect(state.activeAgentId).toBeNull();
  });

  test("a hash token is captured, removed from the address and used as a bearer; it is stored only after success", async () => {
    const window = dom.dom().window;
    window.happyDOM.setURL("http://127.0.0.1/app?x=1#token=abc123");
    const { store, context, calls } = runtimeFor({ "GET /session": () => Response.json(sessionOf([], { operator: true, user: null })) });
    await restoreSession(context);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/app?x=1");
    expect(calls[0]!.headers).toEqual({ Authorization: "Bearer abc123" });
    expect(store.getState().auth).toMatchObject({ phase: "signed-in", mode: "operator", token: "abc123", user: null });
    expect(window.localStorage.getItem("voxloom.workbench.token")).toBe("abc123");
  });

  test("a rejected hash token is not stored and says so; the stored one is dropped", async () => {
    const window = dom.dom().window;
    window.localStorage.setItem("voxloom.workbench.token", "old");
    window.happyDOM.setURL("http://127.0.0.1/#token=bad");
    const { store, context } = runtimeFor({ "GET /session": () => Response.json({}, { status: 401 }) });
    await restoreSession(context);
    expect(window.localStorage.getItem("voxloom.workbench.token")).toBeNull();
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", screen: "operator", error: "访问令牌无效或已失效", busy: false });
  });

  test("a first visit without a session lands on the account login without an error", async () => {
    const { store, context } = runtimeFor({ "GET /session": () => Response.json({}, { status: 401 }) });
    await restoreSession(context);
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", screen: "login", busy: false });
    expect(store.getState().auth.error).toBeUndefined();
  });

  test("another failure is shown on the login screen", async () => {
    const { store, context } = runtimeFor({ "GET /session": () => Response.json({ message: "worker down" }, { status: 503 }) });
    await restoreSession(context);
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", error: "worker down" });
  });

  test("one Agent is opened at once; several are not", async () => {
    const one = runtimeFor({
      "GET /session": () => Response.json(sessionOf([direct("solo")])),
      "POST /threads": () => Response.json(thread("solo")),
    });
    await restoreSession(one.context);
    expect(one.store.getState().activeAgentId).toBe("solo");
    expect(one.calls.map((call) => call.path)).toEqual(["/api/workbench/v1/session", "/api/workbench/v1/threads"]);
    expect(one.calls[1]!.headers).toEqual({ "x-voxloom-account-id": "alice", "Content-Type": "application/json" });
  });

  test("a stale restore never touches the session that replaced it", async () => {
    let finish!: (response: Response) => void;
    const { store, context } = runtimeFor({ "GET /session": () => new Promise<Response>((resolve) => { finish = resolve; }) });
    const pending = restoreSession(context);
    store.dispatch({ type: "session/cleared", screen: "register" });
    store.dispatch({ type: "auth/attempt", mode: "account", token: "", restoring: false });
    finish(Response.json(sessionOf([direct("a")])));
    await pending;
    expect(store.getState().session).toBeNull();
    expect(store.getState().auth).toMatchObject({ screen: "register", busy: true, user: null });
  });

  test("the IME bridge starts after a session loads", async () => {
    const started: unknown[] = [];
    (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme = { start: async (api: unknown) => { started.push(api); } };
    try {
      const { context } = runtimeFor({ "GET /session": () => Response.json(sessionOf([])) });
      await boot(context, false);
      expect(started).toHaveLength(1);
      expect(typeof started[0]).toBe("function");
    } finally {
      delete (globalThis as { voxloomWorkbenchIme?: unknown }).voxloomWorkbenchIme;
    }
  });
});

describe("login, register and logout", () => {
  const values = { username: " alice ", password: "private-password", displayName: " Alice ", token: "" };

  test("authenticationBody trims and omits a blank display name outside registration", () => {
    expect(authenticationBody(values, "register")).toEqual({ username: "alice", password: "private-password", displayName: "Alice" });
    expect(authenticationBody({ ...values, displayName: " " }, "register")).toEqual({ username: "alice", password: "private-password" });
    expect(authenticationBody(values, "login")).toEqual({ username: "alice", password: "private-password" });
  });

  test("register posts the shared auth contract, then opens the session; no secret is stored", async () => {
    const { store, context, calls } = runtimeFor({
      "POST /api/auth/v1/register": () => Response.json({ user: ALICE }, { status: 201 }),
      "GET /session": () => Response.json(sessionOf([])),
    });
    setAuthScreen(context, "register");
    await submitLogin(context, values);
    expect(calls[0]).toMatchObject({ path: "/api/auth/v1/register", method: "POST", credentials: "same-origin", body: { username: "alice", password: "private-password", displayName: "Alice" } });
    expect(calls.every((call) => !("Authorization" in call.headers))).toBe(true);
    expect(store.getState().auth).toMatchObject({ phase: "signed-in", user: ALICE, busy: false });
    expect(dom.dom().window.localStorage.length).toBe(0);
  });

  test("a registration password under ten characters is refused before any request", async () => {
    const { store, context, calls } = runtimeFor({});
    setAuthScreen(context, "register");
    await submitLogin(context, { ...values, password: "123456789" });
    expect(calls).toEqual([]);
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", error: "密码至少需要 10 个字符", busy: false });
  });

  test("login posts to /login; bad credentials show the sign-in expired wording of a 401, taken names their own", async () => {
    const bad = runtimeFor({ "POST /api/auth/v1/login": () => Response.json({ code: "INVALID_CREDENTIALS", message: "Invalid username or password." }, { status: 401 }) });
    await submitLogin(bad.context, values);
    expect(bad.calls[0]!.path).toBe("/api/auth/v1/login");
    expect(bad.store.getState().auth).toMatchObject({ phase: "signed-out", busy: false, error: "登录已失效，或帐号密码不正确，请重新登录" });
    const taken = runtimeFor({ "POST /api/auth/v1/register": () => Response.json({ code: "USERNAME_TAKEN", message: "x" }, { status: 409 }) });
    setAuthScreen(taken.context, "register");
    await submitLogin(taken.context, values);
    expect(taken.store.getState().auth.error).toBe("用户名已被使用，请换一个");
    const invalid = runtimeFor({ "POST /api/auth/v1/login": () => Response.json({ code: "INVALID_INPUT", message: "x" }, { status: 400 }) });
    await submitLogin(invalid.context, values);
    expect(invalid.store.getState().auth.error).toContain("3–64");
    const limited = runtimeFor({ "POST /api/auth/v1/login": () => Response.json({ code: "rate_limited", message: "Too many attempts. Try again later." }, { status: 429 }) });
    await submitLogin(limited.context, values);
    expect(limited.store.getState().auth.error).toBe("尝试次数过多，请稍后再试");
  });

  test("operator screen: the token authenticates /session and is stored once it works", async () => {
    const { store, context, calls } = runtimeFor({ "GET /session": () => Response.json(sessionOf([], { operator: true, user: null })) });
    setAuthScreen(context, "operator");
    await submitLogin(context, { ...values, token: " root-token " });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers).toEqual({ Authorization: "Bearer root-token" });
    expect(store.getState().auth).toMatchObject({ mode: "operator", token: "root-token", phase: "signed-in" });
    expect(dom.dom().window.localStorage.getItem("voxloom.workbench.token")).toBe("root-token");
  });

  test("switching to the operator screen offers the stored token; switching back does not", () => {
    dom.dom().window.localStorage.setItem("voxloom.workbench.token", "kept");
    const { store, context } = runtimeFor({});
    setAuthScreen(context, "operator");
    expect(store.getState().auth).toMatchObject({ screen: "operator", draftToken: "kept" });
    setAuthScreen(context, "login");
    expect(store.getState().auth).toMatchObject({ screen: "login", draftToken: "" });
  });

  test("logout purges the session and token at once, then invalidates the cookie bound to the former account", async () => {
    dom.dom().window.localStorage.setItem("voxloom.workbench.token", "root");
    const { store, context, calls } = runtimeFor({
      "GET /session": () => Response.json(sessionOf([direct("a"), direct("b")])),
      "POST /api/auth/v1/logout": () => new Response(null, { status: 204 }),
    });
    await restoreSession(context);
    const pending = logout(context);
    expect(store.getState().session).toBeNull();
    expect(store.getState().auth.user).toBeNull();
    expect(dom.dom().window.localStorage.getItem("voxloom.workbench.token")).toBeNull();
    await pending;
    const last = calls.at(-1)!;
    expect(last).toMatchObject({ path: "/api/auth/v1/logout", method: "POST", body: {} });
    expect(last.headers).toEqual({ "x-voxloom-account-id": "alice", "Content-Type": "application/json" });
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", screen: "login", busy: false });
    expect(store.getState().auth.error).toBeUndefined();
  });

  test("an operator logout sends no bearer", async () => {
    dom.dom().window.happyDOM.setURL("http://127.0.0.1/#token=root");
    const { context, calls } = runtimeFor({
      "GET /session": () => Response.json(sessionOf([], { operator: true, user: null })),
      "POST /api/auth/v1/logout": () => new Response(null, { status: 204 }),
    });
    await restoreSession(context);
    await logout(context);
    expect(calls.at(-1)!.headers).not.toHaveProperty("Authorization");
  });

  test("an unconfirmed logout says so", async () => {
    const { store, context } = runtimeFor({ "POST /api/auth/v1/logout": () => Response.json({ message: "down" }, { status: 503 }) });
    await logout(context);
    expect(store.getState().auth.error).toBe("退出请求未确认。请检查网络，刷新页面后再次退出。");
  });

  test("an account change from another window clears the session without logging the other account out", async () => {
    const { store, context, calls } = runtimeFor({
      "GET /session": () => Response.json(sessionOf([direct("a"), direct("b")])),
      "POST /threads": () => Response.json({ code: "account_changed" }, { status: 409 }),
    });
    await restoreSession(context);
    const error = await openAgent(context, "a", null).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkbenchApiError);
    expect(store.getState().session).toBeNull();
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", error: "帐号已在其他窗口切换，请刷新或重新登录后继续。" });
    expect(calls.some((call) => call.path.endsWith("/logout"))).toBe(false);
  });

  test("a late answer of the former account cannot affect the next one", async () => {
    let finish!: (response: Response) => void;
    const { store, context } = runtimeFor({ "GET /session": () => new Promise<Response>((resolve) => { finish = resolve; }) });
    const pending = boot(context).catch((cause: unknown) => cause);
    store.dispatch({ type: "session/cleared" });
    finish(Response.json(sessionOf([direct("a")])));
    expect(((await pending) as Error).name).toBe("AbortError");
    expect(store.getState().session).toBeNull();
  });
});

describe("selecting a conversation", () => {
  const two = { "GET /session": () => Response.json(sessionOf([direct("a", "A"), direct("b", "B")])) };

  test("posts the agent id to /threads and stores the answer under its conversation id", async () => {
    const { store, context, calls } = runtimeFor({ ...two, "POST /threads": (call) => Response.json(thread((call.body as { agentId: string }).agentId, { busy: { label: "x", since: 1 } })) });
    await restoreSession(context);
    store.dispatch({ type: "rail/drawer", open: true });
    await openAgent(context, "b", "t9");
    expect(calls.at(-1)).toMatchObject({ path: "/api/workbench/v1/threads", method: "POST", body: { agentId: "b" } });
    const state = store.getState();
    expect(state).toMatchObject({ activeAgentId: "b", activeTeamId: "t9" });
    expect(state.conversations["agent:b"]).toMatchObject({ busy: { label: "x", since: 1 }, loaded: true });
    expect(state.rail.drawerOpen).toBe(false);
  });

  test("the previous selection is cleared while the next one loads; a slower first answer is dropped", async () => {
    const pending: Array<(response: Response) => void> = [];
    const { store, context } = runtimeFor({ ...two, "POST /threads": () => new Promise<Response>((resolve) => { pending.push(resolve); }) });
    await restoreSession(context);
    const first = openAgent(context, "a", null);
    const second = openAgent(context, "b", null);
    expect(store.getState().activeAgentId).toBeNull();
    pending[1]!(Response.json(thread("b")));
    await second;
    pending[0]!(Response.json(thread("a")));
    await first;
    expect(store.getState().activeAgentId).toBe("b");
    expect(Object.keys(store.getState().conversations)).toEqual(["agent:b"]);
  });

  test("a failed open leaves nothing selected and the error is toasted, except aborts and 401", async () => {
    const { store, context } = runtimeFor({ ...two, "POST /threads": () => Response.json({ message: "agent offline" }, { status: 500 }) });
    await restoreSession(context);
    await openAgent(context, "a", null).catch((error: unknown) => reportError(context, error));
    expect(store.getState().activeAgentId).toBeNull();
    expect(store.getState().toast?.text).toBe("agent offline");
    store.dispatch({ type: "toast/dismiss", id: store.getState().toast!.id });
    reportError(context, new DOMException("x", "AbortError"));
    reportError(context, new WorkbenchApiError(401, "x"));
    expect(store.getState().toast).toBeNull();
    reportError(context, new Error(""));
    expect(store.getState().toast?.text).toBe("请求失败，请重试");
  });
});

describe("rail fold persistence", () => {
  const KEY = "voxloom.workbench.rail.collapsed";

  test("writes { sections, teams } on every toggle", () => {
    const { store, context } = runtimeFor({});
    toggleRail(context, "teams", "t1");
    expect(JSON.parse(dom.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: [], teams: ["t1"] });
    toggleRail(context, "sections", "rooms");
    expect(JSON.parse(dom.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: ["rooms"], teams: ["t1"] });
    toggleRail(context, "teams", "t1");
    expect(JSON.parse(dom.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: ["rooms"], teams: [] });
    expect(store.getState().rail.collapsed).toEqual({ sections: ["rooms"], teams: [] });
  });

  test("the legacy collapsed-teams array migrates into the new shape on the first write", () => {
    dom.dom().window.localStorage.setItem("voxloom.workbench.collapsed-teams", JSON.stringify(["t1"]));
    const { store, context } = runtimeFor({});
    expect(store.getState().rail.collapsed).toEqual({ sections: [], teams: ["t1"] });
    toggleRail(context, "sections", "direct");
    expect(JSON.parse(dom.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: ["direct"], teams: ["t1"] });
  });

  test("the new key wins over the legacy one; junk and blocked storage read as empty", () => {
    const window = dom.dom().window;
    window.localStorage.setItem("voxloom.workbench.collapsed-teams", JSON.stringify(["old"]));
    window.localStorage.setItem(KEY, JSON.stringify({ sections: ["rooms", 3], teams: "nope" }));
    expect(runtimeFor({}).store.getState().rail.collapsed).toEqual({ sections: ["rooms"], teams: [] });
    window.localStorage.setItem(KEY, "{not json");
    expect(runtimeFor({}).store.getState().rail.collapsed).toEqual({ sections: [], teams: [] });
    const original = window.localStorage.getItem.bind(window.localStorage);
    const originalSet = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.getItem = () => { throw new Error("blocked"); };
    try {
      const { store, context } = runtimeFor({});
      expect(store.getState().rail.collapsed).toEqual({ sections: [], teams: [] });
      window.localStorage.setItem = () => { throw new Error("blocked"); };
      expect(() => toggleRail(context, "teams", "t1")).not.toThrow();
      expect(store.getState().rail.collapsed.teams).toEqual(["t1"]);
    } finally {
      window.localStorage.getItem = original;
      window.localStorage.setItem = originalSet;
    }
  });
});
