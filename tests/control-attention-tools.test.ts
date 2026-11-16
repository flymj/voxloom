// get_attention_policy / set_attention_policy: layered resolution with sources, per-Agent and per-schedule writes, validation, revision CAS,
// undo through the receipt's inverse, authority, and the catalog tier.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { CONTROL_TOOLS, chatControlNamespaces, inverseOf, reversalViolations, type McpPrincipal } from "../src/control/catalog.ts";
import { describeApplied, inverseCall } from "../src/control/change-receipts.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "control-attention-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const store = control.schedules();
  const schedule = (userId: string, agentId: string) => store.create({ userId, ownerAccountId: userId, agentId, message: "check", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    destination: { kind: "task_page" }, createdFromRequestId: `req-${Math.random()}`, now: Date.parse("2026-11-01T00:00:00Z") }).scheduleId;
  const owned: Record<string, string[]> = { [A]: ["agent"], [B]: ["other"] };
  const context = (userId: string, channel: McpPrincipal["channel"] = "app"): ControlContext => ({
    principal: { userId, displayName: userId, preset: "management", ...(channel === undefined ? {} : { channel }) },
    service: { schedules: () => store } as never,
    ownedAgents: () => (owned[userId] ?? []).map(agentId => ({ agentId })) as never,
    agents: { list: () => [], get: () => null },
  });
  const call = async (userId: string, name: string, args: Record<string, unknown>) => {
    const outcome = await executeControlTool(name, args, context(userId));
    return outcome as { isError: boolean; payload: any };
  };
  return { store, schedule, call, context };
}

describe("get_attention_policy", () => {
  test("resolves the default, the Agent layer and the schedule layer, with the source of each field", async () => {
    const f = fixture();
    const scheduleId = f.schedule(A, "agent");
    const initial = await f.call(A, "get_attention_policy", { ref: `${A}/agent` });
    expect(initial.isError).toBe(false);
    expect(initial.payload).toMatchObject({ scope: "agent", revision: 0, policy: { quietHours: null, repeatSuppression: { enabled: true, windowHours: 24 }, mergeWindow: { enabled: true, windowMinutes: 10 } },
      sources: { quietHours: "default", repeatSuppression: "default", mergeWindow: "default" } });
    await f.call(A, "set_attention_policy", { ref: `${A}/agent`, quietHours: { start: "22:00", end: "07:00" }, mergeWindow: { enabled: true, windowMinutes: 30 } });
    await f.call(A, "set_attention_policy", { scheduleId, repeatSuppression: { enabled: false, windowHours: 24 }, quietHours: null });
    const view = await f.call(A, "get_attention_policy", { scheduleId });
    expect(view.payload).toMatchObject({ scope: "schedule", scheduleId, agentId: "agent", scheduleTimezone: "Asia/Shanghai",
      policy: { quietHours: null, repeatSuppression: { enabled: false }, mergeWindow: { windowMinutes: 30 } },
      sources: { quietHours: "schedule", repeatSuppression: "schedule", mergeWindow: "agent" } });
    expect(view.payload.layers.agent.settings).toEqual({ quietHours: { start: "22:00", end: "07:00" }, mergeWindow: { enabled: true, windowMinutes: 30 } });
    // The Agent's own view is unaffected by the schedule override.
    expect((await f.call(A, "get_attention_policy", { agentId: "agent" })).payload.policy.quietHours).toEqual({ start: "22:00", end: "07:00" });
  });
});

