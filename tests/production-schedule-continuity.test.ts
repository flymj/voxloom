import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import snapshot from "./fixtures/workspace-continuity-production.json";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { ExecutorWorkspaceBindings } from "../src/executor/workspace-bindings.ts";
import { adoptWorkspaceManifest } from "../src/workspaces/workspace-adoption.ts";
import { inventoryWorkspaces } from "../src/workspaces/workspace-inventory.ts";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";
import { PersonalAgentResolver } from "../src/accounts/personal-tools/agents.ts";
import { PersonalScheduleHost } from "../src/accounts/personal-tools/schedule-host.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";

type Plan = typeof snapshot.plans[number];
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const uuid = (label: string) => { const h = sha(label); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const scope = (plan: Plan) => ({ version: 1 as const, accountId: uuid(plan.owner), agentOwnerId: uuid(plan.agentOwner), agentId: plan.agent, contextKey: sha(plan.id) });
const contents = (baseline: typeof snapshot.baselines[number]) => typeof baseline.contents === "string" ? baseline.contents : JSON.stringify(baseline.contents, null, 2) + "\n";
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "production-continuity-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const platformRoot = join(root, "platform"), executorRoot = join(root, "executor");
  mkdirSync(platformRoot, { recursive: true, mode: 0o700 });
  mkdirSync(executorRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(executorRoot, "workspaces", "personal"), { recursive: true, mode: 0o700 });
  const control = PersonalControlStore.open(platformRoot, { isUserEnabled: () => true });
  cleanup.push(() => control.close());
  const schedules = control.schedules(), dbFile = join(platformRoot, "control", "personal-tools.sqlite");
  const db = new Database(dbFile); cleanup.push(() => db.close());
  const ids = new Map<string, string>();
  for (const p of snapshot.plans) {
    const owner = uuid(p.owner), createdFrom = `creator-${p.id}`;
    const destination = p.destination.kind === "task_page" ? { kind: "task_page" } : {
      kind: "conversation", provider: "dingtalk", conversationKind: p.destination.conversationKind,
      installationId: "installation-" + p.owner, hostAccountId: owner, connectionId: "connection",
      connectionScope: "dingtalk:app:org", conversationId: p.destination.conversation,
      recipient: { clientId: "app", corpId: "org", subjectKind: "staff", subjectId: "actor-" + p.owner, displayName: "Synthetic actor" },
      agentId: p.agent, ownerAccountId: owner, consent: { at: p.createdAt, requestId: createdFrom },
    };
    const onceAt = p.schedule.kind === "once" ? Date.parse(p.schedule.at!) : Infinity;
    const created = schedules.create({ userId: owner, ownerAccountId: uuid(p.agentOwner), agentId: p.agent,
      message: "Synthetic monitor input " + p.id, schedule: p.schedule, destination, createdFromRequestId: createdFrom,
      now: Math.min(p.createdAt, onceAt - 1_000) });
    ids.set(p.id, created.scheduleId);
    // Restore the observed persisted shape, including exhausted once plans; no production data or prompt is used.
    db.query("UPDATE personal_schedules SET enabled=?,revision=?,next_run_at=?,last_fired_at=?,created_at=?,updated_at=?,deleted_at=? WHERE schedule_id=?")
      .run(p.enabled ? 1 : 0, p.revision, p.nextRunAt, p.lastFiredAt, p.createdAt, p.updatedAt, p.deletedAt, created.scheduleId);
    for (const occurrence of p.occurrences) db.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,reason,created_at,destination_json,delivery_outcome) VALUES (?,?,?,?,?,?,?,?)")
      .run(created.scheduleId, occurrence.at, occurrence.outcome, occurrence.request, occurrence.reason, occurrence.at,
        JSON.stringify(destination), occurrence.delivery ?? "pending");
  }
  const workspace = (name: string) => join(executorRoot, "workspaces", "personal", name);
  for (const p of snapshot.plans) if (p.workspace) mkdirSync(workspace(p.workspace), { recursive: true });
  for (const baseline of snapshot.baselines) {
    const path = baseline.kind === "external_legacy_state" ? join(root, "legacy-external", baseline.path) : join(workspace(baseline.workspace!), baseline.path);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents(baseline));
  }
  const rows = () => ({ plans: db.query("SELECT * FROM personal_schedules ORDER BY schedule_id").all(), runs: db.query("SELECT * FROM personal_schedule_runs ORDER BY schedule_id,scheduled_for").all() });
  return { root, platformRoot, executorRoot, control, schedules, db, ids, workspace, rows };
}
function provenManifest(f: ReturnType<typeof setup>) {
  const proven = snapshot.plans.filter(p => p.workspace && p.baselines.some(b => snapshot.baselines.find(s => s.id === b.baseline)?.kind === "workspace_relative_state"));
  return { version: 1 as const, executorRoot: f.executorRoot, entries: proven.map(p => ({ scope: scope(p), path: f.workspace(p.workspace!),
    files: p.baselines.map(b => snapshot.baselines.find(s => s.id === b.baseline)!).filter(b => b.kind === "workspace_relative_state")
      .map(b => ({ relativePath: b.path, sha256: sha(contents(b)) })) })), blocked: [] as Array<{ scope: ReturnType<typeof scope>; reason: string }> };
}

