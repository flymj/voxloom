// U6 e2e, rewritten for R6-2: an operator shares read / write / high tools of a mock MCP server to a DingTalk group. A REGISTERED member's
// message now runs as their own task (no intent step); the group's shared server is mounted into that run under the share source's
// identity, the confirmed level per tool is the ceiling, and the high-risk call waits for the INITIATOR's 「确认 CODE」 (asked privately in
// the member's own run), is capped per run and per hour.
// REAL: Dispatcher, ledger, ChannelTaskCoordinator, PersonalToolsService, McpMountHost + mount proxy, Registry audit rows. The executor is a
// recording stub; the test plays the model by driving the grant the service handed to it.
import { afterEach, expect, test } from "bun:test";
import { groupSelfRunWorld, MEMBER_ACCOUNT, OPEN_STAFF } from "./helpers/group-self-run.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });

test("registered member, high-risk shared tool: own run, initiator-only confirmation, per-run cap 2, hourly cap 5", async () => {
  const w = await groupSelfRunWorld(cleanups);
  const id = w.installation.installationId;
  const eventually = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let i = 0; i < 500 && !(await check()); i += 1) { await w.coordinator.tick().catch(() => {}); await Bun.sleep(10); }
    expect(await check(), label).toBe(true);
  };
  const pendingCodes = async (requestId: string) => ((await w.service.task(MEMBER_ACCOUNT, requestId)).mcpApprovals ?? []).filter(a => a.state === "pending").map(a => a.code);

  // Run 1: the member's message becomes their own task with the shared server mounted as a layer.
  await w.send("m1", "清空数据");
  await eventually(() => w.dispatches.length === 1, "first dispatch");
  const requestId = w.ledger.listIntake({ limit: 5 }).find(row => row.requestId !== null)!.requestId!;
  expect(w.f.runtime.calls).toHaveLength(0); // no foreground shared run
  const grant = w.dispatches[0]!.mcp!;
  expect(grant.servers).toMatchObject([{ serverId: "quotes", identity: "shared", source: "平台" }]);
  const listed = ((await w.rpc(grant, "tools/list")).tools as Array<{ name: string }>).map(tool => tool.name).sort();
  expect(listed).toEqual(["quotes__get_quote", "quotes__purge_all", "quotes__submit_order"]);
  expect((await w.call(grant, "quotes__get_quote")).isError).toBe(false);

  const first = w.call(grant, "quotes__purge_all");
  await eventually(async () => (await pendingCodes(requestId)).length === 1, "first confirmation asked");
  expect(w.upstream("purge_all")).toBe(0);
  const code1 = (await pendingCodes(requestId))[0]!;
  // Another member (an open sender) cannot settle it: their message takes the read-only route and is no confirmation.
  await w.send("m2", `确认 ${code1}`, OPEN_STAFF);
  await Bun.sleep(30);
  expect(w.upstream("purge_all")).toBe(0);
  expect(await pendingCodes(requestId)).toEqual([code1]);
  // The initiator's reply decides it, through the coordinator, as the member's own task.
  await w.send("m3", `确认 ${code1}`);
  await eventually(async () => (await pendingCodes(requestId)).length === 0, "first confirmation settled");
  expect((await first).isError).toBe(false);
  expect(w.upstream("purge_all")).toBe(1);

  // The second high call in the same run needs its own confirmation.
  const second = w.call(grant, "quotes__purge_all");
  await eventually(async () => (await pendingCodes(requestId)).length === 1, "second confirmation asked");
  await w.send("m4", `确认 ${(await pendingCodes(requestId))[0]!}`);
  await eventually(async () => (await pendingCodes(requestId)).length === 0, "second confirmation settled");
  expect((await second).isError).toBe(false);
  expect(w.upstream("purge_all")).toBe(2);
  // The third is refused by maxHighCalls (2) without asking.
  const third = await w.call(grant, "quotes__purge_all");
  expect(third).toEqual({ isError: true, text: "high-risk call budget exhausted for this run" });
  expect(await pendingCodes(requestId)).toEqual([]);
  expect(w.mountAudit.filter(line => line.tool === "purge_all").map(line => [line.level, line.outcome])).toEqual([["high", "ok"], ["high", "ok"], ["high", "budget_exceeded"]]);
  // Every call is the share source's (here: the host's scope) on behalf of the member's subject.
  for (const line of w.mountAudit) expect(line).toMatchObject({ principalAccountId: PLATFORM_OWNER_ACCOUNT_ID, requesterSubjectId: "staff-1", installationId: id });
  expect(w.f.registry.countSharedMcpWrites(id, { outcome: "approved", since: Date.now() - 3_600_000, level: "high" })).toBe(2);

  // Hourly cap: bring the approved high count to 5; the next run's request is refused without a prompt.
  for (let i = 0; i < 3; i++) w.f.registry.recordSharedMcpWrite(id, { outcome: "approved", serverId: "quotes", tool: "purge_all", level: "high" });
  w.finish();
  await eventually(() => w.ledger.listIntake({ limit: 10 }).some(row => row.requestId === requestId) && w.dispatches.length === 1, "run 1 finished");
  await Bun.sleep(100);
  await w.send("m5", "再清一次");
  await eventually(() => w.dispatches.length === 2, "second run");
  const again = await w.call(w.dispatches[1]!.mcp!, "quotes__purge_all");
  expect(again.isError).toBe(true);
  expect(w.upstream("purge_all")).toBe(2);
  // The confirmation rows (the same ones the in-group router writes); the proxy's own ok / budget rows sit between them.
  const rows = w.f.registry.listSharedMcpWrites(id, 50).filter(row => row.tool === "purge_all" && ["requested", "approved", "hourly_limit"].includes(row.outcome)).reverse();
  expect(rows.map(row => row.outcome)).toEqual(["requested", "approved", "requested", "approved", "approved", "approved", "approved", "hourly_limit"]);
  expect(rows.every(row => row.level === "high")).toBe(true);
}, 60_000);
