# Personal Home Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the personal home page into an account dashboard with consistent task metrics, truthful connection status, actionable failures/waiting items, and recently completed tasks before the existing composer.

**Architecture:** Add one cookie-authenticated `/api/auth/v1/home` read model. The Console composition root supplies existing task, Agent, account, and tenant-model readers; a pure aggregator reads tasks once and derives metrics and lists from that snapshot. The frontend keeps the existing composer and approval actions but renders dashboard sections from the aggregate instead of issuing independent task reads.

**Tech Stack:** Bun, TypeScript, Zod, existing PersonalHttp and Console feature DOM helpers, Happy DOM feature tests, headless Chrome for live layout verification.

**Design reference:** `docs/superpowers/specs/2026-11-07-personal-console-dashboard-design.md`, sections 4 and 6.

---

## File map

- `src/mcp/inbound/models.ts`: add a safe tenant-model status projection; no endpoint or credential values.
- `src/accounts/personal-tools/home.ts`: pure bounded home aggregation with independent section failures.
- `src/accounts/personal-tools/http-contract.ts`: home DTO types and strict output schema.
- `src/accounts/personal-tools/http.ts`: `GET /api/auth/v1/home` route and injected reader.
- `src/admin/console-server.ts`: wire existing service, Agent, account, and tenant-model readers.
- `src/admin/console/client/features/home/model.ts`: strict client parsing for the aggregate.
- `src/admin/console/client/features/home/dashboard.ts`: dashboard-only rendering.
- `src/admin/console/client/features/home/index.ts`: composer orchestration and one aggregate read.
- `src/admin/console/client/styles/tasks.css`: dense metrics, connection row, and two list columns.
- `src/admin/console/generated.ts`: regenerate with the existing console build.
- Tests: `tests/mcp-models.test.ts`, new `tests/personal-home.test.ts`, `tests/personal-http.test.ts`, `tests/console-client/participant-home.test.ts`.

### Task 1: Safe tenant-model status projection

**Files:**
- Modify: `src/mcp/inbound/models.ts`
- Test: `tests/mcp-models.test.ts`

- [ ] **Step 1: Add the failing safe-status test**

Append this test, reusing the file's existing tenant fixture:

```ts
test("home model status exposes only credential and saved probe states", () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({
    providers: {
      private: { label: "Private", base_url: "https://secret.example/v1?key=do-not-leak", credential_ref: "file:key" },
    },
    catalog: {
      "private:m": { provider: "private", model: "m", label: "Model M", capability_checks: {
        connectivity: "passed", streaming: "passed", tool_call: "passed", parallel_tools: "not_tested",
      } },
    },
  }));
  writeFileSync(join(f.tenant.root, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "do-not-leak" }));
  expect(listTenantHomeModels(f.paths, accountId)).toEqual([{
    modelId: "private:m", providerId: "private", shared: false,
    credential: "available", probe: "passed",
  }]);
  expect(JSON.stringify(listTenantHomeModels(f.paths, accountId))).not.toContain("secret.example");
  expect(JSON.stringify(listTenantHomeModels(f.paths, accountId))).not.toContain("do-not-leak");
});
```

Add the import:

```ts
import { listTenantHomeModels, listTenantModels } from "../src/mcp/inbound/models.ts";
```

- [ ] **Step 2: Run the test and confirm the missing export**

Run: `bun test tests/mcp-models.test.ts`
Expected: FAIL with `listTenantHomeModels is not a function` or a TypeScript export error.

- [ ] **Step 3: Implement the projection by reusing `listTenantModels`**

Add these exact types and function to `src/mcp/inbound/models.ts`. Reusing `listTenantModels` preserves the existing shared-model ownership checks.

