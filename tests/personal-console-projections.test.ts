import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { personalTaskSchema, personalSchedulesSchema } from "../src/accounts/personal-tools/http-contract.ts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import { createSchedulesPort } from "../src/accounts/personal-tools/schedule-views.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const owner = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const origin = "http://console.test";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "console-projections-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  installBuiltinFixture(store, owner, "dws");
  const ids: string[] = [];
  const scheduleId = randomUUID();
  for (const provider of ["dingtalk", "routine"] as const) {
    const request = store.admitRequest(owner, {
      source: { provider, connectionScope: "scope", conversationId: "conversation", messageId: randomUUID() },
      agent: { ownerAccountId: owner, agentId: "assistant", revision: 1 }, input: "查看完整任务要求。\n保留原文。",
      policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, idempotencyKey: randomUUID(),
    }, Date.now(), { correlationId: "public-correlation", installation: { installationId: "private-installation", hostAccountId: owner },
      ...(provider === "routine" ? { schedule: { scheduleId, scheduledFor: Date.now(), userId: owner } } : {}) });
    ids.push(request.requestId);
  }
  const message = "采集要求：\n\t逐个核对仓库。\r\n" + "😀".repeat(100) + "\n交付完整报告。";
  const schedule = store.schedules().create({ userId: owner, ownerAccountId: owner, agentId: "assistant", message,
    schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, destination: { kind: "task_page" }, createdFromRequestId: ids[0]!, now: Date.now() });
  store.close();
  // Host-private fields added later must never widen the public DTO implicitly.
  const db = new Database(join(root, "control/personal-tools.sqlite"));
  db.query("UPDATE personal_requests SET source_json=json_set(source_json,'$.futurePrivateField','private-future-value','$.ingressContext',json(?)) WHERE request_id=?")
    .run(JSON.stringify({ internal: "private-ingress" }), ids[0]!);
  db.close();
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null, trace: false });
  cleanups.push(() => service.close());
  const http = new PersonalHttp({ origin, auth: { user: request => ({ userId: request.headers.get("x-voxloom-account-id") === other ? other : owner }) },
    service, schedules: createSchedulesPort(service.schedules()), agents: () => [] });
  const get = (path: string, userId = owner) => http.handle(new Request(origin + path, { headers: { "x-voxloom-account-id": userId } }));
  return { service, ids, schedule, message, get };
}

test("real Console task list/detail/summary accept channel and scheduled sources without exposing host metadata", async () => {
  const f = fixture();
  const list = (await f.get("/api/auth/v1/personal-tasks?limit=20"))!;
  expect(list.status).toBe(200);
  const rows = z.array(personalTaskSchema).parse(await list.json());
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.request.source).toEqual({ provider: row.request.source.provider, connectionScope: "scope", conversationId: "conversation", messageId: expect.any(String), correlationId: "public-correlation" });
  }
  expect(JSON.stringify(rows)).not.toMatch(/private-installation|private-future-value|private-ingress|scheduledFor|hostAccountId/);
  for (const id of f.ids) expect((await f.get("/api/auth/v1/personal-tasks/" + id))!.status).toBe(200);
  expect((await f.get("/api/auth/v1/personal-tasks/summary"))!.status).toBe(200);
  expect(await (await f.get("/api/auth/v1/personal-tasks", other))!.json()).toEqual([]);
  expect((await f.get("/api/auth/v1/personal-tasks/" + f.ids[0], other))!.status).toBe(404);
});

test("real Console schedules flatten multiline previews within the UTF-16 contract and preserve original instructions", async () => {
  const f = fixture();
  const response = (await f.get("/api/auth/v1/personal-schedules"))!;
  expect(response.status).toBe(200);
  const data = personalSchedulesSchema.parse(await response.json());
  const preview = data.schedules[0]!.message;
  expect(preview).toStartWith("采集要求： 逐个核对仓库。 😀");
  expect(preview).not.toMatch(/[\r\n\t]/);
  expect(preview.length).toBeLessThanOrEqual(120);
  expect(preview.isWellFormed()).toBe(true);
  expect(f.service.schedules().get(owner, f.schedule.scheduleId)!.message).toBe(f.message);
  expect(await (await f.get("/api/auth/v1/personal-schedules", other))!.json()).toEqual({ schedules: [] });
});
