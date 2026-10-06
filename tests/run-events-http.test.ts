import { describe, expect, test } from "bun:test";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
// 复用 tests/helpers 中现有 personal http fixture（见 tests/personal-*.test.ts 的构造方式）
import { personalHttpFixture } from "./helpers/personal-http-fixture.ts";
test("events page requires owner and honours cursor", async () => {
  const fx = await personalHttpFixture();
  try {
    fx.log.appendBatch(fx.taskId, fx.userId, false, [{ source: { taskId: fx.taskId, runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    const ok = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.ownerToken);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { events: unknown[] }).events).toHaveLength(1);
    const other = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.strangerToken);
    expect(other.status).toBe(403);
    const gone = await fx.request("GET", `/tasks/${fx.taskId}/events?after=0&limit=10`, fx.ownerToken, { revoked: true });
    expect(gone.status).toBe(403);
    const strangerNoLog = await fx.request("GET", `/tasks/${fx.noLogTaskId}/events?after=0&limit=10`, fx.strangerToken);
    expect(strangerNoLog.status).toBe(403);
    const expired = await fx.request("GET", `/tasks/${fx.noLogTaskId}/events?after=3&limit=10`, fx.ownerToken);
    expect(expired.status).toBe(410);
    const missing = await fx.request("GET", `/tasks/${fx.absentTaskId}/events?after=0&limit=10`, fx.ownerToken);
    expect(missing.status).toBe(404);
    const noncanonical = await fx.request("GET", `/tasks/${fx.noLogTaskId.toUpperCase()}/events?after=0&limit=10`, fx.ownerToken);
    expect(noncanonical.status).toBe(400);
  } finally { await fx.close(); }
});
test("empty live log yields empty page not expired", async () => {
  const fx = await personalHttpFixture();
  try {
    const empty = await fx.request("GET", `/tasks/${fx.noLogTaskId}/events?after=0&limit=10`, fx.ownerToken);
    expect(empty.status).toBe(200);
    const body = (await empty.json()) as { events: unknown[]; next: unknown };
    expect(body.events).toHaveLength(0);
    expect(body.next).toBeNull();
    const terminalEmpty = await fx.request("GET", `/tasks/${fx.terminalTaskId}/events?after=0&limit=10`, fx.ownerToken);
    expect(terminalEmpty.status).toBe(410);
  } finally { await fx.close(); }
});