```ts
export interface TenantHomeModel {
  modelId: string;
  providerId: string;
  shared: boolean;
  credential: "available" | "missing" | "not_configured" | "platform" | "unknown";
  probe: "untested" | "passed" | "failed";
}

function homeProbe(checks: unknown): TenantHomeModel["probe"] {
  if (typeof checks !== "object" || checks === null || Array.isArray(checks)) return "untested";
  const values = Object.values(checks as Record<string, unknown>);
  if (values.includes("failed")) return "failed";
  const row = checks as Record<string, unknown>;
  return ["connectivity", "streaming", "tool_call"].every(key => row[key] === "passed") ? "passed" : "untested";
}

export function listTenantHomeModels(platformPaths: VoxLoomPaths, userId: string): TenantHomeModel[] {
  const models = listTenantModels(platformPaths, userId);
  const tenant = prepareAccountTenant(platformPaths, userId).paths;
  const config = JSON.parse(readFileSync(join(tenant.root, "runtime", "runtime-models.json"), "utf8")) as {
    providers?: unknown; catalog?: unknown;
  };
  const providers = typeof config.providers === "object" && config.providers !== null && !Array.isArray(config.providers)
    ? config.providers as Record<string, unknown> : {};
  const catalog = typeof config.catalog === "object" && config.catalog !== null && !Array.isArray(config.catalog)
    ? config.catalog as Record<string, unknown> : {};
  let credentials: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(join(tenant.root, "runtime", "runtime-credentials.json"), "utf8")) as unknown;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) credentials = raw as Record<string, unknown>;
  } catch { /* A missing or unreadable secret file means missing, never available. */ }
  return models.map(model => {
    const rawProvider = providers[model.providerId];
    const providerValid = typeof rawProvider === "object" && rawProvider !== null && !Array.isArray(rawProvider);
    const provider = providerValid ? rawProvider as Record<string, unknown> : {};
    const reference = typeof provider.credential_ref === "string" ? provider.credential_ref.trim() : "";
    const credential = model.shared === true ? "platform" : !providerValid ? "unknown" : reference === "" ? "not_configured"
      : reference.startsWith("file:") && typeof credentials[reference.slice(5)] === "string" && credentials[reference.slice(5)] !== "" ? "available" : "missing";
    const rawModel = catalog[model.modelId];
    const entry = typeof rawModel === "object" && rawModel !== null && !Array.isArray(rawModel)
      ? rawModel as Record<string, unknown> : {};
    return {
      modelId: model.modelId,
      providerId: model.providerId,
      shared: model.shared === true,
      credential,
      probe: homeProbe(entry.capability_checks),
    };
  });
}
```

- [ ] **Step 4: Run model projection tests**

Run: `bun test tests/mcp-models.test.ts`
Expected: PASS, including all pre-existing shared-model and malformed-catalog tests.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/inbound/models.ts tests/mcp-models.test.ts
git commit -m "feat(home): project safe tenant model status"
```

### Task 2: Bounded aggregate with independent section failures

**Files:**
- Create: `src/accounts/personal-tools/home.ts`
- Modify: `src/accounts/personal-tools/http-contract.ts`
- Create: `tests/personal-home.test.ts`

- [ ] **Step 1: Write failing aggregation tests**

Create `tests/personal-home.test.ts` with minimal task-shaped fixtures. The two important cases are one-read consistency and partial failure:

```ts
import { expect, test } from "bun:test";
import { readPersonalHome } from "../src/accounts/personal-tools/home.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";

const owner = "11111111-1111-4111-8111-111111111111";
const now = Date.parse("2026-11-07T08:00:00.000Z");
function task(id: string, status: PersonalTaskView["status"], createdAt: number): PersonalTaskView {
  return {
    request: { requestId: id, userId: owner, createdAt },
    status, approvals: [], attention: null,
  } as PersonalTaskView;
}
const readyReads = (tasks: PersonalTaskView[]) => ({
  tasks: async () => tasks,
  agents: async () => [],
  accounts: async () => [],
  models: async () => [],
});