test("adoption preserves all 13 plan, revision, destination and occurrence rows, and exact scoped cursor bytes", () => {
  const f = setup(), before = f.rows(), manifest = provenManifest(f);
  expect(adoptWorkspaceManifest(manifest).mode).toBe("dry_run");
  expect(f.rows()).toEqual(before);
  expect(adoptWorkspaceManifest(manifest, { apply: true, servicesStopped: true }).mode).toBe("applied");
  const bindings = new ExecutorWorkspaceBindings(f.executorRoot); cleanup.push(() => bindings.close());
  for (const entry of manifest.entries) {
    expect(bindings.resolve(entry.scope).path).toBe(entry.path);
    for (const evidence of entry.files) expect(sha(readFileSync(join(entry.path, evidence.relativePath)))).toBe(evidence.sha256);
  }
  expect(f.rows()).toEqual(before);
  // Adoption preserves every plan row; the default list hides finished one-shots (fired, nothing pending), which this fixture has four of.
  expect(f.schedules.list(uuid("account-a"), { includeFinished: true })).toHaveLength(7);
  expect(f.schedules.list(uuid("account-a"))).toHaveLength(3);
  expect(f.schedules.list(uuid("account-b"))).toHaveLength(2);
  expect(f.schedules.list(uuid("account-c"))).toHaveLength(3);
  expect(f.schedules.list(uuid("account-b-source"))).toEqual([]);
});

test("materializing after restart never resurrects seven exhausted once plans or the deleted plan, and occurrence resolution remains idempotent", () => {
  const f = setup();
  const exhausted = snapshot.plans.filter(p => p.enabled && p.schedule.kind === "once" && p.nextRunAt === null);
  expect(exhausted).toHaveLength(7);
  const before = f.rows().plans.filter(row => exhausted.some(p => f.ids.get(p.id) === (row as { schedule_id: string }).schedule_id));
  const now = Math.max(...snapshot.plans.map(p => p.nextRunAt ?? 0));
  const due = f.schedules.materializeDue(now);
  expect(due.map(d => d.schedule.scheduleId).sort()).toEqual(snapshot.plans.filter(p => p.nextRunAt !== null && p.enabled && p.deletedAt === null).map(p => f.ids.get(p.id)!).sort());
  expect(f.rows().plans.filter(row => exhausted.some(p => f.ids.get(p.id) === (row as { schedule_id: string }).schedule_id))).toEqual(before);
  for (const d of due) {
    expect(f.schedules.resolveRun(d.schedule.scheduleId, d.scheduledFor, "created", { requestId: "synthetic-new-run" }, now)).toBe(true);
    expect(f.schedules.resolveRun(d.schedule.scheduleId, d.scheduledFor, "skipped", { reason: "duplicate" }, now)).toBe(false);
    expect(f.schedules.recordDelivery(d.schedule.scheduleId, d.scheduledFor, "delivered")).toBe(true);
    expect(f.schedules.recordDelivery(d.schedule.scheduleId, d.scheduledFor, "fallback:send_rejected:duplicate")).toBe(false);
  }
  const after = f.rows();
  const reopened = PersonalControlStore.open(f.platformRoot, { isUserEnabled: () => true }); cleanup.push(() => reopened.close());
  expect(reopened.schedules().materializeDue(now)).toEqual([]);
  expect(f.rows()).toEqual(after);
  const deleted = snapshot.plans.find(p => p.deletedAt !== null)!;
  expect(reopened.schedules().get(uuid(deleted.owner), f.ids.get(deleted.id)!)).toBeNull();
});

