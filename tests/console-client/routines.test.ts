import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../../src/storage/registry.ts";
import { RoutineService } from "../../src/automation/routine-service.ts";

const agent = { agentId: "agent-a", displayName: "Assistant", enabled: true, kind: "local", capabilityPacks: ["assistant"] };
const target = { targetId: "installation:room-a", kind: "conversation", installationId: "room-a", displayName: "Team" };
const schedule = { kind: "interval", everySeconds: 90, startAt: "2030-01-01T01:02:03.456Z", timezone: "Asia/Shanghai" };
const routine = { routineId: "r1", displayName: "Daily report", agentId: agent.agentId, message: "Read only", revision: 7, status: "active", enabled: true, schedule, scheduleLabel: "Every 90 seconds", nextRunAt: 1893459723456, delivery: { kind: "conversation", installationId: "room-a" }, owner: { kind: "operator" } };
const preview = { schedule: { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" }, nextRunAt: 1900000000000, description: "Server verified schedule" };
async function setup(handler?: (path: string, options: any) => any, rows: any[] = [routine]) {
  return featureHarness("./features/routines/index.ts", "createRoutinesPage", async (path, options) => {
    const result = await handler?.(path, options); if (result !== undefined) return result;
    if (path === "/agents") return [agent, { ...agent, agentId: "agent-b" }];
    if (path === "/routines") return rows;
    if (path.startsWith("/routines/targets?")) return [target];
    if (path === "/routines/preview") return preview;
    if (path.includes("/jobs?")) return [];
    if (path === "/routines/r1") return routine;
    throw new Error("Unexpected " + path);
  });
}
async function createDraft(h: Awaited<ReturnType<typeof setup>>) {
  await h.page.refresh(); h.button("创建定时任务").click(); await flush();
  h.input("routine-name", "New report"); h.input("routine-agent", "agent-a", "change"); await flush();
  h.input("routine-message", "Summarize safely");
}

describe("routine legacy cutover coverage", () => {
  test("past once metadata edit preserves historical precision and omits schedule without preview", async () => {
    const original = { ...routine, schedule: { kind: "once", at: "2020-01-02T01:35:12.345Z", timezone: "Asia/Shanghai" }, status: "finished", nextRunAt: null, delivery: { kind: "robot", robotId: "robot-old" } };
    const h = await setup((p, o) => p === "/routines/r1" ? o?.method === "PATCH" ? { ...original, ...o.body, revision: 8 } : original : p === "/routines/preview" ? Promise.reject(responseError(400, {})) : undefined, [original]);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.byId("routine-at").value).toBe(original.schedule.at);
      h.input("routine-name", "Metadata renamed"); h.input("routine-message", "New read-only requirement"); h.input("routine-target", target.targetId, "change");
      expect(h.button("保存计划").disabled).toBe(false); expect(h.byId("routine-preview-result").textContent).toContain("时间未修改");
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.filter(c => c.options?.method).map(c => ({ path: c.path, ...c.options }))).toEqual([{ path: "/routines/r1", method: "PATCH", body: { expectedRevision: 7, displayName: "Metadata renamed", message: "New read-only requirement", delivery: { kind: "conversation", installationId: "room-a" } } }]);
      expect(h.byId("routine-at").value).toBe(original.schedule.at); expect(h.page.isDirty()).toBe(false);
    } finally { h.dispose(); }
  });
  test("edited daily time needs preview but reverting to the saved time permits metadata-only save", async () => {
    let saved = { ...routine, schedule: { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" } };
    const h = await setup((p, o) => p === "/routines/r1" ? o?.method === "PATCH" ? saved = { ...saved, ...o.body, revision: saved.revision + 1 } : saved : p === "/routines/preview" ? { ...preview, schedule: o.body.schedule } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-time", "10:30");
      expect(h.button("保存计划").disabled).toBe(true); h.button("保存计划").dispatch("click"); await flush(); expect(h.calls.some(c => c.options?.method === "PATCH")).toBe(false);
      h.button("预览下次执行").click(); await flush(); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toEqual({ expectedRevision: 7, schedule: { kind: "daily", time: "10:30", timezone: "Asia/Shanghai" }, expectedNextRunAt: preview.nextRunAt });
      h.button("Daily report").click(); await flush(); h.input("routine-name", "Reverted metadata"); h.input("routine-time", "11:30"); expect(h.button("保存计划").disabled).toBe(true); h.input("routine-time", "10:30"); expect(h.button("保存计划").disabled).toBe(false);
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.filter(c => c.options?.method === "PATCH").at(-1)?.options.body).toEqual({ expectedRevision: 8, displayName: "Reverted metadata" }); expect(h.calls.filter(c => c.path === "/routines/preview")).toHaveLength(1);
    } finally { h.dispose(); }
  });
  test("an optional preview on an unchanged interval retains exact seconds and milliseconds but does not add schedule to metadata PATCH", async () => {
    const h = await setup((p, o) => p === "/routines/preview" ? { ...preview, schedule: o.body.schedule } : p === "/routines/r1" && o?.method === "PATCH" ? { ...routine, ...o.body, revision: 8 } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-name", "Previewed metadata"); h.button("预览下次执行").click(); await flush();
      expect(h.calls.find(c => c.path === "/routines/preview")?.options.body).toEqual({ schedule }); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toEqual({ expectedRevision: 7, displayName: "Previewed metadata" }); expect(h.byId("routine-start").value).toBe(schedule.startAt); expect(h.byId("routine-seconds").value).toBe("90");
    } finally { h.dispose(); }
  });
  for (const at of ["2030-01-02T01:30:00.123Z", "2030-01-02T09:30:00.123"]) test(`timezone changes preview the displayed ${at.endsWith("Z") ? "ISO instant" : "local wall time"} verbatim and save server normalization`, async () => {
    const original = { ...routine, schedule: { kind: "once", at: "2030-01-02T01:30:00.123Z", timezone: "Asia/Shanghai" } };
    const normalized = { kind: "once", at: at.endsWith("Z") ? at : "2030-01-02T14:30:00.123Z", timezone: "America/New_York" }, nextRunAt = Date.parse(normalized.at);
    const h = await setup((p, o) => p === "/routines/r1" ? o?.method === "PATCH" ? { ...original, ...o.body, revision: 8 } : original : p === "/routines/preview" ? { schedule: normalized, nextRunAt, description: "Verified in selected timezone" } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.byId("routine-at").value).toBe(original.schedule.at);
      // V2 explicitly edits ISO or local text, rather than a browser-local datetime input.
      h.input("routine-at", at); h.input("routine-timezone", "America/New_York"); expect(h.button("保存计划").disabled).toBe(true); h.button("预览下次执行").click(); await flush();
      expect(h.calls.find(c => c.path === "/routines/preview")?.options.body).toEqual({ schedule: { kind: "once", at, timezone: "America/New_York" } }); expect(h.byId("routine-preview-result").textContent).toContain("America/New_York");
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush(); expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toEqual({ expectedRevision: 7, schedule: normalized, expectedNextRunAt: nextRunAt });
    } finally { h.dispose(); }
  });
  test("freshly deleted GET exposes only history and no writable editor or mutation controls", async () => {
    const job = { jobId: "deleted-job", status: "completed", scheduledFor: 1, deliveryStatus: "none", errorText: "" };
    const h = await setup(p => p === "/routines/r1" ? { ...routine, status: "deleted" } : p.includes("/jobs?") ? [job] : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.page.node.textContent).toContain("计划已删除，不能编辑；历史保留");
      for (const id of ["routine-name", "routine-message", "routine-target"]) expect(h.document.querySelector("#" + id)).toBeNull();
      const labels = h.page.node.querySelectorAll("button").map((node: any) => node.textContent); for (const label of ["保存计划", "预览下次执行", "暂停计划", "恢复计划", "立即执行", "删除计划"]) expect(labels).not.toContain(label);
      expect(h.button("完整结果 deleted-job").disabled).toBe(false); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  test("deleted plans remain discoverable as history-only and a new account resets the deleted toggle", async () => {
    const tombstone = { ...routine, status: "deleted" }, h = await setup(p => p === "/routines/r1" ? tombstone : undefined, [tombstone]); let next: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      await h.page.refresh(); expect(h.page.node.textContent).not.toContain("Daily report"); h.byId("routine-deleted").checked = true; h.byId("routine-deleted").dispatch("change"); h.button("Daily report").click(); await flush();
      expect(h.button("重新读取历史").disabled).toBe(false); expect(h.document.querySelector("#routine-name")).toBeNull(); expect(h.calls.every(c => !c.options?.method)).toBe(true); h.dispose();
      next = await setup(undefined, [tombstone]); next.context.session.user = { userId: "next-account" }; await next.page.refresh(); expect(next.byId("routine-deleted").checked).toBe(false); expect(next.page.node.textContent).not.toContain("Daily report");
    } finally { h.dispose(); next?.dispose(); }
  });
  test("creation filters unsupported Agents and keeps hostile title and requirement inert through rerender and confirmation", async () => {
    const unsupported = [{ ...agent, agentId: "disabled", enabled: false }, { ...agent, agentId: "remote", kind: "qca" }, { ...agent, agentId: "coding-only", capabilityPacks: ["coding"] }], title = '<img src=x onerror="bad()">', requirement = "<script>bad()</script>";
    const h = await setup((p, o) => p === "/agents" ? [agent, ...unsupported] : p === "/routines/preview" ? { ...preview, schedule: o.body.schedule } : p === "/routines" && o?.method === "POST" ? { ...routine, ...o.body } : undefined);
    try {
      await createDraft(h); expect((h.byId("routine-name") as any).maxLength).toBe(120); expect(h.byId("routine-agent").options.map(node => node.value)).toEqual(["", "agent-a"]);
      h.input("routine-name", title); h.input("routine-message", requirement); h.input("routine-kind", "weekly", "change"); expect(h.byId("routine-name").value).toBe(title); expect(h.byId("routine-message").value).toBe(requirement); expect(h.page.node.querySelectorAll("img,script")).toHaveLength(0);
      h.byId("routine-day-1").checked = true; h.byId("routine-day-1").dispatch("change"); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush();
      h.input("routine-name", "n".repeat(121)); expect(h.button("保存计划").disabled).toBe(true); h.input("routine-name", title); h.button("保存计划").click(); await flush(); expect(h.document.body.textContent).toContain(title); expect(h.document.body.textContent).toContain(requirement); expect(h.document.body.querySelectorAll("img,script")).toHaveLength(0);
      h.button("确认保存").click(); await flush(); expect(h.calls.find(c => c.path === "/routines" && c.options?.method === "POST")?.options.body).toEqual({ displayName: title, agentId: "agent-a", message: requirement, delivery: routine.delivery, schedule: { kind: "weekly", timezone: "Asia/Shanghai", time: "09:30", daysOfWeek: [1] }, expectedNextRunAt: preview.nextRunAt }); expect(h.button(title).textContent).toBe(title); expect(h.document.body.querySelectorAll("img,script")).toHaveLength(0);
    } finally { h.dispose(); }
  });
  for (const part of ["targets", "preview"]) test(`${part} 503 blocks save until explicit recovery without losing draft`, async () => {
    let fail = true; const h = await setup((p, o) => { if (p.startsWith("/routines/" + part) && fail) throw responseError(503, {}); if (p === "/routines" && o?.method === "POST") return { ...routine, ...o.body }; });
    try {
      await createDraft(h); if (part === "preview") h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush();
      expect(h.page.node.textContent).toContain("操作未完成，请稍后重试"); expect(h.button("保存计划").disabled).toBe(true); h.button("保存计划").dispatch("click"); await flush(); expect(h.calls.some(c => c.path === "/routines" && c.options?.method === "POST")).toBe(false);
      expect(h.byId("routine-name").value).toBe("New report"); expect(h.byId("routine-message").value).toBe("Summarize safely"); const failedReads = h.calls.filter(c => c.path.startsWith("/routines/" + part)).length; fail = false; await flush(); expect(h.calls.filter(c => c.path.startsWith("/routines/" + part))).toHaveLength(failedReads);
      if (part === "targets") { h.button("重新读取目标").click(); await flush(); expect(h.byId("routine-target").value).toBe(""); h.input("routine-target", target.targetId, "change"); }
      h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.filter(c => c.path === "/routines" && c.options?.method === "POST").map(c => c.options.body)).toEqual([{ displayName: "New report", agentId: "agent-a", message: "Summarize safely", delivery: routine.delivery, schedule: preview.schedule, expectedNextRunAt: preview.nextRunAt }]);
    } finally { h.dispose(); }
  });
  test("failed routine list is not empty success and explicit retry exposes the empty create CTA", async () => {
    let fail = true; const h = await setup(p => { if (p === "/routines") { if (fail) throw responseError(503, {}); return []; } });
    try {
      await h.page.refresh(); expect(h.page.node.textContent).toContain("操作未完成，请稍后重试"); const falselyEmpty = h.page.node.textContent.includes("暂无符合条件的定时任务。"); expect(h.button("刷新定时任务").disabled).toBe(false); expect(h.calls.filter(c => c.path === "/routines")).toHaveLength(1);
      fail = false; h.button("刷新定时任务").click(); await flush(); expect(h.calls.filter(c => c.path === "/routines")).toHaveLength(2); expect(h.page.node.textContent).toContain("暂无符合条件的定时任务。"); expect(h.page.node.textContent).not.toContain("操作未完成");
      h.button("创建定时任务").click(); await flush(); expect(h.byId("routine-name").value).toBe(""); expect(h.byId("routine-agent").value).toBe(""); expect(h.calls.every(c => !c.options?.method)).toBe(true); expect(falselyEmpty).toBe(false);
    } finally { h.dispose(); }
  });
  const commands = [["enable", "恢复计划", "确认更新状态"], ["disable", "暂停计划", "确认更新状态"], ["remove", "删除计划", "确认删除"], ["run-now", "立即执行", "确认执行"]] as const;
  for (const [command, label, confirm] of commands) {
    for (const interruption of ["cancel", "account", "page"] as const) test(`${command} confirmation cannot authorize a write after ${interruption}`, async () => {
      const original = { ...routine, enabled: command !== "enable", status: command === "enable" ? "paused" : "active" }, h = await setup(p => p === "/routines/r1" ? original : undefined);
      try {
        await h.page.refresh(); h.button("Daily report").click(); await flush(); const action = h.button(label), count = h.calls.length; action.click(); await flush(); expect(h.calls).toHaveLength(count); const yes = h.button(confirm);
        if (interruption === "cancel") h.button("返回核对").click();
        else if (interruption === "account") { h.context.session.user = { userId: "replacement-account" }; h.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; yes.click(); }
        else { h.page.dispose(); yes.dispatch("click"); }
        await flush(); action.dispatch("click"); await flush(); expect(h.calls).toHaveLength(count); expect(h.notices).toEqual([]);
        if (interruption === "cancel") { expect(h.button(label).disabled).toBe(false); expect(h.page.isBusy()).toBe(false); }
        if (interruption === "page") expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
      } finally { h.dispose(); }
    });
    test(`${command} captures the revision and blocks repeated action and confirmation handlers`, async () => {
      const pending = deferred<any>(), original = { ...routine, enabled: command !== "enable", status: command === "enable" ? "paused" : "active" };
      const h = await setup(p => p === "/routines/r1" ? original : p.endsWith("/" + command) ? pending.promise : undefined);
      try {
        await h.page.refresh(); h.button("Daily report").click(); await flush(); const action = h.button(label); action.dispatch("click"); action.dispatch("click"); await flush(); expect(h.document.querySelectorAll("dialog")).toHaveLength(1); expect(h.calls.some(c => c.options?.method)).toBe(false);
        const yes = h.button(confirm); yes.dispatch("click"); yes.dispatch("click"); await flush(); h.button(label).dispatch("click"); action.dispatch("click"); await flush();
        expect(h.calls.filter(c => c.options?.method)).toEqual([{ path: "/routines/r1/" + command, options: { method: "POST", body: { expectedRevision: 7 } } }]); expect(await h.page.beforeLeave()).toBe(false);
        pending.resolve(command === "run-now" ? { jobId: "j1", status: "queued" } : { ...original, revision: 8, enabled: command === "enable", status: command === "remove" ? "deleted" : command === "enable" ? "active" : "paused" }); await flush(); yes.dispatch("click"); action.dispatch("click"); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1);
      } finally { h.dispose(); }
    });
  }
  for (const command of ["create", "patch", ...commands.map(([command]) => command)] as const) for (const status of [200, 409, 503]) test(`late ${command} ${status} cannot affect a new account's pending editor`, async () => {
    const pending = deferred<any>(), nextPending = deferred<any>(), path = command === "create" ? "/routines" : command === "patch" ? "/routines/r1" : "/routines/r1/" + command;
    const h = await setup((p, o) => p === path && o?.method ? pending.promise : p === "/routines/r1" && command === "enable" ? { ...routine, enabled: false, status: "paused" } : undefined); let next: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      if (command === "create") { await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); }
      else { await h.page.refresh(); h.button("Daily report").click(); await flush(); if (command === "patch") h.input("routine-name", "Old private edit"); }
      const operation = commands.find(([name]) => name === command), action = h.button(operation?.[1] || "保存计划"); action.click(); await flush(); const yes = h.button(operation?.[2] || "确认保存"); yes.click(); yes.dispatch("click"); await flush(); action.dispatch("click"); await flush();
      const writes = h.calls.filter(c => c.path === path && c.options?.method); expect(writes).toHaveLength(1); if (command !== "create") expect(writes[0]?.options.body.expectedRevision).toBe(7);
      const oldCount = h.calls.length; h.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; h.dispose();
      next = await setup((p, o) => p === "/routines" && o?.method === "POST" ? nextPending.promise : undefined, []); next.context.session.user = { userId: "next-account" }; await createDraft(next); next.input("routine-name", "Next account private draft"); next.input("routine-target", target.targetId, "change"); next.button("预览下次执行").click(); await flush(); next.button("保存计划").click(); await flush(); next.button("确认保存").click(); await flush();
      const before = next.page.node.textContent, nextCount = next.calls.length; expect(next.page.isBusy()).toBe(true);
      if (status === 200) pending.resolve(command === "run-now" ? { jobId: "old-job", status: "queued" } : { ...routine, displayName: "OLD ACCOUNT RESULT", revision: 8 }); else pending.reject(responseError(status, { code: "conflict" }));
      await flush(); expect(h.page.node.textContent).toBe(""); expect(h.notices).toEqual([]); expect(h.calls).toHaveLength(oldCount); expect(next.page.node.textContent).toBe(before); expect(next.byId("routine-name").value).toBe("Next account private draft"); expect(next.page.isBusy()).toBe(true); expect(next.notices).toEqual([]); expect(next.calls).toHaveLength(nextCount);
      nextPending.resolve({ ...routine, displayName: "Next account private draft", revision: 8 }); await flush(); expect(next.page.isBusy()).toBe(false);
    } finally { pending.resolve(routine); nextPending.resolve(routine); await flush(); h.dispose(); next?.dispose(); }
  });
  for (const status of [200, 409, 503]) test(`late same-account create ${status} cannot replace a newer page editor`, async () => {
    const pending = deferred<any>(), h = await setup((p, o) => p === "/routines" && o?.method === "POST" ? pending.promise : undefined); let next: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush(); expect(h.page.isBusy()).toBe(true); const count = h.calls.length; h.page.dispose();
      next = await setup(); next.context.session = h.context.session; await createDraft(next); next.input("routine-name", "New page private draft"); const before = next.page.node.textContent;
      if (status === 200) pending.resolve({ ...routine, displayName: "OLD PAGE RESULT" }); else pending.reject(responseError(status, {})); await flush();
      expect(h.page.node.textContent).toBe(""); expect(h.notices).toEqual([]); expect(h.calls).toHaveLength(count); expect(next.page.node.textContent).toBe(before); expect(next.byId("routine-name").value).toBe("New page private draft"); expect(next.notices).toEqual([]); expect(next.page.isDirty()).toBe(true);
    } finally { pending.resolve(routine); await flush(); h.dispose(); next?.dispose(); }
  });
});

