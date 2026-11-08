# Digital Twin Unified Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the confusing nested twin/Agent/group editors with one atomic-save workbench, twin-specific additional instructions, exact Chinese copy, itemized dirty-state handling, and Agent-page navigation that preserves drafts.

**Architecture:** Add schema38 with a dedicated `twin_instance_instructions` table and freeze that instruction into each admitted task's trusted source. Save twin and group runtime changes through one owner-scoped transactional endpoint, then reconfigure once. On the Console, keep drafts outside the page lifecycle, navigate base-Agent editing to the existing Agent routes, and render one sticky save bar backed by a centralized copy deck.

**Tech Stack:** TypeScript, Bun, `bun:sqlite`, Zod, personal-tools service/host APIs, Console DOM utilities, Happy DOM console tests, real schema fixtures, compiled Bun binary smoke tests.

**Approved specification:** `docs/superpowers/specs/2026-11-07-digital-twin-workbench-design.md`

**Execution constraints:** Work in the existing isolated worktree. Use TDD for every behavior change. Do not push, deploy, enable monitoring on a production group, send real messages, or call real model providers. Preserve unrelated files and stage only files named in each commit step.

---

## File structure and responsibilities

- `src/accounts/personal-tools/digital-twin/multi-migration.ts`: additive schema37→38 migration and pinned schema SQL.
- `src/accounts/personal-tools/control-store.ts`: current schema target and migration chain.
- `src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts`: offline target and quiescence compatibility.
- `src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts`: schema38 receipt/effect compatibility.
- `src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts`: approved target schema version.
- `src/accounts/personal-tools/digital-twin/instances.ts`: instance instruction reads/writes and atomic runtime configuration persistence.
- `src/accounts/personal-tools/digital-twin/instance-http.ts`: validated create/view/batch-save DTOs and route.
- `src/accounts/personal-tools/digital-twin/instance-service.ts`: owner/Agent checks and one post-save `changed` notification.
- `src/accounts/personal-tools/digital-twin/instance-host.ts`: production host preflight and batch endpoint wiring.
- `src/accounts/personal-tools/model.ts`: trusted per-task additional-instruction capture.
- `src/accounts/personal-tools/service.ts`: freeze instance instructions into instance and legacy-default admissions.
- `src/accounts/personal-tools/agent-run.ts`: append frozen twin instructions after Agent base instructions without changing policy.
- `src/admin/console/client/features/personal-account/twin-copy.ts`: exact approved Chinese labels, help text, and error text.
- `src/admin/console/client/features/personal-account/twin-draft-store.ts`: owner/twin-scoped in-memory drafts and itemized dirty metadata.
- `src/admin/console/client/features/personal-account/twin-runtime-editor.ts`: basic/group runtime editor and sticky unified save bar.
- `src/admin/console/client/features/personal-account/digital-twin.ts`: data loading, tabs, runtime editor composition, and Agent navigation.
- `src/admin/console/client/features/personal-account/twin-instances.ts`: new-twin form and additional-instruction creation.
- `src/admin/console/client/features/personal-account/twin-instance-contract.ts`: validated additional-instruction view field.
- `src/admin/console/client/styles/account.css`: workbench, sticky save bar, collapsed advanced area, and narrow layout.
- `src/admin/console/generated.ts`: regenerated locally with `bun run console:build`; never edit manually.
- Tests: migration, instance service/HTTP, admission/agent-run, Console draft store and workbench, and real browser smoke coverage.

---

