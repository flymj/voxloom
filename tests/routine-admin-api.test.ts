import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [], stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); for (const root of roots.splice(0)) removeAccountTestRoot(root); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-routine-api-")); roots.push(root);
  const paths = resolvePaths(root), registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "研究助手", modelId: "fixture:model", instructions: "Read only.", capabilityPacks: ["assistant"] }); registry.close();
  const server = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "routine-test-token" }); stops.push(server.stop);
  const headers = { authorization: "Bearer routine-test-token", origin: server.origin, "content-type": "application/json" };
  const request = (path: string, method = "GET", body?: object, extra?: Record<string, string>) => fetch(server.origin + "/api/admin/v1" + path, { method, headers: { ...headers, ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { paths, agent, server, headers, request };
}
async function destination(f: Awaited<ReturnType<typeof fixture>>) {
  const robot = await (await f.request("/robots", "POST", { displayName: "研究群", securityMode: "sign", accessToken: "fixture-token-1234567890123456", secret: "SECfixture1234567890" })).json() as any;
  const bound = await f.request("/robot-bindings", "POST", { agentId: f.agent.agentId, robotId: robot.robotId }); expect(bound.status).toBe(201);
  return { kind: "robot", robotId: robot.robotId };
}
const daily = { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" };
async function previewFields(f: Awaited<ReturnType<typeof fixture>>, schedule: unknown = daily) {
  const response = await f.request("/routines/preview", "POST", { schedule }); expect(response.status).toBe(200);
  const preview = await response.json() as any; return { schedule: preview.schedule, expectedNextRunAt: preview.nextRunAt };
}

test("create and schedule PATCH require a captured next-occurrence fence", async () => {
  const f = await fixture(), delivery = await destination(f);
  const input = { displayName: "预览围栏", agentId: f.agent.agentId, message: "Read only", schedule: daily, delivery };
  expect((await f.request("/routines", "POST", input)).status).toBe(400);
  expect((await f.request("/routines", "POST", { ...input, expectedNextRunAt: "2030-01-01" })).status).toBe(400);
  const created = await f.request("/routines", "POST", { ...input, ...await previewFields(f) }); expect(created.status).toBe(201); const item = await created.json() as any;
  expect((await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, schedule: { ...daily, time: "10:00" } })).status).toBe(400);
  const changed = await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, ...await previewFields(f, { ...daily, time: "10:00" }) }); expect(changed.status).toBe(200);
});

test("new and changed sub-minute intervals stay rejected while 90-second intervals are accepted", async () => {
  const f = await fixture(), delivery = await destination(f);
  const input = { displayName: "间隔边界", agentId: f.agent.agentId, message: "Read only", delivery };
  const short = { kind: "interval", everySeconds: 1, timezone: "Asia/Shanghai" };
  expect((await f.request("/routines/preview", "POST", { schedule: short })).status).toBe(400);
  expect((await f.request("/routines", "POST", { ...input, schedule: short, expectedNextRunAt: Date.now() + 1000 })).status).toBe(400);
  const preview = await previewFields(f, { kind: "interval", everySeconds: 90, timezone: "Asia/Shanghai" });
  const created = await f.request("/routines", "POST", { ...input, ...preview }); expect(created.status).toBe(201); const item = await created.json() as any;
  expect(item.schedule.everySeconds).toBe(90);
  expect((await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, schedule: short, expectedNextRunAt: Date.now() + 1000 })).status).toBe(400);
});

test("08:59 daily preview cannot silently become tomorrow when saved at 09:01", async () => {
  let now = Date.parse("2030-01-01T00:59:00Z"); const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const f = await fixture(), delivery = await destination(f);
    const input = { displayName: "每日09点", agentId: f.agent.agentId, message: "Read only", delivery };
    const captured = await previewFields(f, { ...daily, time: "09:00" }); expect(captured.expectedNextRunAt).toBe(Date.parse("2030-01-01T01:00:00Z"));
    const created = await f.request("/routines", "POST", { ...input, ...await previewFields(f, { ...daily, time: "10:00" }) }); expect(created.status).toBe(201); const item = await created.json() as any;
    now = Date.parse("2030-01-01T01:01:00Z");
    const expiredCreate = await f.request("/routines", "POST", { ...input, ...captured }); expect(expiredCreate.status).toBe(409); expect(await expiredCreate.json()).toMatchObject({ code: "preview_expired" });
    const expiredPatch = await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, ...captured }); expect(expiredPatch.status).toBe(409); expect(await expiredPatch.json()).toMatchObject({ code: "preview_expired" });
    expect(await (await f.request("/routines/" + item.routineId)).json()).toMatchObject({ schedule: { time: "10:00" }, revision: item.revision });
    expect(await (await f.request("/routines")).json()).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

