# Shared Provider Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use one left-provider/right-detail workspace and one reconciliation core for Operator and personal model management, including upstream-removal previews, affected-reference replacements, stale-plan protection, and partial-outcome recovery.

**Architecture:** Turn the existing Operator panel into a shared workspace driven by narrow data/capability adapters. Extract its replacement validation into a storage-neutral backend core. Personal synchronization uses a small Runtime `preview_only` extension to obtain a side-effect-free discovery plan and Runtime sync token, then applies owned reference replacements before the locked Runtime catalog import.

**Tech Stack:** Bun, TypeScript, Zod, existing Console feature DOM, Registry transactions, Flyclaw Runtime model discovery/import RPC, Happy DOM feature tests, real SQLite/Runtime integration fixtures.

**Design reference:** `docs/superpowers/specs/2026-11-07-personal-console-dashboard-design.md`, section 3.

**Repository boundary:** Runtime changes are limited to `../flyclaw-runtime/agent-core/src/rpc-server/**` and their TypeScript tests. Do not edit Python Runtime files. Commit VoxLoom and Flyclaw Runtime separately and do not push as part of this plan.

---

## File map

- `src/admin/console/client/features/settings/provider-workspace-adapter.ts`: adapter contract and shared preview/apply DTO types.
- `src/admin/console/client/features/settings/platform-models.ts`: the single workspace plus the Operator adapter and compatibility export.
- `src/admin/console/client/features/settings/account-models.ts`: personal adapter and read-only shared-provider behavior.
- `src/admin/console/client/features/settings/index.ts`: mount the same workspace for personal settings.
- `src/admin/provider-reconciliation.ts`: storage-neutral replacement and conflict validation.
- `src/admin/platform-provider-models.ts`: call the shared core while retaining platform provisions/default/share policy.
- `src/admin/account-provider-models.ts`: personal preview/apply, snapshot reviews, and ordered Runtime import.
- `src/admin/admin-service.ts`, `src/admin/console-server.ts`: personal synchronization service and routes.
- `../flyclaw-runtime/agent-core/src/rpc-server/provider-discovery.ts`, `handlers.ts`: side-effect-free `preview_only` import plan.
- Tests: existing Operator suites, new shared account reconciliation/API suites, and Runtime `model-probe.test.ts`.

### Task 1: Convert the Operator panel into the single adapter-driven workspace

**Files:**
- Create: `src/admin/console/client/features/settings/provider-workspace-adapter.ts`
- Modify: `src/admin/console/client/features/settings/platform-models.ts`
- Test: `tests/console-client/platform-models.test.ts`

- [ ] **Step 1: Add a failing custom-adapter test**

Add this test to prove the workspace, not the Operator caller, owns the layout while data comes from an adapter:

```ts
test("the shared workspace renders the adapter's provider snapshot", async () => {
  const h = await harness();
  let loads = 0;
  const adapter: WorkspaceAdapter = {
    isCurrent: () => true,
    load: async () => { loads += 1; return {
      data: { revision: 1, providers: [{ providerId: "custom", label: "Custom", baseUrl: "https://custom.invalid", apiFormat: "openai", apiKeyConfigured: true, models: ["m"], sharedModels: [] }] },
      catalog: { "custom:m": { provider: "custom", model: "m", capabilities: ["text_generation"] } },
    }; },
    saveConnection: async () => { throw new Error("unexpected write"); },
    deleteProvider: async () => { throw new Error("unexpected write"); },
    addModel: async () => { throw new Error("unexpected write"); },
    discover: async () => { throw new Error("unexpected write"); },
    applySync: async () => { throw new Error("unexpected write"); },
    removeModel: async () => { throw new Error("unexpected write"); },
    testModel: async () => { throw new Error("unexpected write"); },
    canEdit: () => false, canSync: () => false, canDelete: () => false,
    canEditModel: () => false, canRemoveModel: () => false,
  };
  const page = createProviderModelWorkspace(h.context, adapter);
  await page.refresh();
  expect(loads).toBe(1);
  expect(page.node.querySelector(".provider-choice-copy")?.textContent).toContain("Custom");
  expect(page.node.querySelector(".provider-model-table")?.textContent).toContain("m");
  expect(h.calls).toEqual([]);
  page.dispose(); h.dispose();
});
```

Import `createProviderModelWorkspace` from the production module and `type WorkspaceAdapter` from `provider-workspace-adapter.ts`. The production `createPlatformModelsPanel` compatibility export must continue to pass all existing tests.

- [ ] **Step 2: Run the new and existing Operator tests**

Run: `bun test tests/console-client/platform-models.test.ts`
Expected: the new test FAILS because `createProviderModelWorkspace` and the adapter contract do not exist; all existing tests establish the behavior baseline.

- [ ] **Step 3: Define the adapter and move Operator I/O behind it**

Create `provider-workspace-adapter.ts` with these concrete shared types:

```ts
import type { FeatureContext } from "../types.ts";
import type { FormValues } from "../../ui/feature-form.ts";

export interface WorkspaceProvider {
  providerId: string; label: string; baseUrl: string; apiFormat: string;
  apiKeyConfigured: boolean; models: string[]; sharedModels: string[]; shared?: boolean;
}
export interface WorkspaceModel {
  provider: string; model?: string; upstream_model?: string; label?: string;
  capabilities?: string[]; capability_checks?: Record<string, string>; shared?: boolean;
}
export interface WorkspaceSnapshot {
  data: { revision: number; providers: WorkspaceProvider[]; defaultModel?: { providerId: string; model: string } | null; modelSync?: { state?: string } };
  catalog: Record<string, WorkspaceModel>;
}
export interface WorkspaceAdapter {
  isCurrent(): boolean;
  load(): Promise<WorkspaceSnapshot>;
  saveConnection(provider: WorkspaceProvider | undefined, values: FormValues): Promise<void>;
  deleteProvider(provider: WorkspaceProvider): Promise<void>;
  addModel(provider: WorkspaceProvider, values: FormValues): Promise<void>;
  discover(provider: WorkspaceProvider): Promise<Record<string, unknown>>;
  applySync(provider: WorkspaceProvider, body: Record<string, unknown>): Promise<void>;
  removeModel(provider: WorkspaceProvider, model: string): Promise<void>;
  testModel(modelId: string): Promise<Record<string, unknown>>;
  canEdit(provider: WorkspaceProvider): boolean;
  canSync(provider: WorkspaceProvider): boolean;
  canDelete(provider: WorkspaceProvider): boolean;
  canEditModel(model: WorkspaceModel): boolean;
  canRemoveModel(provider: WorkspaceProvider, model: string): boolean;
}
```