### Task 1: Add schema38 and persistent twin additional instructions

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/multi-migration.ts`
- Modify: `src/accounts/personal-tools/control-store.ts`
- Modify: `src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts`
- Modify: `src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts`
- Modify: `src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-instance-contract.ts`
- Test: `tests/personal-digital-twin-multi-migration.test.ts`
- Test: `tests/personal-digital-twin-instance-service.test.ts`
- Test: `tests/personal-runtime-quarantine-producer.test.ts`
- Test: `tests/console-client/twin-instances.test.ts`

- [x] **Step 1: Write failing migration and instance-instruction tests**

Add this test to `tests/personal-digital-twin-multi-migration.test.ts`, using the existing schema37 fixture helpers:

```ts
test("schema37 to38 adds empty twin instructions and preserves existing configuration", () => {
  const f = monitorFixture();
  try {
    f.db.transaction(() => migrateTwins37To38(f.db)).immediate();
    expect(f.db.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    const current = f.instances.get(f.identity.ownerAccountId, f.instance.id)!;
    expect(current.additionalInstructions).toBe("");
    expect(current.name).toBe(f.instance.name);
    expect(current.agentId).toBe(f.instance.agentId);
    const saved = f.instances.update(f.identity.ownerAccountId, f.instance.id, current.revision, { additionalInstructions: "关注发布和故障" });
    expect(saved.revision).toBe(current.revision + 1);
    expect(saved.additionalInstructions).toBe("关注发布和故障");
    expect(f.instances.get(f.identity.ownerAccountId, f.instance.id)?.additionalInstructions).toBe("关注发布和故障");
  } finally { f.close(); }
});
```

Add imports for `monitorFixture` and `migrateTwins37To38`. Add a service test proving create/config/list return the field and reject a foreign Agent without writing it:

```ts
test("create and config round-trip additional instructions without weakening Agent ownership", async () => {
  const f = fixture();
  try {
    const created = await f.service.create(owner, { name: "发布助手", agentId: "agent", defaultAliases: ["release"], additionalInstructions: "先给发布结论" });
    expect(created.additionalInstructions).toBe("先给发布结论");
    expect((await f.service.config(owner, created.id)).additionalInstructions).toBe("先给发布结论");
    await expect(f.service.create(owner, { name: "越权", agentId: "foreign", additionalInstructions: "不得写入" })).rejects.toThrow();
    expect(f.instances.list(owner).filter(item => item.name === "越权")).toEqual([]);
  } finally { f.close(); }
});
```

Add this receipt compatibility test to `tests/personal-runtime-quarantine-producer.test.ts`, using its existing `fixture`, `migrateTwins35To36`, `migrateTwins36To37`, `migrateTwins37To38`, and `validateReceipt` imports:

```ts
test("schema38 empty instance instructions preserve a permanent receipt", () => {
  const f = fixture();
  try {
    let target = f.context.session.targetSchema;
    try {
      f.db.transaction(() => {
        f.apply();
        migrateTwins35To36(f.db);
        migrateTwins36To37(f.db);
        migrateTwins37To38(f.db);
        target = f.facts().database.schema;
        throw Error("preview_rollback");
      }).immediate();
    } catch (error) { expect(String(error)).toContain("preview_rollback"); }
    f.context.session.targetSchema = target;
    const receipt = f.apply();
    f.db.transaction(() => { migrateTwins35To36(f.db); migrateTwins36To37(f.db); migrateTwins37To38(f.db); }).immediate();
    expect(validateReceipt(receipt, f.facts()).ok).toBe(true);
    expect(f.db.query("SELECT count(*) AS n FROM twin_instance_instructions").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});
```

- [x] **Step 2: Run the tests and verify the expected failures**

Run:

```bash
bun test tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-runtime-quarantine-producer.test.ts tests/console-client/twin-instances.test.ts
```

Expected: FAIL because `migrateTwins37To38`, `additionalInstructions`, and the create DTO field do not exist.

- [x] **Step 3: Implement schema38 and instance instruction persistence**

Add to `multi-migration.ts`:

```ts
export const TWIN_INSTANCE_INSTRUCTION_SCHEMA = `
CREATE TABLE twin_instance_instructions(
  twin_id TEXT PRIMARY KEY REFERENCES twin_instances(id),
  instructions TEXT NOT NULL CHECK(length(instructions)<=4000),
  updated_at INTEGER NOT NULL
);
PRAGMA user_version=38;
`;

export function migrateTwins37To38(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version === 38) return;
  if (version !== 37 || !db.inTransaction) throw Error("twin_upgrade_invalid_schema");
  db.exec(TWIN_INSTANCE_INSTRUCTION_SCHEMA);
}
```

Change the control-store target and every migration/quarantine target to38. The offline default becomes:

```ts
function migrateTwinsTo38(db: Database): void {
  migrateTwins35To36(db);
  migrateTwins36To37(db);
  migrateTwins37To38(db);
}

const defaultTwinMigration: TrustedTwinMigration = {
  migrate: migrateTwinsTo38,
  policy: {
    sourceVersions: [35, 36, 37, 38],
    targetVersion: 38,
    versionMatrix: [
      [35, 36, twin35MigrationPolicy()],
      [36, 37, { migration: migrateTwins36To37.toString(), schema: TWIN_MONITOR_SCHEMA }],
      [37, 38, { migration: migrateTwins37To38.toString(), schema: TWIN_INSTANCE_INSTRUCTION_SCHEMA }],
    ],
  },
};
```

Update the offline clone acceptance and `runtime-quarantine-validation.ts` to require target version38 instead of37. Extend the producer's approved schema and bound-occupation versions to38, and change the monitor-evaluation presence guard from `version!==37` to `version<37` so schema37 and38 share the same monitor projection. Do not add instruction text to `pendingEffects` or the runtime-effect projection: like the existing group-instruction table, this is configuration data rather than an executing effect. The schema38 receipt test above must pass without inventing a new effect category.

Extend `TwinInstance` and row projection:

```ts
export interface TwinInstance {
  id: string;
  ownerAccountId: string;
  name: string;
  agentId: string;
  identity: TwinIdentity;
  enabled: boolean;
  revision: number;
  defaultAliases: string[];
  archivedAt: number | null;
  additionalInstructions: string;
}

type Row = {
  id: string; owner: string; name: string; agent_id: string; identity_json: string;
  enabled: number; revision: number; default_aliases_json: string; archived_at: number | null;
};

const view = (r: Row, additionalInstructions = ""): TwinInstance => ({
  id: r.id, ownerAccountId: r.owner, name: r.name, agentId: r.agent_id,
  identity: JSON.parse(r.identity_json), enabled: !!r.enabled, revision: r.revision,
  defaultAliases: JSON.parse(r.default_aliases_json), archivedAt: r.archived_at, additionalInstructions,
});
```

Add these private helpers and use them from `list`/`get`:

```ts
private hasInstanceInstructions(): boolean {
  return this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='twin_instance_instructions'").get() !== null;
}

private additionalInstructionsOf(twinId: string): string {
  if (!this.hasInstanceInstructions()) return "";
  return this.db.query<{ instructions: string }, [string]>("SELECT instructions FROM twin_instance_instructions WHERE twin_id=?").get(twinId)?.instructions ?? "";
}

private viewOf(row: Row): TwinInstance {
  return view(row, this.additionalInstructionsOf(row.id));
}
```

Extend create/update patches with `additionalInstructions?: string`. Validate string length ≤4000. Writes require the schema38 table; reads on older fixtures return an empty string. Upsert in the same transaction and same single revision increment as the other instance fields. Delete its row in `delete`.

Extend `twinInstanceCreate`, `twinInstancePatch`, and `twinInstanceView` with `additionalInstructions: z.string().max(4000)` (optional only for create/patch). Include it in `instanceService.view` and pass it through create/saveConfig. Extend the Console `instanceView` parser with the same optional-on-input/default-empty-on-legacy behavior.

Update every current-schema test fixture, not only the new tests. Add `migrateTwins37To38` after `migrateTwins36To37` in `tests/helpers/offline-control-migration.ts` and direct schema37 fixtures. Change current target assertions to38 in `tests/personal-runtime-quarantine-*.test.ts`, `tests/personal-*store.test.ts`, `tests/plugin-*.test.ts`, `tests/agent-collaboration-store.test.ts`, `tests/schedule-delivery-migrations.test.ts`, `tests/personal-auth-sessions.test.ts`, and `tests/personal-process-evidence.test.ts`. Add `additionalInstructions: ""` to instance-shaped DTO mocks so strict view tests prove legacy-empty behavior rather than failing on a missing required field. Preserve tests that explicitly exercise schema37 as a source version; their source setup stays at37 while the expected migration target becomes38.

Use this verification command and inspect every match before editing:

```bash
rg 'user_version.?[:=]?.?37|targetVersion.?[:=]?.?37|version.?[:=]?.?37|reaches37|migrateTwins36To37' tests src/accounts/personal-tools
```

No current production target may remain37 after this task; intentional source-version fixtures must be identifiable by test name.

- [x] **Step 4: Run migration, service, quarantine, and Console DTO tests**

Run the Step 2 command plus:

```bash
bun test tests/personal-runtime-quarantine-validation.test.ts tests/personal-runtime-quarantine-schema26.test.ts tests/personal-runtime-quarantine-maintenance.test.ts
```

Expected: all listed tests PASS, including empty legacy instructions and valid schema38 receipts.

- [x] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/multi-migration.ts src/accounts/personal-tools/control-store.ts src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts src/accounts/personal-tools/digital-twin/instances.ts src/accounts/personal-tools/digital-twin/instance-http.ts src/accounts/personal-tools/digital-twin/instance-service.ts src/admin/console/client/features/personal-account/twin-instance-contract.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-runtime-quarantine-producer.test.ts tests/console-client/twin-instances.test.ts
git commit -m "feat(twin): persist instance instructions in schema38"
```

---

### Task 2: Freeze and compose twin instructions in full-task execution

**Files:**
- Modify: `src/accounts/personal-tools/model.ts`
- Modify: `src/accounts/personal-tools/service.ts`
- Modify: `src/accounts/personal-tools/agent-run.ts`
- Test: `tests/personal-agent-run.test.ts`
- Test: `tests/personal-digital-twin-monitor-integration.test.ts`

- [x] **Step 1: Write failing trusted-capture and instruction-order tests**

Add an admission test that creates an instance with `additionalInstructions`, admits a normal alias claim, and asserts:

```ts
expect(control.twinCleanupState(SOURCE, result.request.requestId).request.source.digitalTwin).toMatchObject({
  additionalInstructions: "只总结可执行的发布动作",
});
```

Add to `tests/personal-agent-run.test.ts`:

```ts
test("twin additional instructions follow base instructions without changing policy", () => {
  const f = fixture();
  const identity = { ownerAccountId: OWNER, organizationId: "org", subjectId: "self", generation: 1 };
  const run = buildPersonalAgentRun({
    paths: f.paths,
    requestId: "request-twin-instructions",
    correlationId: "corr-twin",
    agent: { ownerAccountId: OWNER, agentId: f.agent.agentId, revision: f.agent.revision },
    source: {
      provider: "digital_twin",
      connectionScope: "twin:test",
      conversationId: "room",
      messageId: "m",
      digitalTwin: {
        version: 2,
        twinId: "aaaaaaaa-1111-4111-8111-111111111111",
        identity,
        configRevision: 1,
        groupId: "bbbbbbbb-1111-4111-8111-111111111111",
        groupRevision: 1,
        replyMode: "approval",
        agentId: f.agent.agentId,
        scopeFingerprint: "scope",
        additionalInstructions: "TWIN_APPEND",
      },
    },
    message: "GROUP_TASK",
  });
  const instructions = run.input.instructions;
  expect(instructions[0]).toBe(f.agent.instructions);
  expect(instructions).toContain("TWIN_APPEND");
  expect(instructions.indexOf("TWIN_APPEND")).toBeGreaterThan(instructions.indexOf(f.agent.instructions));
  expect(run.input.message).toBe("GROUP_TASK");
  expect(run.input.modelId).toBe(f.agent.modelId);
});
```

The existing `fixture` supplies the real registry Agent and `buildPersonalAgentRun` is already imported by this test file. The assertion stays about order and unchanged model/policy, not a snapshot of unrelated host guidance.

- [x] **Step 2: Run the tests and verify missing capture fails**

Run:

```bash
bun test tests/personal-agent-run.test.ts tests/personal-digital-twin-monitor-integration.test.ts
```

Expected: FAIL because `additionalInstructions` is absent from the admitted source and run instructions.

- [x] **Step 3: Freeze instructions at admission and append them at run creation**

Add to `PersonalRequestSource.digitalTwin` in `model.ts`:

```ts
additionalInstructions?: string;
```

In both `admitDigitalTwinInstanceTask` and legacy-default `admitDigitalTwinTask`, resolve the current instance once and include a trimmed, non-empty instruction in the trusted capture:

```ts
const additionalInstructions = instance.additionalInstructions.trim();
const twinCapture = {
  version: 2 as const,
  twinId: instance.id,
  identity: instance.identity,
  configRevision: instance.revision,
  groupId: group.id,
  groupRevision: group.revision,
  replyMode: group.replyMode,
  agentId: instance.agentId,
  scopeFingerprint: group.shareScope.fingerprint,
  ...(additionalInstructions === "" ? {} : { additionalInstructions }),
};
```

Use `twinCapture` when constructing `source.digitalTwin`, retaining the existing `triggerReason`, monitor, and batch fields. Do not accept this field from HTTP input.

In `agent-run.ts`, before constructing `input.instructions`, add:

```ts
const twinAdditionalInstructions = options.source?.digitalTwin?.additionalInstructions?.trim() ?? "";
```

Append it immediately after the existing digital-twin host note and before delivery/team sections:

```ts
...(twinAdditionalInstructions === "" ? [] : [twinAdditionalInstructions]),
```

Do not add it to `buildTwinBatchInput` or the lightweight monitor evaluator. Group monitoring instructions remain the only monitor-specific prompt.

- [x] **Step 4: Run execution and monitoring compatibility tests**

Run the Step 2 command. Expected: all tests PASS, including unchanged monitor behavior and no policy/model changes.

- [x] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/model.ts src/accounts/personal-tools/service.ts src/accounts/personal-tools/agent-run.ts tests/personal-agent-run.test.ts tests/personal-digital-twin-monitor-integration.test.ts
git commit -m "feat(twin): freeze instance instructions into task execution"
```

---

### Task 3: Add the atomic twin-and-groups configuration endpoint

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-host.ts`
- Test: `tests/personal-digital-twin-instance-service.test.ts`
- Test: `tests/personal-digital-twin-instance-http.test.ts`
- Test: `tests/personal-digital-twin-multi-migration.test.ts`

- [x] **Step 1: Write failing atomic-save and rollback tests**

Add a real service test with one instance and two groups:

```ts
test("one configuration save commits twin and groups once and rolls back every write on conflict", async () => {
  let changes = 0;
  const f = fixture({
    changed: async () => { changes++; },
    search: async (_identity, query) => ({ complete: true, candidates: [{ conversationId: query === "研发" ? "room-dev" : "room-ops", name: query }] }),
  });
  try {
    const twin = await f.service.create(owner, { name: "助手", agentId: "agent", additionalInstructions: "关注故障" });
    const first = (await f.service.selectGroups(owner, twin.id, [(await f.service.search(owner, twin.id, "研发")).candidates[0]!.id]))[0]!;
    const second = (await f.service.selectGroups(owner, twin.id, [(await f.service.search(owner, twin.id, "运营")).candidates[0]!.id]))[0]!;
    changes = 0;
    const saved = await f.service.saveConfiguration(owner, twin.id, {
      expectedRevision: twin.revision,
      name: "发布助手",
      enabled: false,
      additionalInstructions: "先给结论",
      groups: [
        { id: first.id, expectedRevision: first.revision, enabled: true, replyMode: "approval", hostExecutionAuthorized: true, selfTriggerEnabled: false, aliasOverride: null, defaultReceiver: true, instructions: "关注发布", monitorEnabled: true, monitorAction: "owner" },
        { id: second.id, expectedRevision: second.revision, enabled: false, replyMode: "automatic", hostExecutionAuthorized: false, selfTriggerEnabled: false, aliasOverride: [], defaultReceiver: false, instructions: "", monitorEnabled: false, monitorAction: "prompt" },
      ],
    });
    expect(saved.instance.additionalInstructions).toBe("先给结论");
    expect(saved.groups.map(group => group.id)).toEqual([first.id, second.id]);
    expect(changes).toBe(1);

    const before = f.instances.get(owner, twin.id)!;
    await expect(f.service.saveConfiguration(owner, twin.id, {
      expectedRevision: before.revision,
      name: "不应落库",
      groups: [{ id: first.id, expectedRevision: first.revision, enabled: false, replyMode: "approval", hostExecutionAuthorized: true, selfTriggerEnabled: false, aliasOverride: null, defaultReceiver: true, instructions: "", monitorEnabled: false, monitorAction: "prompt" }],
    })).rejects.toThrow();
    expect(f.instances.get(owner, twin.id)!.name).toBe("发布助手");
  } finally { f.close(); }
});
```

Add HTTP tests proving `PUT /:id/configuration` is the only batch route, rejects unknown fields and duplicate group ids, and returns `{instance,groups}` with no group-save side effect.

- [x] **Step 2: Run service and HTTP tests and verify missing API failures**

Run:

```bash
bun test tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts
```

Expected: FAIL because `saveConfiguration` and the route do not exist.

- [x] **Step 3: Implement one transaction and one reconfiguration**

Add validated DTOs in `instance-http.ts`:

```ts
export const twinInstanceConfigurationGroup = z.object({
  id: uuid,
  expectedRevision: positive,
  enabled: z.boolean(),
  replyMode: z.enum(["approval", "automatic"]),
  hostExecutionAuthorized: z.boolean(),
  selfTriggerEnabled: z.boolean(),
  aliasOverride: aliases.nullable(),
  defaultReceiver: z.boolean(),
  instructions: z.string().max(4000),
  monitorEnabled: z.boolean(),
  monitorAction: z.enum(["owner", "group", "prompt"]),
}).strict();

export const twinInstanceConfigurationPut = z.object({
  expectedRevision: positive,
  name: name.optional(),
  agentId: agent.optional(),
  enabled: z.boolean().optional(),
  defaultAliases: aliases.optional(),
  additionalInstructions: z.string().max(4000).optional(),
  groups: z.array(twinInstanceConfigurationGroup).max(500).refine(items => new Set(items.map(item => item.id)).size === items.length),
}).strict();

export const twinInstanceConfigurationView = z.object({
  instance: twinInstanceView,
  groups: z.array(twinInstanceGroupView).max(500),
}).strict();
```

Add `saveConfiguration` to `TwinInstancesHttpPort`, route `PUT /:twinId/configuration`, and return `twinInstanceConfigurationView`.

Add this store method in `instances.ts`, using the existing nested-transaction behavior already used by `claimBatch`:

```ts
saveConfiguration(
  owner: string,
  twinId: string,
  expectedRevision: number,
  patch: {
    name?: string;
    agentId?: string;
    enabled?: boolean;
    defaultAliases?: string[];
    additionalInstructions?: string;
    groups: Array<{
      id: string; expectedRevision: number; enabled: boolean;
      replyMode: "approval" | "automatic"; hostExecutionAuthorized: boolean;
      selfTriggerEnabled: boolean; aliasOverride: string[] | null;
      defaultReceiver: boolean; instructions: string;
      monitorEnabled: boolean; monitorAction: "owner" | "group" | "prompt";
    }>;
  },
): { instance: TwinInstance; groups: TwinInstanceGroup[] } {
  return this.db.transaction(() => {
    const { groups: groupPatches, ...instancePatch } = patch;
    const instance = this.update(owner, twinId, expectedRevision, instancePatch);
    const groups = groupPatches.map(({ id, expectedRevision, ...groupPatch }) => this.updateGroupRouting(owner, twinId, id, expectedRevision, groupPatch));
    return { instance, groups };
  }).immediate();
}
```

The existing update methods provide revision, alias, monitoring, and field checks. Any thrown error aborts the outer transaction. `update` must upsert `additionalInstructions` without a second instance-revision increment.

Implement `TwinInstanceService.saveConfiguration` with this sequence:

```ts
async saveConfiguration(owner: string, id: string, input: TwinInstanceConfigurationPut) {
  const data = parse(twinInstanceConfigurationPut, input);
  const before = this.get(owner, id, true);
  if (before.revision !== data.expectedRevision) fail("CONFLICT");
  if (data.agentId !== undefined && !this.deps.agentExists(owner, data.agentId)) fail("NOT_FOUND");
  for (const group of data.groups) this.group(owner, id, group.id, group.expectedRevision, true);
  const { expectedRevision, groups, ...instancePatch } = data;
  const saved = this.deps.instances.saveConfiguration(owner, id, expectedRevision, { ...instancePatch, groups });
  await this.changed(saved.instance);
  return { instance: this.view(saved.instance), groups: saved.groups.map(groupView) };
}
```

Extend the `Store` pick type with `saveConfiguration`. In `instance-host.ts`, if the resulting instance is enabled, preflight every resulting enabled group before calling the service; preserve existing disable-only behavior. Call `instanceChanged` only through the service's single `changed(saved.instance)` path so the post-save revision check sees the new revision.

- [x] **Step 4: Run atomicity, route, and migration tests**

Run:

```bash
bun test tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-multi-migration.test.ts
```

Expected: all tests PASS, including one `instanceChanged`, full rollback, and strict DTO rejection.

- [x] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/digital-twin/instances.ts src/accounts/personal-tools/digital-twin/instance-http.ts src/accounts/personal-tools/digital-twin/instance-service.ts src/accounts/personal-tools/digital-twin/instance-host.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-multi-migration.test.ts
git commit -m "feat(twin): save runtime configuration atomically"
```

---

### Task 4: Add the centralized copy deck and restorable draft store

**Files:**
- Create: `src/admin/console/client/features/personal-account/twin-copy.ts`
- Create: `src/admin/console/client/features/personal-account/twin-draft-store.ts`
- Test: `tests/console-client/twin-draft-store.test.ts`
- Test: `tests/console-client/twin-copy.test.ts`

- [x] **Step 1: Write failing copy and draft-restoration tests**

Create `tests/console-client/twin-copy.test.ts`:

```ts
import { expect, test } from "bun:test";
import { twinCopy } from "../../src/admin/console/client/features/personal-account/twin-copy.ts";

test("the workbench uses approved behavior-oriented copy", () => {
  expect(twinCopy.saveAll).toBe("保存全部修改");
  expect(twinCopy.groupEnabled).toBe("接收此群消息");
  expect(twinCopy.hostAccess).toBe("允许此群任务使用本地工作环境");
  expect(twinCopy.monitorOwner).toBe("私信我");
  expect(twinCopy.agentMissing).toBe("当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。");
  expect(twinCopy.leaveTitle).toBe("放弃未保存的修改？");
  expect(Object.values(twinCopy)).not.toContain("保存分身");
  expect(Object.values(twinCopy)).not.toContain("保存群设置");
  expect(Object.values(twinCopy)).not.toContain("会话启用");
  expect(Object.values(twinCopy)).not.toContain("工作环境访问");
});
```

Create `tests/console-client/twin-draft-store.test.ts`:

```ts
import { expect, test } from "bun:test";
import { createTwinDraftStore } from "../../src/admin/console/client/features/personal-account/twin-draft-store.ts";

test("Agent navigation restores exact twin and group drafts with itemized leave text", () => {
  const store = createTwinDraftStore();
  store.open({
    owner: "owner",
    twinId: "twin",
    name: "助手",
    agentId: "agent",
    additionalInstructions: "关注发布",
    groups: [{
      id: "g1", name: "研发群", revision: 1, enabled: true, replyMode: "approval",
      hostExecutionAuthorized: false, selfTriggerEnabled: false, aliasOverride: null,
      defaultReceiver: true, instructions: "", monitorEnabled: false, monitorAction: "prompt",
    }],
  });
  store.editAdditionalInstructions("先给结论");
  store.editGroup("g1", { replyMode: "automatic" });
  store.selectGroup("g1");
  const restored = store.suspendForAgentNavigation();
  expect(restored).toBe("#agents/agent/edit");
  store.clear("owner", "twin");
  store.restoreSuspended();
  expect(store.snapshot().config.additionalInstructions).toBe("先给结论");
  expect(store.snapshot().selectedGroupId).toBe("g1");
  expect(store.dirtyItems()).toEqual(["分身追加指令", "研发群：发送方式"]);
  expect(store.leaveDescription()).toBe("以下内容尚未保存，离开后将丢失：\n分身追加指令\n研发群：发送方式");
});
```

- [x] **Step 2: Run the new tests and verify module failures**

Run:

```bash
bun test tests/console-client/twin-copy.test.ts tests/console-client/twin-draft-store.test.ts
```

Expected: FAIL because both modules are missing.

- [x] **Step 3: Implement the copy deck and pure draft store**

Create `twin-copy.ts` with at least these exact exported strings; the implementation may group them into nested objects only if tests and call sites use the same keys:

```ts
export const twinCopy = {
  saveAll: "保存全部修改",
  saving: "正在保存…",
  noDirty: "当前没有未保存的修改。",
  saveScope: "保存本页的分身与群运行配置；Agent 基础配置和共享能力确认需分别完成。",
  saved: (count: number) => `已保存全部修改（共 ${count} 项）。`,
  basicSettings: "基本设置",
  twinName: "分身名称",
  agent: "执行 Agent",
  editAgent: "去 Agent 页面编辑",
  createAgent: "创建 Agent",
  enabled: "启用分身",
  enabledHelp: "总开关。关闭后，所有群都停止接收新任务；历史任务、消息和未发送草稿保留。",
  aliases: "默认触发名（可选）",
  additionalInstructions: "分身追加指令",
  additionalHelp: "追加到 Agent 基础指令之后，只影响此分身的完整任务；不会修改 Agent，也不改变任何权限。",
  additionalPlaceholder: "例如：重点关注版本发布、线上故障和回归结论；先给我简要结论。",
  groupEnabled: "接收此群消息",
  groupEnabledHelp: "控制是否接收此群的新消息，不影响其他群，也不会删除历史消息。",
  replyMode: "回复方式",
  sendMode: "发送方式",
  selfTrigger: "处理我发出的消息",
  hostAccess: "允许此群任务使用本地工作环境",
  hostAccessHelp: "允许任务访问本人可访问的本地文件、工作目录和工具，可能接触其中的凭据。仅为信任的群开启；发回群里的内容仍受共享设置约束。",
  advanced: "高级权限与特殊消息",
  advancedHelp: "本地工作环境、本人消息和共享能力；请只在理解影响后修改。",
  monitoring: "内容监测",
  monitorEnabled: "逐条监测普通消息",
  monitorAction: "命中后",
  monitorOwner: "私信我",
  monitorGroup: "回复原群",
  monitorPrompt: "由完整 Agent 决定",
  monitorInstructions: "监测说明（当前群）",
  monitorInstructionsHelp: "描述哪些消息值得处理以及命中后希望怎么做；作为当前群筛选与后续任务的补充指令，不能扩大权限。",
  leaveTitle: "放弃未保存的修改？",
  leaveStay: "继续编辑",
  leaveDiscard: "放弃修改并离开",
  agentMissing: "当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。",
  agentListFailed: "暂时无法读取 Agent 列表。请重试；当前填写内容已保留。",
  noAgents: "还没有可用的 Agent。请先去 Agent 页面创建，再回来继续；当前填写内容已保留。",
  agentRequired: "请选择执行 Agent。",
  nameRequired: "请输入分身名称。",
  additionalTooLong: "分身追加指令最多 4000 个字符，请精简后再保存。",
  monitorRequired: "启用内容监测前，请先填写监测说明。",
  saveConflict: "分身配置已被其他页面更新，未保存任何修改。请重新读取；你的草稿已保留，可核对后重新应用。",
  saveUnknown: "保存结果未确认。请重新读取当前配置后再试，避免重复提交；你的草稿已保留。",
  saveFailed: "未保存任何修改。请处理下方标出的项目后重试；你的草稿已保留。",
  refreshFailed: "修改已保存，但页面暂未重新读取成功。请刷新页面核对，不要重复提交。",
  runtimeRefreshFailed: "配置已保存，但运行状态尚未刷新。请刷新运行状态；不要重复提交相同修改。",
  archived: "此分身已归档，配置只读。历史任务和诊断仍可查看。",
  shareScope: "共享能力不会随“保存全部修改”一起变更；需要单独预览并确认。",
  createTwin: "创建分身",
  createNote: "创建后默认关闭且没有绑定群，可继续在当前工作台添加群。",
  discardCreateTitle: "放弃新建分身？名称、Agent 选择、默认触发名和分身追加指令将丢失。",
  discardCreateStay: "继续填写",
  discardCreateConfirm: "放弃新建",
} as const;
```

Implement the draft store with concrete models and baseline comparison. This is the complete public contract used by later tasks:

```ts
import { agentEditHash } from "../../core/routes.ts";

export interface TwinConfigDraft {
  id: string;
  ownerAccountId: string;
  name: string;
  agentId: string;
  enabled: boolean;
  revision: number;
  defaultAliases: string[];
  additionalInstructions: string;
}

export interface TwinGroupDraft {
  id: string;
  name: string;
  revision: number;
  enabled: boolean;
  replyMode: "approval" | "automatic";
  hostExecutionAuthorized: boolean;
  selfTriggerEnabled: boolean;
  aliasOverride: string[] | null;
  defaultReceiver: boolean;
  instructions: string;
  monitorEnabled: boolean;
  monitorAction: "owner" | "group" | "prompt";
}

export interface TwinOpenInput {
  owner: string;
  twinId: string;
  name: string;
  agentId: string;
  additionalInstructions: string;
  groups?: TwinGroupDraft[];
}

interface TwinDraftState {
  owner: string;
  twinId: string;
  config: TwinConfigDraft;
  baselineConfig: TwinConfigDraft;
  groups: TwinGroupDraft[];
  baselineGroups: TwinGroupDraft[];
  selectedGroupId: string | null;
  activeTab: "runtime" | "telemetry" | "sharing" | "history";
  epoch: number;
}

export type TwinDirtyItem = { key: string; label: string };
export type TwinGroupEdit = Partial<Omit<TwinGroupDraft, "id" | "name" | "revision">>;

const emptyState = (input?: TwinOpenInput): TwinDraftState => {
  const config: TwinConfigDraft = {
    id: input?.twinId ?? "", ownerAccountId: input?.owner ?? "", name: input?.name ?? "",
    agentId: input?.agentId ?? "", enabled: false, revision: 1, defaultAliases: [],
    additionalInstructions: input?.additionalInstructions ?? "",
  };
  const groups = structuredClone(input?.groups ?? []);
  return { owner: input?.owner ?? "", twinId: input?.twinId ?? "", config, baselineConfig: structuredClone(config), groups, baselineGroups: structuredClone(groups), selectedGroupId: groups[0]?.id ?? null, activeTab: "runtime", epoch: 0 };
};

const groupLabels: Record<keyof Omit<TwinGroupDraft, "id" | "name" | "revision">, string> = {
  enabled: "群消息接收",
  replyMode: "回复方式",
  hostExecutionAuthorized: "本地工作环境权限",
  selfTriggerEnabled: "本人消息",
  aliasOverride: "触发名",
  defaultReceiver: "默认接收分身",
  instructions: "监测说明",
  monitorEnabled: "内容监测",
  monitorAction: "命中动作",
};

export function createTwinDraftStore() {
  let state = emptyState();
  let suspended: TwinDraftState | null = null;
  const changed = <K extends keyof TwinGroupDraft>(group: TwinGroupDraft, baseline: TwinGroupDraft | undefined, key: K): boolean => !baseline || JSON.stringify(group[key]) !== JSON.stringify(baseline[key]);
  const dirtyGroups = () => state.groups.filter(group => {
    const baseline = state.baselineGroups.find(item => item.id === group.id);
    return (Object.keys(groupLabels) as Array<keyof typeof groupLabels>).some(key => changed(group, baseline, key));
  });
  const dirtyItems = (): TwinDirtyItem[] => {
    const items: TwinDirtyItem[] = [];
    if (state.config.name !== state.baselineConfig.name || state.config.agentId !== state.baselineConfig.agentId || state.config.enabled !== state.baselineConfig.enabled || JSON.stringify(state.config.defaultAliases) !== JSON.stringify(state.baselineConfig.defaultAliases)) items.push({ key: "basic", label: "分身基本设置" });
    if (state.config.additionalInstructions !== state.baselineConfig.additionalInstructions) items.push({ key: "additional", label: "分身追加指令" });
    for (const group of dirtyGroups()) {
      const baseline = state.baselineGroups.find(item => item.id === group.id);
      for (const key of Object.keys(groupLabels) as Array<keyof typeof groupLabels>) if (changed(group, baseline, key)) items.push({ key: `${group.id}:${key}`, label: `${group.name}：${groupLabels[key]}` });
    }
    return items;
  };
  return {
    open(input: TwinOpenInput): void { state = emptyState(input); suspended = null; },
    editName(value: string): void { state.config.name = value; state.epoch++; },
    editAgent(value: string): void { state.config.agentId = value; state.epoch++; },
    editAdditionalInstructions(value: string): void { state.config.additionalInstructions = value; state.epoch++; },
    editGroup(id: string, patch: TwinGroupEdit): void {
      const index = state.groups.findIndex(group => group.id === id);
      if (index < 0) throw Error("unknown twin group");
      state.groups[index] = { ...state.groups[index]!, ...patch };
      state.epoch++;
    },
    selectGroup(id: string): void { state.selectedGroupId = id; },
    suspendForAgentNavigation(): string { suspended = structuredClone(state); return agentEditHash(state.config.agentId); },
    restoreSuspended(): void { if (suspended !== null) { state = suspended; suspended = null; } },
    clear(owner: string, twinId: string): void { if (state.owner === owner && state.twinId === twinId) state = emptyState(); },
    snapshot(): Readonly<TwinDraftState> { return structuredClone(state); },
    dirtyGroups(): TwinGroupDraft[] { return structuredClone(dirtyGroups()); },
    dirtyItems(): TwinDirtyItem[] { return dirtyItems(); },
    applyAuthoritativeSave(saved: { instance: TwinConfigDraft; groups: TwinGroupDraft[] }): void {
      state.baselineConfig = structuredClone(saved.instance);
      const savedIds = new Set(saved.groups.map(group => group.id));
      state.baselineGroups = [...state.baselineGroups.filter(group => !savedIds.has(group.id)), ...structuredClone(saved.groups)];
    },
    leaveDescription(): string {
      const labels = dirtyItems().map(item => item.label);
      const lines = labels.slice(0, 3);
      if (labels.length > 3) lines.push(`另有 ${labels.length - 3} 项`);
      return ["以下内容尚未保存，离开后将丢失：", ...lines].join("\n");
    },
  };
}
```

`applyAuthoritativeSave` changes only baselines; current values remain intact, so an edit made while the request is in flight stays dirty. `dirtyGroups()` is computed by comparison rather than a mutable dirty flag. Store owner, twinId, selected group/tab, server revisions, and epoch in memory only.

- [x] **Step 4: Run copy and store tests**

Run the Step 2 command. Expected: all tests PASS, including exact dirty labels and restored Agent selection.

- [x] **Step 5: Commit**

```bash
git add src/admin/console/client/features/personal-account/twin-copy.ts src/admin/console/client/features/personal-account/twin-draft-store.ts tests/console-client/twin-copy.test.ts tests/console-client/twin-draft-store.test.ts
git commit -m "feat(console): add twin copy deck and draft store"
```

---

### Task 5: Replace the nested Agent editor with the unified basic workbench

**Files:**
- Modify: `src/admin/console/client/features/personal-account/digital-twin.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-instances.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-instance-contract.ts`
- Create: `src/admin/console/client/features/personal-account/twin-runtime-editor.ts`
- Modify: `src/admin/console/client/styles/account.css`
- Test: `tests/console-client/digital-twin.test.ts`
- Test: `tests/console-client/twin-instances.test.ts`

- [x] **Step 1: Write failing basic-workbench and Agent-navigation tests**

Add this real `featureHarness` wrapper to `tests/console-client/digital-twin.test.ts`, then replace the old nested-editor tests. Import `ApiError` from `../../src/admin/console/client/core/errors.ts` for the two request-failure branches:

```ts
const workbenchId = "aaaaaaaa-1111-4111-8111-111111111111";
const workbenchBase = `/api/auth/v1/personal-digital-twins/${workbenchId}`;
const workbenchGroup = (id: string, name: string) => ({
  id, twinId: workbenchId, name, enabled: true, replyMode: "approval" as const,
  hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], aliasOverride: null,
  defaultReceiver: true, revision: 1, instructions: "", monitorEnabled: false, monitorAction: "prompt" as const,
  share: { skills: [], plugins: [], mcp: [] },
});

async function workbenchHarness(overrides: { boundAgentMissing?: boolean; groupCount?: number; failure?: string } = {}) {
  const groups = [workbenchGroup("g1", "研发群"), ...(overrides.groupCount === 2 ? [workbenchGroup("g2", "运营群")] : [])];
  const instance = {
    id: workbenchId, name: "工作助手", agentId: "agent", enabled: false, revision: 1,
    defaultAliases: [], archivedAt: null, bindingCount: groups.length, state: "ready",
    observer: { organizationId: "org", subjectId: "self", generation: 1 }, additionalInstructions: "",
  };
  let saved = false;
  return featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return overrides.boundAgentMissing ? [] : [{ agentId: "agent", ownerAccountId: "user_test", name: "工作助手", kind: "local" }];
    if (path === `${workbenchBase}/config`) { if (overrides.failure === "refresh-failed" && saved) throw Error("read after save failed"); return instance; }
    if (path === `${workbenchBase}/groups`) return groups;
    if (path === `${workbenchBase}/drafts`) return [];
    if (path === `${workbenchBase}/status`) return { state: "ready", reason: null, coverage: null, history: [], resourceIssues: [], transportScope: "account" };
    if (path === "/api/auth/v1/plugins") return [];
    if (path === `${workbenchBase}/configuration` && options?.method === "PUT") {
      if (overrides.failure === "conflict-twin") throw new ApiError(409, "conflict", "instance revision changed");
      if (overrides.failure === "unknown-save") throw new ApiError(0, "unavailable", "transport closed before acknowledgement");
      saved = true;
      const { groups: groupPatches, ...instancePatch } = options.body;
      return { instance: { ...instance, ...instancePatch, revision: instance.revision + 1 }, groups: groupPatches.map((patch: any) => ({ ...groups.find(group => group.id === patch.id)!, ...patch, revision: patch.expectedRevision + 1 })) };
    }
    throw Error(path);
  }, false, [workbenchId]);
}
```

Use these DOM tests:

```ts
test("basic settings edit inline and Agent navigation restores the draft", async () => {
  const h = await workbenchHarness();
  await h.page.refresh();
  expect(h.button("去 Agent 页面编辑")).toBeDefined();
  expect(h.button("保存全部修改").disabled).toBe(true);
  expect(h.page.node.textContent).not.toContain("保存分身");
  expect(h.page.node.textContent).not.toContain("保存群设置");

  h.input("twin-additional-instructions", "先给发布结论");
  expect(h.page.node.textContent).toContain("1 项未保存：分身追加指令");
  h.button("去 Agent 页面编辑").click();
  expect(h.navigations).toEqual(["#agents/agent/edit"]);

  h.dispose();
  const restored = await workbenchHarness();
  await restored.page.refresh();
  expect(restored.byId("twin-additional-instructions").value).toBe("先给发布结论");
  expect(restored.page.node.textContent).toContain("分身草稿已保留，返回后继续编辑。");
  restored.dispose();
});