test("task metrics and all lists derive from one read", async () => {
  let reads = 0;
  const tasks = [
    task("aaaaaaaa-1111-4111-8111-111111111111", "running", now - 1_000),
    task("bbbbbbbb-1111-4111-8111-111111111111", "failed", now - 2_000),
    task("cccccccc-1111-4111-8111-111111111111", "completed", now - 3_000),
    task("dddddddd-1111-4111-8111-111111111111", "failed", now - 8 * 86_400_000),
  ];
  const home = await readPersonalHome(owner, {
    ...readyReads(tasks), tasks: async () => { reads += 1; return tasks; },
  }, now);
  expect(reads).toBe(1);
  expect(home.tasks.status).toBe("ready");
  if (home.tasks.status !== "ready") return;
  expect(home.tasks.value.metrics).toEqual({ running: 1, attention: 0, failed: 1, agents: 0 });
  expect(home.tasks.value.failed.map(row => row.request.requestId)).toEqual([tasks[1]!.request.requestId]);
  expect(home.tasks.value.completed.map(row => row.request.requestId)).toEqual([tasks[2]!.request.requestId]);
});

test("a failed account read does not erase ready tasks", async () => {
  const home = await readPersonalHome(owner, {
    ...readyReads([]), accounts: async () => { throw new Error("private failure"); },
  }, now);
  expect(home.tasks.status).toBe("ready");
  expect(home.accounts).toEqual({ status: "unavailable", value: null });
  expect(JSON.stringify(home)).not.toContain("private failure");
});

test("an agent read failure makes the metric unknown rather than zero", async () => {
  const home = await readPersonalHome(owner, {
    ...readyReads([]), agents: async () => { throw new Error("agent unavailable"); },
  }, now);
  expect(home.tasks.status).toBe("ready");
  if (home.tasks.status === "ready") expect(home.tasks.value.metrics.agents).toBeNull();
  expect(home.agents).toEqual({ status: "unavailable", value: null });
});

test("failure metrics are not capped by the ten-row display window", async () => {
  const failures = Array.from({ length: 11 }, (_, index) =>
    task(`${String(index).padStart(8, "0")}-2222-4111-8111-111111111111`, "failed", now - index - 1_000));
  const home = await readPersonalHome(owner, readyReads(failures), now);
  expect(home.tasks.status).toBe("ready");
  if (home.tasks.status === "ready") {
    expect(home.tasks.value.metrics.failed).toBe(11);
    expect(home.tasks.value.failed).toHaveLength(10);
  }
});
```

- [ ] **Step 2: Run the new test and confirm the module is absent**

Run: `bun test tests/personal-home.test.ts`
Expected: FAIL because `src/accounts/personal-tools/home.ts` does not exist.

- [ ] **Step 3: Add strict DTOs and the pure aggregator**

In `http-contract.ts`, use the existing `personalTaskSchema`, `personalAgentsSchema`, and `personalAccountsSchema`. Add:

```ts
export interface PersonalHomeModel {
  modelId: string; providerId: string; shared: boolean;
  credential: "available" | "missing" | "not_configured" | "platform" | "unknown";
  probe: "untested" | "passed" | "failed";
}
export const personalHomeModelSchema = z.object({
  modelId: z.string().min(1).max(128), providerId: z.string().min(1).max(128), shared: z.boolean(),
  credential: z.enum(["available", "missing", "not_configured", "platform", "unknown"]),
  probe: z.enum(["untested", "passed", "failed"]),
}).strict();

export type HomeSection<T> = { status: "ready"; value: T } | { status: "unavailable"; value: null };
export interface PersonalHomeView {
  generatedAt: number;
  tasks: HomeSection<{
    metrics: { running: number; attention: number; failed: number; agents: number | null };
    needs: PersonalTaskView[]; failed: PersonalTaskView[]; completed: PersonalTaskView[];
  }>;
  agents: HomeSection<PersonalAgentView[]>;
  accounts: HomeSection<PersonalAccountView[]>;
  models: HomeSection<PersonalHomeModel[]>;
}
```

Add the matching schema verbatim:

```ts
const homeSection = <T extends z.ZodTypeAny>(value: T) => z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), value }).strict(),
  z.object({ status: z.literal("unavailable"), value: z.null() }).strict(),
]);
export const personalHomeSchema = z.object({
  generatedAt: integer,
  tasks: homeSection(z.object({
    metrics: z.object({ running: integer, attention: integer, failed: integer, agents: integer.nullable() }).strict(),
    needs: z.array(personalTaskSchema).max(20),
    failed: z.array(personalTaskSchema).max(10),
    completed: z.array(personalTaskSchema).max(10),
  }).strict()),
  agents: homeSection(personalAgentsSchema),
  accounts: homeSection(personalAccountsSchema),
  models: homeSection(z.array(personalHomeModelSchema).max(128)),
}).strict();
```

Create `home.ts` with this public reader and derivation. `settle` must capture only a status, never error text.

```ts
import { SUMMARY_SCAN_LIMIT, taskMatchesFilter, type PersonalAccountView, type PersonalAgentView,
  type PersonalHomeModel, type PersonalHomeView, type PersonalTaskView, type HomeSection } from "./http-contract.ts";

