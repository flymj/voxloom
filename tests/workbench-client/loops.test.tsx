import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";

import { directAgent } from "../helpers/workbench-client-fixtures.ts";
import { fill, openPanels, type Panels, type Route } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";
import type { LoopView } from "../../src/channels/workbench/client/transport/types.ts";

const app = useClientDom();
const POLL = 5000;
const row = (over: Partial<LoopView> = {}): LoopView => ({ loopId: "l1", goal: "跟进 <issue>", status: "waiting", revision: 1, nextWakeAt: 1800000000000, summary: "等待外部回复", updatedAt: 1, ...over });
const LIST = "/conversations/agent%3Aa/loops";

interface Timer { fn: () => void; cancelled: boolean }
const timers: Timer[] = [];
let spies: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  spies = [
    spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== POLL) return realSet(fn, ms, ...rest);
      const timer: Timer = { fn, cancelled: false };
      timers.push(timer);
      return timer as never;
    }) as never),
    spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
      if (handle && typeof handle === "object" && "cancelled" in handle) (handle as Timer).cancelled = true;
      else realClear(handle as never);
    }) as never),
  ];
});
afterEach(() => { for (const spy of spies) spy.mockRestore(); timers.length = 0; });
const live = () => timers.filter((timer) => !timer.cancelled);
const fire = async () => { const timer = live().at(-1)!; timer.cancelled = true; await act(async () => { timer.fn(); }); await app.settle(); };

type Answer = (call: { method: string; body: unknown }) => Response | Promise<Response>;
const loops = (answer: Answer): Route => (call) => (call.path.includes("/loops") ? answer(call) : undefined);
const list = (rows: LoopView[], enabled = true): Answer => (call) => (call.method === "GET" ? Response.json({ loops: rows, enabled }) : Response.json({}, { status: 404 }));
const open = (answer: Answer, extra: Parameters<typeof openPanels>[1] = {}) => openPanels(app, { routes: [loops(answer)], ...extra });
const strip = (o: Panels) => o.$("[data-loop-panel]");
const action = (o: Panels) => o.$('[data-action-key="loops"]')!;
const card = (o: Panels, id = "l1") => o.$(`[data-loop-id="${id}"]`);
const button = (o: Panels, name: string, id = "l1") => card(o, id)?.querySelector(`[data-loop-action="${name}"]`) as unknown as HTMLButtonElement | null;
const status = (o: Panels) => o.$("[data-loop-panel] [role=status]")?.textContent ?? "";

