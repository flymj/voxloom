import { expect, test } from "bun:test";
import { createTaskConnector } from "../plugins/a1/task-connector/adapter.ts";
import { TaskConnectorError, type ConnectorCliResult, type TaskConnectorHost } from "../src/plugins/task-connector-contract.ts";

type Handler = (argv: string[]) => Partial<ConnectorCliResult> | undefined;
const ok = (value: unknown): Partial<ConnectorCliResult> => ({ stdout: JSON.stringify(value) });
function harness(handler: Handler, settings: Record<string, unknown> = { projectSpaceId: "P1" }) {
  const calls: string[][] = [];
  const host: TaskConnectorHost = {
    settings, now: () => 1_700_000_000_000,
    async exec(argv) {
      calls.push([...argv]);
      const partial = handler([...argv]) ?? { status: "failed", returncode: 2, stderr: "unscripted" };
      return { status: "completed", returncode: 0, stdout: "", stderr: "", truncated: false, reason: null, ...partial };
    },
  };
  return { connector: createTaskConnector(host), calls };
}
const is = (argv: string[], ...prefix: string[]) => prefix.every((part, index) => argv[index] === part);
const item = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, title: `T${id}`, description: "body", status: { name: status }, assignee: { workNo: "w1", nickName: "Ann" }, ...extra });

test("every capability is unverified and a claim is detect-only", () => {
  const caps = harness(() => undefined).connector.capabilities();
  for (const cap of Object.values(caps)) { expect(cap.verified).toBe(false); expect(cap.note).toContain("Not probed"); }
  expect(caps.claim.support).toBe("detect");
  expect(caps.activityIds.support).toBe("derived");
  expect(caps.operationMarkers.support).toBe("readable");
  expect(caps.commentEdit.support).toBe("none");
  expect(caps.identity.support).toBe("supported");
  expect(caps.createTask.support).toBe("supported");
});

test("settings can only downgrade capabilities; a downgraded claim writes nothing", async () => {
  const { connector, calls } = harness(() => undefined, { projectSpaceId: "P1", capabilities: { claim: "none", createTask: "none" } });
  expect(connector.capabilities().claim.support).toBe("none");
  const result = await connector.claim({ externalId: "1", expectedRawStatus: "Open", expectedVersion: null, targetRawStatus: "Doing", operationId: "op-12345678", marker: "[voxloom-op:op-12345678]" });
  expect(result.outcome).toBe("failed");
  expect((await connector.createTask({ title: "t", body: "b", initialRawStatus: null, operationId: "op-12345678", marker: "[voxloom-op:op-12345678]" })).outcome).toBe("failed");
  expect(calls).toEqual([]);
  const upgrade = harness(() => undefined, { projectSpaceId: "P1", capabilities: { claim: "atomic" } });
  expect(upgrade.connector.capabilities().claim.support).toBe("detect");
  await expect(upgrade.connector.listTasks({ cursor: null, limit: 5 })).rejects.toMatchObject({ code: "rejected" });
});

test("list applies configured filters, drops unset ones, and pages", async () => {
  const { connector, calls } = harness(argv => is(argv, "project", "workitem", "list") ? ok({ data: { items: [item("1", "Open"), item("2", "Open")] } }) : undefined,
    { projectSpaceId: "P1", assignee: "w1", statuses: ["Open", "New"], pageSize: 2 });
  const page = await connector.listTasks({ cursor: null, limit: 50 });
  expect(page.items.map(i => [i.externalId, i.rawStatus, i.assignee?.id])).toEqual([["1", "Open", "w1"], ["2", "Open", "w1"]]);
  expect(page.nextCursor).toBe("2");
  expect(calls[0]).toContain("P1");
  expect(calls[0]).toContain("Open,New");
  expect(calls[0]).not.toContain("--label");
  expect(calls[0]![calls[0]!.indexOf("--page-size") + 1]).toBe("2");
  await connector.listTasks({ cursor: "2", limit: 2 });
  expect(calls[1]![calls[1]!.indexOf("--page") + 1]).toBe("2");
});