describe("routines production workflow", () => {
  for (const everySeconds of [1, 90]) test(`historical ${everySeconds}-second interval metadata edit respects input validity without a new preview`, async () => {
    const original = { ...routine, schedule: { ...schedule, everySeconds, startAt: "2020-01-02T01:35:12.345Z" }, delivery: { kind: "none" } };
    const h = await setup((p, o) => p === "/routines/r1" ? o?.method === "PATCH" ? { ...original, ...o.body, revision: 8 } : original : undefined, [original]);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush();
      const seconds = h.byId("routine-seconds") as any, value = Number(seconds.value), min = Number(seconds.min), step = Number(seconds.step);
      expect(seconds.value).toBe(String(everySeconds)); expect(value >= min && value <= Number(seconds.max) && Number.isInteger((value - min) / step)).toBe(true);
      expect(h.byId("routine-start").value).toBe(original.schedule.startAt); h.input("routine-name", "Metadata only"); expect(h.button("保存计划").disabled).toBe(false);
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.filter(c => c.options?.method).map(c => c.options.body)).toEqual([{ expectedRevision: 7, displayName: "Metadata only" }]); expect(h.calls.some(c => c.path === "/routines/preview")).toBe(false);
      h.button("创建定时任务").click(); await flush(); h.input("routine-kind", "interval", "change"); expect((h.byId("routine-seconds") as any).min).toBe("60");
    } finally { h.dispose(); }
  });
  for (const deliveryStatus of ["unknown", "outcome_unknown"]) test(`full result immediately warns about ${deliveryStatus} delivery before opening its record`, async () => {
    const job = { jobId: "j1", status: "completed", deliveryStatus: "queued", scheduledFor: 1, errorText: "", deliveryAnnouncementId: "a1" }, full = '<img src=x onerror="bad()">\n' + "full result ".repeat(1000);
    const h = await setup(p => p.includes("/jobs?") ? [job] : p === "/routine-jobs/j1" ? { job: { ...job, resultText: full }, delivery: { status: deliveryStatus, announcementId: "a1", error: "核对消息" } } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("完整结果 j1").click(); await flush();
      expect(h.page.node.textContent).toContain("可能已送达"); expect(h.page.node.textContent).toContain("不会自动重试"); expect(h.page.node.textContent).toContain("执行完成（不代表送达）"); expect(h.page.node.textContent).toContain(full); expect(h.page.node.querySelectorAll("img")).toHaveLength(0);
      expect(h.button("查看投递 a1").disabled).toBe(false); expect(h.calls.some(c => c.path.startsWith("/announcements/"))).toBe(false); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  for (const diagnostic of ["outcome_unknown: access_token=private-token SEC0123456789abcdef", "message_rejected: safe plain detail"]) test(`routine history result and delivery filter diagnostics: ${diagnostic}`, async () => {
    const hidden = diagnostic.includes("private-token"), job = { jobId: "j1", status: "completed", deliveryStatus: "outcome_unknown", scheduledFor: 1, errorText: diagnostic, deliveryAnnouncementId: "a1" };
    const h = await setup(p => p.includes("/jobs?") ? [job] : p === "/routine-jobs/j1" ? { job: { ...job, resultText: "Read-only output", deliveryError: diagnostic }, delivery: { status: "outcome_unknown", announcementId: "a1", error: diagnostic } } : p === "/announcements/a1" ? { announcementId: "a1", body: "Full output", targets: [{ kind: "robot", targetId: "t1", displayName: "Robot", status: "dead_letter", lastError: diagnostic, providerMessageId: diagnostic, leaseOwner: diagnostic }] } : undefined);
    const assertDiagnostic = () => { expect(h.page.node.textContent).toContain(hidden ? "详情已隐藏" : diagnostic); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.node.textContent).not.toContain("SEC0123456789abcdef"); };
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); assertDiagnostic();
      h.button("完整结果 j1").click(); await flush(); assertDiagnostic(); h.button("查看投递 a1").click(); await flush(); assertDiagnostic();
      expect(h.page.node.textContent).toContain("Full output"); expect(h.calls.filter(c => c.path === "/announcements/a1")).toHaveLength(1); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  for (const errorField of ["errorText", "deliveryError", "delivery.error"] as const) for (const hidden of [false, true]) test(`long job ${errorField} is ${hidden ? "hidden for credentials" : "preserved in full"} without truncating result body`, async () => {
    const plain = "Plain failure detail. ".repeat(140), diagnostic = plain + (hidden ? " access_token=private-token SEC0123456789abcdef" : "END OF FULL ERROR");
    const body = '<img src=x onerror="bad()">\n' + "Complete result body. ".repeat(140) + "END OF FULL BODY";
    const job = { jobId: "j1", status: "failed", deliveryStatus: "unknown", scheduledFor: 1, errorText: "summary", errorTextTruncated: true };
    const h = await setup(p => p.includes("/jobs?") ? [job] : p === "/routine-jobs/j1" ? { job: { ...job, resultText: body, [errorField]: diagnostic }, delivery: errorField === "delivery.error" ? { status: "unknown", error: diagnostic } : null } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.page.node.textContent).toContain("摘要已截断，查看完整结果");
      h.button("完整结果 j1").click(); await flush();
      const heading = h.page.node.querySelectorAll("h3").find((node: any) => node.textContent === (errorField === "errorText" ? "完整错误" : "投递错误"));
      const displayed = heading.parentNode.children[heading.parentNode.children.indexOf(heading) + 1];
      expect(h.page.node.querySelectorAll("pre").map((node: any) => node.textContent)).toContain(body);
      expect(displayed.textContent).toBe(hidden ? "详情已隐藏；请核对凭据与安全设置。" : diagnostic);
      expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.node.textContent).not.toContain("SEC0123456789abcdef"); expect(h.page.node.querySelectorAll("img")).toHaveLength(0); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  for (const errorField of ["errorText", "deliveryError", "delivery.error"] as const) test(`job result filters credential diagnostics in ${errorField}`, async () => {
    const diagnostic = "outcome_unknown: access_token=private-token SEC0123456789abcdef", job = { jobId: "j1", status: "completed", deliveryStatus: "queued", scheduledFor: 1, errorText: "" };
    const h = await setup(p => p.includes("/jobs?") ? [job] : p === "/routine-jobs/j1" ? { job: { ...job, [errorField]: diagnostic }, delivery: errorField === "delivery.error" ? { status: "unknown", error: diagnostic } : null } : undefined);
    try { await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("完整结果 j1").click(); await flush(); expect(h.page.node.textContent).toContain("详情已隐藏"); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.node.textContent).not.toContain("SEC0123456789abcdef"); } finally { h.dispose(); }
  });
  for (const path of ["/routine-jobs/j1", "/announcements/a1", "/routines/r1/run-now"]) test(`routine read and action failures hide robot diagnostics: ${path}`, async () => {
    const job = { jobId: "j1", status: "completed", deliveryStatus: "queued", scheduledFor: 1, errorText: "", deliveryAnnouncementId: "a1" };
    const h = await setup(p => { if (p === path) throw new Error("outcome_unknown: access_token=private-token SEC0123456789abcdef"); if (p.includes("/jobs?")) return [job]; });
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button(path.includes("routine-jobs") ? "完整结果 j1" : path.includes("announcements") ? "查看投递 a1" : "立即执行").click(); await flush();
      if (path.endsWith("run-now")) { h.button("确认执行").click(); await flush(); }
      expect(h.page.node.textContent).toContain("详情已隐藏"); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.node.textContent).not.toContain("SEC0123456789abcdef"); expect(h.calls.filter(c => c.path === path)).toHaveLength(1);
    } finally { h.dispose(); }
  });
  for (const fails of [false, true]) test(`late delivery ${fails ? "error" : "success"} cannot attach to a newly selected job result`, async () => {
    const pending = deferred<any>(), jobs = ["j1", "j2"].map(jobId => ({ jobId, status: "completed", deliveryStatus: "queued", scheduledFor: 1, errorText: "", deliveryAnnouncementId: jobId === "j1" ? "a1" : "a2" }));
    const h = await setup(p => p.includes("/jobs?") ? jobs : p === "/announcements/a1" ? pending.promise : p === "/routine-jobs/j2" ? { job: { ...jobs[1], resultText: "NEW RESULT" }, delivery: null } : undefined);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("查看投递 a1").click(); await flush(); h.button("完整结果 j2").click(); await flush();
      const before = h.page.node.textContent; expect(before).toContain("NEW RESULT");
      if (fails) pending.reject(new Error("OLD DELIVERY ERROR")); else pending.resolve({ announcementId: "a1", body: "OLD DELIVERY", targets: [] });
      await flush(); expect(h.page.node.textContent).toBe(before); expect(h.page.node.textContent).not.toContain("OLD DELIVERY"); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  test("failed history page retries the same offset and can navigate back without loading full results", async () => {
    let fail = true; const jobs = Array.from({ length: 26 }, (_, i) => ({ jobId: "j" + i, status: "completed", deliveryStatus: "queued", scheduledFor: i + 1, errorText: "" }));
    const h = await setup(p => { if (p.includes("/jobs?")) { if (p.endsWith("offset=25")) { if (fail) throw new Error("History temporarily unavailable"); return jobs.slice(25); } return jobs.slice(0, 25); } });
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("较早记录").click(); await flush();
      expect(h.page.node.textContent).toContain("History temporarily unavailable"); expect(h.page.node.textContent).not.toContain("完整结果 j0"); expect(h.button("较新记录").disabled).toBe(false); expect(h.button("较早记录").disabled).toBe(true);
      fail = false; h.button("重新读取历史").click(); await flush(); expect(h.calls.at(-1)?.path).toBe("/routines/r1/jobs?limit=25&offset=25"); expect(h.button("完整结果 j25").disabled).toBe(false);
      h.button("较新记录").click(); await flush(); expect(h.calls.at(-1)?.path).toBe("/routines/r1/jobs?limit=25&offset=0"); expect(h.button("完整结果 j0").disabled).toBe(false); expect(h.calls.every(c => !c.options?.method && !c.path.startsWith("/routine-jobs/"))).toBe(true);
    } finally { h.dispose(); }
  });
  for (const part of ["history", "result", "delivery"] as const) for (const interruption of ["selection", "refresh", "dispose", "account", "history-page"] as const) for (const fails of [false, true]) test(`late ${part} ${fails ? "error" : "success"} cannot restore state after ${interruption}`, async () => {
    const pending = deferred<any>(), other = { ...routine, routineId: "r2", displayName: "Other routine" }, jobs = Array.from({ length: 25 }, (_, i) => ({ jobId: "j" + i, status: "completed", scheduledFor: 1, deliveryStatus: "queued", deliveryAnnouncementId: "a1", errorText: "" }));
    const path = part === "history" ? "/routines/r1/jobs?limit=25&offset=25" : part === "result" ? "/routine-jobs/j0" : "/announcements/a1";
    const h = await setup(p => p === path ? pending.promise : p === "/routines/r2" ? other : p.includes("/jobs?") ? jobs : undefined, [routine, other]);
    try {
      await h.page.refresh(); h.button("Daily report").click(); await flush(); const old = h.button(part === "history" ? "较早记录" : part === "result" ? "完整结果 j0" : "查看投递 a1"); old.click(); await flush();
      if (part === "history") { const count = h.calls.length; old.click(); expect(h.calls).toHaveLength(count); }
      if (interruption === "selection") { h.button("Other routine").click(); await flush(); }
      else if (interruption === "refresh") await h.page.refresh();
      else if (interruption === "dispose") h.page.dispose();
      else if (interruption === "account") h.context.guard = () => { throw new DOMException("account changed", "AbortError"); };
      else if (part === "history") { h.button("Daily report").click(); await flush(); }
      else { h.button("较早记录").click(); await flush(); }
      const before = h.page.node.textContent, calls = h.calls.length;
      if (fails) pending.reject(new Error("OLD PRIVATE ERROR"));
      else pending.resolve(part === "history" ? [{ ...jobs[0], errorText: "OLD PRIVATE HISTORY" }] : part === "result" ? { job: { ...jobs[0], resultText: "OLD PRIVATE RESULT" }, delivery: null } : { announcementId: "a1", body: "OLD PRIVATE DELIVERY", targets: [] });
      await flush(); expect(h.page.node.textContent).toBe(before); expect(h.page.node.textContent).not.toContain("OLD PRIVATE"); expect(h.calls).toHaveLength(calls); expect(h.calls.every(c => !c.options?.method)).toBe(true);
    } finally { h.dispose(); }
  });
  for (const failure of ["409", "network", "unknown-status"] as const) test(`routine pending acceptance survives refresh and reselect after run-now ${failure}`, async () => {
    let writes = 0;
    const h = await setup(p => { if (p.endsWith("/run-now")) { if (++writes > 1) return { jobId: "j2", status: "queued" }; if (failure === "409") throw { status: 409 }; if (failure === "network") throw new Error("unconfirmed execution"); return { jobId: "j1", status: "unrecognized" }; } });
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("立即执行").click(); await flush(); h.button("确认执行").click(); await flush();
    h.button("刷新定时任务").click(); await flush(); h.button("Daily report").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); expect(h.button("暂停计划").disabled).toBe(true); expect(h.button("删除计划").disabled).toBe(true);
    h.button("Daily report").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); if (failure !== "409") expect(h.page.node.textContent).toContain("可能重复");
    h.button("读取最新修订").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("立即执行").disabled).toBe(false); expect(writes).toBe(1);
    h.button("立即执行").click(); await flush(); expect(writes).toBe(1); h.button("确认执行").click(); await flush(); expect(writes).toBe(2); h.dispose();
  });
  for (const command of ["disable", "remove"] as const) test(`routine unknown ${command} outcome keeps all mutation gates across refresh`, async () => {
    const h = await setup(p => { if (p.endsWith("/" + command)) throw new Error("unknown mutation outcome"); });
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button(command === "disable" ? "暂停计划" : "删除计划").click(); await flush(); h.button(command === "disable" ? "确认更新状态" : "确认删除").click(); await flush();
    h.button("刷新定时任务").click(); await flush(); h.button("Daily report").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); expect(h.button("暂停计划").disabled).toBe(true); expect(h.button("删除计划").disabled).toBe(true);
    h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("暂停计划").disabled).toBe(false); expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(1); h.dispose();
  });
  test("failed latest-routine reread cannot leave an earlier acceptance candidate usable", async () => {
    let reads = 0; const h = await setup(p => { if (p === "/routines/r1" && ++reads === 3) throw new Error("latest read failed"); if (p.endsWith("/run-now")) throw { status: 409 }; });
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("立即执行").click(); await flush(); h.button("确认执行").click(); await flush(); h.button("读取最新修订").click(); await flush(); expect(h.button("接受最新修订并保留草稿").disabled).toBe(false);
    h.button("读取最新修订").click(); await flush(); expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "接受最新修订并保留草稿" && !b.disabled)).toBe(false); expect(h.button("立即执行").disabled).toBe(true); h.dispose();
  });
  test("routine acceptance belongs to its id and is cleared on disposal", async () => {
    const other = { ...routine, routineId: "r2", displayName: "Other routine" };
    const h = await setup(p => { if (p === "/routines/r2") return other; if (p.endsWith("/run-now")) throw { status: 409 }; }, [routine, other]);
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("立即执行").click(); await flush(); h.button("确认执行").click(); await flush(); h.button("Other routine").click(); await flush(); expect(h.button("立即执行").disabled).toBe(false);
    h.button("Daily report").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); const detached = h.button("读取最新修订"); h.dispose(); const count = h.calls.length; detached.click(); await flush(); expect(h.calls).toHaveLength(count);
    const next = await setup(); await next.page.refresh(); next.button("Daily report").click(); await flush(); expect(next.button("立即执行").disabled).toBe(false); next.dispose();
  });
  test("real historical interval metadata CAS recovery preserves anchor without preview but new past schedule is rejected", async () => {
    const root = mkdtempSync(join(tmpdir(), "vox-routine-anchor-review-")); const registry = Registry.open(join(root, "registry.sqlite")); let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
    try {
      const actor = { kind: "operator" } as const, now = Date.parse("2030-01-02T00:00:00Z");
      const definition = registry.createAgent({ displayName: "Fixture", modelId: "fixture:never-called" });
      const historical = { kind: "interval" as const, everySeconds: 90, startAt: "2030-01-01T01:02:03.456Z", timezone: "UTC" };
      const plan = registry.createRoutine({ displayName: "Historical interval", agentId: definition.agentId, message: "Original requirement", everySeconds: 90, firstRunAt: now + 60000, workspacePoolId: null, schedule: historical });
      const service = new RoutineService({ registry, now: () => now }); let changed = false;
      expect(() => service.preview(historical)).toThrow("interval start must be in the future");
      h = await featureHarness("./features/routines/index.ts", "createRoutinesPage", async (path, options) => {
        if (path === "/agents") return [definition]; if (path === "/routines") return service.list(actor);
        if (path.startsWith("/routines/targets?")) return service.targets(actor, definition.agentId);
        if (path.startsWith(`/routines/${plan.routineId}/jobs?`)) return service.jobs(actor, plan.routineId);
        if (path === "/routines/preview") return service.preview(options.body.schedule);
        if (path === `/routines/${plan.routineId}`) {
          if (options?.method === "PATCH") {
            if (!changed) { changed = true; service.update(actor, plan.routineId, plan.revision, { displayName: "Concurrent name" }); }
            const { expectedRevision, expectedNextRunAt, ...patch } = options.body; return service.update(actor, plan.routineId, expectedRevision, patch, expectedNextRunAt);
          }
          return service.get(actor, plan.routineId);
        }
        throw new Error("Unexpected " + path);
      });
      await h.page.refresh(); h.button("Historical interval").click(); await flush(); h.input("routine-name", "My metadata edit"); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.button("保存计划").disabled).toBe(true); h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false);
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(h.calls.filter(c => c.options?.method === "PATCH").map(c => c.options.body)).toEqual([{ expectedRevision: plan.revision, displayName: "My metadata edit" }, { expectedRevision: plan.revision + 1, displayName: "My metadata edit" }]);
      expect(h.calls.some(c => c.path === "/routines/preview")).toBe(false); expect(service.get(actor, plan.routineId)).toMatchObject({ displayName: "My metadata edit", schedule: historical, nextRunAt: plan.nextRunAt });
      h.button("创建定时任务").click(); await flush(); h.input("routine-kind", "interval", "change"); h.input("routine-seconds", "90"); h.input("routine-start", historical.startAt); h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(true); expect(h.page.node.textContent).toContain("interval start must be in the future");
    } finally { h?.dispose(); registry.close(); rmSync(root, { recursive: true, force: true }); }
  });
  test("ordinary same-routine conflict reread preserves metadata draft without forcing schedule preview", async () => {
    let writes = 0; const h = await setup((p, o) => { if (p === "/routines/r1" && o?.method === "PATCH") { if (++writes === 1) throw { status: 409 }; return { ...routine, ...o.body }; } });
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-name", "Retain metadata"); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    h.button("Daily report").click(); await flush(); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(h.byId("routine-name").value).toBe("Retain metadata"); expect(h.button("保存计划").disabled).toBe(true);
    h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush(); expect(writes).toBe(2); expect(h.calls.some(c => c.path === "/routines/preview")).toBe(false); h.dispose();
  });
  test("schedule edits differing latest schedules and explicit expiry still require a fresh preview after acceptance", async () => {
    for (const reason of ["edited-time", "different-latest", "preview_expired"]) {
      let changed = false; const h = await setup((p, o) => {
        if (p === "/routines/preview") return { ...preview, schedule: o.body.schedule };
        if (p === "/routines/r1" && o?.method === "PATCH") { changed = true; throw { status: 409, code: reason }; }
        if (p === "/routines/r1") return { ...routine, revision: changed ? 8 : 7, schedule: changed && reason === "different-latest" ? { ...schedule, everySeconds: 120 } : schedule };
      });
      await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-name", "Time gate test");
      if (reason === "edited-time") { h.input("routine-seconds", "120"); h.button("预览下次执行").click(); await flush(); }
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush(); h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("保存计划").disabled).toBe(true);
      h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false); h.dispose();
    }
  });
  for (const terminal of ["failed", "completed"] as const) test(`finished once ${terminal} uses actual service run-now response without inventing a rerun`, async () => {
    const root = mkdtempSync(join(tmpdir(), "vox-routine-client-review-"));
    const registry = Registry.open(join(root, "registry.sqlite"));
    let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
    try {
      const actor = { kind: "operator" } as const, now = Date.parse("2030-01-01T00:00:00Z");
      const definition = registry.createAgent({ displayName: "Fixture", modelId: "fixture:never-called" });
      const plan = registry.createRoutine({ displayName: "Consumed once", agentId: definition.agentId, message: "Fixture only", everySeconds: 60, firstRunAt: now, workspacePoolId: null, schedule: { kind: "once", at: new Date(now).toISOString(), timezone: "UTC" } });
      const [job] = registry.materializeDueRoutines(now); expect(job).toBeDefined();
      const executionNode = registry.ensureLocalExecutionNode("Fixture node", now);
      registry.ensureDefaultWorkspacePool(executionNode.nodeId, join(root, "workspaces"));
      registry.claimAutomationJob("fixture-worker", executionNode.nodeId, now, 30000);
      if (terminal === "failed") registry.failAutomationJob(job!.jobId, "fixture-worker", "fixture failure", now + 1);
      else registry.completeAutomationJob(job!.jobId, "fixture-worker", "existing completed result", now + 1);
      const service = new RoutineService({ registry, now: () => now + 2 });
      expect(service.get(actor, plan.routineId)).toMatchObject({ enabled: true, status: "finished" });
      h = await featureHarness("./features/routines/index.ts", "createRoutinesPage", async (path, options) => {
        if (path === "/agents") return [definition];
        if (path === "/routines") return service.list(actor);
        if (path.startsWith("/routines/targets?")) return service.targets(actor, definition.agentId);
        if (path === `/routines/${plan.routineId}`) return service.get(actor, plan.routineId);
        if (path.startsWith(`/routines/${plan.routineId}/jobs?`)) return service.jobs(actor, plan.routineId);
        if (path === `/routines/${plan.routineId}/run-now`) return service.runNow(actor, plan.routineId, options.body.expectedRevision);
        throw new Error("Unexpected " + path);
      });
      await h.page.refresh(); h.button("Consumed once").click(); await flush();
      expect(h.button("立即执行").disabled).toBe(false); h.button("立即执行").click(); await flush();
      expect(h.document.body.textContent).toContain("重复"); expect(h.calls.some(c => c.path.endsWith("/run-now"))).toBe(false);
      h.button("确认执行").click(); await flush();
      expect(h.calls.filter(c => c.path.endsWith("/run-now"))).toHaveLength(1);
      expect(h.calls.find(c => c.path.endsWith("/run-now"))?.options.body).toEqual({ expectedRevision: plan.revision });
      const history = service.jobs(actor, plan.routineId);
      if (terminal === "failed") { expect(history).toHaveLength(2); expect(history[0]?.status).toBe("queued"); expect(history[0]?.jobId).not.toBe(job!.jobId); expect(h.notices.join()).toContain("202 已提交执行请求"); }
      else { expect(history).toHaveLength(1); expect(history[0]?.jobId).toBe(job!.jobId); expect(h.notices.join()).toContain("返回已有已完成记录"); expect(h.notices.join()).toContain("未重新执行"); expect(h.notices.join()).not.toContain("结果尚未生成"); }
    } finally { h?.dispose(); registry.close(); rmSync(root, { recursive: true, force: true }); }
  });
  test("disabled finished plan must be restored before an explicit run-now", async () => {
    let enabled = false; const h = await setup(p => p === "/routines/r1" ? { ...routine, enabled, status: "finished" } : p.endsWith("/enable") ? { ...routine, enabled: enabled = true, status: "finished", revision: 8 } : undefined);
    await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.button("立即执行").disabled).toBe(true); expect(h.button("恢复计划").disabled).toBe(false);
    h.button("恢复计划").click(); await flush(); h.button("确认更新状态").click(); await flush(); expect(h.button("立即执行").disabled).toBe(false); expect(h.calls.some(c => c.path.endsWith("/run-now"))).toBe(false); h.dispose();
  });
  test("once interval and weekly use real preview shapes, preserve normalized anchors and null disables save", async () => {
    for (const kind of ["once", "interval", "weekly"]) {
      const h = await setup((p, o) => p === "/routines/preview" ? { schedule: { ...o.body.schedule, ...(kind === "interval" ? { startAt: "2030-01-01T00:00:00.123Z" } : {}) }, nextRunAt: 1900000000000, description: "Verified" } : p === "/routines" && o?.method === "POST" ? { ...routine, ...o.body } : undefined);
      await createDraft(h); h.input("routine-target", target.targetId, "change"); h.input("routine-kind", kind, "change");
      if (kind === "once") h.input("routine-at", "2030-04-03T01:02:03.456Z");
      if (kind === "interval") h.input("routine-seconds", "90");
      if (kind === "weekly") { h.byId("routine-day-1").checked = true; h.byId("routine-day-1").dispatch("change"); }
      h.button("预览下次执行").click(); await flush(); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      const sent = h.calls.find(c => c.path === "/routines" && c.options?.method === "POST")!.options.body;
      expect(sent.schedule.kind).toBe(kind); expect(sent.expectedNextRunAt).toBe(1900000000000);
      if (kind === "interval") expect(sent.schedule).toMatchObject({ everySeconds: 90, startAt: "2030-01-01T00:00:00.123Z" });
      if (kind === "weekly") expect(sent.schedule.daysOfWeek).toEqual([1]); h.dispose();
    }
    const h = await setup(p => p === "/routines/preview" ? { ...preview, nextRunAt: null } : undefined); await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(true); h.dispose();
  });
  test("deleted toggle and filter preserve tombstones; pause/resume are revision checked", async () => {
    let active = true;
    const h = await setup(p => p.endsWith("/disable") || p.endsWith("/enable") ? { ...routine, enabled: active = !active, status: active ? "active" : "paused", revision: active ? 9 : 8 } : undefined, [routine, { ...routine, routineId: "deleted", displayName: "Tombstone", status: "deleted" }]);
    await h.page.refresh(); expect(h.page.node.textContent).not.toContain("Tombstone"); h.byId("routine-deleted").checked = true; h.byId("routine-deleted").dispatch("change"); expect(h.page.node.textContent).toContain("Tombstone");
    h.input("routine-filter", "Daily"); expect(h.page.node.textContent).not.toContain("Tombstone"); h.button("Daily report").click(); await flush();
    h.button("暂停计划").click(); await flush(); h.button("确认更新状态").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/disable"))?.options.body).toEqual({ expectedRevision: 7 });
    h.button("恢复计划").click(); await flush(); h.button("确认更新状态").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/enable"))?.options.body).toEqual({ expectedRevision: 8 }); h.dispose();
  });
  test("unsaved configuration disables side effects and unknown plan states are read only", async () => {
    const h = await setup(); await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-name", "Not saved"); expect(h.button("立即执行").disabled).toBe(true); expect(h.button("删除计划").disabled).toBe(true); h.dispose();
    const h2 = await setup(p => p === "/routines/r1" ? { ...routine, status: "future" } : undefined); await h2.page.refresh(); h2.button("Daily report").click(); await flush(); h2.input("routine-name", "Unknown state"); expect(h2.button("保存计划").disabled).toBe(true); h2.dispose();
  });
  test("unknown create outcome can be reviewed without discarding draft and never auto-retries", async () => {
    const h = await setup((p, o) => { if (p === "/routines" && o?.method === "POST") throw new Error("connection lost"); });
    await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    h.button("核对创建结果").click(); await flush(); expect(h.byId("routine-name").value).toBe("New report"); h.button("仍要创建新计划").click(); await flush(); expect(h.document.body.textContent).toContain("重复"); h.button("已核对，允许重新创建").click(); await flush();
    expect(h.calls.filter(c => c.path === "/routines" && c.options?.method === "POST")).toHaveLength(1); expect(h.button("保存计划").disabled).toBe(true); h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false); h.dispose();
  });
  test("late target and preview responses cannot overwrite a newer Agent or time selection", async () => {
    const targetWait = deferred<any>(), previewWait = deferred<any>();
    const h = await setup(p => p === "/routines/targets?agentId=agent-a" ? targetWait.promise : p === "/routines/preview" ? previewWait.promise : undefined);
    await createDraft(h); h.input("routine-agent", "agent-b", "change"); await flush(); targetWait.resolve([{ ...target, targetId: "obsolete", displayName: "OLD PRIVATE TARGET" }]); await flush(); expect(h.page.node.textContent).not.toContain("OLD PRIVATE TARGET");
    h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); h.input("routine-time", "11:30"); previewWait.resolve(preview); await flush(); expect(h.button("保存计划").disabled).toBe(true); h.dispose();
  });
  test("expired new-plan preview preserves draft and can be explicitly previewed again", async () => {
    let writes = 0; const h = await setup((p, o) => { if (p === "/routines" && o?.method === "POST") { if (++writes === 1) throw responseError(409, { code: "preview_expired" }); return { ...routine, ...o.body }; } });
    await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.byId("routine-name").value).toBe("New report"); expect(h.button("保存计划").disabled).toBe(true);
    h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false); expect(writes).toBe(1); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush(); expect(writes).toBe(2); h.dispose();
  });
  test("dispose cancels its pending confirmation and guard rejects account-invalid controls", async () => {
    const h = await setup(); await createDraft(h); const text = h.byId("routine-message"); const old = h.button("预览下次执行"); const leave = h.page.beforeLeave(); await flush(); h.page.dispose();
    expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(text.value).toBe(""); expect(await leave).toBe(false); old.click(); await flush(); expect(h.calls.some(c => c.path === "/routines/preview")).toBe(false);
    const h2 = await setup(); await createDraft(h2); const denied = h2.button("预览下次执行"); h2.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; const count = h2.calls.length; denied.click(); await h2.page.refresh(); expect(h2.calls).toHaveLength(count); h2.dispose();
  });
  test("does not load on construction; previews real schedule and saves explicit target", async () => {
    const h = await setup((p, o) => p === "/routines" && o?.method === "POST" ? { ...routine, ...o.body } : undefined);
    expect(h.calls).toHaveLength(0); await createDraft(h);
    expect(h.byId("routine-target").value).toBe(""); expect(h.button("保存计划").disabled).toBe(true);
    h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush();
    expect(h.calls.find(c => c.path === "/routines/preview")?.options.body).toEqual({ schedule: preview.schedule });
    h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.calls.find(c => c.options?.method === "POST" && c.path === "/routines")?.options.body).toEqual({ displayName: "New report", agentId: "agent-a", message: "Summarize safely", delivery: routine.delivery, schedule: preview.schedule, expectedNextRunAt: preview.nextRunAt });
    expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  test("metadata edit preserves exact interval, anchor and legacy none without sending schedule", async () => {
    const original = { ...routine, delivery: { kind: "none" } };
    const h = await setup((p, o) => p === "/routines/r1" ? o?.method === "PATCH" ? { ...original, ...o.body } : original : undefined, [original]);
    await h.page.refresh(); h.button("Daily report").click(); await flush();
    expect(h.byId("routine-seconds").value).toBe("90"); expect(h.byId("routine-start").value).toBe(schedule.startAt);
    expect(h.byId("routine-target").value).toBe(""); h.input("routine-name", "Renamed");
    h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toEqual({ expectedRevision: 7, displayName: "Renamed" }); h.dispose();
  });
  test("changing time invalidates preview and changing agent clears target", async () => {
    const h = await setup(); await createDraft(h); h.input("routine-target", target.targetId, "change");
    h.button("预览下次执行").click(); await flush(); expect(h.button("保存计划").disabled).toBe(false);
    h.input("routine-time", "10:30"); expect(h.button("保存计划").disabled).toBe(true);
    h.input("routine-agent", "agent-b", "change"); await flush(); expect(h.byId("routine-target").value).toBe(""); h.dispose();
  });
  test("metadata 409 preserves draft and requires reload acceptance and explicit confirmation", async () => {
    let revision = 7; let writes = 0;
    const h = await setup((p, o) => { if (p !== "/routines/r1") return; if (o?.method === "PATCH") { writes++; if (writes === 1) { revision = 8; throw { status: 409 }; } return { ...routine, ...o.body, revision: 9 }; } return { ...routine, revision }; });
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.input("routine-name", "Keep draft");
    h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.byId("routine-name").value).toBe("Keep draft"); expect(h.button("保存计划").disabled).toBe(true); expect(writes).toBe(1);
    h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush();
    expect(h.button("保存计划").disabled).toBe(false); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.calls.filter(c => c.options?.method === "PATCH")[1]?.options.body).toEqual({ expectedRevision: 8, displayName: "Keep draft" }); expect(h.calls.some(c => c.path === "/routines/preview")).toBe(false); expect(writes).toBe(2); h.dispose();
  });
  test("history pages by returned length, full result and delivery are separate safe text", async () => {
    const jobs = Array.from({ length: 25 }, (_, i) => ({ jobId: "j" + i, status: "completed", deliveryStatus: "unknown", scheduledFor: 1, errorText: "summary", errorTextTruncated: true }));
    const h = await setup(p => p.includes("/jobs?") ? p.endsWith("offset=0") ? jobs : [] : p === "/routine-jobs/j0" ? { job: { ...jobs[0], resultText: "<script>bad()</script>", errorText: "FULL ERROR", deliveryAnnouncementId: "a1" }, delivery: { status: "unknown", announcementId: "a1", error: "not confirmed" } } : p === "/announcements/a1" ? { announcementId: "a1", status: "failed", body: "delivered text", targets: [{ targetId: "persistent", displayName: "Team", status: "dead_letter", kind: "robot", lastError: "outcome_unknown timeout", providerMessageId: "receipt" }] } : undefined);
    await h.page.refresh(); h.button("Daily report").click(); await flush(); expect(h.button("较早记录").disabled).toBe(false);
    h.button("完整结果 j0").click(); await flush(); expect(h.page.node.textContent).toContain("FULL ERROR"); expect(h.page.node.textContent).toContain("<script>bad()</script>"); expect(h.page.node.querySelectorAll("script")).toHaveLength(0);
    h.button("查看投递 a1").click(); await flush(); expect(h.page.node.textContent).toContain("可能已送达"); expect(h.page.node.textContent).toContain("receipt");
    h.button("较早记录").click(); await flush(); expect(h.button("较早记录").disabled).toBe(true); h.button("较新记录").click(); await flush(); expect(h.calls.at(-1)?.path).toContain("offset=0"); h.dispose();
  });
  test("run-now and removal require confirmation; accepted run is not claimed completed", async () => {
    const h = await setup((p, o) => p.endsWith("/run-now") ? { jobId: "j1", status: "queued" } : p.endsWith("/remove") ? { ...routine, status: "deleted" } : undefined);
    await h.page.refresh(); h.button("Daily report").click(); await flush(); h.button("立即执行").click(); await flush();
    expect(h.document.body.textContent).toContain("重复"); expect(h.calls.some(c => c.path.endsWith("/run-now"))).toBe(false);
    h.button("确认执行").click(); await flush(); expect(h.notices.join()).toContain("202"); expect(h.calls.find(c => c.path.endsWith("/run-now"))?.options.body).toEqual({ expectedRevision: 7 });
    h.button("删除计划").click(); await flush(); h.button("确认删除").click(); await flush(); expect(h.page.node.textContent).toContain("历史保留"); h.dispose();
  });
  test("dirty leave supports stay discard save; pending mutation cannot be lost", async () => {
    const pending = deferred<any>(); const h = await setup((p, o) => p === "/routines" && o?.method === "POST" ? pending.promise : undefined);
    await createDraft(h); let leaving = h.page.beforeLeave(); await flush(); h.button("留在此页").click(); expect(await leaving).toBe(false);
    h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush(); leaving = h.page.beforeLeave(); await flush(); h.button("保存后离开").click(); await flush(); h.button("确认保存").click(); await flush();
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false); pending.resolve(routine); await flush(); expect(await leaving).toBe(true); h.dispose();
    const h2 = await setup(); await createDraft(h2); const discarded = h2.page.beforeLeave(); await flush(); h2.button("放弃修改").click(); expect(await discarded).toBe(true); expect(h2.page.isDirty()).toBe(false); h2.dispose();
  });
  test("late responses and detached controls cannot act after dispose or account guard", async () => {
    const pending = deferred<any>(); const h = await setup(p => p === "/routines/preview" ? pending.promise : undefined);
    await createDraft(h); const old = h.button("预览下次执行"); old.click(); await flush(); h.dispose(); pending.resolve(preview); await flush(); old.click(); await flush(); expect(h.page.node.textContent).toBe(""); expect(h.calls.filter(c => c.path === "/routines/preview")).toHaveLength(1);
  });
});