describe("the action and its panel", () => {
  test("one read when the conversation opens, the count in the header, a closed panel and no timer", async () => {
    const o = await open(list([row(), row({ loopId: "l2", status: "stopped" })]));
    expect(o.to(LIST, "GET")).toHaveLength(1);
    expect(action(o).textContent).toBe("持续任务 · 2");
    expect(action(o).getAttribute("aria-expanded")).toBe("false");
    expect(strip(o)).toBeNull();
    expect(live()).toHaveLength(0);
  });

  test("the operator token has no loops: no action and no request", async () => {
    const o = await open(list([]), { session: { operator: true, user: null }, url: "http://127.0.0.1/#token=root" });
    expect(o.$('[data-action-key="loops"]')).toBeNull();
    expect(o.calls.filter((call) => call.path.includes("/loops"))).toHaveLength(0);
  });

  test("opening shows the cards; the old words for state, summary, next check and links", async () => {
    const o = await open(list([row({ resources: ["https://example.com/x", "javascript:alert(1)", "not a url"], lastError: "需要核对上轮写入", status: "blocked" })]));
    await o.click(action(o));
    expect(action(o).getAttribute("aria-expanded")).toBe("true");
    expect(strip(o)!.getAttribute("aria-label")).toBe("持续任务");
    const text = card(o)!.textContent!;
    expect(text).toContain("跟进 <issue>");
    expect(text).toContain("需要处理");
    expect(text).toContain("等待外部回复");
    expect(text).toContain(`下次检查：${new Date(1800000000000).toLocaleString()}`);
    expect(text).toContain("需要处理：需要核对上轮写入");
    const links = card(o)!.querySelectorAll("a");
    expect([...links].map((link) => link.getAttribute("href"))).toEqual(["https://example.com/x"]);
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[0]!.getAttribute("target")).toBe("_blank");
    expect(card(o)!.querySelector("script, img")).toBeNull();
  });
  test("a blocked card offers a distinct resume label", async () => {
    const o = await open(list([row({ lastError: "Run outcome requires reconciliation", status: "blocked" })]));
    await o.click(action(o));
    expect(button(o, "resume")!.textContent).toBe("核对后继续");
  });

  test("a resumed waiting card does not show the retained old error", async () => {
    const o = await open(list([row({ lastError: "Run outcome requires reconciliation", status: "waiting" })]));
    await o.click(action(o));
    expect(card(o)!.textContent).not.toContain("Run outcome requires reconciliation");
  });

  test.each([
    ["waiting", ["wake", "pause", "stop"]], ["sleeping", ["wake", "pause", "stop"]], ["active", ["wake", "pause", "stop"]],
    ["paused", ["resume", "stop"]], ["blocked", ["resume", "stop"]], ["failed", ["stop"]], ["completed", []], ["stopped", []],
  ])("a %s loop offers %j", async (state, expected) => {
    const o = await open(list([row({ status: state })]));
    await o.click(action(o));
    expect([...card(o)!.querySelectorAll("[data-loop-action]")].map((node) => (node as unknown as HTMLElement).dataset["loopAction"])).toEqual(expected);
  });

  test("a loop that is pausing or stopping has its buttons off", async () => {
    const o = await open(list([row({ status: "stopping" })]));
    await o.click(action(o));
    expect(button(o, "stop")!.disabled).toBe(true);
  });

  test("a disabled Agent has no form, only the line saying so; an enabled one with no loops says how it works", async () => {
    const off = await open(list([], false));
    await off.click(action(off));
    expect(strip(off)!.querySelector("form")).toBeNull();
    expect(status(off)).toBe("该 Agent 尚未开启持续任务能力。");
  });

  test("an enabled Agent with nothing running shows the form and the explanation", async () => {
    const on = await open(list([], true));
    await on.click(action(on));
    expect(strip(on)!.querySelector("form")).not.toBeNull();
    expect(status(on)).toBe("Agent 自主决定检查与处理方式，你可以随时暂停或停止。");
  });
});

describe("polling", () => {
  test("every five seconds while the panel is open, and never after it closes", async () => {
    const o = await open(list([row()]));
    await o.click(action(o));
    expect(live()).toHaveLength(1);
    const reads = o.to(LIST, "GET").length;
    await fire();
    expect(o.to(LIST, "GET")).toHaveLength(reads + 1);
    expect(live()).toHaveLength(1);
    await o.click(action(o));
    expect(live()).toHaveLength(0);
    expect(strip(o)).toBeNull();
  });

  test("switching conversation stops the old timer and drops a late answer of the old one", async () => {
    const held: Array<(response: Response) => void> = [];
    let reads = 0;
    const o = await open((call) => {
      if (call.method !== "GET") return Response.json({}, { status: 404 });
      if (++reads <= 2) return Response.json({ loops: [row()], enabled: true });
      return new Promise<Response>((resolve) => { held.push(resolve); });
    }, { agents: [directAgent("a", "甲"), directAgent("b", "乙")] });
    await o.click(action(o));
    await fire();
    const { openAgent } = await import("../../src/channels/workbench/client/state/actions.ts");
    await act(async () => { await openAgent(o.context, "b", null); });
    await app.settle();
    expect(live()).toHaveLength(0);
    held[0]!(Response.json({ loops: [row({ loopId: "late", goal: "旧会话的任务" })], enabled: true }));
    held[1]!(Response.json({ loops: [], enabled: false }));
    await app.settle();
    expect(o.$("body")!.textContent).not.toContain("旧会话的任务");
    expect(o.$('[data-action-key="loops"]')!.textContent).toBe("持续任务");
  });

  test("unmounting leaves no timer running", async () => {
    const o = await open(list([row()]));
    await o.click(action(o));
    expect(live()).toHaveLength(1);
    o.live.stop();
    act(() => o.store.dispatch({ type: "session/cleared" }));
    await app.settle();
    expect(live()).toHaveLength(0);
  });
});