test("operator command override replaces a template", async () => {
  const { connector, calls } = harness(() => ok(item("9", "Open")), { projectSpaceId: "P1", commands: { get: ["wi", "show", "{id}"] } });
  expect((await connector.getTask("9"))?.externalId).toBe("9");
  expect(calls[0]).toEqual(["wi", "show", "9"]);
});

test("get: not found is null, unknown shape is rejected, auth and transient errors map", async () => {
  expect(await harness(() => ({ returncode: 1, stderr: "workitem 5 not found" })).connector.getTask("5")).toBe(null);
  await expect(harness(() => ok({ nothing: true })).connector.getTask("5")).rejects.toMatchObject({ code: "rejected" });
  await expect(harness(() => ({ stdout: "not json" })).connector.getTask("5")).rejects.toMatchObject({ code: "rejected" });
  await expect(harness(() => ({ returncode: 1, stderr: "Error: session expired, please login" })).connector.getTask("5")).rejects.toMatchObject({ code: "auth_required" });
  await expect(harness(() => ({ status: "failed", returncode: null, reason: "plugin_account_unavailable" })).connector.getTask("5")).rejects.toMatchObject({ code: "auth_required" });
  await expect(harness(() => ({ status: "timeout", returncode: null })).connector.getTask("5")).rejects.toMatchObject({ code: "unavailable" });
  await expect(harness(() => ({ status: "failed", returncode: null, reason: "busy" })).connector.getTask("5")).rejects.toMatchObject({ code: "unavailable" });
  await expect(harness(() => ok({ success: false, error: "401 unauthorized" })).connector.listTasks({ cursor: null, limit: 5 })).rejects.toBeInstanceOf(TaskConnectorError);
  await expect(harness(() => ({ returncode: 1, stderr: "503 service unavailable" })).connector.whoami()).rejects.toMatchObject({ code: "unavailable" });
});

test("whoami reads the account", async () => {
  expect(await harness(() => ok({ workNo: "w9", nickName: "Bob" })).connector.whoami()).toEqual({ id: "w9", displayName: "Bob" });
});

test("activities: native ids are used, missing ids are derived, cursor resumes", async () => {
  const comments = [
    { id: "c2", content: "second", author: "w2", createdAt: "2026-01-01T00:00:02Z" },
    { content: "first", author: { workNo: "w1" }, createdAt: "2026-01-01T00:00:01Z" },
  ];
  const { connector } = harness(argv => is(argv, "project", "workitem", "comment", "list") ? ok({ comments }) : undefined);
  const all = await connector.listActivities({ externalId: "1", after: null, limit: 10 });
  expect(all.items.map(a => a.body)).toEqual(["first", "second"]);
  expect(all.items[0]!.activityId).toMatch(/^derived-/);
  expect(all.items[1]!.activityId).toBe("c2");
  const again = await connector.listActivities({ externalId: "1", after: all.items[0]!.activityId, limit: 10 });
  expect(again.items.map(a => a.activityId)).toEqual(["c2"]);
  const same = (await harness(() => ok({ comments })).connector.listActivities({ externalId: "1", after: null, limit: 10 })).items[0]!.activityId;
  expect(same).toBe(all.items[0]!.activityId);
});

const MARKER = "[voxloom-op:op-12345678]";
const claimInput = { externalId: "1", expectedRawStatus: "Open", expectedVersion: null, targetRawStatus: "Doing", operationId: "op-12345678", marker: MARKER };