In `platform-models.ts`, rename the existing workspace implementation to `createProviderModelWorkspace(ctx, adapter)`. Replace direct `ctx.request` calls with adapter methods, and make `current()` require the same current user, `ctx.isCurrent()`, and `adapter.isCurrent()`. The platform adapter returns `ctx.session.operator === true`; the account adapter returns `ctx.session.operator !== true`, so role changes still dispose the old panel. Use `adapter.can*` at each action render and handler; shared providers are data, not a separate template.

Export the Operator compatibility wrapper:

```ts
export function createPlatformModelsPanel(ctx: FeatureContext): FeaturePage {
  return createProviderModelWorkspace(ctx, createPlatformWorkspaceAdapter(ctx));
}
```

`createPlatformWorkspaceAdapter` contains the existing `/provisions`, `/provisions/providers/:id/*`, and `/models/:id/test` calls and returns `true` for all Operator capabilities. Its `load()` returns the current `{data, catalog}` shape. Keep the workspace's existing write lock, confirmation, epoch guard, dirty-draft protection, synchronization UI, and validation around those calls; adapters supply transport/capabilities and must not bypass them. Do not create an account-specific preview.

- [ ] **Step 4: Run the full Operator feature suite**

Run: `bun test tests/console-client/platform-models.test.ts`
Expected: PASS, including left/right navigation, upstream-missing preview, independent replacements, blockers, alias conflicts, blank credentials, and save-and-leave.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/settings/provider-workspace-adapter.ts src/admin/console/client/features/settings/platform-models.ts tests/console-client/platform-models.test.ts
git commit -m "refactor(models): share the provider workspace"
```

### Task 2: Mount the same workspace in personal settings

**Files:**
- Create: `src/admin/console/client/features/settings/account-models.ts`
- Modify: `src/admin/console/client/features/settings/index.ts`
- Test: `tests/console-client/settings.test.ts`

- [ ] **Step 1: Replace legacy personal-layout expectations with failing shared-workspace tests**

Add these tests to `settings.test.ts`:

```ts
test("personal providers use the Operator workspace and shared providers stay read-only", async () => {
  const h = await harness(); await h.page.refresh();
  expect(h.page.node.querySelector(".provider-workspace")).not.toBeNull();
  expect(h.page.node.querySelector(".model-catalog")).toBeNull();
  const shared = h.page.node.querySelectorAll("[data-provider-id]").find((node: any) => node.dataset.providerId === "shared");
  shared.click(); await flush();
  const detail = h.page.node.querySelector(".provider-detail")!;
  expect(detail.textContent).toContain("平台共享");
  expect(detail.textContent).toContain("shared:m");
  expect(detail.textContent).not.toContain("编辑连接");
  expect(detail.textContent).not.toContain("同步模型");
  expect(detail.textContent).not.toContain("删除供应商");
});

test("personal model editor retains capabilities and API format", async () => {
  const h = await harness(); await h.page.refresh();
  await click(h, "编辑模型 private:m");
  expect(h.byId("model-capabilities-reasoning")).not.toBeNull();
  expect(h.byId("model-apiFormat").value).toBe("");
});
```

Migrate the old personal synchronization tests instead of deleting their coverage. Replace `refresh provider models fetches upstream and retains old entries unless explicitly removed`, `import preview reports proposed additions and missing models without authorizing synchronization`, `keeping all missing models sends an explicit empty deletion set`, and `deleting a missing subset requires impact confirmation and freezes the reviewed IDs` with personal versions of these four shared behaviors:

1. discovery previews upstream-missing models as removals and writes nothing;
2. every affected owned reference requires a surviving replacement before apply is enabled;
3. cancelling the preview performs no discover-apply write;
4. a changed second discovery or Agent revision returns `provider_sync_stale` and performs no write.

Keep the existing provider/model form, credential, capability, tab, drawer, and malformed-response tests. Update the full-width catalog test to assert the shared left/right workspace, and remove only assertions for the deleted row-level `刷新模型列表` / `导入模型` buttons after their replacement scenarios exist.

- [ ] **Step 2: Run personal settings tests and confirm the old table fails**

Run: `bun test tests/console-client/settings.test.ts -t "personal providers|personal model editor"`
Expected: FAIL because personal settings still renders `.model-catalog` and row-level provider actions.

- [ ] **Step 3: Implement the account adapter and mount it**

`account-models.ts` exports `createAccountModelsPanel(ctx)`, which calls `createProviderModelWorkspace` with an account adapter. Its `load()` performs only `GET /models` and maps the existing provider/catalog records into `WorkspaceSnapshot`:

- `models` for each provider comes from catalog entries whose `provider` matches, using `model ?? upstream_model`;
- `sharedModels` is empty in the personal projection;
- `shared` comes from the existing safe DTO;
- shared providers have empty `baseUrl`, `apiKeyConfigured: true`, and are the only providers for which all edit/sync/delete capabilities return false;
- personal provider credentials map `available` to `apiKeyConfigured: true`, other states to false;
- personal catalog entries retain capabilities, checks, labels, and optional API format.

Use existing personal endpoints for connection edit/delete, model add/edit/delete/test, and the new discover/sync routes from Tasks 5–6. Personal add/edit model uses the existing `modelForm` fields (`modelId`, `providerId`, `upstreamModel`, `label`, `capabilities`, `apiFormat`) inside the same workspace. Operator-only authorization and default-model columns are hidden by adapter capabilities, not duplicated markup.

In `settings/index.ts`, instantiate `createAccountModelsPanel` for every non-Operator model tab and mount it before the legacy content. Remove the now-unreachable personal provider table, model table, and import-preview actions from this file. Keep the legacy branch only where Operator still explicitly requires it; the managed Operator branch continues to call `createPlatformModelsPanel`.

- [ ] **Step 4: Run personal and Operator client suites**

```bash
bun test tests/console-client/settings.test.ts tests/console-client/platform-models.test.ts
```

Expected: PASS. Personal and Operator show the same workspace classes and replacement editor; personal shared providers expose only view/test actions, and personal capabilities/API-format editing still submits the original body.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/settings/account-models.ts src/admin/console/client/features/settings/index.ts tests/console-client/settings.test.ts
git commit -m "feat(models): use the shared workspace in personal settings"
```