const FAILURE_WINDOW_MS = 7 * 86_400_000;
const settle = <T>(promise: Promise<T>) => promise.then(
  value => ({ status: "ready", value } as HomeSection<T>),
  () => ({ status: "unavailable", value: null } as HomeSection<T>),
);

export interface PersonalHomeReads {
  tasks(userId: string, limit: number): Promise<PersonalTaskView[]>;
  agents(userId: string): Promise<PersonalAgentView[]>;
  accounts(userId: string): Promise<PersonalAccountView[]>;
  models(userId: string): Promise<PersonalHomeModel[]>;
}

export async function readPersonalHome(userId: string, reads: PersonalHomeReads, now = Date.now()): Promise<PersonalHomeView> {
  const [tasks, agents, accounts, models] = await Promise.all([
    settle(reads.tasks(userId, SUMMARY_SCAN_LIMIT)), settle(reads.agents(userId)),
    settle(reads.accounts(userId)), settle(reads.models(userId)),
  ]);
  const usableAgents = agents.status === "ready" ? agents.value.filter(agent => agent.kind !== "a2a") : [];
  let taskSection: PersonalHomeView["tasks"] = { status: "unavailable", value: null };
  if (tasks.status === "ready") {
    const rows = tasks.value;
    const recentFailures = rows.filter(row => row.status === "failed" && now - row.request.createdAt >= 0
      && now - row.request.createdAt < FAILURE_WINDOW_MS);
    const failed = recentFailures.slice(0, 10);
    const waiting = rows.filter(row => row.attention !== null || row.approvals.some(item => item.state === "pending"));
    const ids = new Set<string>();
    const needs = [...waiting, ...failed].filter(row => {
      if (ids.has(row.request.requestId)) return false;
      ids.add(row.request.requestId); return true;
    }).slice(0, 20);
    taskSection = { status: "ready", value: {
      metrics: {
        running: rows.filter(row => taskMatchesFilter(row.status, "running")).length,
        attention: waiting.length, failed: recentFailures.length, agents: agents.status === "ready" ? usableAgents.length : null,
      },
      needs, failed, completed: rows.filter(row => row.status === "completed").slice(0, 10),
    } };
  }
  return { generatedAt: now, tasks: taskSection,
    agents: agents.status === "ready" ? { status: "ready", value: usableAgents } : agents,
    accounts, models };
}
```

- [ ] **Step 4: Run aggregation tests**

Run: `bun test tests/personal-home.test.ts`
Expected: PASS. Before committing, add and run this boundary test as well:

```ts
test("needs are deduplicated and list bounds and agent/failure filters are explicit", async () => {
  const both = task("eeeeeeee-1111-4111-8111-111111111111", "failed", now - 1_000);
  both.approvals = [{ state: "pending" }] as never;
  const completed = Array.from({ length: 12 }, (_, index) =>
    task(`${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`, "completed", now - index - 2_000));
  const future = task("ffffffff-1111-4111-8111-111111111111", "failed", now + 1_000);
  const home = await readPersonalHome(owner, {
    ...readyReads([both, ...completed, future]),
    agents: async () => [{ kind: "a2a" }, { kind: "local" }] as never,
  }, now);
  expect(home.tasks.status).toBe("ready");
  if (home.tasks.status !== "ready") return;
  expect(home.tasks.value.needs.filter(row => row.request.requestId === both.request.requestId)).toHaveLength(1);
  expect(home.tasks.value.failed.map(row => row.request.requestId)).toEqual([both.request.requestId]);
  expect(home.tasks.value.completed).toHaveLength(10);
  expect(home.tasks.value.metrics.agents).toBe(1);
  expect(home.agents.status === "ready" && home.agents.value.map(row => row.kind)).toEqual(["local"]);
});
```

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/home.ts src/accounts/personal-tools/http-contract.ts tests/personal-home.test.ts
git commit -m "feat(home): aggregate account status in one read"
```

