import { describe, expect, test } from "bun:test";
import { act } from "react";

import { ALICE, directAgent, callOf, sessionOf } from "../helpers/workbench-client-fixtures.ts";
import { openPanels, submitTwice, type Panels, type Route } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const REF = "shared:owner-1:lead";
const shared = { ...directAgent(REF, "共享助手"), shared: true, ownerDisplayName: "Olive", sourceAgentId: "lead", ownerAccountId: "owner-1", capabilityPacks: [] } as never;
const CONFIG = { agents: [{ agentId: "m1", name: "写作助手", specialty: "写作", allowed: true }, { agentId: "m2", name: "数据助手", allowed: false }], revision: 3 };
const consent = (over: { get?: (call: Parameters<Route>[0]) => Response | Promise<Response>; put?: (body: unknown) => Response | Promise<Response> } = {}): Route => (call) => {
  if (!call.path.endsWith(`/shares/consent/${encodeURIComponent(REF)}`)) return undefined;
  return call.method === "PUT" ? (over.put ?? (() => Response.json(CONFIG)))(call.body) : (over.get ?? (() => Response.json(CONFIG)))(call);
};
const action = (o: Panels) => o.$('[data-action-key="consent"]');
const dialog = (o: Panels) => o.$('[role="dialog"]');
const rows = (o: Panels) => o.$$('[role="dialog"] [role="checkbox"]');
const open = (routes: Route[] = [consent()], over: Parameters<typeof openPanels>[1] = {}) => openPanels(app, { agents: [shared], routes, session: { sharingAvailable: true }, ...over });

describe("who sees the action", () => {
  test("the person who opened a group-shared Agent, with how many of their Agents it may consult", async () => {
    const o = await open();
    expect(action(o)!.textContent).toBe("我的 Agent · 1");
    expect(o.to(`/shares/consent/${encodeURIComponent(REF)}`, "GET").length).toBeGreaterThan(0);
  });

  test("not on their own Agent, not in a room, not for the operator token, and with no count when the choice cannot be read", async () => {
    expect(action(await openPanels(app, { session: { sharingAvailable: true } }))).toBeNull();
    const room = { ...directAgent("room:r1", "讨论"), shared: true, isRoom: true, ownerDisplayName: "组", roomId: "r1", members: [], agentRefs: [], memberIds: [], groupId: "g", canManage: false, capabilityPacks: [] } as never;
    expect(action(await openPanels(app, { agents: [room], session: { sharingAvailable: true } }))).toBeNull();
    expect(action(await openPanels(app, { agents: [shared], session: { operator: true, user: null }, url: "http://127.0.0.1/#token=root" }))).toBeNull();
    const failing = await open([consent({ get: () => Response.json({ code: "x" }, { status: 503 }) })]);
    expect(action(failing)!.textContent).toBe("我的 Agent");
  });
});