### Task 3: Extract one backend reconciliation core

**Files:**
- Create: `src/admin/provider-reconciliation.ts`
- Modify: `src/admin/platform-provider-models.ts`
- Create: `tests/provider-reconciliation.test.ts`
- Regression: `tests/provider-model-replacements.test.ts`

- [ ] **Step 1: Write failing pure-core tests**

Create this real fixture and two tests in `tests/provider-reconciliation.test.ts`:

```ts
const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function coreFixture() {
  const root = mkdtempSync(join(tmpdir(), "provider-core-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanup.push(() => registry.close(), () => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "runtime"), { recursive: true });
  writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ catalog: {
    "p:old": { provider: "p", model: "old" }, "p:keep": { provider: "p", model: "keep" },
    "p:backup": { provider: "p", model: "backup" },
  } }));
  writeProvisionsRoot(root, withProviderProvision(emptyProvisions(), {
    providerId: "p", label: "P", baseUrl: "https://example.invalid", apiKey: "secret", apiFormat: "openai",
    models: ["old", "keep", "backup"], sharedModels: ["keep", "backup"],
  }));
  const first = registry.createAgent({ displayName: "First", modelId: "p:old", backupModelId: "p:backup" });
  const second = registry.createAgent({ displayName: "Second", modelId: "p:keep", backupModelId: "p:old" });
  return { root, registry, first, second };
}

test("the shared core requires owned replacements and detects primary-backup aliases", () => {
  const f = coreFixture(), snapshot = providerReferenceSnapshot(f.root);
  const removed = new Set(["p:old"]), usages = providerUsages(snapshot, "p").filter(usage => removed.has(usage.modelId));
  expect(validateProviderReplacements({ snapshot, removed, usages, replacements: [], isRegistered: () => true, isShared: () => true }))
    .toMatchObject({ ok: false, code: "provider_sync_replacement_required" });
  expect(validateProviderReplacements({ snapshot, removed, usages,
    replacements: [{ fromModelId: "p:old", toModelId: "p:backup" }], isRegistered: () => true, isShared: () => true,
  })).toMatchObject({ ok: false, code: "provider_sync_invalid_replacement" });
});

test("two Agents can select independent surviving replacements with checked revisions", () => {
  const f = coreFixture(), snapshot = providerReferenceSnapshot(f.root);
  const removed = new Set(["p:old"]), usages = providerUsages(snapshot, "p").filter(usage => removed.has(usage.modelId));
  const result = validateProviderReplacements({ snapshot, removed, usages, replacements: [
    { fromModelId: "p:old", toModelId: "p:keep", agentId: f.first.agentId },
    { fromModelId: "p:old", toModelId: "p:backup", agentId: f.second.agentId },
  ], isRegistered: () => true, isShared: () => true });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.scoped.get(f.first.agentId)?.get("p:old")).toBe("p:keep");
  expect(result.scoped.get(f.second.agentId)?.get("p:old")).toBe("p:backup");
  expect(result.changes).toEqual([
    { agentId: f.first.agentId, revision: 1, patch: { modelId: "p:keep" } },
    { agentId: f.second.agentId, revision: 1, patch: { backupModelId: "p:backup" } },
  ]);
});
```

Use the same Bun/fs/tmp imports as `provider-model-replacements.test.ts`, plus `emptyProvisions`, `withProviderProvision`, `writeProvisionsRoot`, and the new validator. These are real Registry and Runtime catalog shapes, not minimal mocks.

- [ ] **Step 2: Run the new core test and existing platform baseline**

Run: `bun test tests/provider-reconciliation.test.ts tests/provider-model-replacements.test.ts`
Expected: the new suite FAILS because `provider-reconciliation.ts` is absent; the platform baseline passes before extraction.

- [ ] **Step 3: Implement and consume the shared validator**

Export this contract from `provider-reconciliation.ts`:

```ts
export interface ProviderReplacementInput { fromModelId: string; toModelId: string; agentId?: string }
export interface ProviderReconcileInput {
  snapshot: ReturnType<typeof providerReferenceSnapshot>;
  removed: Set<string>;
  usages: ReturnType<typeof providerUsages>;
  replacements: ProviderReplacementInput[];
  isRegistered(model: { provider: string; model?: string; upstream_model?: string }): boolean;
  isShared(model: { provider: string; model?: string; upstream_model?: string }): boolean;
}
export type ProviderReconcileResult =
  | { ok: true; choices: Map<string, string>; scoped: Map<string, Map<string, string>>; changes: ModelPatch[]; nextDefault?: { providerId: string; model: string } }
  | { ok: false; code: "provider_sync_replacement_required" | "provider_sync_invalid_replacement" };

export function validateProviderReplacements(input: ProviderReconcileInput): ProviderReconcileResult {
  const needed = new Set(input.usages.map(usage => usage.modelId));
  const choices = new Map<string, string>();
  const scoped = new Map<string, Map<string, string>>();
  for (const choice of input.replacements) {
    const usage = input.usages.find(item => item.modelId === choice.fromModelId);
    if (!needed.has(choice.fromModelId) || (choice.agentId !== undefined && !usage?.agents.some(agent =>
      agent.agentId === choice.agentId && agent.fields.some(field => field !== "defaultModel")))) {
      return { ok: false, code: "provider_sync_invalid_replacement" };
    }
    const selections = choice.agentId === undefined ? choices : scoped.get(choice.agentId) ?? new Map<string, string>();
    if (selections.has(choice.fromModelId)) return { ok: false, code: "provider_sync_invalid_replacement" };
    const target = input.snapshot.catalog[choice.toModelId];
    if (!target || input.removed.has(choice.toModelId) || !input.isRegistered(target)) {
      return { ok: false, code: "provider_sync_invalid_replacement" };
    }
    if (choice.agentId === undefined && usage?.globalDefault && !input.isShared(target)) {
      return { ok: false, code: "provider_sync_invalid_replacement" };
    }
    selections.set(choice.fromModelId, choice.toModelId);
    if (choice.agentId !== undefined) scoped.set(choice.agentId, selections);
  }
  const missing = input.usages.some(usage =>
    (usage.needsDefaultReplacement && !choices.has(usage.modelId)) ||
    usage.agents.some(agent => agent.fields.some(field => field !== "defaultModel") &&
      !choices.has(usage.modelId) && !scoped.get(agent.agentId)?.has(usage.modelId)));
  if (missing) return { ok: false, code: "provider_sync_replacement_required" };

  const changes: ModelPatch[] = [];
  for (const agent of input.snapshot.agents) {
    const patch: ModelPatch["patch"] = {};
    for (const field of modelFields) {
      const current = agent[field];
      const selection = current ? scoped.get(agent.agentId)?.get(current) ?? choices.get(current) : undefined;
      if (selection && (field !== "modelId" || agent.kind === "local")) patch[field] = selection;
    }
    const primary = patch.modelId ?? agent.modelId;
    const backup = patch.backupModelId ?? agent.backupModelId;
    const resolvedPrimary = primary === "platform:default" ? choices.get(input.snapshot.defaultId ?? "") ?? input.snapshot.defaultId : primary;
    const main = input.snapshot.catalog[resolvedPrimary ?? ""];
    const spare = input.snapshot.catalog[backup ?? ""];
    if (backup && (backup === resolvedPrimary || (main && spare && main.provider === spare.provider &&
      (main.model ?? main.upstream_model) === (spare.model ?? spare.upstream_model)))) {
      return { ok: false, code: "provider_sync_invalid_replacement" };
    }
    const currentPrimary = agent.modelId === "platform:default" ? input.snapshot.defaultId : agent.modelId;
    if (agent.kind === "local" && currentPrimary !== resolvedPrimary && agent.thinkingEffort !== null && agent.thinkingEffort !== "auto") {
      patch.thinkingEffort = null;
    }
    if (Object.keys(patch).length) changes.push({ agentId: agent.agentId, revision: agent.revision, patch });
  }
  const defaultChoice = input.snapshot.defaultId ? choices.get(input.snapshot.defaultId) : undefined;
  const defaultTarget = defaultChoice ? input.snapshot.catalog[defaultChoice] : undefined;
  return { ok: true, choices, scoped, changes, ...(defaultTarget ? { nextDefault: {
    providerId: defaultTarget.provider, model: defaultTarget.model ?? defaultTarget.upstream_model!,
  } } : {}) };
}
```

In `platform-provider-models.ts`, replace its inline replacement calculation with this validator. Supply `isRegistered` from provisions and `isShared` from sharedModels, preserve blockers, reference fences, session migration, provisions mutation, and `provider_sync_partial` behavior. Platform default collision validation remains platform-specific after the shared result returns `nextDefault`.

- [ ] **Step 4: Run core and full platform reconciliation tests**

```bash
bun test tests/provider-reconciliation.test.ts tests/provider-model-replacements.test.ts tests/platform-provisions-api.test.ts
```

Expected: PASS, including default followers, historical pins, idle sessions, active runs, tenant blockers, effort reset, and partial outcomes.

- [ ] **Step 5: Commit**

```bash
git add src/admin/provider-reconciliation.ts src/admin/platform-provider-models.ts tests/provider-reconciliation.test.ts
git commit -m "refactor(models): share provider replacement validation"
```

### Task 4: Make Runtime import previews always side-effect-free on request

**Files:**
- Modify: `../flyclaw-runtime/agent-core/src/rpc-server/provider-discovery.ts`
- Modify: `../flyclaw-runtime/agent-core/src/rpc-server/handlers.ts`
- Test: `../flyclaw-runtime/agent-core/src/rpc-server/model-probe.test.ts`

- [ ] **Step 1: Add the failing preview-only test**

Using the existing model-probe fixture, call `importProviderModels` with no missing upstream models and `previewOnly: true`. Assert the existing catalog file is byte-identical and the response includes a token:

```ts
const before = readFileSync(configPath, "utf8");
const preview = await importProviderModels(dataDir, "p", undefined, connection, true);
expect(preview).toMatchObject({ status: "confirmation_required", removed_model_ids: [] });
expect(preview.sync_token).toMatch(/^[a-f0-9]{64}$/u);
expect(readFileSync(configPath, "utf8")).toBe(before);
```

Also request the RPC route with `preview_only: true` and assert the same no-write behavior. Keep a control call with `preview_only: false` to prove the old immediate-add path still works when no models are missing.

- [ ] **Step 2: Run Runtime model-probe tests and confirm the unwanted write**

Run: `bun --cwd=../flyclaw-runtime/agent-core test src/rpc-server/model-probe.test.ts`
Expected: the new preview-only case returns `synced` and changes the catalog before the assertion.

- [ ] **Step 3: Add the optional flag without changing existing callers**

Append the parameter and condition in `provider-discovery.ts`:

```ts
export async function importProviderModels(
  dataDir: string,
  providerId: string,
  decision?: ProviderModelSyncDecision,
  modelProviderConnection?: ModelProviderConnection,
  previewOnly = false,
): Promise<Record<string, unknown>> {
```

Change only the preview condition:

```ts
if (decision === undefined && (previewOnly || plan.missingModels.length > 0)) {
```

In `handlers.ts`, pass `params["preview_only"] === true` as the fifth argument. Existing four-argument calls retain their behavior. A decision with a sync token always follows the locked apply path and is never treated as a preview.