for (const kind of ["interval", "once"]) test(`${kind} past schedule remains metadata-editable without schedule or preview fence`, async () => {
  let now = Date.parse("2030-01-01T00:00:00Z"); const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const f = await fixture(), delivery = await destination(f);
    const schedule = kind === "interval" ? { kind, everySeconds: 300, startAt: "2030-01-01T01:00:12.345Z", timezone: "Asia/Shanghai" } : { kind, at: "2030-01-01T01:00:12.345Z", timezone: "Asia/Shanghai" };
    const created = await f.request("/routines", "POST", { displayName: "历史计划", agentId: f.agent.agentId, message: "Read only", delivery, ...await previewFields(f, schedule) }); expect(created.status).toBe(201); let item = await created.json() as any;
    if (kind === "once") { expect((await f.request("/routines/" + item.routineId + "/run-now", "POST", { expectedRevision: item.revision })).status).toBe(202); item = await (await f.request("/routines/" + item.routineId)).json(); expect(item.status).toBe("finished"); }
    now = Date.parse("2030-01-02T02:00:00Z");
    const patched = await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, displayName: "新标题", message: "New read-only work", delivery }); expect(patched.status).toBe(200); expect(await patched.json()).toMatchObject({ schedule });
  } finally { clock.mockRestore(); }
});
test("history query accepts only bounded integer pagination and rejects unknown authority fields", async () => {
  const f = await fixture(), delivery = await destination(f);
  const created = await f.request("/routines", "POST", { displayName: "分页", agentId: f.agent.agentId, message: "Read only", delivery, ...await previewFields(f) }); expect(created.status).toBe(201); const item = await created.json() as any;
  const path = "/routines/" + item.routineId + "/jobs";
  for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=1e2", "limit=NaN", "limit=", "offset=-1", "offset=1000001", "offset=1.5", "offset=", "owner=operator", "limit=1&limit=2"]) expect((await f.request(path + "?" + query)).status).toBe(400);
  for (const query of ["", "?limit=1", "?limit=100&offset=1000000", "?offset=0"]) expect((await f.request(path + query)).status).toBe(200);
});

test("HTTP history returns paged summaries; full result loads only via owned job detail", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z"); const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const f = await fixture(), delivery = await destination(f);
    const created = await f.request("/routines", "POST", { displayName: "多次历史", agentId: f.agent.agentId, message: "Read only", delivery, ...await previewFields(f) }); expect(created.status).toBe(201); let item = await created.json() as any;
    const path = "/routines/" + item.routineId, ids: string[] = [], database = new Database(f.paths.registryDb);
    try {
      for (let i = 0; i < 26; i++) {
        now += 1000; const response = await f.request(path + "/run-now", "POST", { expectedRevision: item.revision }); expect(response.status).toBe(202); const job = await response.json() as any; ids.push(job.jobId);
        database.query("UPDATE automation_jobs SET status='completed',result_text=?,completed_at=? WHERE job_id=?").run("full-result-" + i + ":" + "x".repeat(12000), now, job.jobId);
        item = await (await f.request(path)).json();
      }
    } finally { database.close(); }
    const defaultPage = await (await f.request(path + "/jobs")).json() as any[]; expect(defaultPage).toHaveLength(25); expect(defaultPage.map(job => job.jobId)).toEqual(ids.slice(1).reverse());
    for (const row of defaultPage) { expect(row).not.toHaveProperty("resultText"); expect(row).not.toHaveProperty("message"); }
    expect(await (await f.request(path + "/jobs?limit=1&offset=0")).json()).toEqual([defaultPage[0]]);
    const oldest = await (await f.request(path + "/jobs?limit=25&offset=25")).json() as any[]; expect(oldest).toEqual([expect.objectContaining({ jobId: ids[0] })]);
    expect(await (await f.request(path + "/jobs?limit=25&offset=50")).json()).toEqual([]);
    const detail = await (await f.request("/routine-jobs/" + ids[0])).json() as any; expect(detail.job.resultText).toBe("full-result-0:" + "x".repeat(12000));
  } finally { clock.mockRestore(); }
});