describe("the dialog", () => {
  test("states what the shared Agent may do, who can see the answers and that it can be turned off, and lists the person's own Agents as they stand", async () => {
    const o = await open();
    await o.click(action(o));
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("允许它咨询我的 Agent");
    const text = dialog(o)!.textContent!;
    expect(text).toContain("共享助手 可以向你选定的 Agent 提问：这些 Agent 会用你的知识库和只读工具回答。它们不能修改任何东西，也不能替你执行操作。");
    expect(text).toContain("回答会交给 共享助手，Olive 可以在任务记录中看到。你可以随时关闭");
    expect(rows(o).map((row) => [row.textContent, row.getAttribute("aria-checked")])).toEqual([["写作助手写作", "true"], ["数据助手", "false"]]);
  });

  test("saving PUTs exactly the ticked Agents, closes, and the header shows the new count", async () => {
    const bodies: unknown[] = [];
    const saved = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: true })), revision: 4 };
    let current = CONFIG;
    const o = await open([consent({ get: () => Response.json(current), put: (body) => { bodies.push(body); current = saved; return Response.json(saved); } })]);
    await o.click(action(o));
    await o.click(rows(o)[1]!);
    await submitTwice(app, o.$('form[role="dialog"]')!);
    expect(bodies).toEqual([{ agentIds: ["m1", "m2"] }]);
    expect(dialog(o)).toBeNull();
    expect(action(o)!.textContent).toBe("我的 Agent · 2");
  });

  test("saving refreshes the header and leaves a newer editor open", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    let writes = 0;
    let current = CONFIG;
    const o = await open([consent({ get: () => Response.json(current), put: () => ++writes === 1 ? first.promise : second.promise })]);
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await o.click(action(o));

    current = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: true })), revision: 5 };
    await act(async () => { second.resolve(Response.json(current)); });
    expect(action(o)!.textContent).toBe("我的 Agent · 2");
    expect(dialog(o)).not.toBeNull();
    await act(async () => { first.resolve(Response.json({ ...CONFIG, revision: 4 })); });
    expect(action(o)!.textContent).toBe("我的 Agent · 2");
    expect(dialog(o)).not.toBeNull();
  });

  test("a zero-revision save refreshes the count and supersedes an older GET", async () => {
    const initial = Promise.withResolvers<Response>();
    const receipt = Promise.withResolvers<Response>();
    const invalidated = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: false })), revision: 0 };
    let reads = 0;
    let current = CONFIG;
    const o = await open([consent({
      get: () => ++reads === 1 ? initial.promise : Response.json(current),
      put: () => receipt.promise,
    })]);
    await o.click(action(o));
    expect(action(o)!.textContent).toBe("我的 Agent · 1");
    await o.click(o.byText('[role="dialog"] button', "保存"));
    current = invalidated;
    await act(async () => { receipt.resolve(Response.json(invalidated)); });
    expect(dialog(o)).toBeNull();
    expect(action(o)!.textContent).toBe("我的 Agent · 0");

    await act(async () => { initial.resolve(Response.json(CONFIG)); });
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
  });

  test("a late pre-invalidation save receipt cannot restore consent", async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const invalidated = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: false })), revision: 0 };
    let current = CONFIG;
    let writes = 0;
    const o = await open([consent({
      get: () => Response.json(current),
      put: () => ++writes === 1 ? first.promise : second.promise,
    })]);
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    current = invalidated;
    await act(async () => { second.resolve(Response.json(invalidated)); });
    expect(action(o)!.textContent).toBe("我的 Agent · 0");

    await act(async () => { first.resolve(Response.json({ ...CONFIG, revision: 4 })); });
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
  });

  test("switching accounts on the same shared Agent drops earlier reads and saves", async () => {
    const oldRead = Promise.withResolvers<Response>();
    const oldReceipt = Promise.withResolvers<Response>();
    const newRead = Promise.withResolvers<Response>();
    const invalidated = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: false })), revision: 0 };
    let reads = 0;
    const o = await open([consent({
      get: (call) => {
        reads++;
        if (call.headers["x-voxloom-account-id"] === "bob") return newRead.promise;
        return reads === 1 ? oldRead.promise : Response.json(CONFIG);
      },
      put: () => oldReceipt.promise,
    })]);
    await o.click(action(o));
    expect(action(o)!.textContent).toBe("我的 Agent · 1");
    await o.click(o.byText('[role="dialog"] button', "保存"));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await act(async () => {
      o.context.dispatch({ type: "session/loaded", session: sessionOf([shared], { user: { ...ALICE, userId: "bob" } }) });
    });
    expect(action(o)!.textContent).toBe("我的 Agent");
    expect(o.to(`/shares/consent/${encodeURIComponent(REF)}`, "GET").at(-1)?.headers["x-voxloom-account-id"]).toBe("bob");

    await act(async () => { newRead.resolve(Response.json(invalidated)); });
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
    const beforeStaleResponses = reads;
    await act(async () => {
      oldRead.resolve(Response.json(CONFIG));
      oldReceipt.resolve(Response.json({ code: "account_changed" }, { status: 409 }));
    });
    expect(reads).toBe(beforeStaleResponses);
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
  });

  test("a failed read after saving clears the obsolete count and opening the editor retries", async () => {
    const invalidated = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: false })), revision: 0 };
    let state: "configured" | "unavailable" | "invalidated" = "configured";
    const o = await open([consent({
      get: () => state === "unavailable" ? Response.json({}, { status: 503 }) : Response.json(state === "configured" ? CONFIG : invalidated),
      put: () => {
        state = "unavailable";
        return Response.json(invalidated);
      },
    })]);
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(dialog(o)).toBeNull();
    expect(action(o)!.textContent).toBe("我的 Agent");

    state = "invalidated";
    await o.click(action(o));
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
    expect(rows(o).map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "false"]);
  });

  for (const status of [401, 409]) test(`a superseded header GET with ${status} preserves the current session`, async () => {
    const stale = Promise.withResolvers<Response>();
    let reads = 0;
    const o = await open([consent({
      get: () => ++reads === 1 ? stale.promise : Response.json(CONFIG),
    })]);
    await o.click(action(o));
    expect(dialog(o)).not.toBeNull();
    await act(async () => { stale.resolve(Response.json({ code: "account_changed" }, { status })); });
    expect(o.context.getState().auth.phase).toBe("signed-in");
    expect(action(o)!.textContent).toBe("我的 Agent · 1");
    expect(dialog(o)).not.toBeNull();
  });

  test("turning every Agent off is saved as an empty choice", async () => {
    const bodies: unknown[] = [];
    let current = CONFIG;
    const o = await open([consent({
      get: () => Response.json(current),
      put: (body) => {
        bodies.push(body);
        current = { agents: CONFIG.agents.map((agent) => ({ ...agent, allowed: false })), revision: 4 };
        return Response.json(current);
      },
    })]);
    await o.click(action(o));
    await o.click(rows(o)[0]!);
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(bodies).toEqual([{ agentIds: [] }]);
    expect(action(o)!.textContent).toBe("我的 Agent · 0");
  });

  test("cancel sends nothing", async () => {
    const o = await open();
    await o.click(action(o));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    expect(dialog(o)).toBeNull();
    expect(o.to(`/shares/consent/${encodeURIComponent(REF)}`, "PUT")).toHaveLength(0);
  });

  test("a failed save keeps the dialog open with the reason", async () => {
    const failing = await open([consent({ put: () => Response.json({ code: "invalid_agent", message: "Choose only your own enabled Agents." }, { status: 400 }) })]);
    await failing.click(action(failing));
    await failing.click(failing.byText('[role="dialog"] button', "保存"));
    expect(dialog(failing)).not.toBeNull();
    expect(dialog(failing)!.textContent).toContain("Choose only your own enabled Agents.");
  });

  test("with no Agents of their own the dialog says there is nothing to choose", async () => {
    const o = await open([consent({ get: () => Response.json({ agents: [], revision: 0 }) })]);
    await o.click(action(o));
    expect(rows(o)).toHaveLength(0);
    expect(dialog(o)!.textContent).toContain("你还没有自己的 Agent，没有可选择的内容。");
  });
});

describe("the activity tag", () => {
  const withCalls = (calls: unknown[]): Route => (call) => call.path.endsWith("/activity") && call.method === "GET" ? Response.json({ calls }) : undefined;
  test("a call to one of the person's own Agents carries the tag, another does not", async () => {
    const o = await open([consent(), withCalls([callOf("c1", { own: true, targetName: "写作助手" }), callOf("c2", { targetName: "同事助手", targetOwnerName: "Max", startedAt: 1_700_000_000_001 })])]);
    await o.click(o.$('[data-action-key="activity"]'));
    const tags = o.$$("[data-call-own]");
    expect(tags.map((tag) => tag.textContent)).toEqual(["我的 Agent"]);
    expect(o.$('[data-activity-call="c1"] [data-call-own]')).not.toBeNull();
    expect(o.$('[data-activity-call="c2"] [data-call-own]')).toBeNull();
  });
});