- [ ] **Step 4: Run Runtime probe and type checks**

```bash
bun --cwd=../flyclaw-runtime/agent-core test src/rpc-server/model-probe.test.ts src/rpc-server/model-config-write.test.ts
bun --cwd=../flyclaw-runtime/agent-core run typecheck
```

Expected: PASS. Preview-only is read-only for additions, removals, and empty upstream lists; legacy import behavior is unchanged.

- [ ] **Step 5: Commit in Flyclaw Runtime**

```bash
git -C ../flyclaw-runtime add agent-core/src/rpc-server/provider-discovery.ts agent-core/src/rpc-server/handlers.ts agent-core/src/rpc-server/model-probe.test.ts
git -C ../flyclaw-runtime commit -m "feat(models): add side-effect-free import previews"
```

### Task 5: Personal preview binds Runtime discovery to account references

**Files:**
- Create: `src/admin/account-provider-models.ts`
- Modify: `src/admin/admin-service.ts`
- Create: `tests/account-provider-models.test.ts`

- [ ] **Step 1: Write failing personal-preview tests**

Create an account-root fixture with a private provider, old/current catalog entries, and one owned Agent. The IO double records ordering but uses the real Registry for replacements:

```ts
const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function accountFixture() {
  const root = mkdtempSync(join(tmpdir(), "account-provider-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanup.push(() => registry.close(), () => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "runtime"), { recursive: true });
  writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ catalog: {
    "private:old": { provider: "private", model: "old" },
    "private:current": { provider: "private", model: "current" },
  } }));
  writeProvisionsRoot(root, emptyProvisions());
  const agent = registry.createAgent({ displayName: "Owned Agent", modelId: "private:old" });
  const sessions = new sessionManager.SqliteCodingSessionStore(join(root, "runtime/coding"));
  const session = sessions.createSession({ owner: "host", repositoryId: "repo", approvalMode: "default", defaultModelId: "private:old" });
  sessions.database.db.query("INSERT INTO coding_runs(run_id,session_id,task_id,owner,created_at,client_request_id,payload) VALUES(?,?,?,?,?,?,?)")
    .run("run", session.session_id, "task", "host", 0, "", JSON.stringify({ run_id: "run", session_id: session.session_id, status: "waiting_user", model_id: "private:old" }));
  sessions.close();
  const firstPlan = {
    provider_id: "private", status: "confirmation_required", sync_token: "a".repeat(64),
    models: [{ model_id: "private:current", upstream_model: "current", imported: false },
      { model_id: "private:new", upstream_model: "new", imported: true }],
    missing_models: [{ model_id: "private:old", upstream_model: "old", label: "Old" }], removed_model_ids: [],
  };
  const secondPlan = { ...firstPlan, sync_token: "b".repeat(64) };
  let previews = 0;
  const io = {
    previewOnlyFlags: [] as boolean[], applies: [] as Array<{ syncToken: string; deleteModelIds: string[] }>, order: [] as string[],
    async preview(_providerId: string, previewOnly: boolean) {
      io.previewOnlyFlags.push(previewOnly); io.order.push("preview"); previews += 1;
      return previews === 1 ? firstPlan : secondPlan;
    },
    async apply(_providerId: string, syncToken: string, deleteModelIds: string[]) {
      io.applies.push({ syncToken, deleteModelIds }); io.order.push("apply");
      return { provider_id: "private", status: "synced", models: [], missing_models: [], removed_model_ids: deleteModelIds };
    },
    replaceAgents(_root: string, changes: ModelPatch[]) {
      io.order.push("replaceAgents");
      registry.atomic(() => { for (const change of changes) registry.updateAgent(change.agentId, change.revision, change.patch); });
    },
    async replaceIdleSession() { io.order.push("replaceIdleSession"); },
  };
  return { root, registry, agent, io, clearBlockers() {
    const db = new Database(join(root, "runtime", "coding", "coding.sqlite3"));
    try { db.query("DELETE FROM coding_runs").run(); } finally { db.close(); }
  } };
}

test("personal preview is read-only and returns shared usage/blocker shapes", async () => {
  const { root, io } = accountFixture();
  const result = await previewAccountProviderModels(root, "private", io);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    providerId: "private", revision: 0, models: ["current", "new"], missingModels: ["old"],
    syncToken: "a".repeat(64),
  });
  expect(result.body.usages[0].agents[0]).toMatchObject({ displayName: "Owned Agent", fields: ["modelId"] });
  expect(result.body.blockers).toContainEqual(expect.objectContaining({ kind: "queued_attempt" }));
  expect(io.applies).toEqual([]);
  expect(io.previewOnlyFlags).toEqual([true]);
});
```

Add the two boundary cases explicitly:

```ts
test("an explicitly empty upstream list is reviewable without writing", async () => {
  const { root, io } = accountFixture();
  io.preview = async () => ({ provider_id: "private", status: "confirmation_required", sync_token: "a".repeat(64),
    models: [], missing_models: [
      { model_id: "private:old", upstream_model: "old", label: "Old" },
      { model_id: "private:current", upstream_model: "current", label: "Current" },
    ], removed_model_ids: [] });
  const result = await previewAccountProviderModels(root, "private", io);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ models: [], missingModels: ["old", "current"] });
  expect(io.applies).toEqual([]);
});

test("malformed discovery stores no review and writes nothing", async () => {
  const { root, io } = accountFixture();
  io.preview = async () => ({ provider_id: "private" });
  const result = await previewAccountProviderModels(root, "private", io);
  expect(result).toMatchObject({ status: 502, body: { code: "provider_discovery_failed" } });
  expect(io.applies).toEqual([]);
});
```

- [ ] **Step 2: Run the personal preview tests**

Run: `bun test tests/account-provider-models.test.ts -t "personal preview|explicit empty|malformed"`
Expected: FAIL because the account module is absent.

- [ ] **Step 3: Implement preview with a bounded review registry**