test("creator reports and stale external skill paths stay explicitly blocked rather than becoming an empty monitor baseline", () => {
  const f = setup(), creator = snapshot.plans.find(p => p.proposal === "creator_copy_not_baseline")!;
  const reportRoot = f.workspace("creator-report-copy"); mkdirSync(reportRoot); writeFileSync(join(reportRoot, "report.md"), "Synthetic report, not a persisted monitor cursor");
  const missing = { version: 1 as const, executorRoot: f.executorRoot, entries: [{ scope: scope(creator), path: reportRoot,
    files: [{ relativePath: "state.json", sha256: sha("required state") }] }], blocked: [] };
  expect(() => adoptWorkspaceManifest(missing, { apply: true, servicesStopped: true })).toThrow("workspace_adoption_path_invalid");
  expect(existsSync(join(f.executorRoot, "workspace-bindings.sqlite"))).toBe(false);
  const inventory = inventoryWorkspaces({ platformRoot: f.platformRoot, executorRoot: f.executorRoot });
  const candidate = inventory.directories.find(d => d.path === reportRoot)!;
  expect(candidate.files.some(file => file.path === "report.md")).toBe(true);
  expect(candidate.files.some(file => file.path === "state.json")).toBe(false);
  const external = snapshot.baselines.find(b => b.kind === "external_legacy_state")!;
  const bytes = readFileSync(join(f.root, "legacy-external", external.path));
  const ownerPlan = snapshot.plans.find(p => p.baselines.some(b => b.baseline === external.id))!;
  // External legacy data needs a separately authorized mapping; an arbitrary outside directory cannot be adopted.
  expect(() => adoptWorkspaceManifest({ ...missing, entries: [{ scope: scope(ownerPlan), path: join(f.root, "legacy-external"), files: [{ relativePath: external.path, sha256: sha(bytes) }] }] })).toThrow("workspace_adoption_path_invalid");
  expect(snapshot.externalSkill.referencedProjectExists).toBe(false);
  const blocked = [creator, ownerPlan].map(p => ({ scope: scope(p), reason: "workspace_migration_required" }));
  adoptWorkspaceManifest({ version: 1, executorRoot: f.executorRoot, entries: [], blocked }, { apply: true, servicesStopped: true });
  const bindings = new ExecutorWorkspaceBindings(f.executorRoot); cleanup.push(() => bindings.close());
  for (const p of [creator, ownerPlan]) expect(() => bindings.resolve(scope(p))).toThrow("workspace_migration_required");
  expect(readFileSync(join(f.root, "legacy-external", external.path))).toEqual(bytes);
  expect(JSON.parse(bytes.toString()).updatedAt).toBe("2026-01-09T11:31:33");
  expect(JSON.parse(bytes.toString()).bugs["bug-1"]).toHaveProperty("assigneeUserId", "actor-a");
  expect(existsSync(f.workspace("missing-legacy-skill-project"))).toBe(false);
});