test("an unavailable bound Agent keeps other drafts and offers a replacement", async () => {
  const h = await workbenchHarness({ boundAgentMissing: true });
  await h.page.refresh();
  expect(h.page.node.textContent).toContain("当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。");
  expect(h.page.node.textContent).not.toContain("无法读取此 Agent");
});
```

Add a create-form test proving `additionalInstructions` is included in the POST body and the form uses **“创建分身”**, not an ambiguous save label.

- [x] **Step 2: Run Console tests and verify old behavior fails**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
```

Expected: FAIL because the nested Agent editor and old labels remain.

- [x] **Step 3: Implement the basic workbench and Agent navigation**

Create `twin-runtime-editor.ts` with a focused API:

```ts
export interface TwinRuntimeEditorOptions {
  ctx: FeatureContext;
  draft: ReturnType<typeof createTwinDraftStore>;
  agents: ReadonlyArray<{ id: string; name: string }>;
  onSave: () => Promise<void>;
}

function instanceNameInput(draft: ReturnType<typeof createTwinDraftStore>): HTMLInputElement {
  const control = input("twin-instance-name", draft.snapshot().config.name);
  control.addEventListener("input", () => draft.editName(control.value));
  return control;
}

export function createTwinRuntimeEditor(options: TwinRuntimeEditorOptions) {
  const node = el("section", "twin-runtime-editor");
  const additional = el("textarea") as HTMLTextAreaElement;
  additional.id = "twin-additional-instructions";
  additional.maxLength = 4000;
  additional.placeholder = twinCopy.additionalPlaceholder;
  additional.value = options.draft.snapshot().config.additionalInstructions;
  additional.addEventListener("input", () => options.draft.editAdditionalInstructions(additional.value));

  const agent = select("twin-agent", [["", twinCopy.agentRequired], ...options.agents.map(item => [item.id, item.name] as const)], options.draft.snapshot().config.agentId);
  agent.addEventListener("change", () => options.draft.editAgent(agent.value));

  const editAgent = button(twinCopy.editAgent, () => {
    if (options.draft.snapshot().config.agentId) options.ctx.navigate(options.draft.suspendForAgentNavigation());
  });
  const createAgent = button(twinCopy.createAgent, () => { options.draft.suspendForAgentNavigation(); options.ctx.navigate("#agents/new"); });

  const basic = el("section", "twin-basic-settings");
  basic.append(
    el("h2", "", twinCopy.basicSettings),
    field(twinCopy.twinName, instanceNameInput(options.draft)),
    field(twinCopy.agent, agent),
    field(twinCopy.additionalInstructions, additional),
    note(twinCopy.additionalHelp),
    editAgent,
    createAgent,
  );
  node.append(basic);
  return { node, refresh: () => { additional.value = options.draft.snapshot().config.additionalInstructions; agent.value = options.draft.snapshot().config.agentId; } };
}
```