### Task 3: Cookie-authenticated home route and Console wiring

**Files:**
- Modify: `src/accounts/personal-tools/http.ts`
- Modify: `src/admin/console-server.ts`
- Test: `tests/personal-http.test.ts`

- [ ] **Step 1: Add failing route tests**

Add a test that constructs `PersonalHttp` with a home callback, requests `/api/auth/v1/home`, and verifies the current cookie user is passed through and output is strict:

```ts
test("home uses the cookie account and validates the aggregate", async () => {
  const f = await fixture();
  const seen: string[] = [];
  const http = new PersonalHttp({ origin, auth: f.accountHttp, service: f.service,
    home: async userId => { seen.push(userId); return homeValue(f.alice); } });
  const result = await response(http, request(f.alice, root + "home"));
  expect(result.status).toBe(200);
  expect(seen).toEqual([f.alice]);
  expect(result.body).toMatchObject({ tasks: { status: "ready" } });

  const invalid = new PersonalHttp({ origin, auth: f.accountHttp, service: f.service,
    home: async () => ({ ...homeValue(f.alice), extra: "not-allowed" }) });
  expect((await response(invalid, request(f.alice, root + "home"))).status).toBe(503);
});
```

Define the fixture next to the test instead of inferring it:

```ts
const homeValue = (_owner: string): PersonalHomeView => ({
  generatedAt: 1,
  tasks: { status: "ready", value: {
    metrics: { running: 0, attention: 0, failed: 0, agents: 0 },
    needs: [], failed: [], completed: [],
  } },
  agents: { status: "ready", value: [] },
  accounts: { status: "ready", value: [] },
  models: { status: "ready", value: [] },
});
```

- [ ] **Step 2: Run the HTTP test and confirm the unknown route**

Run: `bun test tests/personal-http.test.ts -t "home uses the cookie account"`
Expected: FAIL with a null response/404 and missing constructor option type errors.

- [ ] **Step 3: Add the injected home port and route**

In `http.ts`, add `HOME = "/api/auth/v1/home"`, a `home` optional constructor callback returning `Promise<PersonalHomeView>`, route kind `"home"`, and this switch branch:

```ts
case "home": {
  if (this.home === null) return fail("unavailable");
  return await reply(() => this.home!(userId), personalHomeSchema);
}
```

Register `if (path === HOME && method === "GET") return { kind: "home" };` before the task routes. Store the callback exactly like the existing `agents` callback.

In `console-server.ts`, import `readPersonalHome` and `listTenantHomeModels`, then pass:

```ts
home: userId => readPersonalHome(userId, {
  tasks: async limit => await personalService!.tasks(userId, limit),
  agents: async () => agentResolver!.list(userId),
  accounts: async () => await personalService!.accounts(userId),
  models: async () => listTenantHomeModels(options.paths, userId),
}),
```

Add this property beside the existing `agents` and `models` options at the root `PersonalHttp` construction. Do not mount it in the account-worker registry.

- [ ] **Step 4: Run HTTP and existing projection tests**

Run: `bun test tests/personal-http.test.ts tests/personal-console-projections.test.ts`
Expected: PASS. Unknown `/api/auth/v1/home/extra` and non-GET home requests remain unowned/404.

- [ ] **Step 5: Commit**

