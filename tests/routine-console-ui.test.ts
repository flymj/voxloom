import { expect, test } from "bun:test";
import { CONSOLE_HTML, CONSOLE_JS } from "../src/admin/console-assets.ts";

const agent = { agentId: "agent-a", kind: "local", enabled: true, capabilityPacks: ["assistant"], displayName: "研究助手", instructions: "Read only", revision: 1 };
const targets = [{ targetId: "installation:room", kind: "conversation", installationId: "room", displayName: "研发群" }, { targetId: "robot:robot", kind: "robot", robotId: "robot", displayName: "运维群" }];
const schedule = { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" };
const routine = { routineId: "routine-a", displayName: "每日研究", agentId: agent.agentId, message: "读取最新进展", schedule, scheduleLabel: "每天 09:30", nextRunAt: 1790472600000, revision: 3, status: "active", enabled: true, owner: { kind: "operator" }, delivery: { kind: "robot", robotId: "robot" } };
type Call = { path: string; method: string; body: any; options: any };
type Stub = (call: Call) => Response | Promise<Response> | undefined;
function defaults(path: string): any {
  if (path.endsWith("/routines")) return [routine];
  if (path.includes("/routines/targets?")) return targets;
  if (path.endsWith("/routines/preview")) return { schedule, description: "每天 09:30", nextRunAt: routine.nextRunAt };
  if (path.endsWith("/routines/routine-a")) return routine;
  if (path.endsWith("/agents")) return [agent];
  if (path.endsWith("/overview")) return { agents: {}, channels: {}, installations: {}, tasks: { states: {} } };
  if (path.endsWith("/tasks")) return { total: 0, states: {} };
  return [];
}
function attrs(source: string) { return Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(m => [m[1]!, m[2] ?? ""])); }
function harness(stub?: Stub) {
  const nodes = new Map<string, any>(), calls: Call[] = [];
  let current: any = null, fields: any[] = [];
  const select = (list: any[], s: string) => list.filter(f => (!s.includes('name="') || f.name === s.match(/name="([^"]+)"/)?.[1]) && (!s.includes(":checked") || f.checked));
  function node(key: string): any {
    if (!nodes.has(key)) {
      let html = "";
      const n: any = { value: "", textContent: "", hidden: false, disabled: false, open: false, dataset: {}, style: {}, listeners: new Map(), classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(name: string, cb: Function) { this.listeners.set(name, cb); }, focus() {}, setAttribute() {}, removeAttribute() {}, reset() {}, reportValidity: () => true,
        querySelector: node, querySelectorAll: () => [], replaceChildren() { this.innerHTML = ""; }, close() { this.open = false; this.listeners.get("close")?.(); }, showModal() { this.open = true; } };
      Object.defineProperty(n, "innerHTML", { get: () => html, set: (value: string) => {
        html = value; if (key !== "#editor-body") return;
        if (current) current.isConnected = false;
        fields = []; const match = value.match(/<form\b([^>]*)>/);
        current = match ? { ...node("#editor-form"), isConnected: true, dataset: Object.fromEntries(Object.entries(attrs(match[1]!)).filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v])) } : null;
        if (current) { const own = fields; nodes.set("#editor-form", current); current.querySelectorAll = (s: string) => select(own, s); current.querySelector = (s: string) => s.includes("submit") ? node("#routine-save") : s.startsWith("#") ? node(s) : select(own, s)[0] || null; }
        for (const m of value.matchAll(/<(input|select|textarea)\b([^>]*)(?:>([\s\S]*?)<\/\1>)?/g)) {
          const a = attrs(m[2]!); if (!a.name) continue;
          const options = [...(m[3] || "").matchAll(/<option\b([^>]*)>/g)].map(o => attrs(o[1]!));
          const owner = current;
          fields.push({ ...a, value: a.value ?? ((options.find(o => "selected" in o) || options[0])?.value ?? m[3] ?? ""), checked: "checked" in a, disabled: "disabled" in a, dataset: {}, closest: () => owner });
        }
      }}); nodes.set(key, n);
    } return nodes.get(key);
  }
  node("#editor-body").querySelectorAll = (s: string) => select(fields, s);
  const document = { querySelector: node, querySelectorAll: () => [], body: node("body"), listeners: new Map(), addEventListener(n: string, cb: Function) { this.listeners.set(n, cb); } };
  const confirmations: string[] = [];
  const window = { location: { hash: "", pathname: "/", search: "" }, scrollTo() {}, confirm: (message: string) => { confirmations.push(message); return true; }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const source = CONSOLE_JS.replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", source + "\nreturn { state, render, submitForm, closeDialog, clearSession, openForm };")(document, window, window.location, async (path: string, options: any) => {
    const call = { path, method: options.method, body: options.body ? JSON.parse(options.body) : undefined, options }; calls.push(call); return await stub?.(call) ?? Response.json(path.endsWith("/routines/preview") ? { ...defaults(path), schedule: call.body.schedule } : defaults(path));
  }, { replaceState() {} }, function(form: any) { const data = new FormData(); for (const f of form.querySelectorAll("input, select, textarea")) if (!f.disabled && (f.type !== "checkbox" || f.checked)) data.append(f.name, f.value); return data; }, () => 0);
  Object.assign(ui.state, { user: { userId: "alice" }, agents: [agent, { ...agent, agentId: "agent-b" }], view: "agents", overview: defaults("/overview") });
  const query = (s: string) => select(fields, s);
  const click = (dataset: Record<string, string>) => document.listeners.get("click")({ target: { closest: () => ({ dataset, closest: () => current }) } });
  const fill = (values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) { const f = query(`[name="${k}"]`)[0]; expect(f).toBeDefined(); f.value = v; } };
  const change = async (name: string, value: string) => { fill({ [name]: value }); await document.listeners.get("change")({ target: query(`[name="${name}"]`)[0] }); };
  return { ui, node, calls, click, fill, change, query, window, confirmations, document, form: () => current, submit: () => ui.submitForm(current) };
}
for (const everySeconds of [90, 1]) test(`${everySeconds}-second interval metadata passes number-input constraints without a time change`, async () => {
  const original = { ...routine, schedule: { kind: "interval", everySeconds, startAt: "2020-01-02T01:35:12.345Z", timezone: "Asia/Shanghai" } };
  const h = harness(c => c.path.endsWith("/routines/routine-a") && c.method === "GET" ? Response.json(original) : undefined);
  await h.click({ action: "routine-edit", id: routine.routineId });
  const input = h.query('[name="everyMinutes"]')[0];
  expect(input.value).toBe(String(everySeconds / 60)); expect(input.step).toBe("any"); expect(Number(input.min)).toBe(Math.min(1, everySeconds / 60));
  h.fill({ displayName: "仅改标题" });
  const form = h.form();
  // Honor the emitted number input attributes instead of the harness's default true.
  form.reportValidity = () => {
    const value = Number(input.value), min = Number(input.min ?? 0), step = Number(input.step || 1);
    return value >= min && value <= Number(input.max) && (input.step === "any" || Math.abs((value - min) / step - Math.round((value - min) / step)) < 1e-8);
  };
  await h.node("#editor-body").listeners.get("submit")({ target: form, preventDefault() {} });
  const write = h.calls.find(c => c.method === "PATCH"); expect(write?.body).toMatchObject({ displayName: "仅改标题", expectedRevision: 3 }); expect(write?.body).not.toHaveProperty("schedule"); expect(h.calls.some(c => c.path.endsWith("/preview"))).toBe(false);
});