test("authenticated static preview is authoritative and never enqueues; all schedule kinds", async () => {
  const f = await fixture();
  expect((await fetch(f.server.origin + "/api/admin/v1/routines")).status).toBe(401);
  for (const schedule of [{ kind: "once", at: "2035-01-02T09:30" }, { kind: "interval", everySeconds: 300 }, daily, { kind: "weekly", time: "09:30", daysOfWeek: [1, 2, 3, 4, 5] }]) {
    const response = await f.request("/routines/preview", "POST", { schedule }); expect(response.status).toBe(200);
    const body = await response.json() as any; expect(body.schedule.timezone).toBe("Asia/Shanghai"); expect(body.description).toBeString(); expect(body.nextRunAt).toBeNumber();
    if (schedule.kind === "once") expect(body.schedule.at).toBe("2035-01-02T01:30:00.000Z");
  }
  expect(await (await f.request("/routines")).json()).toEqual([]);
  for (const schedule of [{ kind: "interval", everySeconds: 59 }, { ...daily, timezone: "Not/AZone" }, { ...daily, owner: { kind: "operator" } }]) expect((await f.request("/routines/preview", "POST", { schedule })).status).toBe(400);
});

test("routine lifecycle uses revisions, enqueue only, history retained after soft delete", async () => {
  const f = await fixture(), delivery = await destination(f);
  expect(await (await f.request("/routines/targets?agentId=" + f.agent.agentId)).json()).toEqual([expect.objectContaining({ targetId: "robot:" + delivery.robotId })]);
  const created = await f.request("/routines", "POST", { displayName: "每日研究", agentId: f.agent.agentId, message: "Read latest status", ...await previewFields(f), delivery }); expect(created.status).toBe(201);
  let routine = await created.json() as any; const path = "/routines/" + routine.routineId;
  expect(routine).toMatchObject({ status: "active", owner: { kind: "operator" }, delivery });
  expect(await (await f.request(path + "/jobs")).json()).toEqual([]);
  expect((await f.request(path, "PATCH", { expectedRevision: routine.revision, owner: { kind: "operator" } })).status).toBe(400);
  for (const action of ["enable", "disable", "remove", "run-now"]) {
    expect((await f.request(path + "/" + action, "POST", { expectedRevision: routine.revision, senderId: "spoof" })).status).toBe(400);
    expect((await f.request(path + "/" + action, "POST", {})).status).toBe(400);
  }
  expect((await f.request(path, "PATCH", { expectedRevision: 999, displayName: "Wrong" })).status).toBe(409);
  const edited = await f.request(path, "PATCH", { expectedRevision: routine.revision, displayName: "研究更新" }); expect(edited.status).toBe(200); routine = await edited.json();
  const paused = await f.request(path + "/disable", "POST", { expectedRevision: routine.revision }); expect(paused.status).toBe(200); routine = await paused.json(); expect(routine.status).toBe("paused");
  expect((await f.request(path + "/run-now", "POST", { expectedRevision: routine.revision })).status).toBe(409);
  const enabled = await f.request(path + "/enable", "POST", { expectedRevision: routine.revision }); expect(enabled.status).toBe(200); routine = await enabled.json();
  const run = await f.request(path + "/run-now", "POST", { expectedRevision: routine.revision }); expect(run.status).toBe(202); const job = await run.json() as any; expect(job.status).toBe("queued");
  routine = await (await f.request(path)).json();
  expect((await f.request(path + "/run-now", "POST", { expectedRevision: routine.revision })).status).toBe(409);
  const history = await (await f.request(path + "/jobs")).json() as any[]; expect(history).toEqual([expect.objectContaining({ jobId: job.jobId, status: "queued" })]);
  expect(await (await f.request("/routine-jobs/" + job.jobId)).json()).toMatchObject({ job: { jobId: job.jobId, status: "queued" }, delivery: { status: "unknown", announcementId: "" } });
  routine = await (await f.request(path)).json();
  const removed = await f.request(path + "/remove", "POST", { expectedRevision: routine.revision }); expect(removed.status).toBe(200); expect(await removed.json()).toMatchObject({ status: "deleted" });
  expect(await (await f.request("/routines")).json()).toEqual([expect.objectContaining({ routineId: routine.routineId, status: "deleted" })]);
  expect(await (await f.request("/routine-jobs/" + job.jobId)).json()).toMatchObject({ job: { jobId: job.jobId } });
  // Seed a completed fixture result without running a worker or sending anything.
  const fullResult = "<b>full result</b>\n" + "research detail ".repeat(2000);
  const database = new Database(f.paths.registryDb);
  try { database.query("UPDATE automation_jobs SET status='completed',result_text=?,error_text=? WHERE job_id=?").run(fullResult + " fixture-token-1234567890123456", "SECfixture1234567890", job.jobId); }
  finally { database.close(); }
  const detailResponse = await f.request("/routine-jobs/" + job.jobId); expect(detailResponse.status).toBe(200);
  const detailText = await detailResponse.text(); expect(detailText).not.toContain("fixture-token-1234567890123456"); expect(detailText).not.toContain("SECfixture1234567890");
  expect(JSON.parse(detailText).job.resultText).toContain(fullResult);
});