/** A tiny stateful Aone double. */
function world(initial = "Open", opts: { dropComment?: boolean; statusWrite?: Partial<ConnectorCliResult>; commentWrite?: Partial<ConnectorCliResult>; extraComments?: unknown[] } = {}) {
  let status = initial;
  const comments: unknown[] = [...(opts.extraComments ?? [])];
  const handler: Handler = argv => {
    if (is(argv, "project", "workitem", "get")) return ok(item(argv[3]!, status));
    if (is(argv, "project", "workitem", "update")) { if (opts.statusWrite) return opts.statusWrite; status = argv[argv.indexOf("--status") + 1]!; return ok({ id: argv[3] }); }
    if (is(argv, "project", "workitem", "comment", "add")) {
      if (opts.commentWrite) return opts.commentWrite;
      if (!opts.dropComment) comments.push({ id: `c${comments.length + 1}`, content: argv[argv.indexOf("--body") + 1], author: "w1", createdAt: 1_700_000_000_000 + comments.length });
      return ok({ id: `c${comments.length}` });
    }
    if (is(argv, "project", "workitem", "comment", "list")) return ok({ comments });
    return undefined;
  };
  return { handler, setStatus: (value: string) => { status = value; } };
}

test("claim applied: writes status and marker, reads both back", async () => {
  const w = world();
  const { connector, calls } = harness(w.handler);
  const result = await connector.claim(claimInput);
  expect(result.outcome).toBe("applied");
  expect(result.snapshot?.rawStatus).toBe("Doing");
  expect(calls.filter(c => is(c, "project", "workitem", "update"))).toHaveLength(1);
  const commentCall = calls.find(c => is(c, "project", "workitem", "comment", "add"))!;
  expect(commentCall[commentCall.indexOf("--body") + 1]).toContain(MARKER);
});

test("claim conflict: status moved away before the write, nothing written", async () => {
  const w = world("Doing");
  const { connector, calls } = harness(w.handler);
  const result = await connector.claim(claimInput);
  expect(result.outcome).toBe("conflict");
  expect(calls.some(c => is(c, "project", "workitem", "update"))).toBe(false);
});

test("claim conflict: an older concurrent claim marker wins", async () => {
  const w = world("Open", { extraComments: [{ id: "x", content: "voxloom claim\n[voxloom-op:other-9999999]", author: "w2", createdAt: 1_699_999_995_000 }] });
  const result = await harness(w.handler).connector.claim(claimInput);
  expect(result.outcome).toBe("conflict");
});

test("claim unknown on timeout, failed on refusal, unknown when the marker is lost", async () => {
  expect((await harness(world("Open", { statusWrite: { status: "timeout", returncode: null } }).handler).connector.claim(claimInput)).outcome).toBe("unknown");
  expect((await harness(world("Open", { statusWrite: { returncode: 1, stderr: "permission denied" } }).handler).connector.claim(claimInput)).outcome).toBe("failed");
  expect((await harness(world("Open", { statusWrite: { stdout: "ok" } }).handler).connector.claim(claimInput)).outcome).toBe("unknown");
  expect((await harness(world("Open", { commentWrite: { status: "cancelled", returncode: null } }).handler).connector.claim(claimInput)).outcome).toBe("unknown");
  expect((await harness(world("Open", { dropComment: true }).handler).connector.claim(claimInput)).outcome).toBe("unknown");
});

test("claim: a failing pre-read is a failed write, never a throw", async () => {
  const result = await harness(() => ({ returncode: 1, stderr: "token expired" })).connector.claim(claimInput);
  expect(result.outcome).toBe("failed");
});

test("comment carries the marker and clips long bodies without losing it", async () => {
  const w = world();
  const { connector, calls } = harness(w.handler);
  const long = "x".repeat(20_000);
  const result = await connector.comment({ externalId: "1", body: long, operationId: "op-12345678", marker: MARKER });
  expect(result).toMatchObject({ outcome: "applied", externalRef: "c1" });
  const body = calls[0]![calls[0]!.indexOf("--body") + 1]!;
  expect(Buffer.byteLength(body)).toBeLessThan(8192);
  expect(body.endsWith(MARKER)).toBe(true);
});