Define `AccountProviderIo` with `preview`, `apply`, `replaceAgents`, and `replaceIdleSession` methods. `previewAccountProviderModels` uses only `io.preview(providerId, true)` and parses this strict Runtime shape:

```ts
const accountPreviewSchema = z.object({
  provider_id: z.string(), status: z.literal("confirmation_required"),
  models: z.array(z.object({ model_id: z.string(), upstream_model: z.string().min(1).max(200) }).passthrough()).max(4096),
  missing_models: z.array(z.object({ model_id: z.string(), upstream_model: z.string().min(1).max(200) }).passthrough()).max(4096),
  removed_model_ids: z.array(z.string()).length(0), sync_token: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
```

For a valid response:

1. take `providerReferenceSnapshot(root)` and `providerUsages(snapshot, providerId)`;
2. map non-agent/non-session references on this provider to blockers, exactly as the platform adapter does;
3. store `{root, providerId, digest, models, expires}` under the Runtime sync token in a bounded in-memory map with five-minute expiry and at most 32 reviews;
4. return the shared preview DTO with `revision: 0`, upstream model IDs, missing IDs, usages, blockers, and token. Do not call `io.apply` or mutate any file.

`AdminService.previewAccountProviderSynchronization` calls this module with `importProviderModels(providerId, false, undefined, true)` as the preview method. Extend `importProviderModels` with an optional fourth `previewOnly = false` argument and send `preview_only: previewOnly` in the RPC params.

- [ ] **Step 4: Run preview and Operator reconciliation suites**

```bash
bun test tests/account-provider-models.test.ts tests/provider-model-replacements.test.ts
```

Expected: PASS. Personal previews share usage/blocker shapes, and platform behavior is unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/admin/account-provider-models.ts src/admin/admin-service.ts tests/account-provider-models.test.ts
git commit -m "feat(models): preview personal provider synchronization"
```

### Task 6: Apply personal replacements before the locked Runtime import

**Files:**
- Modify: `src/admin/account-provider-models.ts`
- Modify: `src/admin/admin-service.ts`
- Test: `tests/account-provider-models.test.ts`

- [ ] **Step 1: Write failing apply-order and stale-plan tests**

Add these scenarios to the real account fixture:

```ts
test("personal apply replaces owned references before deleting old catalog entries", async () => {
  const { root, registry, agent, io, clearBlockers } = accountFixture();
  clearBlockers();
  const preview = await previewAccountProviderModels(root, "private", io), plan = preview.body as any;
  const body = { revision: 0, models: ["current", "new"], syncToken: plan.syncToken,
    replacements: [{ fromModelId: "private:old", toModelId: "private:current" }] };
  const result = await syncAccountProviderModels(root, "private", body, io);
  expect(result.status).toBe(200);
  expect(registry.getAgent(agent.agentId)).toMatchObject({ modelId: "private:current", revision: 2 });
  expect(io.applies).toEqual([{ syncToken: "b".repeat(64), deleteModelIds: ["private:old"] }]);
  expect(io.order).toEqual(["preview", "preview", "replaceAgents", "replaceIdleSession", "apply"]);
});

test("a changed Agent revision invalidates the plan before any replacement or catalog write", async () => {
  const { root, registry, agent, io } = accountFixture();
  const preview = await previewAccountProviderModels(root, "private", io), plan = preview.body as any;
  registry.updateAgent(agent.agentId, agent.revision, { displayName: "Changed" });
  const result = await syncAccountProviderModels(root, "private", {
    revision: 0, models: ["current", "new"], syncToken: plan.syncToken,
    replacements: [{ fromModelId: "private:old", toModelId: "private:current" }],
  }, io);
  expect(result.body).toMatchObject({ code: "provider_sync_stale" });
  expect(io.applies).toEqual([]);
});
```

Add the partial and blocker cases explicitly:

```ts
test("a final import failure reports partial and never replays automatically", async () => {
  const { root, registry, agent, io, clearBlockers } = accountFixture();
  clearBlockers();
  const preview = await previewAccountProviderModels(root, "private", io), plan = preview.body as any;
  io.apply = async (_providerId, syncToken, deleteModelIds) => {
    io.applies.push({ syncToken, deleteModelIds }); io.order.push("apply"); throw new Error("connection lost");
  };
  const result = await syncAccountProviderModels(root, "private", {
    revision: 0, models: ["current", "new"], syncToken: plan.syncToken,
    replacements: [{ fromModelId: "private:old", toModelId: "private:current" }],
  }, io);
  expect(result).toMatchObject({ status: 409, body: { code: "provider_sync_partial", reloadRequired: true } });
  expect(registry.getAgent(agent.agentId)).toMatchObject({ modelId: "private:current", revision: 2 });
  expect(io.applies).toHaveLength(1);
});

test("an active reference blocks before any Agent or catalog write", async () => {
  const { root, registry, agent, io } = accountFixture();
  const preview = await previewAccountProviderModels(root, "private", io), plan = preview.body as any;
  const result = await syncAccountProviderModels(root, "private", {
    revision: 0, models: ["current", "new"], syncToken: plan.syncToken,
    replacements: [{ fromModelId: "private:old", toModelId: "private:current" }],
  }, io);
  expect(result.body).toMatchObject({ code: "platform_model_in_use" });
  expect(registry.getAgent(agent.agentId)).toMatchObject({ modelId: "private:old", revision: 1 });
  expect(io.applies).toEqual([]);
  expect(io.order).not.toContain("replaceAgents");
});
```

- [ ] **Step 2: Run apply tests and confirm the missing implementation**

Run: `bun test tests/account-provider-models.test.ts -t "personal apply|changed Agent|final import|blocker"`
Expected: FAIL because `syncAccountProviderModels` is absent.

- [ ] **Step 3: Implement second discovery, shared validation, and ordered apply**

`syncAccountProviderModels` parses `{revision: 0, models, syncToken, replacements}` and follows this exact sequence:

1. Resolve and expire the review. Re-read `providerReferenceSnapshot`; a different digest returns `provider_sync_stale`.
2. Call `io.preview(providerId, true)` again. Parse with `accountPreviewSchema` and compare sorted upstream IDs to the review. A different discovery returns `provider_sync_stale` before any writes. The second response supplies the Runtime apply token.
3. Compute `removed` from current catalog entries for this provider whose upstream IDs are not selected. Run `validateProviderReplacements` with the shared core. `isRegistered` accepts current surviving personal or accessible shared catalog entries; `isShared` accepts only applied shared provisions.
4. Reject remaining non-Agent/non-session blockers with `platform_model_in_use`. Do not permit platform-default changes in the account adapter.
5. Apply `io.replaceAgents(root, result.changes)` in one Registry transaction. `AdminService` supplies its existing checked Agent update inside `#registry.atomic`, preserving revision checks, backup rules, and historical revisions. Replace only replaceable idle sessions through `replaceIdleSessionModel`.
6. Delete the review to prevent replay, then call `io.apply(providerId, secondPlan.sync_token, removedIds)`. The apply method is `importProviderModels(providerId, false, {syncToken, deleteModelIds})`.
7. If reference replacement fails before the Runtime import and no replacement has occurred, return `provider_sync_invalid_replacement` or `provider_sync_stale` without a catalog write. Once any replacement has occurred, return `provider_sync_partial`. Any final-import failure also returns `provider_sync_partial` with `reloadRequired: true`, because its outcome is uncertain. Never automatically retry.