test("new interval minute input accepts fractional minutes but retains the one-minute minimum", async () => {
  const h = harness(); await h.click({ action: "routine-create" }); await h.change("scheduleKind", "interval");
  expect(h.query('[name="everyMinutes"]')[0]).toMatchObject({ step: "any", min: "1" });
});

test("creation quotes untrusted title, bounds name and filters unsupported Agents", async () => {
  const h = harness(); h.ui.state.agents.push({ ...agent, agentId: "disabled", enabled: false }, { ...agent, agentId: "remote", kind: "qca" }, { ...agent, agentId: "coding-only", capabilityPacks: ["coding"] });
  await h.click({ action: "routine-create" }); expect(h.query('[name="displayName"]')[0].maxlength).toBe("120");
  const html = h.node("#editor-body").innerHTML; for (const id of ["disabled", "remote", "coding-only"]) expect(html).not.toContain('value="' + id + '"');
  await h.change("agentId", agent.agentId); h.fill({ displayName: '<img src=x onerror="bad()">', message: "<script>bad()</script>" }); await h.change("scheduleKind", "weekly");
  expect(h.node("#editor-body").innerHTML).toContain("&lt;img"); expect(h.node("#editor-body").innerHTML).not.toContain("<img"); expect(h.node("#editor-body").innerHTML).not.toContain("<script>");
});

test("delivery record button reads the specific existing announcement, never retries delivery", async () => {
  const h = harness(c => c.path.endsWith("/announcements/announcement-a") ? Response.json({ announcementId: "announcement-a", status: "dead_letter", body: "<b>Full output</b>", targets: [{ kind: "robot", status: "dead_letter", displayName: "运维群", lastError: "outcome_unknown: response lost" }] }) : undefined);
  await h.click({ action: "routine-delivery", id: "announcement-a" });
  expect(h.calls).toEqual([expect.objectContaining({ path: "/api/admin/v1/announcements/announcement-a", method: "GET" })]);
  expect(h.node("#editor-body").innerHTML).toContain("可能已送达"); expect(h.node("#editor-body").innerHTML).toContain("&lt;b&gt;Full output"); expect(h.node("#editor-body").innerHTML).not.toContain("announcement-retry");
});