`instanceNameInput` is a local helper that updates only the name draft. `digital-twin.ts` composes this editor with existing groups, telemetry, sharing, and history; it no longer imports or calls `createTwinAgentSetup`. Keep `createTwinDwsSetup` for DWS authorization only.

Use `agentEditHash` from `core/routes.ts` for edit navigation. Preserve drafts through `createTwinDraftStore`; do not write them to `localStorage` or the server.

Update `twin-instances.ts` so new-twin form fields are name, Agent, default aliases, and additional instructions only. POST the additional instruction and navigate to the created twin. Creation remains disabled and has no group bindings.

Add CSS for `.twin-runtime-editor`, `.twin-basic-settings`, `.twin-savebar`, and a single-column narrow breakpoint. Use local styles only.

- [x] **Step 4: Run basic workbench tests and regenerate the Console bundle**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
bun run console:build
bun run console:check
```

Expected: tests PASS and generated bundle is current.

- [x] **Step 5: Commit**

```bash
git add src/admin/console/client/features/personal-account/digital-twin.ts src/admin/console/client/features/personal-account/twin-instances.ts src/admin/console/client/features/personal-account/twin-instance-contract.ts src/admin/console/client/features/personal-account/twin-runtime-editor.ts src/admin/console/client/styles/account.css src/admin/console/generated.ts tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
git commit -m "feat(console): unify basic twin editing and Agent navigation"
```

---

### Task 6: Unify group editing, sticky save, and itemized leave handling

**Files:**
- Modify: `src/admin/console/client/features/personal-account/twin-runtime-editor.ts`
- Modify: `src/admin/console/client/features/personal-account/digital-twin.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-copy.ts`
- Modify: `src/admin/console/client/styles/account.css`
- Modify: `src/admin/console/generated.ts`
- Test: `tests/console-client/digital-twin.test.ts`
- Test: `tests/console-client/twin-instances.test.ts`

- [x] **Step 1: Write failing multi-group save and itemized-leave tests**

Add this DOM scenario:

```ts
test("one click saves twin and all dirty groups and leaving names every changed item", async () => {
  const h = await workbenchHarness({ groupCount: 2 });
  await h.page.refresh();
  h.input("twin-additional-instructions", "先给结论");
  h.input("twin-monitor-instructions-g1", "关注发布事故");
  h.input("twin-reply-mode-g2", "automatic", "change");
  expect(h.page.node.textContent).toContain("3 项未保存");

  h.button("保存全部修改").click();
  await flush();
  const saves = h.calls.filter(call => call.options?.method === "PUT" && call.path.endsWith("/configuration"));
  expect(saves).toHaveLength(1);
  expect(saves[0]!.options.body).toMatchObject({ additionalInstructions: "先给结论" });
  expect(saves[0]!.options.body.groups).toHaveLength(2);
  expect(h.page.node.textContent).toContain("已保存全部修改（共 3 项）。");
  expect(h.page.node.textContent).not.toContain("保存群设置");

  h.input("twin-monitor-instructions-g1", "关注回归失败");
  await h.page.beforeLeave();
  expect(h.document.body.textContent).toContain("放弃未保存的修改？");
  expect(h.document.body.textContent).toContain("研发群：监测说明");
});
```

Add an atomic conflict test proving the UI preserves all drafts and does not issue individual `PATCH /config` or `PATCH /groups/:id` requests.

- [x] **Step 2: Run Console tests and verify missing unified save fails**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
```