```bash
git add src/accounts/personal-tools/http.ts src/admin/console-server.ts tests/personal-http.test.ts tests/personal-console-projections.test.ts
git commit -m "feat(home): expose the account dashboard read model"
```

### Task 4: Strict client parsing and dashboard rendering

**Files:**
- Modify: `src/admin/console/client/features/home/model.ts`
- Create: `src/admin/console/client/features/home/dashboard.ts`
- Modify: `src/admin/console/client/features/home/index.ts`
- Test: `tests/console-client/participant-home.test.ts`

- [ ] **Step 1: Change the harness to one home read and add failing layout assertions**

Replace the independent recent/waiting/agents GET responses in the test harness with one `/api/auth/v1/home` response built from the same task fixtures. Keep POST task creation and approval endpoints unchanged. Add:

```ts
test("dashboard precedes the composer and separates failures from completed tasks", async () => {
  const { h } = await open({ tasks: [
    task(taskA, "running", { title: "正在执行" }),
    task(taskB, "failed", { title: "需要重试" }),
    task("cccccccc-2222-4333-8444-555555555555", "completed", { title: "已经完成" }),
  ] });
  const children = Array.from(h.page.node.children).map((node: any) => node.className);
  expect(children.findIndex(name => String(name).includes("vh-status"))).toBeLessThan(children.findIndex(name => String(name).includes("vh-compose")));
  expect(cls(h, "vh-metric")[0].textContent).toContain("正在运行");
  expect(cls(h, "vh-recent-list")[0].textContent).toContain("已经完成");
  expect(cls(h, "vh-recent-list")[0].textContent).not.toContain("正在执行");
  expect(cls(h, "vh-needs-list")[0].textContent).toContain("需要重试");
  expect(h.calls.filter((call: any) => call.path === "/api/auth/v1/home")).toHaveLength(1);
});
```

Add a second assertion that configured credentials are not described as live health:

```ts
expect(cls(h, "vh-connection")[0].textContent).toContain("凭据已配置");
expect(cls(h, "vh-connection")[0].textContent).not.toContain("上游正常");
```

- [ ] **Step 2: Run the feature test and confirm the old structure fails**

Run: `bun test tests/console-client/participant-home.test.ts -t "dashboard precedes"`
Expected: FAIL because there is no status section and the recent list still contains all tasks.

- [ ] **Step 3: Parse the aggregate and add the dashboard component**

In `home/model.ts`, reuse `homeAgents` and `taskList`, and add this concrete parser. `readyValue` rejects malformed sections instead of treating them as empty data:

```ts
export interface HomeDashboard {
  generatedAt: number;
  tasks: { metrics: { running: number; attention: number; failed: number; agents: number | null }; needs: TaskView[]; failed: TaskView[]; completed: TaskView[] } | null;
  agents: HomeAgent[] | null;
  accounts: Array<{ provider: string; state: string; ready: boolean }> | null;
  models: Array<{ credential: string; probe: string }> | null;
}
const readyValue = (value: unknown): unknown | null => {
  const section = record(value), status = section.status;
  if (status === "unavailable" && section.value === null) return null;
  if (status !== "ready" || section.value === null || section.value === undefined) throw new Error("Invalid home section");
  return section.value;
};
export function homeDashboard(value: unknown, owner: string): HomeDashboard {
  const root = record(value), rawTasks = readyValue(root.tasks), rawAgents = readyValue(root.agents);
  const rawAccounts = readyValue(root.accounts), rawModels = readyValue(root.models);
  const taskData = record(rawTasks), metricData = record(taskData.metrics);
  return {
    generatedAt: integer(root.generatedAt),
    tasks: rawTasks === null ? null : {
      metrics: { running: integer(metricData.running), attention: integer(metricData.attention), failed: integer(metricData.failed), agents: metricData.agents === null ? null : integer(metricData.agents) },
      needs: taskList(taskData.needs, owner), failed: taskList(taskData.failed, owner), completed: taskList(taskData.completed, owner),
    },
    agents: rawAgents === null ? null : homeAgents(rawAgents),
    accounts: rawAccounts === null ? null : (rawAccounts as unknown[]).map(item => {
      const row = record(item), capabilities = Array.isArray(row.capabilities) ? row.capabilities : [];
      return { provider: plain(row.provider, 64), state: plain(row.state, 32),
        ready: plain(row.state, 32) === "connected" && capabilities.every(capability => record(capability).ready === true) };
    }),
    models: rawModels === null ? null : (rawModels as unknown[]).map(item => {
      const row = record(item);
      return { credential: plain(row.credential, 32), probe: plain(row.probe, 32) };
    }),
  };
}
```