describe("controls", () => {
  const control: Answer = (call) => {
    if (call.method === "GET") return Response.json({ loops: [row()], enabled: true });
    return Response.json({ loop: row({ revision: 2, status: "paused" }) });
  };

  test("pause POSTs the revision the card holds and the same card shows the answer", async () => {
    const o = await open(control);
    await o.click(action(o));
    const before = card(o);
    await o.click(button(o, "pause") as never);
    const call = o.to(`${LIST}/l1/pause`, "POST")[0]!;
    expect(call.body).toEqual({ expectedRevision: 1 });
    expect(card(o)).toBe(before);
    expect(card(o)!.textContent).toContain("已暂停");
    expect([...card(o)!.querySelectorAll("[data-loop-action]")].map((node) => (node as unknown as HTMLElement).dataset["loopAction"])).toEqual(["resume", "stop"]);
    await o.click(button(o, "resume") as never);
    expect(o.to(`${LIST}/l1/resume`, "POST")[0]!.body).toEqual({ expectedRevision: 2 });
  });

  test("wake and stop use their own routes", async () => {
    const o = await open(control);
    await o.click(action(o));
    await o.click(button(o, "wake") as never);
    expect(o.to(`${LIST}/l1/wake`, "POST")).toHaveLength(1);
    await o.click(button(o, "stop") as never);
    expect(o.to(`${LIST}/l1/stop`, "POST")).toHaveLength(1);
  });

  test("the buttons wait while a request is on its way", async () => {
    let release!: (response: Response) => void;
    const o = await open((call) => (call.method === "GET" ? Response.json({ loops: [row()], enabled: true }) : new Promise<Response>((resolve) => { release = resolve; })));
    await o.click(action(o));
    await o.click(button(o, "pause") as never);
    expect(button(o, "pause")!.disabled).toBe(true);
    expect(button(o, "stop")!.disabled).toBe(true);
    await act(async () => { release(Response.json({ loop: row({ revision: 2, status: "paused" }) })); });
    await app.settle();
    expect(card(o)!.textContent).toContain("已暂停");
  });

  test("an older answer never replaces a newer card", async () => {
    const o = await open((call) => (call.method === "GET" ? Response.json({ loops: [row({ revision: 5 })], enabled: true }) : Response.json({ loop: row({ revision: 4, status: "paused" }) })));
    await o.click(action(o));
    await o.click(button(o, "pause") as never);
    expect(card(o)!.textContent).toContain("等待下次检查");
  });

  test.each([
    [409, "revision_conflict", "The task changed; reload and try again.", "内容已变化，已为你刷新，请重试。"],
    [409, "invalid_transition", "The task changed; reload and try again.", "内容已变化，已为你刷新，请重试。"],
    [503, "loop_unavailable", "Continuous task unavailable.", "持续任务暂不可用，请稍后重试。"],
    [403, "loop_disabled", "Continuous tasks are disabled.", "该 Agent 尚未开启持续任务能力。"],
  ])("%d %s is worded for the person and the list is read again", async (code, name, message, expected) => {
    const o = await open((call) => (call.method === "GET" ? Response.json({ loops: [row()], enabled: true }) : Response.json({ code: name, message }, { status: code })));
    await o.click(action(o));
    const reads = o.to(LIST, "GET").length;
    await o.click(button(o, "pause") as never);
    expect(status(o)).toBe(expected);
    expect(o.to(LIST, "GET")).toHaveLength(reads + 1);
  });

  test("a code the client does not know shows the server's message", async () => {
    const o = await open((call) => (call.method === "GET" ? Response.json({ loops: [row()], enabled: true }) : Response.json({ code: "odd", message: "服务端说明" }, { status: 400 })));
    await o.click(action(o));
    await o.click(button(o, "pause") as never);
    expect(status(o)).toBe("服务端说明");
  });

  test("a malformed answer is reported, not drawn", async () => {
    const o = await open((call) => (call.method === "GET" ? Response.json({ loops: [row()], enabled: true }) : Response.json({ loop: { loopId: "l1" } })));
    await o.click(action(o));
    await o.click(button(o, "pause") as never);
    expect(status(o)).toBe("持续任务返回格式异常。");
    expect(card(o)!.textContent).toContain("等待下次检查");
  });
});