Expected: FAIL because current code issues separate saves and generic leave text.

- [x] **Step 3: Implement the group editor and one save action**

Extend `twin-runtime-editor.ts` to render the selected group's common fields and collapsed advanced section. Use the approved strings from `twinCopy`:

- `groupEnabled`, `groupEnabledHelp`;
- `replyMode`, `sendMode`;
- `selfTrigger`, `hostAccess`, `hostAccessHelp`;
- `monitoring`, `monitorEnabled`, `monitorAction`, `monitorOwner`, `monitorGroup`, `monitorPrompt`, `monitorInstructions`, `monitorInstructionsHelp`;
- `advanced`, `advancedHelp`.

The save-bar submit function must be exactly one batch call:

```ts
async function saveAll(): Promise<void> {
  const draft = options.draft.snapshot();
  const dirty = options.draft.dirtyItems();
  if (dirty.length === 0) return;
  const body = {
    expectedRevision: draft.config.revision,
    name: draft.config.name,
    agentId: draft.config.agentId,
    enabled: draft.config.enabled,
    defaultAliases: draft.config.defaultAliases,
    additionalInstructions: draft.config.additionalInstructions,
    groups: options.draft.dirtyGroups().map(group => ({
      id: group.id,
      expectedRevision: group.revision,
      enabled: group.enabled,
      replyMode: group.replyMode,
      hostExecutionAuthorized: group.hostExecutionAuthorized,
      selfTriggerEnabled: group.selfTriggerEnabled,
      aliasOverride: group.aliasOverride,
      defaultReceiver: group.defaultReceiver,
      instructions: group.instructions,
      monitorEnabled: group.monitorEnabled,
      monitorAction: group.monitorAction,
    })),
  };
  const saved = await options.ctx.request(`${twinInstancesBase}/${draft.config.id}/configuration`, { method: "PUT", body });
  options.draft.applyAuthoritativeSave(saved);
}
```