`taskList` already rejects duplicate IDs within each list. The DTO intentionally repeats a failed task in `needs` and `failed` for actionable rendering and metrics; the UI renders `needs` and `completed`, so it does not display that task twice.

Create `dashboard.ts` with this status renderer. Keep the existing `renderNeeds` and `renderRecent` functions in `index.ts`; feed them `needs` and `completed` rather than mixing all recent tasks:

```ts
import { el, note } from "../../ui/dom.ts";
import type { HomeDashboard } from "./model.ts";

export function renderHomeStatus(statusBox: HTMLElement, home: HomeDashboard | null): void {
  const box = el("section", "vh-status vh-dashboard"), metrics = el("div", "vh-metrics");
  const values = home?.tasks?.metrics;
  for (const [label, key, unit] of [["正在运行", "running", "个任务"], ["需要我处理", "attention", "项"], ["最近出错", "failed", "近 7 天"], ["可用助手", "agents", "个"]] as const) {
    const cell = el("div", "vh-metric"), value = values?.[key];
    cell.append(el("span", "vh-metric-label", label));
    const number = el("strong", "vh-metric-value", value === undefined || value === null ? "—" : String(value));
    cell.append(number, el("span", "vh-metric-unit", unit)); metrics.append(cell);
  }
  const health = el("div", "vh-connection vh-health-line");
  const accounts = home?.accounts;
  for (const provider of ["a1", "dws"]) {
    const account = accounts?.find(item => item.provider === provider);
    health.append(el("span", "vh-health-item", `${provider} · ${account === undefined ? "状态未知" : account.ready ? "已连接" : "未连接"}`));
  }
  const models = home?.models;
  const configured = models?.filter(item => item.credential === "available" || item.credential === "platform").length;
  const failed = models?.filter(item => item.probe === "failed").length;
  health.append(el("span", "vh-health-item", models === undefined ? "模型 · 状态未知"
    : `模型 ${models.length} 个 · ${configured} 个凭据已配置 · ${failed} 个测试失败`));
  if (home === null) box.append(note("看板暂时无法读取，请重新读取。"));
  box.append(metrics, health); statusBox.replaceChildren(box);
}
```

In `index.ts`, mount `statusBox` before `composeBox` and use one `loadHome(ticket)`:

```ts
const data = homeDashboard(await ctx.request("/api/auth/v1/home"), uuid(owner));
agents = data.agents ?? []; agentsState = data.agents === null ? "failed" : "ready";
recent = data.tasks?.completed ?? null; recentFailed = data.tasks === null;
needsFailed = data.tasks === null;
needs = data.tasks === null ? null : data.tasks.needs.map(needOf).filter((need): need is Need => need !== null);
renderHomeStatus(statusBox, data);
```

Keep `needOf`, `decide`, `submit`, idempotency, and rehearsal logic unchanged. The completed renderer uses `state === "completed"` and the actionable renderer uses the aggregated `needs`; no second recent/attention request is made.

In `index.ts`, replace `loadTasks` and `loadAgents` with one `loadHome(ticket)` request to `/api/auth/v1/home`. Keep the existing `needOf`, `decide`, submit, idempotency, and rehearsal functions. Mount `statusBox` before `composeBox`, and call the dashboard renderer after every successful refresh and approval decision.

- [ ] **Step 4: Run the complete home feature suite**