for (const part of ["targets", "preview"]) test(`${part} failure blocks save and remains recoverable`, async () => {
  let fail = true; const h = harness(c => c.path.includes("/routines/" + part) && fail ? Response.json({ message: "temporarily unavailable" }, { status: 503 }) : undefined);
  await h.click({ action: "routine-create" }); await h.change("agentId", agent.agentId); h.fill({ displayName: "研究", message: "Read only" });
  if (part === "targets") { expect(h.node("#editor-body").innerHTML).toContain("目标读取失败"); await h.click({ action: "routine-preview" }); }
  else { h.fill({ targetId: "robot:robot" }); await h.click({ action: "routine-preview" }); expect(h.node("#routine-preview-result").innerHTML).toContain("失败"); }
  await h.submit(); expect(h.node("#routine-save").disabled).toBe(true); expect(h.calls.some(c => c.path.endsWith("/routines") && c.method === "POST")).toBe(false);
  fail = false; if (part === "targets") { await h.click({ action: "routine-targets-refresh" }); h.fill({ targetId: "robot:robot" }); } await h.click({ action: "routine-preview" }); await h.submit();
  expect(h.calls.some(c => c.path.endsWith("/routines") && c.method === "POST")).toBe(true);
});

test("successful save with failed refresh closes form and never asks to save again", async () => {
  const h = harness(c => c.path.endsWith("/routines") ? Response.json(c.method === "POST" ? routine : {}, { status: c.method === "POST" ? 201 : 503 }) : undefined);
  await prepared(h); await h.submit(); expect(h.node("#editor").open).toBe(false); expect(h.node("#toast").textContent).toContain("已保存"); expect(h.node("#toast").textContent).toContain("读取失败"); expect(h.node("#toast").textContent).toContain("不要重复提交");
});

test("pause/resume uses backend truth; consumed once is finished even if enabled", async () => {
  let item = { ...routine };
  const h = harness(c => c.path.endsWith("/disable") ? (item = { ...item, enabled: false, status: "paused", revision: 4 }, Response.json(item)) : c.path.endsWith("/enable") ? (item = { ...item, enabled: true, status: "active", revision: 5 }, Response.json(item)) : c.path.endsWith("/routines") ? Response.json([item]) : undefined);
  await h.click({ view: "routines" }); await h.click({ action: "routine-toggle", id: routine.routineId }); expect(h.node("#content").innerHTML).toContain("已暂停");
  await h.click({ action: "routine-toggle", id: routine.routineId }); expect(h.calls.find(c => c.path.endsWith("/enable"))?.body).toEqual({ expectedRevision: 4 }); expect(h.node("#content").innerHTML).toContain("已启用");
  h.ui.state.routines = [{ ...item, status: "finished", nextRunAt: null }]; h.ui.render(); expect(h.node("#content").innerHTML).toContain("已结束"); expect(h.node("#content").innerHTML).not.toContain('data-action="routine-toggle"');
});

test("save freezes the server-normalized interval start so displayed next time is exact", async () => {
  const normalized = { kind: "interval", everySeconds: 300, startAt: "2030-01-02T01:35:00.000Z", timezone: "Asia/Shanghai" };
  const h = harness(c => c.path.endsWith("/preview") ? Response.json({ schedule: normalized, nextRunAt: Date.parse(normalized.startAt), description: "每 5 分钟" }) : undefined);
  await h.click({ action: "routine-create" }); await h.change("agentId", "agent-a"); await h.change("scheduleKind", "interval");
  h.fill({ displayName: "读取", message: "只读研究", everyMinutes: "5", targetId: "installation:room" });
  await h.click({ action: "routine-preview" }); expect(h.node("#routine-preview-result").innerHTML).toContain("09:35:00"); await h.submit();
  expect(h.calls.find(c => c.path.endsWith("/routines") && c.method === "POST")?.body).toMatchObject({ schedule: normalized, delivery: { kind: "conversation", installationId: "room" } });
});

test("save carries captured next occurrence and expired preview never silently moves to tomorrow", async () => {
  const expectedNextRunAt = Date.parse("2030-01-01T01:00:00Z");
  const h = harness(c => c.path.endsWith("/preview") ? Response.json({ schedule: { ...schedule, time: "09:00" }, nextRunAt: expectedNextRunAt, description: "每天09:00" }) : c.path.endsWith("/routines") && c.method === "POST" ? Response.json({ code: "preview_expired", message: "时间预览已过期" }, { status: 409 }) : undefined);
  await prepared(h); await h.submit();
  expect(h.calls.find(c => c.path.endsWith("/routines") && c.method === "POST")?.body.expectedNextRunAt).toBe(expectedNextRunAt);
  expect(h.calls.filter(c => c.path.endsWith("/routines") && c.method === "POST")).toHaveLength(1);
  expect(h.node("#toast").textContent).toContain("重新预览"); expect(h.node("#editor").open).toBe(false);
});