`applyAuthoritativeSave` replaces server snapshots and clears only the submitted epoch's dirty markers. If the user edits during the request, keep the newer edit dirty and do not send it in a later response unless the user saves again.

Remove every per-group save button. `beforeLeave` calls `options.draft.leaveDescription()` and `twinCopy.leaveTitle` with the approved actions. A group-local discard affects only that group and uses the exact approved dialog.

Add the sticky save bar and narrow-screen CSS. The advanced `<details>` starts closed and does not clear dirty state when toggled.

- [x] **Step 4: Run multi-group and conflict tests, then rebuild**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
bun run console:build
bun run console:check
bun run typecheck:console
```

Expected: one PUT for all dirty groups, itemized leave text, no old save labels, and clean type/bundle checks.

- [x] **Step 5: Commit**

```bash
git add src/admin/console/client/features/personal-account/twin-runtime-editor.ts src/admin/console/client/features/personal-account/digital-twin.ts src/admin/console/client/features/personal-account/twin-copy.ts src/admin/console/client/styles/account.css src/admin/console/generated.ts tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts
git commit -m "feat(console): save twin and group drafts together"
```

---

### Task 7: Complete exact exception copy and end-to-end acceptance

**Files:**
- Modify: `src/admin/console/client/features/personal-account/twin-copy.ts`
- Modify: `src/admin/console/client/features/personal-account/digital-twin.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-runtime-editor.ts`
- Test: `tests/console-client/digital-twin.test.ts`
- Test: `tests/console-client/twin-instances.test.ts`
- Test: `tests/console-client/twin-copy.test.ts`

- [x] **Step 1: Add the full exception-copy matrix**

Table-drive Console tests for every condition below. Each test uses the actual UI path, not just a constant lookup:

```ts
async function runFailure(h: any, action: string): Promise<void> {
  if (action === "clear-name") h.input("twin-instance-name", "");
  if (action === "clear-agent") h.input("twin-agent", "", "change");
  if (action === "long-additional") h.input("twin-additional-instructions", "x".repeat(4001));
  if (action === "enable-monitor-without-prompt") {
    const checkbox = h.byId("twin-monitor-enabled-g1");
    checkbox.checked = true;
    checkbox.dispatch("change");
  }
  if (["conflict-twin", "unknown-save", "refresh-failed"].includes(action)) h.input("twin-additional-instructions", "先给结论");
  h.button("保存全部修改").click();
  await flush();
}