test("strict schemas reject owner/source/creator authority and foreign targets", async () => {
  const f = await fixture(), delivery = await destination(f), foreign = crypto.randomUUID();
  const input = { displayName: "研究", agentId: f.agent.agentId, message: "Read only", ...await previewFields(f), delivery };
  for (const extra of [{ owner: { kind: "operator" } }, { actor: { kind: "operator" } }, { source: "operator" }, { creatorId: "root" }, { senderId: "root" }, { headers: { authority: "root" } }]) expect((await f.request("/routines", "POST", { ...input, ...extra })).status).toBe(400);
  expect((await f.request("/routines", "POST", { ...input, delivery: { ...delivery, owner: "root" } })).status).toBe(400);
  expect((await f.request("/routines", "POST", { ...input, message: "x".repeat(4001) })).status).toBe(400);
  expect((await f.request("/routines/targets?agentId=not-a-uuid")).status).toBe(400);
  expect((await f.request("/routines/targets?agentId=" + foreign)).status).toBe(404);
  expect((await f.request("/routines", "POST", { ...input, delivery: { kind: "robot", robotId: foreign } })).status).toBeGreaterThanOrEqual(400);
  expect((await f.request("/routines/" + foreign)).status).toBe(404);
  expect((await f.request("/routine-jobs/" + foreign)).status).toBe(404);
  const other = await fixture(); const own = await (await f.request("/routines", "POST", input)).json() as any;
  expect((await other.request("/routines/" + own.routineId, "GET", undefined, { "x-voxloom-account-id": "forged", "x-owner-id": "operator" })).status).toBe(404);
  expect((await other.request("/routines/targets?agentId=" + f.agent.agentId)).status).toBe(404);
});

test("routine create and PATCH carry workspaceWrite (default off)", async () => {
  const f = await fixture(), delivery = await destination(f);
  const input = { displayName: "写入开关", agentId: f.agent.agentId, message: "Read only", schedule: daily, delivery };
  const plain = await (await f.request("/routines", "POST", { ...input, ...await previewFields(f) })).json() as any;
  expect(plain.workspaceWrite).toBe(false);
  const on = await f.request("/routines", "POST", { ...input, displayName: "写入开关2", workspaceWrite: true, ...await previewFields(f) }); expect(on.status).toBe(201);
  const item = await on.json() as any; expect(item.workspaceWrite).toBe(true);
  const off = await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision, workspaceWrite: false }); expect(off.status).toBe(200);
  expect((await off.json() as any).workspaceWrite).toBe(false);
  expect((await f.request("/routines/" + item.routineId, "PATCH", { expectedRevision: item.revision + 1, workspaceWrite: "x" })).status).toBe(400);
});