for (const original of [
  { ...routine, schedule: { kind: "interval", everySeconds: 300, startAt: "2020-01-02T01:35:12.345Z", timezone: "Asia/Shanghai" } },
  { ...routine, schedule: { kind: "once", at: "2020-01-02T01:35:12.345Z", timezone: "Asia/Shanghai" }, status: "finished", nextRunAt: null, lastEnqueuedAt: Date.parse("2020-01-02T01:35:12.345Z") },
]) test(`${original.schedule.kind} past schedule metadata save needs no preview and omits schedule`, async () => {
  const h = harness(c => c.path.endsWith("/routines/routine-a") && c.method === "GET" ? Response.json(original) : c.path.endsWith("/preview") ? Response.json({ message: "past time" }, { status: 400 }) : undefined);
  await h.click({ action: "routine-edit", id: routine.routineId }); h.fill({ displayName: "改名", message: "新的只读研究", targetId: "installation:room" });
  expect(h.node("#routine-save").disabled).toBe(false); expect(h.node("#routine-preview-result").innerHTML).toContain("时间未修改");
  await h.submit(); expect(h.calls.filter(c => c.path.endsWith("/preview"))).toHaveLength(0);
  expect(h.calls.find(c => c.method === "PATCH")?.body).toEqual({ expectedRevision: 3, displayName: "改名", message: "新的只读研究", agentId: agent.agentId, delivery: { kind: "conversation", installationId: "room" } });
});

test("editing time requires fresh preview but reverting displayed time permits metadata-only save", async () => {
  const h = harness(); await h.click({ action: "routine-edit", id: routine.routineId });
  await h.change("time", "10:30"); expect(h.node("#routine-save").disabled).toBe(true); await h.submit(); expect(h.calls.some(c => c.method === "PATCH")).toBe(false);
  await h.click({ action: "routine-preview" }); await h.submit(); expect(h.calls.find(c => c.method === "PATCH")?.body).toMatchObject({ schedule: { ...schedule, time: "10:30" }, expectedNextRunAt: routine.nextRunAt });
  await h.click({ action: "routine-edit", id: routine.routineId }); await h.change("time", "11:30"); await h.change("time", "09:30"); await h.submit();
  expect(h.calls.filter(c => c.method === "PATCH").at(-1)?.body).not.toHaveProperty("schedule");
});

test("a freshly deleted edit response opens history guidance, never a writable form", async () => {
  const h = harness(c => c.path.endsWith("/routines/routine-a") ? Response.json({ ...routine, status: "deleted", deletedAt: 1 }) : undefined);
  await h.click({ action: "routine-edit", id: routine.routineId }); expect(h.form()).toBeNull(); expect(h.node("#editor-title").textContent).toContain("已删除"); expect(h.node("#editor-body").innerHTML).toContain('data-action="routine-history"');
  expect(h.calls.every(c => c.method === "GET")).toBe(true);
});

test("deleted plans remain discoverable with history-only rows and session-cleared toggle", async () => {
  let deleted = false;
  const h = harness(c => c.path.endsWith("/remove") ? (deleted = true, Response.json({ ...routine, status: "deleted" })) : c.path.endsWith("/routines") ? Response.json([{ ...routine, ...(deleted ? { status: "deleted", deletedAt: 1 } : {}) }]) : undefined);
  await h.click({ view: "routines" }); await h.click({ action: "routine-remove", id: routine.routineId });
  expect(h.node("#content").innerHTML).not.toContain("每日研究"); expect(h.node("#content").innerHTML).toContain("显示已删除");
  await h.click({ action: "routines-show-deleted" }); const html = h.node("#content").innerHTML;
  expect(html).toContain("每日研究"); expect(html).toContain("已删除"); expect(html).toContain('data-action="routine-history"');
  for (const action of ["routine-edit", "routine-toggle", "routine-run-now", "routine-remove"]) expect(html).not.toContain('data-action="' + action + '"');
  await h.click({ action: "routine-history", id: routine.routineId }); expect(h.node("#editor-title").textContent).toContain("已删除"); expect(h.node("#editor-body").innerHTML).not.toContain("routine-run-now");
  h.ui.clearSession(); expect(h.ui.state.routineShowDeleted).toBe(false);
});

test("metadata edits preserve the original instant precision through preview", async () => {
  const original = { kind: "interval", everySeconds: 300, startAt: "2030-01-02T01:35:12.345Z", timezone: "Asia/Shanghai" };
  const h = harness(c => c.path.endsWith("/routines/routine-a") ? Response.json({ ...routine, schedule: original }) : undefined);
  await h.click({ action: "routine-edit", id: routine.routineId }); h.fill({ displayName: "改名" }); await h.click({ action: "routine-preview" });
  expect(h.calls.at(-1)?.body).toEqual({ schedule: original }); await h.submit(); expect(h.calls.find(c => c.method === "PATCH")?.body).not.toHaveProperty("schedule");
});