describe("routine workspace write switch", () => {
  const posts = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method === "POST" && c.path === "/routines");
  const prepare = async (h: Awaited<ReturnType<typeof setup>>) => {
    await createDraft(h); h.input("routine-target", target.targetId, "change"); h.button("预览下次执行").click(); await flush();
  };
  test("defaults off, asks before enabling, and sends workspaceWrite only when on", async () => {
    const h = await setup();
    try {
      await prepare(h);
      const box = h.byId("routine-workspace-write"); expect(box.checked).toBe(false);
      box.checked = true; box.dispatch("change"); await flush();
      expect(h.document.body.querySelector("dialog")!.textContent).toContain("定时任务将获得该 Agent 工作目录的写权限。确认？");
      h.button("取消").click(); await flush(); expect(h.byId("routine-workspace-write").checked).toBe(false);
      const again = h.byId("routine-workspace-write"); again.checked = true; again.dispatch("change"); await flush(); h.button("确认启用").click(); await flush();
      expect(h.byId("routine-workspace-write").checked).toBe(true);
      h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(posts(h)[0]?.options.body).toMatchObject({ workspaceWrite: true });
    } finally { h.dispose(); }
  });
  test("unchanged switch is not part of the create or patch payload", async () => {
    const h = await setup();
    try {
      await prepare(h); h.button("保存计划").click(); await flush(); h.button("确认保存").click(); await flush();
      expect(posts(h)[0]?.options.body).not.toHaveProperty("workspaceWrite");
    } finally { h.dispose(); }
  });
});