test("a provenance-backed failed occurrence retains its cursor, dirty index and untracked code through read-only inventory and adoption", () => {
  const f = setup(), manifest = provenManifest(f);
  const failed = snapshot.plans.find(p => p.evidence === "scoped_baseline_proven" && p.occurrences.some(o => o.status === "failed"))!;
  const entry = manifest.entries.find(e => e.scope.contextKey === scope(failed).contextKey)!;
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  expect(Bun.spawnSync(["git", "init", "-q", entry.path], { env }).exitCode).toBe(0);
  writeFileSync(join(entry.path, "source.ts"), "export const value = 1;\n");
  expect(Bun.spawnSync(["git", "-C", entry.path, "add", "source.ts"], { env }).exitCode).toBe(0);
  const index = readFileSync(join(entry.path, ".git", "index"));
  writeFileSync(join(entry.path, "source.ts"), "export const value = 2; // dirty\n");
  writeFileSync(join(entry.path, "untracked.txt"), "not committed\n");
  const before = f.rows();
  inventoryWorkspaces({ platformRoot: f.platformRoot, executorRoot: f.executorRoot });
  adoptWorkspaceManifest(manifest, { apply: true, servicesStopped: true });
  expect(readFileSync(join(entry.path, ".git", "index"))).toEqual(index);
  expect(readFileSync(join(entry.path, "source.ts"), "utf8")).toContain("value = 2");
  expect(readFileSync(join(entry.path, "untracked.txt"), "utf8")).toBe("not committed\n");
  expect(f.rows()).toEqual(before);
});

test("linking history does not transfer source request or workspace ownership during adoption", async () => {
  const f = setup(), registry = Registry.open(resolvePaths(f.platformRoot).registryDb); cleanup.push(() => registry.close());
  const accounts = registry.accounts(), identity = { clientId: "fixture-app", corpId: "fixture-org", subjectId: "fixture-actor", subjectKind: "staff" as const, displayName: "Synthetic account" };
  const old = accounts.registerFromDingTalk(identity); if (old.outcome !== "created") throw new Error("fixture source creation");
  const target = (await accounts.register({ username: "fixture-target", password: "Synthetic-password-123" })).user;
  const sourceRequest = f.control.admitRequest(old.user.userId, { source: { provider: "web", connectionScope: "web-source", conversationId: "source", messageId: "old-message" },
    agent: { ownerAccountId: uuid("platform"), agentId: "agent-1", revision: 1 }, input: "Synthetic old request", policy: { revision: 1, catalogRevision: 1, actionIds: [] }, idempotencyKey: "old-key" }, Date.now(), { pluginIds: [] });
  for (let i = 1; i < snapshot.accountShape["account-b-source"].legacyRequests; i++) f.control.admitRequest(old.user.userId, {
    source: { provider: "web", connectionScope: "web-source", conversationId: "source", messageId: "old-message-" + i },
    agent: { ownerAccountId: uuid("platform"), agentId: "agent-1", revision: 1 }, input: "Synthetic old request " + i,
    policy: { revision: 1, catalogRevision: 1, actionIds: [] }, idempotencyKey: "old-key-" + i }, Date.now(), { pluginIds: [] });
  const oldRequests = f.control.listRequests(old.user.userId, 100);
  const oldRoot = f.workspace("linked-source-files"); mkdirSync(oldRoot); writeFileSync(join(oldRoot, "notes.txt"), "source-only content");
  const oldScope = { version: 1 as const, accountId: old.user.userId, agentOwnerId: uuid("platform"), agentId: "agent-1", contextKey: sha("source-scene") };
  const link = accounts.consumeLoginLink(accounts.issueLoginLink({ userId: old.user.userId, purpose: "link_existing", identity }).token);
  accounts.linkExistingAccount({ linkId: link.linkId, targetUserId: target.userId, hasData: true });
  expect(accounts.linkedHistoryOwners(target.userId)).toEqual([old.user.userId]);
  adoptWorkspaceManifest({ version: 1, executorRoot: f.executorRoot, entries: [{ scope: oldScope, path: oldRoot, files: [{ relativePath: "notes.txt", sha256: sha("source-only content") }] }], blocked: [] }, { apply: true, servicesStopped: true });
  expect(f.control.listRequests(old.user.userId, 100)).toEqual(oldRequests);
  expect(f.control.listRequests(old.user.userId, 100)).toHaveLength(13);
  expect(f.control.listRequests(target.userId, 100)).toEqual([]);
  expect(f.control.readRequest(old.user.userId, sourceRequest.requestId).userId).toBe(old.user.userId);
  expect(() => f.control.readRequest(target.userId, sourceRequest.requestId)).toThrow();
  const bindings = new ExecutorWorkspaceBindings(f.executorRoot); cleanup.push(() => bindings.close());
  expect(bindings.resolve(oldScope).path).toBe(oldRoot);
  expect(() => bindings.adopt({ ...oldScope, accountId: target.userId }, oldRoot)).toThrow("workspace_binding_conflict");
  expect(readFileSync(join(oldRoot, "notes.txt"), "utf8")).toBe("source-only content");
});