const cases = [
  { name: "name required", action: "clear-name", expected: "请输入分身名称。", dirty: true },
  { name: "Agent required", action: "clear-agent", expected: "请选择执行 Agent。", dirty: true },
  { name: "additional too long", action: "long-additional", expected: "分身追加指令最多 4000 个字符，请精简后再保存。", dirty: true },
  { name: "monitor required", action: "enable-monitor-without-prompt", expected: "启用内容监测前，请先填写监测说明。", dirty: true },
  { name: "twin conflict", action: "conflict-twin", expected: "分身配置已被其他页面更新，未保存任何修改。请重新读取；你的草稿已保留，可核对后重新应用。", dirty: true },
  { name: "unknown save", action: "unknown-save", expected: "保存结果未确认。请重新读取当前配置后再试，避免重复提交；你的草稿已保留。", dirty: true },
  { name: "saved but refresh failed", action: "refresh-failed", expected: "修改已保存，但页面暂未重新读取成功。请刷新页面核对，不要重复提交。", dirty: false },
] as const;

for (const item of cases) test(item.name, async () => {
  const h = await workbenchHarness({ failure: item.action });
  await h.page.refresh();
  await runFailure(h, item.action);
  expect(h.page.node.textContent).toContain(item.expected);
  expect(h.page.isDirty()).toBe(item.dirty);
});
```

Add separate exact assertions for alias conflict, group revision conflict, identity/resource changes, no Agents, Agent-list read failure, archived state, discard-create, and discard-one-group, using the approved specification strings verbatim.

- [x] **Step 2: Run the matrix and identify missing or generic messages**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts tests/console-client/twin-copy.test.ts
```