test("write outcomes: refusal failed, timeout unknown, truncated unknown, reported failure failed", async () => {
  const run = (partial: Partial<ConnectorCliResult>) => harness(() => partial).connector.setStatus({ externalId: "1", targetRawStatus: "Done", operationId: "op-12345678" });
  expect((await run({ returncode: 1, stderr: "no such status" })).outcome).toBe("failed");
  expect((await run({ status: "timeout", returncode: null })).outcome).toBe("unknown");
  expect((await run({ truncated: true, stdout: "{" })).outcome).toBe("unknown");
  expect((await run({ stdout: JSON.stringify({ success: false, message: "denied" }) })).outcome).toBe("failed");
  expect((await run({ status: "failed", returncode: null, reason: "busy" })).outcome).toBe("failed");
  expect((await run({ status: "failed", returncode: null, reason: "cleanup_pending" })).outcome).toBe("unknown");
  expect((await run({ stdout: "{}" })).outcome).toBe("applied");
});

test("create: marker in the description, id required for applied", async () => {
  const { connector, calls } = harness(argv => is(argv, "project", "workitem", "create") ? ok({ workitem: { id: "77" } }) : undefined);
  const result = await connector.createTask({ title: "T", body: "B", initialRawStatus: "New", operationId: "op-12345678", marker: MARKER });
  expect(result).toMatchObject({ outcome: "applied", externalRef: "77" });
  expect(calls[0]![calls[0]!.indexOf("--description") + 1]).toContain(MARKER);
  expect(calls[0]).toContain("New");
  const noStatus = harness(() => ok({ id: "1" }));
  await noStatus.connector.createTask({ title: "T", body: "B", initialRawStatus: null, operationId: "op-12345678", marker: MARKER });
  expect(noStatus.calls[0]).not.toContain("--status");
  expect((await harness(() => ok({})).connector.createTask({ title: "T", body: "B", initialRawStatus: null, operationId: "op-12345678", marker: MARKER })).outcome).toBe("unknown");
});

test("findOperation: comment and claim present, absent and unknown", async () => {
  const w = world();
  const h = harness(w.handler);
  expect(await h.connector.findOperation({ kind: "comment", externalId: "1", operationId: "op-12345678", marker: MARKER })).toEqual({ state: "absent", externalRef: null });
  await h.connector.claim(claimInput);
  expect(await h.connector.findOperation({ kind: "comment", externalId: "1", operationId: "op-12345678", marker: MARKER })).toMatchObject({ state: "present" });
  expect(await h.connector.findOperation({ kind: "claim", externalId: "1", operationId: "op-12345678", marker: MARKER, targetRawStatus: "Doing" })).toMatchObject({ state: "present" });
  expect((await h.connector.findOperation({ kind: "claim", externalId: "1", operationId: "op-12345678", marker: MARKER, targetRawStatus: "Closed" })).state).toBe("absent");
  expect((await h.connector.findOperation({ kind: "status", externalId: "1", operationId: "op-12345678", marker: MARKER, targetRawStatus: "Doing" })).state).toBe("present");
  const broken = harness(() => ({ status: "timeout", returncode: null }));
  expect((await broken.connector.findOperation({ kind: "comment", externalId: "1", operationId: "op-12345678", marker: MARKER })).state).toBe("unknown");
  expect((await broken.connector.findOperation({ kind: "create", externalId: null, operationId: "op-12345678", marker: MARKER })).state).toBe("unknown");
});

test("findOperation(create) searches the unfiltered project list for the marker", async () => {
  const items = [item("5", "Open", { description: `x ${MARKER}` }), item("6", "Open")];
  const { connector, calls } = harness(argv => is(argv, "project", "workitem", "list") ? ok({ items }) : undefined, { projectSpaceId: "P1", assignee: "w1", statuses: ["Open"] });
  expect(await connector.findOperation({ kind: "create", externalId: null, operationId: "op-12345678", marker: MARKER })).toEqual({ state: "present", externalRef: "5" });
  expect(calls[0]).not.toContain("--assignee");
  expect((await connector.findOperation({ kind: "create", externalId: null, operationId: "op-12345678", marker: "[voxloom-op:zzzzzzzz]" })).state).toBe("absent");
});