test("an enabled platform Agent captured by task-page schedules is unavailable without personal grants, while an authorized conversation occurrence uses its binding", async () => {
  const f = setup(), paths = resolvePaths(f.platformRoot), registry = Registry.open(paths.registryDb); cleanup.push(() => registry.close());
  const accounts = registry.accounts(), user = (await accounts.register({ username: "fixture-caller", password: "Synthetic-password-123" })).user;
  const agent = registry.createAgent({ displayName: "Synthetic platform Agent", instructions: "Synthetic instruction", modelId: "fixture:model" });
  const resolver = new PersonalAgentResolver(new AgentCatalog(paths, accounts), accounts);
  expect(user.enabled).toBe(true);
  expect(agent.enabled).toBe(true);
  expect(accounts.getUser(PLATFORM_OWNER_ACCOUNT_ID)).toBeNull();
  expect(accounts.groupsOf(user.userId)).toEqual([]);
  expect(resolver.get(user.userId, { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId })).toBeNull();
  const now = Date.parse("2025-01-01T00:00:00Z"), at = now + 60_000;
  const base = { userId: user.userId, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId,
    message: "Synthetic input", schedule: { kind: "once", at: new Date(at).toISOString(), timezone: "Asia/Shanghai" }, createdFromRequestId: "creator", now };
  const personal = f.schedules.create({ ...base, destination: { kind: "task_page" } });
  const conversation = f.schedules.create({ ...base, destination: { kind: "conversation", provider: "dingtalk", conversationKind: "direct",
    installationId: "authorized-installation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "connection", connectionScope: "dingtalk:app:org", conversationId: "conversation",
    recipient: { clientId: "app", corpId: "org", subjectKind: "staff", subjectId: "actor", displayName: "Synthetic actor" }, agentId: agent.agentId, ownerAccountId: user.userId,
    consent: { at: now, requestId: "creator" } } });
  const admitted: string[] = [];
  const host = new PersonalScheduleHost({ store: f.schedules, isUserEnabled: id => accounts.getUser(id)?.enabled === true,
    agents: id => resolver.list(id), loadAgent: ref => ref.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID ? registry.getAgent(ref.agentId) : null,
    resolveModel: () => {}, admit: async (_id, occurrence) => { admitted.push(occurrence.scheduleId); return { requestId: "conversation-request" }; } });
  expect(await host.tick(at)).toEqual({ fired: 1, skipped: 1 });
  expect(f.schedules.listRuns(user.userId, personal.scheduleId, 10)[0]).toMatchObject({ outcome: "skipped", reason: "agent_unavailable" });
  expect(f.schedules.listRuns(user.userId, conversation.scheduleId, 10)[0]).toMatchObject({ outcome: "created", requestId: "conversation-request" });
  expect(admitted).toEqual([conversation.scheduleId]);
  await host.stop();
});

