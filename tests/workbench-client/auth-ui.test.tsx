import { describe, expect, test } from "bun:test";
import { act } from "react";

import { enterIsComposing, imeEnterGuard, resetCompositionTracking, trackComposition } from "../../src/channels/workbench/client/composer/ime-guard.ts";
import { click, typeInto } from "../helpers/workbench-dom.ts";
import { ALICE, mockFetch, useClientDom, type FetchHandler, type HElement, type HForm, type HInput } from "../helpers/workbench-client-app.tsx";
import { directAgent, sessionOf } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const input = (name: string) => $(`input[name="${name}"]`) as HInput;
const button = (text: string) => [...app.dom().document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text) as HElement;
const dialog = () => $('[role="dialog"]');
const shellRoot = () => $("aside")!.parentElement!;

function signedOut(extra: FetchHandler = () => Response.json({}, { status: 404 })): FetchHandler {
  return (call) => (call.path.endsWith("/session") && !call.headers["x-voxloom-account-id"] && !call.headers["Authorization"] ? Response.json({}, { status: 401 }) : extra(call));
}

function submit() {
  const form = $("[role=dialog] form") as HForm;
  act(() => { form.requestSubmit(); });
}

describe("login screen", () => {
  test("a first visit shows a modal, labelled login form over an inert shell, focused on the username", async () => {
    await app.mount(mockFetch(signedOut()).fetch);
    const box = dialog()!;
    expect(box.getAttribute("aria-modal")).toBe("true");
    expect(box.querySelector("#login-title")!.textContent).toBe("登录个人空间");
    expect(box.getAttribute("aria-labelledby")).toBe("login-title");
    expect(shellRoot().hasAttribute("inert")).toBe(true);
    expect(box.querySelector('[role="status"]')!.textContent).toContain("与管理控制台（47821）共用帐号");
    expect(box.querySelector('[role="status"]')!.textContent).not.toMatch(/失效|不正确/);
    const labels = [...box.querySelectorAll("label")].map((node) => node.textContent);
    expect(labels).toEqual(["用户名", "密码"]);
    expect(input("username").required).toBe(true);
    expect(input("password").getAttribute("autocomplete")).toBe("current-password");
    expect(app.dom().document.activeElement).toBe(input("username"));
    expect(button("登录").getAttribute("type")).toBe("submit");
    expect($("[data-skin-option]")).toBeNull();
  });

  test("register mode: display name, ten-character minimum, new-password, toggle wording", async () => {
    await app.mount(mockFetch(signedOut()).fetch);
    act(() => click(app.dom(), button("注册帐号")));
    expect($("#login-title")!.textContent).toBe("注册个人空间");
    expect(input("displayName")).not.toBeNull();
    expect(input("password").getAttribute("minlength")).toBe("10");
    expect(input("password").getAttribute("autocomplete")).toBe("new-password");
    expect($("[role=dialog] form")!.textContent).toContain("密码至少 10 个字符。");
    expect(button("注册并进入")).toBeDefined();
    act(() => click(app.dom(), button("已有帐号？登录")));
    expect($("#login-title")!.textContent).toBe("登录个人空间");
    expect(input("displayName")).toBeNull();
    expect(input("password").getAttribute("minlength")).toBe("1");
  });

  test("operator mode: token field, no register toggle, its own hint, and the way back", async () => {
    app.dom().window.localStorage.setItem("voxloom.workbench.token", "stored-token");
    await app.mount(mockFetch(signedOut()).fetch);
    act(() => click(app.dom(), button("使用操作者令牌")));
    expect($("#login-title")!.textContent).toBe("操作者工作台");
    expect(input("token").type).toBe("password");
    expect(input("token").value).toBe("stored-token");
    expect(input("token").getAttribute("placeholder")).toBe("voxloom…");
    expect(input("username")).toBeNull();
    expect(button("注册帐号")).toBeUndefined();
    expect($('[role="dialog"] [role="status"]')!.textContent).toBe("仅供本地操作者使用。令牌只会在此模式保存在这台浏览器。");
    expect(button("进入工作台")).toBeDefined();
    act(() => click(app.dom(), button("返回帐号登录")));
    expect($("#login-title")!.textContent).toBe("登录个人空间");
    expect(input("token")).toBeNull();
  });

  test("registering posts the contract, drops the form and opens the shell as that user", async () => {
    let registered = false;
    const recorded = mockFetch((call) => {
      if (call.path === "/api/auth/v1/register") { registered = true; return Response.json({ user: ALICE }, { status: 201 }); }
      if (call.path.endsWith("/session")) return registered ? Response.json(sessionOf([directAgent("a", "助手"), directAgent("b", "乙")])) : Response.json({}, { status: 401 });
      return Response.json({}, { status: 404 });
    });
    await app.mount(recorded.fetch);
    act(() => click(app.dom(), button("注册帐号")));
    act(() => { typeInto(input("username"), " alice "); typeInto(input("password"), "private-password"); typeInto(input("displayName"), " Alice "); });
    submit();
    await app.settle();
    const register = recorded.calls.find((call) => call.path === "/api/auth/v1/register")!;
    expect(register.body).toEqual({ username: "alice", password: "private-password", displayName: "Alice" });
    expect(dialog()).toBeNull();
    expect(shellRoot().hasAttribute("inert")).toBe(false);
    expect($("aside")!.textContent).toContain("我 · Alice");
    expect($("aside")!.textContent).toContain("助手");
    expect(app.dom().window.localStorage.length).toBe(0);
  });

  test("a refused sign-in explains itself in the status line and empties the secret", async () => {
    const recorded = mockFetch(signedOut(() => Response.json({ code: "INVALID_CREDENTIALS", message: "x" }, { status: 401 })));
    await app.mount(recorded.fetch);
    act(() => { typeInto(input("username"), "alice"); typeInto(input("password"), "wrong-password"); });
    submit();
    await app.settle();
    expect(dialog()).not.toBeNull();
    expect($('[role="dialog"] [role="status"]')!.textContent).toBe("登录已失效，或帐号密码不正确，请重新登录");
    expect(input("password").value).toBe("");
    expect(button("登录").hasAttribute("disabled")).toBe(false);
  });

  test("a short registration password is refused in the form without a request", async () => {
    const recorded = mockFetch(signedOut());
    await app.mount(recorded.fetch);
    act(() => click(app.dom(), button("注册帐号")));
    act(() => { typeInto(input("username"), "alice"); typeInto(input("password"), "short"); });
    const before = recorded.calls.length;
    submit();
    await app.settle();
    expect(recorded.calls.length).toBe(before);
  });

  test("operator token sign-in, then a hash token on the next visit", async () => {
    const recorded = mockFetch(signedOut((call) => (call.headers["Authorization"] === "Bearer root" ? Response.json(sessionOf([], { operator: true, user: null })) : Response.json({}, { status: 401 }))));
    await app.mount(recorded.fetch);
    act(() => click(app.dom(), button("使用操作者令牌")));
    act(() => typeInto(input("token"), " root "));
    submit();
    await app.settle();
    expect(dialog()).toBeNull();
    expect($("aside")!.textContent).toContain("我 · 本地操作者");
    expect($("aside")!.textContent).toContain("操作者工作台");
    expect(app.dom().window.localStorage.getItem("voxloom.workbench.token")).toBe("root");
  });

  test("restoring: no login form flashes while the session is being checked", async () => {
    let finish!: (response: Response) => void;
    const recorded = mockFetch(() => new Promise<Response>((resolve) => { finish = resolve; }));
    await app.mount(recorded.fetch);
    expect(dialog()).toBeNull();
    expect(shellRoot().hasAttribute("inert")).toBe(true);
    expect(shellRoot().getAttribute("aria-busy")).toBe("true");
    expect($('[role="status"].sr-only')!.textContent).toBe("正在恢复会话…");
    await act(async () => { finish(Response.json(sessionOf([]))); });
    await app.settle();
    expect(shellRoot().hasAttribute("inert")).toBe(false);
    expect(shellRoot().getAttribute("aria-busy")).toBe("false");
  });

  test("a stored operator token alone does not sign anyone in", async () => {
    app.dom().window.localStorage.setItem("voxloom.workbench.token", "legacy");
    const recorded = mockFetch(signedOut());
    await app.mount(recorded.fetch);
    expect(recorded.calls[0]!.headers).toEqual({});
    expect(dialog()).not.toBeNull();
  });
});