The successful response is the actual Runtime `synced` result. A second plan with a different upstream set cannot be used to delete or replace anything.

- [ ] **Step 4: Run personal and shared backend suites**

```bash
bun test tests/account-provider-models.test.ts tests/provider-reconciliation.test.ts tests/provider-model-replacements.test.ts
```

Expected: PASS, including order, scoped replacements, stale snapshots, blockers, effort reset, explicit empty plans, and partial outcomes.

- [ ] **Step 5: Commit**

```bash
git add src/admin/account-provider-models.ts src/admin/admin-service.ts tests/account-provider-models.test.ts
git commit -m "feat(models): reconcile personal references before import"
```

### Task 7: Wire personal discover/sync routes and shared UI requests

**Files:**
- Modify: `src/admin/console-server.ts`
- Modify: `src/admin/console/client/features/settings/account-models.ts`
- Test: `tests/console-provider-sync.test.ts`
- Test: `tests/console-client/settings.test.ts`

- [ ] **Step 1: Add failing route tests**

Extend `console-provider-sync.test.ts` with an action helper and a two-preview response sequence. Before `startAdminConsole`, create the real catalog that the reference snapshot reads:

```ts
mkdirSync(join(root, "runtime"), { recursive: true });
writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({
  providers: {
    p: { base_url: "https://p.invalid/v1", api_format: "openai" },
    "shared-alias": { base_url: "http://127.0.0.1/p/shared", api_format: "openai" },
  },
  catalog: { "p:old": { provider: "p", model: "old" }, "shared:m": { provider: "shared-alias", model: "m" } },
}));
writeSharedProvisionsRoot(root, {
  schemaVersion: 1, revision: 1, channels: [], knowledge: [], defaultModel: null,
  providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["m"] }],
});
writeProvisionsStateRoot(root, {
  digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
  providers: { shared: { digest: "fixture", models: ["m"], runtimeProviderId: "shared-alias", modelIds: { m: "shared:m" } } },
});
```

Set `accountWorker: true` in this fixture's `startAdminConsole` options. Add `mkdirSync` and `writeFileSync` to its `node:fs` import, and import `writeSharedProvisionsRoot` / `writeProvisionsStateRoot` from `src/config/provisions.ts`. Inside `fixture`, count Runtime import previews and return token A first, token B second:

```ts
let previews = 0;
const sendAction = (action: string, body: unknown, providerId = "p") => fetch(`${host.origin}/api/admin/v1/models/providers/${providerId}/${action}`, {
  method: "POST", headers: { origin: host.origin, authorization: "Bearer " + host.token, "content-type": "application/json" }, body: JSON.stringify(body),
});
// runtimeConfig: when import has preview_only=true and no sync_token, increment previews
// and return {...plan, sync_token: previews === 1 ? "a".repeat(64) : "b".repeat(64)}.
return { calls, plan, send, sendAction };
```

The `runtimeConfig` implementation is the literal branch below, not an implicit default:

```ts
if (method === "runtime.config.import_provider_models" && params?.preview_only === true && params.sync_token === undefined) {
  previews += 1;
  return { ...plan, sync_token: previews === 1 ? "a".repeat(64) : "b".repeat(64) };
}
```

Add this test:

```ts
test("personal discover returns a shared preview and sync applies its reviewed plan", async () => {
  const f = await fixture();
  const discoveredResponse = await f.sendAction("discover", {});
  expect(discoveredResponse.status).toBe(200);
  const discovered = await discoveredResponse.json() as any;
  expect(discovered).toMatchObject({ providerId: "p", revision: 0, syncToken: "a".repeat(64) });
  expect(f.calls.filter(call => call.params?.preview_only === true)).toHaveLength(1);

  const appliedResponse = await f.sendAction("sync", { revision: 0, models: ["new"], syncToken: "a".repeat(64), replacements: [] });
  expect(appliedResponse.status).toBe(200);
  expect(f.calls.filter(call => call.params?.preview_only === true)).toHaveLength(2);
  expect(f.calls.at(-1)).toMatchObject({ method: "runtime.config.import_provider_models",
    params: { provider_id: "p", sync_token: "b".repeat(64), delete_model_ids: ["p:old"] } });
});
```

Add the forbidden case explicitly; existing `/import` compatibility tests must remain unchanged:

```ts
test("applied shared providers cannot use personal discover or sync", async () => {
  const f = await fixture(), before = f.calls.length;
  for (const action of ["discover", "sync"]) {
    const response = await f.sendAction(action, action === "discover" ? {} : {
      revision: 0, models: [], syncToken: "a".repeat(64), replacements: [],
    }, "shared-alias");
    expect(response.status).toBe(403);
  }
  expect(f.calls).toHaveLength(before);
});
```