Expected: FAIL on any generic Agent error, missing field-level text, or lost draft. Do not weaken an assertion to match old text.

- [x] **Step 3: Implement field-level and post-commit exception presentation**

Map server failures to field-scoped messages before showing the page summary. Preserve the atomic-save meaning:

- Any pre-commit rejection displays **“未保存任何修改。请处理下方标出的项目后重试；你的草稿已保留。”** plus the exact field/conflict message.
- A committed save followed by read failure displays **“修改已保存，但页面暂未重新读取成功。请刷新页面核对，不要重复提交。”**
- A committed save followed by runtime reconfiguration failure displays **“配置已保存，但运行状态尚未刷新。请刷新运行状态；不要重复提交相同修改。”**
- Unknown transport outcomes never show a committed success message and never auto-retry.
- No error replaces the current Agent with the first list entry or clears another field/group draft.

Use `ApiError.status/code` only to select the approved message; do not expose raw credentials, base URLs, SQL, or internal stack traces.

- [x] **Step 4: Run the full task-related verification and local browser acceptance**

Run:

```bash
bun test tests/console-client/digital-twin.test.ts tests/console-client/twin-instances.test.ts tests/console-client/twin-copy.test.ts tests/console-client/twin-draft-store.test.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-monitor-integration.test.ts tests/personal-agent-run.test.ts tests/personal-runtime-quarantine-producer.test.ts tests/personal-runtime-quarantine-validation.test.ts
bun run console:check
bun run typecheck
```

Expected: all task-related tests and checks PASS.

Using the existing local test account and mock APIs, verify in a real browser at desktop and narrow widths:

1. Create a twin with additional instructions and no Agent base editor embedded.
2. Edit a twin and two groups, then save once.
3. Recover from a missing Agent without losing drafts.
4. Navigate to Agent edit/create and back with the same draft.
5. Leave with itemized dirty content.
6. Confirm advanced controls start collapsed and the sticky save bar does not overflow.
7. Verify no production group is enabled and no real message/model request occurs.

- [x] **Step 5: Run independent review, compile smoke, and commit final fixes**

Perform two read-only reviews of the actual diff against `a6812967`: one for API/authority/atomicity/instruction composition, one for Console behavior/copy/draft lifecycle. Require reviewers to inspect real code and tests rather than trust summaries. Add a failing regression test for every confirmed finding, fix it, and rerun the affected suite.

Run the repository gates with the consistent isolated Runtime source and UTF-8 locale:

```bash
VOXLOOM_RUNTIME_SOURCE_ROOT=/Users/flymj/workspace/code-base/fly-family/flyclaw-runtime-safety-fallback LC_ALL=en_US.UTF-8 bun run typecheck
VOXLOOM_RUNTIME_SOURCE_ROOT=/Users/flymj/workspace/code-base/fly-family/flyclaw-runtime-safety-fallback LC_ALL=en_US.UTF-8 bun run compile
VOXLOOM_RUNTIME_SOURCE_ROOT=/Users/flymj/workspace/code-base/fly-family/flyclaw-runtime-safety-fallback LC_ALL=en_US.UTF-8 bun run smoke:compiled
VOXLOOM_RUNTIME_SOURCE_ROOT=/Users/flymj/workspace/code-base/fly-family/flyclaw-runtime-safety-fallback LC_ALL=en_US.UTF-8 bun run compile:all
LC_ALL=en_US.UTF-8 bun test
```

Expected: task-related tests and all compile/smoke gates PASS. If the full suite repeats the already documented account-worker `authorization denied` environment failure, reproduce it on the pre-change baseline, report it explicitly, and do not label the full suite unconditionally green.

Commit only reviewed final files:

```bash
git add src/accounts/personal-tools src/admin/console tests docs/superpowers/plans/2026-11-07-digital-twin-workbench.md
git commit -m "feat(twin): deliver unified configuration workbench"
```

Do not push, deploy, or perform live group/model acceptance.

---

## Plan self-review notes

- The approved save scope excludes Agent base configuration, DWS authorization, and independent sharing confirmation.
- The additional instruction has a dedicated schema38 table, is frozen at admission, and never enters the lightweight monitor prompt or permission policy.
- Existing `update` and `updateGroupRouting` supply revision/alias/monitor checks inside the new outer transaction; there is no parallel validation implementation.
- Every new UI path uses the centralized copy deck and the same dirty-item list for the save bar and leave guard.
- All migrations, API saves, instruction composition, and Console behaviors start with failing tests and real schema/DOM fixtures.
