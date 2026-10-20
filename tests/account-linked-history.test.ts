import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AccountHttp } from "../src/accounts/http.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import { Registry } from "../src/storage/registry.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { personalTaskSchema as taskSchema } from "../src/accounts/personal-tools/http-contract.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

test("linking preserves all 12 old tasks and 3 existing tasks, scopes history reads and survives restart", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "account-history-")));
  cleanup.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root), registry = Registry.open(paths.registryDb);
  cleanup.push(() => registry.close());
  const accounts = registry.accounts();
  const identity = { clientId: "app", corpId: "corp", subjectId: "staff", subjectKind: "staff" as const, displayName: "Jennifer" };
  const auto = accounts.registerFromDingTalk(identity);
  if (auto.outcome !== "created") throw new Error("fixture");
  const targetSession = await accounts.register({ username: "jenniferwu", password: "Correct-password-123" });
  const target = targetSession.user;
  const stranger = (await accounts.register({ username: "stranger", password: "Correct-password-456" })).user;
  for (const user of [auto.user, target]) {
    const tenant = prepareAccountTenant(paths, user.userId);
    writeFileSync(join(tenant.home, "notes.txt"), user.username);
  }
  const options = { platformRoot: root, isUserEnabled: (id: string) => accounts.getUser(id)?.enabled === true,
    linkedHistoryOwners: (id: string) => accounts.linkedHistoryOwners(id),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get" as const] }),
    execution: { paths }, agentCalls: { callableAgents: () => [] } };
  let service = new PersonalToolsService(options);
  cleanup.push(() => service.close());
  const oldIds: string[] = [];
  for (let i = 0; i < 15; i++) {
    const owner = i < 12 ? auto.user.userId : target.userId;
    const task = await service.createTask(owner, { agent: { ownerAccountId: owner, agentId: "assistant", revision: 1 }, input: `Task ${i}`, idempotencyKey: randomUUID() });
    if (i < 12) oldIds.push(task.request.requestId);
  }
  const oldId = oldIds[0]!;
  service.runEventLog.appendBatch(oldId, auto.user.userId, true, [
    { source: { taskId: oldId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "final", text: "Original result" } },
    { source: { taskId: oldId, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "completed", resultOutputId: "final" } },
  ], "completed");
  const artifact = service.artifactStore()!.publish({ userId: auto.user.userId, producerRequestId: oldId,
    kind: "text", name: "original.txt", mediaType: "text/plain", content: { text: "Original attachment" }, now: Date.now() });
  // Reopen like a production restart so the durable terminal result, rather than this process's unavailable-executor final, is authoritative.
  service.close();
  service = new PersonalToolsService(options);
  const before = await service.task(auto.user.userId, oldId);
  const traceBefore = await service.trace(auto.user.userId, oldId, { after: 0, limit: 100 });
  expect(traceBefore.steps.length).toBeGreaterThan(0);
  const accountsBefore = await service.accounts(target.userId);
  const eventsBefore = service.taskEventsPage(auto.user.userId, oldId, 0, 10);
  const issued = accounts.issueLoginLink({ userId: auto.user.userId, purpose: "link_existing", identity });
  const link = accounts.consumeLoginLink(issued.token);
  accounts.linkExistingAccount({ linkId: link.linkId, targetUserId: target.userId, hasData: true });
  const tasks = await service.tasks(target.userId, 100);
  expect(tasks).toHaveLength(15);
  expect(tasks.filter(task => task.linkedHistory)).toHaveLength(12);
  for (const id of oldIds) {
    const view = await service.task(target.userId, id);
    expect(taskSchema.safeParse(view).success).toBe(true);
    expect(view.request.userId).toBe(target.userId);
    expect(view.linkedHistory).toBe(true);
    await expect(service.task(stranger.userId, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.resumeTask(target.userId, id, view.request.revision)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await service.taskSummary(target.userId)).toMatchObject({ all: 15 });
  expect((await service.task(target.userId, oldId)).result?.text).toBe("Original result");
  expect(await service.trace(target.userId, oldId, { after: 0, limit: 100 })).toEqual(traceBefore);
  expect(service.taskEventsPage(target.userId, oldId, 0, 10)).toEqual(eventsBefore);
  expect(new TextDecoder().decode((await service.artifactDownload(target.userId, oldId, artifact.revisionId)).bytes)).toBe("Original attachment");
  await expect(service.artifactDownload(stranger.userId, oldId, artifact.revisionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(service.trace(stranger.userId, oldId, { after: 0, limit: 100 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await service.accounts(target.userId)).toEqual(accountsBefore);
  const origin = "http://localhost:47821";
  const http = new PersonalHttp({ origin, auth: new AccountHttp(accounts, origin), service, agents: () => [],
    runEvents: { log: service.runEventLog, approvalActive: () => true } });
  const eventResponse = await http.handle(new Request(`${origin}/api/auth/v1/personal-tasks/${oldId}/events?after=0&limit=10`, {
    headers: { cookie: `voxloom_session=${targetSession.sessionToken}` },
  }));
  expect(eventResponse?.status).toBe(200);
  expect((await eventResponse!.json() as { events: unknown[] }).events).toEqual(eventsBefore.events);
  expect(await service.task(auto.user.userId, oldIds[0]!)).toEqual(before);
  for (const user of [auto.user, target]) expect(readFileSync(join(paths.root, "users", user.userId, "home", "notes.txt"), "utf8")).toBe(user.username);
  service.close();
  service = new PersonalToolsService(options);
  expect(await service.tasks(target.userId, 100)).toHaveLength(15);
  expect((await service.task(target.userId, oldId)).result?.text).toBe("Original result");
  expect(new TextDecoder().decode((await service.artifactDownload(target.userId, oldId, artifact.revisionId)).bytes)).toBe("Original attachment");
  accounts.setUserEnabled(auto.user.userId, false);
  expect(await service.tasks(target.userId, 100)).toHaveLength(3);
  expect(await service.taskSummary(target.userId)).toMatchObject({ all: 3 });
  accounts.setUserEnabled(auto.user.userId, true);
  expect(await service.tasks(target.userId, 100)).toHaveLength(15);
  accounts.setUserEnabled(target.userId, false);
  await expect(service.task(target.userId, oldIds[0]!)).rejects.toBeDefined();
});