describe("set_attention_policy", () => {
  test("writes an Agent layer, keeps untouched fields, and reports before/after rows", async () => {
    const f = fixture();
    const set = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, quietHours: { start: "22:00", end: "07:00", timezone: "Asia/Shanghai" } });
    expect(set.isError).toBe(false);
    expect(set.payload).toMatchObject({ changed: true, previous: null,
      changes: [{ key: "quietHours", label: "免打扰时段", before: "关闭", after: "22:00–07:00（Asia/Shanghai）" }] });
    expect(f.store.attention().policyFor(A, "agent", "none").quietHours).toEqual({ start: "22:00", end: "07:00", timezone: "Asia/Shanghai" });
    const again = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, mergeWindow: { enabled: false, windowMinutes: 10 } });
    expect(again.payload.layers.agent.settings).toEqual({ quietHours: { start: "22:00", end: "07:00", timezone: "Asia/Shanghai" }, mergeWindow: { enabled: false, windowMinutes: 10 } });
    expect(again.payload.revision).toBeGreaterThan(set.payload.revision);
  });
  test("a write that changes nothing says so and leaves the revision", async () => {
    const f = fixture();
    const first = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, repeatSuppression: { enabled: true, windowHours: 48 } });
    const same = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, repeatSuppression: { windowHours: 48, enabled: true } });
    expect(same.payload).toMatchObject({ changed: false, revision: first.payload.revision, changes: [] });
  });
  test("inherit returns a field to the layer below, and the last one clears the layer", async () => {
    const f = fixture();
    const scheduleId = f.schedule(A, "agent");
    await f.call(A, "set_attention_policy", { ref: `${A}/agent`, mergeWindow: { enabled: true, windowMinutes: 30 } });
    await f.call(A, "set_attention_policy", { scheduleId, mergeWindow: { enabled: false, windowMinutes: 10 } });
    const back = await f.call(A, "set_attention_policy", { scheduleId, inherit: ["mergeWindow"] });
    expect(back.payload).toMatchObject({ policy: { mergeWindow: { windowMinutes: 30 } }, sources: { mergeWindow: "agent" }, layers: { schedule: { revision: 0, settings: null } } });
  });
  test("invalid values and malformed calls are refused with invalid_arguments and nothing is written", async () => {
    const f = fixture();
    const scheduleId = f.schedule(A, "agent");
    const bad: Array<Record<string, unknown>> = [
      { ref: `${A}/agent` },
      { ref: `${A}/agent`, quietHours: { start: "25:00", end: "07:00" } },
      { ref: `${A}/agent`, quietHours: { start: "07:00", end: "07:00" } },
      { ref: `${A}/agent`, quietHours: { start: "22:00", end: "07:00", timezone: "Not/AZone" } },
      { ref: `${A}/agent`, repeatSuppression: { enabled: true, windowHours: 500 } },
      { ref: `${A}/agent`, mergeWindow: { enabled: true, windowMinutes: 0 } },
      { ref: `${A}/agent`, mergeWindow: { enabled: true, windowMinutes: 5, extra: 1 } },
      { ref: `${A}/agent`, inherit: ["nope"] },
      { ref: `${A}/agent`, mergeWindow: { enabled: false, windowMinutes: 5 }, inherit: ["mergeWindow"] },
      { ref: `${A}/agent`, expectedRevision: -1, inherit: ["mergeWindow"] },
      { ref: `${A}/agent`, surprise: true, inherit: ["mergeWindow"] },
      { ref: "no-slash", inherit: ["mergeWindow"] },
      { inherit: ["mergeWindow"] },
      { scheduleId, ref: `${A}/other`, inherit: ["mergeWindow"] },
    ];
    for (const args of bad) expect(await f.call(A, "set_attention_policy", args), JSON.stringify(args)).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
    expect((await f.call(A, "get_attention_policy", { ref: `${A}/agent` })).payload).toMatchObject({ revision: 0, layers: { agent: { settings: null } } });
  });
  test("a stale expectedRevision is refused as revision_conflict", async () => {
    const f = fixture();
    const first = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, expectedRevision: 0, mergeWindow: { enabled: false, windowMinutes: 10 } });
    expect(first.isError).toBe(false);
    const stale = await f.call(A, "set_attention_policy", { ref: `${A}/agent`, expectedRevision: 0, mergeWindow: { enabled: true, windowMinutes: 20 } });
    expect(stale).toMatchObject({ isError: true, payload: { code: "revision_conflict" } });
  });
  test("undo: the receipt's inverse restores the previous layer and is refused once the setting moved", async () => {
    const f = fixture();
    const target = { ref: `${A}/agent` };
    await f.call(A, "set_attention_policy", { ...target, mergeWindow: { enabled: true, windowMinutes: 30 } });
    const args = { ...target, quietHours: { start: "22:00", end: "07:00" }, mergeWindow: { enabled: false, windowMinutes: 10 } };
    const applied = await f.call(A, "set_attention_policy", args);
    const receipt = describeApplied("set_attention_policy", args, applied.payload);
    expect(receipt.summary).toBe("修改通知节奏");
    expect(receipt.display.map(row => [row.label, row.before, row.after])).toEqual([["免打扰时段", "关闭", "22:00–07:00（日程所在时区）"], ["合并窗口", "开启，30 分钟", "关闭"]]);
    const inverse = inverseCall("set_attention_policy", args, applied.payload)!;
    expect(inverse.tool).toBe("set_attention_policy");
    expect(inverse.args).toMatchObject({ ref: `${A}/agent`, expectedRevision: applied.payload.revision, mergeWindow: { enabled: true, windowMinutes: 30 }, inherit: ["quietHours", "repeatSuppression"] });
    const undone = await f.call(A, "set_attention_policy", inverse.args);
    expect(undone.isError).toBe(false);
    expect(undone.payload.layers.agent.settings).toEqual({ mergeWindow: { enabled: true, windowMinutes: 30 } });
    // The same inverse a second time (the setting moved since): refused.
    expect(await f.call(A, "set_attention_policy", inverse.args)).toMatchObject({ isError: true, payload: { code: "revision_conflict" } });
  });
  test("undo of a first write clears the layer; undo of a clear brings the layer back", async () => {
    const f = fixture();
    const args = { agentId: "agent", repeatSuppression: { enabled: false, windowHours: 24 } };
    const applied = await f.call(A, "set_attention_policy", args);
    const clear = inverseCall("set_attention_policy", args, applied.payload)!;
    const cleared = await f.call(A, "set_attention_policy", clear.args);
    expect(cleared.payload).toMatchObject({ revision: 0, layers: { agent: { settings: null } } });
    const redo = inverseCall("set_attention_policy", clear.args, cleared.payload)!;
    expect((await f.call(A, "set_attention_policy", redo.args)).payload.layers.agent.settings).toEqual({ repeatSuppression: { enabled: false, windowHours: 24 } });
  });
  test("authority: another account's Agent and schedule look missing and nothing changes", async () => {
    const f = fixture();
    const scheduleId = f.schedule(A, "agent");
    for (const args of [{ ref: `${A}/agent` }, { agentId: "agent" }, { scheduleId }, { ref: `${B}/other`, scheduleId }]) {
      expect(await f.call(B, "get_attention_policy", args), JSON.stringify(args)).toMatchObject({ isError: true, payload: { code: "not_found" } });
      expect(await f.call(B, "set_attention_policy", { ...args, inherit: ["mergeWindow"], quietHours: null }), JSON.stringify(args)).toMatchObject({ isError: true, payload: { code: "not_found" } });
    }
    expect(await f.call(A, "set_attention_policy", { ref: `${A}/missing`, quietHours: null })).toMatchObject({ isError: true, payload: { code: "not_found" } });
    expect((await f.call(A, "get_attention_policy", { scheduleId })).payload.revision).toBe(0);
    const anonymous = await executeControlTool("get_attention_policy", { ref: `${A}/agent` }, { ...f.context(A), principal: { userId: "", displayName: "", preset: "management", anonymous: true } });
    expect(anonymous).toMatchObject({ isError: true, payload: { code: "auth_required" } });
  });
});

describe("catalog", () => {
  test("both tools are in the loops domain, the write is undoable by itself and carries no confirmation tier", () => {
    const get = CONTROL_TOOLS.find(tool => tool.name === "get_attention_policy")!, set = CONTROL_TOOLS.find(tool => tool.name === "set_attention_policy")!;
    expect([get.effect, set.effect, get.area, set.area, get.domain]).toEqual(["read", "write", "schedules", "schedules", "loops"]);
    expect(set.reversal).toEqual({ kind: "inverse", via: "set_attention_policy" });
    expect(inverseOf("set_attention_policy")).toBe("set_attention_policy");
    expect(reversalViolations()).toEqual([]);
    expect(chatControlNamespaces().find(group => group.namespace === "voxloom_admin")!.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["get_attention_policy", "set_attention_policy"]));
  });
});