test("editing an ISO instant uses selected timezone, never browser timezone epochs", async () => {
  const h = harness(c => c.path.endsWith("/routines/routine-a") ? Response.json({ ...routine, schedule: { kind: "once", at: "2030-01-02T01:30:00.000Z", timezone: "Asia/Shanghai" } }) : undefined);
  await h.click({ action: "routine-edit", id: routine.routineId }); expect(h.query('[name="at"]')[0].value).toBe("2030-01-02T09:30");
  await h.change("timezone", "America/New_York"); await h.click({ action: "routine-preview" });
  expect(h.calls.at(-1)?.body.schedule).toEqual({ kind: "once", at: "2030-01-02T09:30", timezone: "America/New_York" });
});

for (const interruption of ["close", "new", "account"]) test(`late targets cannot recreate an editor after ${interruption}`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.path.includes("/routines/targets?") ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ action: "routine-create" }); const pending = h.change("agentId", "agent-a"); await tick(); const old = h.form();
  if (interruption === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; } else h.ui.closeDialog();
  if (interruption === "new") await h.click({ action: "routine-create" }); const html = h.node("#editor-body").innerHTML;
  finish(Response.json(targets)); await pending; await h.ui.submitForm(old).catch((e: Error) => expect(e.name).toBe("AbortError"));
  expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.ui.state.routineTargets).toEqual([]); expect(h.calls.every(c => c.method === "GET")).toBe(true);
});

for (const status of [200, 503]) test(`older preview ${status} cannot replace a newer preview`, async () => {
  let finish!: (r: Response) => void, count = 0;
  const h = harness(c => c.path.endsWith("/preview") && ++count === 1 ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ action: "routine-create" }); await h.change("agentId", "agent-a"); h.fill({ targetId: "robot:robot" });
  const pending = h.click({ action: "routine-preview" }); await tick(); await h.change("time", "10:30"); await h.click({ action: "routine-preview" });
  const preview = h.ui.state.routinePreview; finish(Response.json({ message: "stale error", ...defaults("/routines/preview") }, { status })); await pending;
  expect(h.ui.state.routinePreview).toEqual(preview); expect(h.node("#routine-preview-result").innerHTML).not.toContain("stale error"); expect(h.node("#routine-save").disabled).toBe(false);
});

test("typed schedule invalidates save immediately, including change without an event at submit", async () => {
  const h = harness(); await prepared(h); expect(h.node("#routine-save").disabled).toBe(false);
  h.fill({ time: "11:00" }); await h.document.listeners.get("input")({ target: h.query('[name="time"]')[0] }); expect(h.node("#routine-save").disabled).toBe(true);
  await h.click({ action: "routine-preview" }); h.fill({ time: "12:00" }); await h.submit(); expect(h.calls.some(c => c.path.endsWith("/routines") && c.method === "POST")).toBe(false);
});

for (const action of ["routine-edit", "routine-history", "routine-job"]) test(`late ${action} read never replaces new dialog`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(() => new Promise(resolve => { finish = resolve; })); const pending = h.click({ action, id: "old" }); await tick();
  h.ui.closeDialog(); await h.click({ action: "routine-create" }); const html = h.node("#editor-body").innerHTML;
  finish(Response.json(action === "routine-edit" ? routine : action === "routine-history" ? [] : { job: {} })); await pending; expect(h.node("#editor-body").innerHTML).toBe(html);
});

for (const status of [200, 409, 503]) test(`same-account late save ${status} cannot close a new editor`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.path.endsWith("/routines") && c.method === "POST" ? new Promise(resolve => { finish = resolve; }) : undefined);
  await prepared(h); const pending = h.submit(); h.ui.closeDialog(); h.ui.openForm("agent", null); const html = h.node("#editor-body").innerHTML;
  finish(Response.json({}, { status })); await pending; expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.node("#toast").textContent).not.toContain("已保存");
});

function historyRows(count: number) { return Array.from({ length: count }, (_, i) => ({ jobId: "history-job-" + i, routineId: routine.routineId, status: "completed", scheduledFor: routine.nextRunAt - i * 60000, errorText: "", deliveryStatus: "queued", deliveryAnnouncementId: "" })); }
function historyPage(call: Call, rows: any[]) { const url = new URL(call.path, "http://fixture"); if (!url.pathname.endsWith("/jobs")) return undefined; const offset = Number(url.searchParams.get("offset") || 0), limit = Number(url.searchParams.get("limit") || rows.length); return Response.json(rows.slice(offset, offset + limit)); }