describe("Enter during IME composition", () => {
  const key = (init: { isComposing?: boolean; keyCode?: number }) => new (app.dom().window.KeyboardEvent)("keydown", { bubbles: true, cancelable: true, key: "Enter", ...init });

  test("the guard tracks composition events, isComposing and the legacy 229", () => {
    app.dom();
    trackComposition();
    const doc = app.dom().document;
    expect(imeEnterGuard({})).toBe(false);
    expect(imeEnterGuard({ isComposing: true })).toBe(true);
    expect(imeEnterGuard({ keyCode: 229 })).toBe(true);
    doc.dispatchEvent(new (app.dom().window.CompositionEvent)("compositionstart", { bubbles: true }));
    expect(imeEnterGuard({})).toBe(true);
    expect(enterIsComposing({ key: "Enter" })).toBe(true);
    expect(enterIsComposing({ key: "a" })).toBe(false);
    doc.dispatchEvent(new (app.dom().window.CompositionEvent)("compositionend", { bubbles: true }));
    expect(imeEnterGuard({})).toBe(false);
    expect(enterIsComposing({ key: "Enter" })).toBe(false);
    resetCompositionTracking();
  });

  test("the login form cancels a composing Enter and leaves a plain one alone", async () => {
    await app.mount(mockFetch(signedOut()).fetch);
    const field = input("username");
    const composing = key({ isComposing: true });
    act(() => { field.dispatchEvent(composing); });
    expect(composing.defaultPrevented).toBe(true);
    const legacy = key({ keyCode: 229 });
    act(() => { field.dispatchEvent(legacy); });
    expect(legacy.defaultPrevented).toBe(true);
    const plain = key({});
    act(() => { field.dispatchEvent(plain); });
    expect(plain.defaultPrevented).toBe(false);
    const document = app.dom().document;
    act(() => { document.dispatchEvent(new (app.dom().window.CompositionEvent)("compositionstart", { bubbles: true })); });
    const tracked = key({});
    act(() => { field.dispatchEvent(tracked); });
    expect(tracked.defaultPrevented).toBe(true);
    act(() => { document.dispatchEvent(new (app.dom().window.CompositionEvent)("compositionend", { bubbles: true })); });
    const after = key({});
    act(() => { field.dispatchEvent(after); });
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("account menu", () => {
  const signedIn = (session = sessionOf([directAgent("a", "助手"), directAgent("b", "乙")]), extra: FetchHandler = () => Response.json({}, { status: 404 })): FetchHandler =>
    (call) => (call.path.endsWith("/session") ? Response.json(session) : extra(call));
  const trigger = () => $('button[aria-label="帐号菜单"]')!;

  test("opens a menu with the Console link, sign-out and the skin picker; Escape and outside clicks close it", async () => {
    await app.mount(mockFetch(signedIn()).fetch);
    expect($("#console-link")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    act(() => click(app.dom(), trigger()));
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect($(`#${trigger().getAttribute("aria-controls")}`)).not.toBeNull();
    expect($("#console-link")!.getAttribute("href")).toBe("http://127.0.0.1:47821/");
    expect($("#console-link")!.textContent).toBe("管理控制台");
    expect($("[data-skin-option]")).not.toBeNull();
    act(() => { app.dom().document.body.dispatchEvent(new (app.dom().window.KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await app.settle();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(app.dom().document.activeElement).toBe(trigger());
    act(() => click(app.dom(), trigger()));
    act(() => { app.dom().document.body.dispatchEvent(new (app.dom().window.Event)("pointerdown", { bubbles: true })); });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  test("the Console link follows the session's console origin", async () => {
    await app.mount(mockFetch(signedIn(sessionOf([], { consoleOrigin: "https://console.example/x" }))).fetch, { url: "https://vox.example:47823/" });
    act(() => click(app.dom(), trigger()));
    expect($("#console-link")!.getAttribute("href")).toBe("https://console.example/");
  });

  test("the skin picker lives in the menu: it paints and persists the chosen skin", async () => {
    await app.mount(mockFetch(signedIn()).fetch);
    act(() => click(app.dom(), trigger()));
    act(() => click(app.dom(), $('[data-skin-option="daylight"]')!));
    expect(app.dom().document.documentElement.dataset["skin"]).toBe("daylight");
    expect(app.dom().window.localStorage.getItem("voxloom.workbench.skin")).toBe("daylight");
    expect($('[data-skin-option="daylight"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  test("signing out empties the shell at once, calls /logout for the former account and returns to the login form", async () => {
    const recorded = mockFetch(signedIn(undefined, (call) => (call.path === "/api/auth/v1/logout" ? new Response(null, { status: 204 }) : Response.json({}, { status: 404 }))));
    await app.mount(recorded.fetch);
    act(() => click(app.dom(), trigger()));
    act(() => click(app.dom(), button("退出登录")));
    await app.settle();
    const logout = recorded.calls.find((call) => call.path === "/api/auth/v1/logout")!;
    expect(logout).toMatchObject({ method: "POST", body: {} });
    expect(logout.headers["x-voxloom-account-id"]).toBe("alice");
    expect(dialog()).not.toBeNull();
    expect(shellRoot().hasAttribute("inert")).toBe(true);
    expect($("aside")!.textContent).not.toContain("助手");
    expect($("#login-title")!.textContent).toBe("登录个人空间");
  });
});