- [ ] **Step 2: Run route and personal UI tests**

```bash
bun test tests/console-provider-sync.test.ts tests/console-client/settings.test.ts -t "discover|sync|shared"
```

Expected: FAIL because discover still returns the legacy raw list and sync is not routed.

- [ ] **Step 3: Add routes and use them from the account adapter**

Extend the provider action regex to `(delete|discover|import|sync)`. After the existing `sharedManaged` guard:

```ts
if (providerAction[2] === "discover") {
  z.object({}).strict().parse(await requestBody(request));
  const result = await admin.previewAccountProviderSynchronization(provisionsRoot, providerId);
  return jsonResponse(result.status, result.body);
}
if (providerAction[2] === "sync") {
  const result = await admin.applyAccountProviderSynchronization(provisionsRoot, providerId, await requestBody(request));
  return jsonResponse(result.status, result.body);
}
```

Keep `/import` unchanged for compatibility; the shared account UI uses only discover/sync. `previewAccountProviderSynchronization` and `applyAccountProviderSynchronization` require `root === this.#requirePaths().root` but deliberately allow `#accountHost`, because this is the account's own Runtime. They must not copy the Operator `platform_root_required` / `#accountHost` rejection. Account adapter `discover()` and `applySync()` call these endpoints and translate the fixed error codes through the same workspace error mapper used by Operator.

- [ ] **Step 4: Run API and both client suites**

```bash
bun test tests/console-provider-sync.test.ts tests/platform-provisions-api.test.ts tests/console-client/settings.test.ts tests/console-client/platform-models.test.ts
```

Expected: PASS. Personal and Operator previews send the same logical plan/replacements, while their storage routes and ownership remain different. Shared personal providers cannot invoke either route.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console-server.ts src/admin/console/client/features/settings/account-models.ts tests/console-provider-sync.test.ts tests/console-client/settings.test.ts
git commit -m "feat(models): connect personal provider synchronization"
```

### Task 8: Generated Console, mutation checks, full validation, and review

**Files:**
- Regenerate: `src/admin/console/generated.ts`
- Modify: `scripts/live-console-gate.ts`
- Modify temporarily for mutation checks: `src/admin/account-provider-models.ts`
- Modify for review findings only: files from Tasks 1–7

- [ ] **Step 1: Prove required-replacement and stale-plan tests are non-empty**

Use native Edit to make `validateProviderReplacements` return success when `missing` is true. Run the shared core test and one personal apply test. Expected: both FAIL. Restore the guard with Edit and rerun; expected PASS.

Use native Edit to comment out the account snapshot-digest comparison. Run the changed-Agent stale-plan test. Expected: FAIL because the plan reaches replacements. Restore the check and rerun; expected PASS. Do not commit either mutation.

- [ ] **Step 2: Prove preview-only is non-empty**

In Runtime, use native Edit to remove `previewOnly ||` from the preview condition. Run the no-missing preview-only test. Expected: FAIL with a catalog write. Restore the condition and rerun the Runtime model-probe suite. Do not commit the mutation.

- [ ] **Step 3: Regenerate and run focused checks**

```bash
bun run console:build
bun run console:check
bun test tests/console-client/platform-models.test.ts tests/console-client/settings.test.ts tests/provider-reconciliation.test.ts tests/provider-model-replacements.test.ts tests/account-provider-models.test.ts tests/console-provider-sync.test.ts
bun run typecheck:server
bun run typecheck:console
bun --cwd=../flyclaw-runtime/agent-core test src/rpc-server/model-probe.test.ts
bun --cwd=../flyclaw-runtime/agent-core run typecheck
```

Expected: all PASS and the generated Console is current.

- [ ] **Step 4: Run real-DOM workspace verification**

Run the existing Operator gate:

```bash
bun scripts/live-console-gate.ts http://127.0.0.1:47821/
```

Expected: `page errors` is empty. Add the provider workspace route to that gate and record geometry for `.provider-sidebar`, `.provider-detail`, `.provider-sync-preview`, and every enabled apply control; all enabled controls must intersect the viewport at desktop and narrow widths.

Use `chrome-live-verify` on the personal account to verify the same selectors, shared-provider read-only actions, and personal capability editor. Use a throwaway upstream fixture for discovery, never a production synchronization apply. Do not restart launchd-managed services and do not retain full-screen screenshots containing private data.

- [ ] **Step 5: Run full verification and independent review**

From VoxLoom run `bun test`, `bun run typecheck`, and `bun run verify`; all must exit 0. From Runtime run `bun --cwd=../flyclaw-runtime/agent-core test`, `bun --cwd=../flyclaw-runtime/agent-core run typecheck`, and `bun --cwd=../flyclaw-runtime/agent-core run verify:contracts`; record and disclose any unavailable sibling prerequisite rather than claiming success.

Dispatch one reviewer for shared-component duplication/access control and one for reconciliation atomicity/stale snapshots. Require actual diffs, real producer fixtures, and mutation evidence. Resolve blocking and should-fix findings before final acceptance. Finish with status checks in both repositories; do not push, cherry-pick, deploy, or restart services.

- [ ] **Step 6: Commit generated output and review fixes**

```bash
git add src/admin/console/generated.ts scripts/live-console-gate.ts tests/console-client/platform-models.test.ts tests/console-client/settings.test.ts
git commit -m "feat(models): validate the shared provider workspace"
```

If review fixes touch other task files, stage them explicitly by name in this commit or a follow-up commit; never use `git add -A` or `git add .`.

## Final acceptance evidence

- Operator and personal settings call the same workspace and the same replacement editor; there is no personal preview implementation.
- Both backends call the same replacement/conflict validator, with storage and ownership supplied by adapters.
- Personal preview is always read-only, including additions and empty upstream lists. Apply performs second discovery, validates account references, replaces owned references, then invokes the locked Runtime import.
- Existing Operator synchronization semantics remain green; personal shared providers are read-only and cannot invoke discover/sync routes.
- Stale, blocked, conflicting, and partial outcomes are covered by real Registry/Runtime fixtures and mutation checks. No production sync or billable model test is used.