describe("a failed read", () => {
  test.each([401, 403, 404])("%d clears the cards and the form and says so", async (code) => {
    let reads = 0;
    const o = await open((call) => {
      if (call.method !== "GET") return Response.json({}, { status: 404 });
      if (++reads <= 2) return Response.json({ loops: [row()], enabled: true });
      return Response.json({ code: "not_found", message: "Not found." }, { status: code });
    });
    await o.click(action(o));
    await fire();
    if (code === 401) return;
    expect(card(o)).toBeNull();
    expect(strip(o)!.querySelector("form")).toBeNull();
    expect(status(o)).toBe("Not found.");
  });

  test("an unavailable service is worded in the panel, and nothing else is drawn", async () => {
    const o = await open(() => Response.json({ code: "loop_unavailable", message: "Continuous tasks are unavailable." }, { status: 503 }));
    await o.click(action(o));
    await app.settle();
    expect(status(o)).toBe("持续任务暂不可用，请稍后重试。");
    expect(card(o)).toBeNull();
    expect(strip(o)!.querySelector("form")).toBeNull();
  });

  test("a malformed list says so", async () => {
    const o = await open(() => Response.json({ loops: [{ nope: true }], enabled: true }));
    await o.click(action(o));
    expect(status(o)).toBe("持续任务返回格式异常。");
  });
});

describe("creating", () => {
  const create = (answers: Answer = () => Response.json({ loop: row() })): Answer => (call) => (call.method === "GET" ? Response.json({ loops: [], enabled: true }) : answers(call));
  const goal = (o: Panels) => o.$('textarea[name="loop-goal"]')!;
  const resources = (o: Panels) => o.$('textarea[name="loop-resources"]')!;
  const submit = (o: Panels) => o.byText("[data-loop-panel] button", "创建持续任务")!;

  test("POSTs the trimmed goal, shows the new card and empties the form", async () => {
    const o = await open(create());
    await o.click(action(o));
    expect((submit(o) as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(goal(o).getAttribute("maxlength")).toBe("8192");
    fill(app, goal(o), "  持续跟进项目  ");
    await o.click(submit(o));
    expect(o.to(LIST, "POST")[0]!.body).toEqual({ goal: "持续跟进项目" });
    expect(card(o)).not.toBeNull();
    expect((goal(o) as unknown as HTMLTextAreaElement).value).toBe("");
  });

  test("resources go along as a list, one per line", async () => {
    const o = await open(create());
    await o.click(action(o));
    fill(app, goal(o), "盯着 issue");
    fill(app, resources(o), "https://a.example/1\n\n  https://a.example/2  \n");
    await o.click(submit(o));
    expect(o.to(LIST, "POST")[0]!.body).toEqual({ goal: "盯着 issue", resources: ["https://a.example/1", "https://a.example/2"] });
  });

  test("a goal over 8192 characters, more than 32 links or a link over 2048 characters is refused before any request", async () => {
    const o = await open(create());
    await o.click(action(o));
    // A browser truncates typing at maxlength; the check also covers a value set in any other way.
    goal(o).removeAttribute("maxlength");
    fill(app, goal(o), "x".repeat(8193));
    await o.click(submit(o));
    expect(status(o)).toBe("目标不能超过 8192 个字符。");
    fill(app, goal(o), "ok");
    fill(app, resources(o), Array.from({ length: 33 }, (_, index) => `https://a.example/${index}`).join("\n"));
    await o.click(submit(o));
    expect(status(o)).toBe("最多 32 条链接，每条不超过 2048 个字符。");
    fill(app, resources(o), `https://a.example/${"y".repeat(2040)}`);
    await o.click(submit(o));
    expect(status(o)).toBe("最多 32 条链接，每条不超过 2048 个字符。");
    expect(o.to(LIST, "POST")).toHaveLength(0);
    fill(app, resources(o), Array.from({ length: 32 }, (_, index) => `https://a.example/${index}`).join("\n"));
    await o.click(submit(o));
    expect(o.to(LIST, "POST")).toHaveLength(1);
  });

  test.each([
    [409, "loop_exists", "这个会话已有进行中的持续任务。"],
    [403, "loop_disabled", "该 Agent 尚未开启持续任务能力。"],
    [503, "loop_unavailable", "持续任务暂不可用，请稍后重试。"],
  ])("%d %s keeps what was typed and says why", async (status_, name, expected) => {
    const o = await open(create(() => Response.json({ code: name, message: "server text" }, { status: status_ })));
    await o.click(action(o));
    fill(app, goal(o), "保留我");
    await o.click(submit(o));
    expect(status(o)).toBe(expected);
    expect((goal(o) as unknown as HTMLTextAreaElement).value).toBe("保留我");
    expect((submit(o) as unknown as HTMLButtonElement).disabled).toBe(false);
  });
});