Run: `bun test tests/console-client/participant-home.test.ts`
Expected: PASS, including all existing composer, idempotency, approval, navigation, and malformed-response tests. Update expected call paths only where the old independent reads were replaced by the aggregate.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/home/model.ts src/admin/console/client/features/home/dashboard.ts src/admin/console/client/features/home/index.ts tests/console-client/participant-home.test.ts
git commit -m "feat(home): render account status before the composer"
```

### Task 5: Dense responsive styling and generated Console

**Files:**
- Modify: `src/admin/console/client/styles/tasks.css`
- Regenerate: `src/admin/console/generated.ts`
- Test: `tests/console-client/participant-home.test.ts`

- [ ] **Step 1: Add failing CSS-aware feature assertions**

Add assertions that the dashboard uses the shared V2 dense layout rather than large cards:

```ts
expect(cls(h, "vh-status")[0].className).toContain("vh-dashboard");
expect(cls(h, "vh-body")[0].className).toContain("vh-dashboard-lists");
expect(cls(h, "vh-connection")[0].className).toContain("vh-health-line");
```

Run: `bun test tests/console-client/participant-home.test.ts`
Expected: FAIL until the renderer and stylesheet class names are aligned.

- [ ] **Step 2: Add the exact layout rules**

Append to `tasks.css`:

```css
.vh-dashboard { margin-bottom: 18px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.vh-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.vh-metric { min-width: 0; padding: 12px 14px; border-right: 1px solid var(--line); }
.vh-metric:last-child { border-right: 0; }
.vh-metric-label { display: block; color: var(--muted); font-size: 10px; }
.vh-metric-value { display: inline-block; margin-top: 3px; font-size: 22px; font-weight: 600; }
.vh-metric-unit { margin-left: 5px; color: var(--muted); font-size: 10px; }
.vh-health-line { display: flex; flex-wrap: wrap; gap: 8px 18px; padding: 9px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; }
.vh-health-item { display: inline-flex; gap: 5px; align-items: center; }
.vh-health-item[data-state="failed"] { color: var(--danger); }
.vh-dashboard-lists { gap: 16px; }
@media (max-width: 960px) {
  .vh-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .vh-metric:nth-child(2) { border-right: 0; }
  .vh-metric:nth-child(-n+2) { border-bottom: 1px solid var(--line); }
}
```

Run the focused feature suite and then regenerate:

```bash
bun test tests/console-client/participant-home.test.ts
bun run console:build
bun run console:check
```

Expected: all PASS; `console:check` reports the generated bundle is current.

- [ ] **Step 3: Run all dashboard-related checks**

```bash
bun test tests/mcp-models.test.ts tests/personal-home.test.ts tests/personal-http.test.ts tests/console-client/participant-home.test.ts
bun run typecheck:server
bun run typecheck:console
```

Expected: all tests PASS and both TypeScript checks exit 0.

- [ ] **Step 4: Verify real layout in a signed-in personal browser**

Use the `chrome-live-verify` skill against the running personal Console. Check `#home` and a narrow viewport. Measure `document.querySelector('.vh-status').getBoundingClientRect()` and the composer position, then exercise one approval and one task link. Expected: status is above the composer, both lists are usable at 1280 px and 800 px, no button is clipped, no model call is triggered by refresh, and no full-screen screenshot containing private task text is retained.

Run the existing Operator gate as a regression:

```bash
bun scripts/live-console-gate.ts http://127.0.0.1:47821/
```

Expected: the JSON report has `page errors` empty and existing geometry checks remain visible. Do not restart the launchd-managed Console to perform this check.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/styles/tasks.css src/admin/console/generated.ts tests/console-client/participant-home.test.ts
git commit -m "feat(home): polish the responsive account dashboard"
```

## Final acceptance evidence

- One `GET /api/auth/v1/home` supplies a consistent task snapshot and independent section states.
- The page order is status, connection, composer, needs/failures, completed tasks.
- Configured credentials and saved probes are never described as proof of live upstream health.
- Existing task submission, idempotency, approval, and navigation tests remain green.
- The generated Console is current, server/client type checks pass, and real-DOM desktop/narrow verification shows no clipped controls.