for (const count of [26, 50]) test(`history pagination keeps ${count} summaries discoverable without fetching full results`, async () => {
  const rows = historyRows(count), h = harness(c => c.path.endsWith("/routine-jobs/history-job-25") ? Response.json({ job: { ...rows[25], resultText: "explicit-full-result" }, delivery: null }) : historyPage(c, rows));
  await h.click({ view: "routines" });
  expect(h.calls.filter(c => new URL(c.path, "http://fixture").pathname.endsWith("/jobs")).map(c => c.path)).toEqual(["/api/admin/v1/routines/routine-a/jobs?limit=1&offset=0"]);
  await h.click({ action: "routine-history", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith("/jobs?limit=25&offset=0"); expect(h.ui.state.routineJobs).toHaveLength(25);
  expect(h.node("#editor-body").innerHTML).toContain("较早记录"); expect(h.node("#editor-body").innerHTML).not.toContain("较新记录");
  await h.click({ action: "routine-history-older", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith("/jobs?limit=25&offset=25"); expect(h.node("#editor-body").innerHTML).toContain("history-job-25");
  expect(h.calls.every(c => c.method === "GET" && !c.path.includes("/routine-jobs/"))).toBe(true);
  if (count === 50) {
    await h.click({ action: "routine-history-older", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith("/jobs?limit=25&offset=50"); expect(h.ui.state.routineJobs).toHaveLength(0); expect(h.node("#editor-body").innerHTML).toContain("较新记录");
  }
  const calls = h.calls.length; await h.click({ action: "routine-history-older", id: routine.routineId }); expect(h.calls).toHaveLength(calls);
  await h.click({ action: "routine-history-newer", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith(count === 50 ? "/jobs?limit=25&offset=25" : "/jobs?limit=25&offset=0");
  await h.click({ action: "routine-job", id: "history-job-25" }); expect(h.node("#editor-body").innerHTML).toContain("explicit-full-result"); expect(h.ui.state.routineHistory).toBeNull();
});

for (const interruption of ["close", "new", "account"]) test(`pending history page cannot restore ${interruption} editor state`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.path.endsWith("/jobs?limit=25&offset=25") ? new Promise(resolve => { finish = resolve; }) : historyPage(c, historyRows(50)));
  await h.click({ view: "routines" }); await h.click({ action: "routine-history", id: routine.routineId });
  const pending = h.click({ action: "routine-history-older", id: routine.routineId }); await tick(); expect(finish).toBeFunction();
  const count = h.calls.length; await h.click({ action: "routine-history-older", id: routine.routineId }); expect(h.calls).toHaveLength(count);
  if (interruption === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; } else h.ui.closeDialog();
  if (interruption === "new") await h.click({ action: "routine-create" }); const html = h.node("#editor-body").innerHTML;
  finish(Response.json(historyRows(25))); await pending;
  expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.ui.state.routineHistory).toBeNull(); expect(h.ui.state.routineJobs).toEqual([]);
  const after = h.calls.length; await h.click({ action: "routine-history-newer", id: routine.routineId }); expect(h.calls).toHaveLength(after);
});

test("history marks truncated error summaries and explicit detail retains the full error", async () => {
  const fullError = "完整错误".repeat(150), summary = { ...historyRows(1)[0], status: "failed", errorText: "错误摘要", errorTextTruncated: true };
  const h = harness(c => c.path.endsWith("/routine-jobs/history-job-0") ? Response.json({ job: { ...summary, errorText: fullError }, delivery: null }) : historyPage(c, [summary]));
  await h.click({ action: "routine-history", id: routine.routineId }); expect(h.node("#editor-body").innerHTML).toContain("错误摘要已截断"); expect(h.node("#editor-body").innerHTML).not.toContain(fullError);
  await h.click({ action: "routine-job", id: "history-job-0" }); expect(h.node("#editor-body").innerHTML).toContain(fullError);
});

test("history page failures retry the same offset and can navigate back", async () => {
  let fail = true;
  const h = harness(c => c.path.endsWith("/jobs?limit=25&offset=25") && fail ? Response.json({}, { status: 503 }) : historyPage(c, historyRows(26)));
  await h.click({ view: "routines" }); await h.click({ action: "routine-history", id: routine.routineId }); await h.click({ action: "routine-history-older", id: routine.routineId });
  expect(h.node("#editor-title").textContent).toContain("读取失败"); expect(h.node("#editor-body").innerHTML).toContain("较新记录"); expect(h.ui.state.routineJobs).toEqual([]);
  fail = false; await h.click({ action: "routine-history-retry", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith("/jobs?limit=25&offset=25"); expect(h.ui.state.routineJobs).toHaveLength(1);
  await h.click({ action: "routine-history-newer", id: routine.routineId }); expect(h.calls.at(-1)?.path).toEndWith("/jobs?limit=25&offset=0");
});

const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
async function prepared(h: ReturnType<typeof harness>) {
  await h.click({ action: "routine-create" }); await h.change("agentId", agent.agentId);
  h.fill({ displayName: "每日研究", message: "读取最新进展", targetId: "robot:robot" });
  await h.click({ action: "routine-preview" });
}
for (const operator of [false, true]) test(`scheduled console visible to own tenant, operator=${operator}`, async () => {
  const h = harness(); Object.assign(h.ui.state, { operator, token: operator ? "fixture-token" : "" });
  expect(CONSOLE_HTML).toContain('data-view="routines"');
  expect(CONSOLE_HTML).toContain("定时任务"); await h.click({ view: "routines" });
  expect(h.calls.some(c => c.path.endsWith("/routines"))).toBe(true);
  for (const text of ["每日研究", "Asia/Shanghai", "下次", "每天 09:30", "研究助手", "创建者", "历史", "结果"]) expect(h.node("#content").innerHTML).toContain(text);
});

test("recoverable read error is not an empty success; empty CTA opens manager", async () => {
  let fail = true; const h = harness(c => c.path.endsWith("/routines") ? Response.json(fail ? {} : [], { status: fail ? 503 : 200 }) : undefined);
  await h.click({ view: "routines" }); expect(h.node("#content").innerHTML).toContain("读取失败"); expect(h.ui.state.stale).toBe(false);
  fail = false; await h.click({ action: "routines-refresh" }); expect(h.node("#content").innerHTML).toContain("还没有定时任务");
  await h.click({ action: "routine-create" }); expect(h.form()).not.toBeNull();
});

for (const [kind, values, expected] of [
  ["once", { at: "2030-01-02T09:30" }, { kind: "once", at: "2030-01-02T09:30", timezone: "Asia/Shanghai" }],
  ["interval", { everyMinutes: "5", startAt: "" }, { kind: "interval", everySeconds: 300, timezone: "Asia/Shanghai" }],
  ["daily", { time: "09:30" }, schedule],
  ["weekly", { time: "09:30" }, { kind: "weekly", time: "09:30", daysOfWeek: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" }],
] as const) test(`${kind}: exact authoritative preview and explicit save only`, async () => {
  const h = harness(); await h.click({ action: "routine-create" });
  expect(h.query('[name="agentId"]')[0].value).toBe(""); expect(h.query('[name="targetId"]')[0].value).toBe("");
  await h.change("agentId", agent.agentId); await h.change("scheduleKind", kind); h.fill(values);
  if (kind === "weekly") for (const f of h.query('[name="daysOfWeek"]')) f.checked = ["1", "2", "3", "4", "5"].includes(f.value);
  h.fill({ displayName: "每日研究", message: "读取最新进展", targetId: "robot:robot" });
  await h.submit(); expect(h.calls.filter(c => c.method !== "GET")).toEqual([]);
  await h.click({ action: "routine-preview" }); expect(h.calls.at(-1)?.body).toEqual({ schedule: expected });
  expect(h.node("#routine-preview-result").innerHTML).toContain("Asia/Shanghai");
  expect(h.node("#editor-body").innerHTML).toContain("只读");
  await h.submit(); const writes = h.calls.filter(c => c.method !== "GET" && !c.path.endsWith("/preview"));
  expect(writes).toEqual([expect.objectContaining({ path: "/api/admin/v1/routines", body: { displayName: "每日研究", agentId: "agent-a", message: "读取最新进展", schedule: expected, expectedNextRunAt: routine.nextRunAt, delivery: { kind: "robot", robotId: "robot" } } })]);
  expect(h.confirmations).toEqual([]); expect(h.node("#editor").open).toBe(false);
});

test("Agent change clears target and refreshes choices; latest target response wins", async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.path.endsWith("targets?agentId=agent-a") ? new Promise(resolve => { finish = resolve; }) : c.path.endsWith("targets?agentId=agent-b") ? Response.json([{ ...targets[0], targetId: "installation:new", installationId: "new" }]) : undefined);
  await h.click({ action: "routine-create" }); const pending = h.change("agentId", "agent-a"); await tick();
  await h.change("agentId", "agent-b"); finish(Response.json(targets)); await pending;
  expect(h.query('[name="targetId"]')[0].value).toBe(""); expect(h.node("#editor-body").innerHTML).toContain("installation:new"); expect(h.node("#editor-body").innerHTML).not.toContain('value="robot:robot"');
});

for (const interruption of ["close", "new", "account", "schedule"]) test(`late preview cannot restore save after ${interruption}`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.path.endsWith("/preview") ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ action: "routine-create" }); await h.change("agentId", "agent-a"); h.fill({ targetId: "robot:robot" });
  const pending = h.click({ action: "routine-preview" }); await tick();
  if (interruption === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; }
  else if (interruption === "schedule") await h.change("timezone", "UTC"); else h.ui.closeDialog();
  if (interruption === "new") await h.click({ action: "routine-create" });
  const before = h.node("#editor-body").innerHTML; finish(Response.json(defaults("/routines/preview"))); await pending;
  expect(h.node("#editor-body").innerHTML).toBe(before); expect(h.ui.state.routinePreview).toBeNull();
});

test("409 discards cached revision and form; never force-replays", async () => {
  const h = harness(c => c.method === "PATCH" ? Response.json({ message: "conflict" }, { status: 409 }) : undefined);
  await h.click({ view: "routines" }); await h.click({ action: "routine-edit", id: routine.routineId });
  await h.click({ action: "routine-preview" }); const old = h.form(); await h.submit(); await h.ui.submitForm(old);
  expect(h.calls.filter(c => c.method === "PATCH")).toHaveLength(1); expect(h.calls.find(c => c.method === "PATCH")?.body.expectedRevision).toBe(3);
  expect(h.node("#editor").open).toBe(false); expect(h.node("#toast").textContent).toContain("重新"); expect(h.node("#editor-body").innerHTML).not.toContain("accept-conflict");
});

for (const action of ["routine-toggle", "routine-remove", "routine-run-now"]) {
  test(`${action} cancel and account/dialog confirmation guards`, async () => {
    const h = harness(); await h.click({ view: "routines" }); h.calls.length = 0;
    h.window.confirm = () => false; await h.click({ action, id: routine.routineId }); expect(h.calls).toEqual([]);
    for (const mode of ["dialog", "account"]) {
      h.window.confirm = () => { if (mode === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; } else h.ui.closeDialog(); return true; };
      await h.click({ action, id: routine.routineId }); expect(h.calls).toEqual([]);
    }
  });
  test(`${action} revision is captured, duplicate direct handler blocked`, async () => {
    let finish!: (r: Response) => void; const h = harness(c => c.method === "POST" ? new Promise(resolve => { finish = resolve; }) : undefined);
    await h.click({ view: "routines" }); const pending = h.click({ action, id: routine.routineId }); await tick(); await h.click({ action, id: routine.routineId });
    const writes = h.calls.filter(c => c.method === "POST"); expect(writes).toHaveLength(1); expect(writes[0]?.body).toEqual({ expectedRevision: 3 });
    expect(writes[0]?.path).toEndWith(action === "routine-toggle" ? "/disable" : action === "routine-remove" ? "/remove" : "/run-now");
    if (action === "routine-run-now") expect(h.confirmations[0]).toContain("投递");
    finish(Response.json(routine)); await pending;
  });
}

for (const status of [200, 409, 503]) test(`old ${status} save cannot affect next session or dialog`, async () => {
  let finish!: (r: Response) => void;
  const h = harness(c => c.method === "POST" && c.path.endsWith("/routines") ? new Promise(resolve => { finish = resolve; }) : undefined);
  await prepared(h); const form = h.form(); const pending = h.submit(); await h.ui.submitForm(form);
  expect(h.calls.filter(c => c.path.endsWith("/routines") && c.method === "POST")).toHaveLength(1);
  h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; await h.click({ action: "routine-create" }); h.ui.state.busy = true; const html = h.node("#editor-body").innerHTML;
  finish(Response.json({}, { status })); await pending.catch((e: Error) => expect(e.name).toBe("AbortError"));
  expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.ui.state.busy).toBe(true); expect(h.node("#toast").textContent).toBe(""); expect(h.ui.state.routines).toEqual([]); expect(h.ui.state.routineJobs).toEqual([]);
});

for (const deliveryStatus of ["unknown", "outcome_unknown"]) test(`history separates execution and ${deliveryStatus} delivery, full escaped result and record link, no automatic retries`, async () => {
  const text = '<img src=x onerror="bad()">\n' + "full result ".repeat(1000);
  const job = { jobId: "job-a", routineId: routine.routineId, status: "completed", scheduledFor: routine.nextRunAt, resultText: text };
  const h = harness(c => new URL(c.path, "http://fixture").pathname.endsWith("/jobs") ? Response.json([{ ...job, deliveryStatus: "queued", deliveryAnnouncementId: "announcement-a" }]) : c.path.endsWith("/routine-jobs/job-a") ? Response.json({ job, delivery: { status: deliveryStatus, announcementId: "announcement-a", error: "核对消息" } }) : undefined);
  await h.click({ view: "routines" }); await h.click({ action: "routine-history", id: routine.routineId });
  expect(h.node("#editor-body").innerHTML).toContain("排队"); expect(h.node("#editor-body").innerHTML).toContain("投递");
  await h.click({ action: "routine-job", id: "job-a" }); const html = h.node("#editor-body").innerHTML;
  expect(html).toContain("&lt;img"); expect(html).not.toContain("<img"); expect(html).toContain("full result ".repeat(1000)); expect(html).toContain("可能已送达"); expect(html).toContain("announcement-a"); expect(html).toContain("<pre");
  expect(h.calls.every(c => c.method === "GET")).toBe(true); h.ui.clearSession(); expect(h.ui.state.routineJobDetail).toBeNull(); expect(h.ui.state.routineTargets).toEqual([]);
});