test("inventory retains both a completed root and newer failed cursor, so an explicit verified adoption cannot discard the later state", () => {
  const f = setup(), plan = snapshot.plans.find(p => p.schedule.kind === "daily" && p.owner === "account-a")!;
  const scheduleId = f.ids.get(plan.id)!, userId = uuid(plan.owner), ledger = ChannelTaskLedger.open(f.platformRoot);
  cleanup.push(() => ledger.close());
  const log = new RunEventLog(f.platformRoot), histories: Array<{ path: string; text: string; requestId: string }> = [];
  for (const [ordinal, status, cursor] of [[100, "completed", "first"], [200, "failed", "second"]] as const) {
    const conversationId = `occurrence-${ordinal}`, requestId = uuid(conversationId);
    const session = ledger.openSession({ userId, agentOwnerId: uuid(plan.agentOwner), agentId: plan.agent, connectionScope: "dingtalk:app:org", conversationId });
    const intake = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "connection", installationId: "installation",
      conversationId, conversationKind: "direct", messageId: "schedule-message-" + ordinal,
      sender: { clientId: "app", corpId: "org", subjectKind: "staff", subjectId: "actor", displayName: "Synthetic actor" },
      agentOwnerId: uuid(plan.agentOwner), agentId: plan.agent, agentRevision: 1, text: "Synthetic occurrence" });
    ledger.claimIntake("fixture-owner", { limit: 10, staleAfterMs: 60_000 });
    ledger.noteIntakeScope(intake.intakeId, session.scopeKey);
    f.control.admitRequest(userId, { source: { provider: "routine", connectionScope: "dingtalk:app:org", conversationId, messageId: "schedule-message-" + ordinal },
      agent: { ownerAccountId: uuid(plan.agentOwner), agentId: plan.agent, revision: 1 }, input: "Synthetic occurrence", policy: { revision: 1, catalogRevision: 1, actionIds: [] }, idempotencyKey: intake.intakeId },
      Date.now(), { pluginIds: [], requestId, schedule: { scheduleId, scheduledFor: ordinal, userId } });
    ledger.settleIntake("fixture-owner", intake.intakeId, { outcome: "task", userId, requestId });
    f.db.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,created_at) VALUES (?,?,'created',?,?)").run(scheduleId, ordinal, requestId, ordinal);
    log.appendBatch(requestId, userId, true, [{ source: { taskId: requestId, runRound: 1, sourceSeq: 1 }, event: { kind: "terminal", code: status } }], status);
    const path = f.workspace("s-" + session.sessionKey), text = JSON.stringify({ cursor });
    mkdirSync(path); writeFileSync(join(path, "state.json"), text); histories.push({ path, text, requestId });
  }
  const before = f.rows(), report = inventoryWorkspaces({ platformRoot: f.platformRoot, executorRoot: f.executorRoot });
  const evidence = report.schedules.find(s => s.scheduleId === scheduleId)!;
  expect(evidence.candidateDirectories.sort()).toEqual(histories.map(h => h.path).sort());
  expect(evidence.adoption).toBe("ambiguous");
  expect(log.finalStatus(histories[0]!.requestId)).toBe("completed");
  expect(log.finalStatus(histories[1]!.requestId)).toBe("failed");
  const latest = histories[1]!;
  adoptWorkspaceManifest({ version: 1, executorRoot: f.executorRoot, entries: [{ scope: scope(plan), path: latest.path,
    files: [{ relativePath: "state.json", sha256: sha(latest.text) }] }], blocked: [] }, { apply: true, servicesStopped: true });
  const bindings = new ExecutorWorkspaceBindings(f.executorRoot); cleanup.push(() => bindings.close());
  expect(bindings.resolve(scope(plan)).path).toBe(latest.path);
  for (const h of histories) expect(readFileSync(join(h.path, "state.json"), "utf8")).toBe(h.text);
  expect(f.rows()).toEqual(before);
});
