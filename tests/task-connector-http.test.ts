import { describe, expect, test } from "bun:test";
import { parseTaskConnectorConfig } from "../src/task-connector/config.ts";
import { ConnectorHttp } from "../src/task-connector/http.ts";
import { TaskConnectorStore } from "../src/task-connector/store.ts";
import { withFeatures } from "../src/config/features.ts";

const ROUTER = "11111111-1111-4111-8111-111111111111";
const RUNNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const base = { connector: "reference", statusMap: { open: "claimable", doing: "in_progress" }, statuses: { inProgress: "doing" }, writeback: { progress: "none", content: "notice" } };
const config = parseTaskConnectorConfig({ instances: [
  { id: "alpha", ...base, router: { userId: ROUTER }, run: { userId: RUNNER, agentId: "a" } },
  { id: "beta", ...base, router: { userId: OTHER }, run: { userId: OTHER, agentId: "a" } },
] });

function setup() {
  const store = TaskConnectorStore.open(":memory:");
  const alpha = store.createLinkedTask({ instanceId: "alpha", origin: "external", state: "running", title: "Fix it", body: "secret body", externalId: "X-1", url: "https://x/1", rawStatus: "doing", executionState: "in_progress", version: null, now: 10 });
  const beta = store.createLinkedTask({ instanceId: "beta", origin: "external", state: "observed", title: "Other", body: "", externalId: "Y-1", url: null, rawStatus: "open", executionState: "claimable", version: null, now: 20 });
  store.appendEvent(alpha.task.taskId, 11, "claimed", { a: 1 });
  store.appendEvent(alpha.task.taskId, 12, "started", {});
  store.recordInbound({ instanceId: "alpha", externalId: "X-1", activityId: "c1", taskId: alpha.task.taskId, kind: "comment", authorId: "p", authorName: "Pat", occurredAt: 1, body: "x".repeat(900), toRawStatus: null, rawRef: null, receivedAt: 13 });
  const http = new ConnectorHttp({ auth: { user: request => { const id = request.headers.get("cookie")?.replace("u=", ""); return id ? { userId: id } : null; } }, store, config: () => config, capabilities: id => id === "alpha" ? { create: false } : undefined });
  const get = (path: string, user: string | null = ROUTER) => http.handle(new Request(`http://localhost${path}`, { headers: user === null ? {} : { cookie: `u=${user}` } }));
  return { store, alpha: alpha.task.taskId, beta: beta.task.taskId, get, http };
}

describe("connector http", () => {
  test("ignores other paths and answers 404 when the feature is off", async () => {
    const { get } = setup();
    expect(await get("/api/auth/v1/personal-tasks")).toBeNull();
    const off = await withFeatures([], () => get("/api/auth/v1/connector-tasks"));
    expect(off!.status).toBe(404);
    expect((await off!.json() as { code: string }).code).toBe("feature_disabled");
  });
  test("requires a session and GET", async () => {
    const { get, http } = setup();
    expect((await get("/api/auth/v1/connector-tasks", null))!.status).toBe(401);
    expect((await http.handle(new Request("http://localhost/api/auth/v1/connector-tasks", { method: "POST", headers: { cookie: `u=${ROUTER}` } })))!.status).toBe(405);
  });
  test("lists only tasks of visible instances", async () => {
    const { get, alpha } = setup();
    const body = await (await get("/api/auth/v1/connector-tasks"))!.json() as { tasks: Array<Record<string, any>> };
    expect(body.tasks.map(t => t.taskId)).toEqual([alpha]);
    expect(body.tasks[0]).toMatchObject({ instanceId: "alpha", state: "running", title: "Fix it", links: [{ externalId: "X-1", url: "https://x/1", rawStatus: "doing", executionState: "in_progress" }], run: null });
    expect(body.tasks[0]).not.toHaveProperty("body");
    const runner = await (await get("/api/auth/v1/connector-tasks", RUNNER))!.json() as { tasks: unknown[] };
    expect(runner.tasks).toHaveLength(1);
    const stranger = await (await get("/api/auth/v1/connector-tasks", "44444444-4444-4444-8444-444444444444"))!.json() as { tasks: unknown[] };
    expect(stranger.tasks).toEqual([]);
    expect((await get("/api/auth/v1/connector-tasks?state=bogus"))!.status).toBe(400);
    expect(((await (await get("/api/auth/v1/connector-tasks?state=completed"))!.json()) as { tasks: unknown[] }).tasks).toEqual([]);
  });
  test("detail truncates bodies and hides foreign tasks", async () => {
    const { get, alpha, beta } = setup();
    const detail = (await (await get(`/api/auth/v1/connector-tasks/${alpha}`))!.json() as { task: Record<string, any> }).task;
    expect(detail.activities[0].body.length).toBeLessThanOrEqual(501);
    expect(detail.activities[0]).toMatchObject({ activityId: "c1", authorName: "Pat" });
    expect(detail).toHaveProperty("runs");
    expect(detail).toHaveProperty("outbound");
    expect((await get(`/api/auth/v1/connector-tasks/${beta}`))!.status).toBe(404);
    expect((await get(`/api/auth/v1/connector-tasks/${beta}/events`))!.status).toBe(404);
    expect((await get("/api/auth/v1/connector-tasks/nope"))!.status).toBe(404);
  });
  test("events are cursor based", async () => {
    const { get, alpha } = setup();
    const kinds: string[] = [];
    let after = 0;
    for (let i = 0; i < 20; i++) {
      const page = await (await get(`/api/auth/v1/connector-tasks/${alpha}/events?limit=1&after=${after}`))!.json() as { events: Array<{ kind: string }>; next: number };
      if (page.events.length === 0) { expect(page.next).toBe(after); break; }
      kinds.push(page.events[0]!.kind);
      expect(page.next).toBeGreaterThan(after);
      after = page.next;
    }
    expect(kinds.slice(-2)).toEqual(["claimed", "started"]);
  });
  test("instances show health and capabilities", async () => {
    const { get, store } = setup();
    store.recordPoll("alpha", { health: "ok", detail: null, now: 99 });
    const body = await (await get("/api/auth/v1/connector-instances"))!.json() as { instances: Array<Record<string, unknown>> };
    expect(body.instances).toHaveLength(1);
    expect(body.instances[0]).toMatchObject({ id: "alpha", connector: "reference", enabled: true, observeOnly: true, health: "ok", lastPollAt: 99, lastOkAt: 99, capabilities: { create: false } });
  });
});
