# Console QCA Agent Authoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an operator create and edit a `kind:"qca"` Agent from the administration console, picking both remote identifiers from dropdowns populated by the QCA platform instead of transcribing them.

**Architecture:** The console host wires one optional port into `AdminService` — a thunk returning `inspectQcaReadiness`'s report — and exposes it as `GET /api/admin/v1/qca/catalog`. The readiness report gains the environment list it already fetches and currently discards, so one call yields both dropdowns plus the four states the dialog needs in order to explain why remote authoring is unavailable. The browser bundle gains a kind selector that conditionally renders either the remote identity dropdowns or the existing local-only fields. A separate startup predicate stops remote Agents from making the local Aerie executor mandatory, which is a prerequisite: the dialog always submits the `coding` pack for a remote Agent.

**Tech Stack:** Bun 1.3.14, TypeScript 5.8.3 with `exactOptionalPropertyTypes: true`, `bun:test`, zod 3.25.76. The console UI is browser JavaScript inside a TypeScript template literal in `src/admin/console-assets.ts`, tested by source-level assertions because the repo has no DOM harness.

**Spec:** `docs/superpowers/specs/2026-09-04-console-qca-agent-authoring-design.md` at `98de32d`. Its decisions D1–D8 are settled; do not reopen them.

---

## Two traps that will cost you time if you hit them blind

**`CONSOLE_JS` is a TypeScript template literal.** Everything between the backticks in `src/admin/console-assets.ts` is browser JavaScript, but it is interpolated by TypeScript first. A `${...}` in your browser code becomes a TS interpolation and will either fail to compile or silently embed a server-side value. The existing bundle never uses template literals or `${}`; it concatenates with `+`. Do the same. Single quotes for JS strings inside the literal.

**`openForm` is not re-entrant.** Its last statement is an unconditional `dialog.showModal()`, and calling `showModal()` on an already-open `<dialog>` throws `InvalidStateError`. Task 6 adds the `if (!dialog.open)` guard that three other renderers in the same file already use. Do not write any code that re-opens the dialog before Task 6 lands.

## Verification commands used throughout

```bash
bun test ./tests/<file>.test.ts          # note the ./ prefix; bun test needs it
bun run typecheck
bun run verify                            # four gates; the last one compiles a 70 MB binary
```

`bun run verify`'s fourth gate bakes the git revision into the binary and requires **both** this tree and the sibling `../flyclaw-runtime` tree to be clean. If it fails with `compiled provenance is dirty`, that is your own uncommitted change, not a code problem — commit first, then re-run. If it fails with `installed Runtime package differs from source`, the sibling repo moved; run `bun install` and check `git status` afterwards, since `bun.lock` is tracked.

macOS: there is no `timeout` command. zsh errors on a non-matching glob. A pipe reports the pipe's exit status, so when you need a command's own status, redirect to a file and read `$?`.

## File structure

| file | responsibility after this plan |
|---|---|
| `src/qca/remote-agent.ts` | Everything an Agent `kind` may and may not do. Gains `runsCodingLocally` beside the existing `canFrontConversation` and `assertConversationFacadeAgent`. |
| `src/qca/readiness.ts` | Probes the platform and classifies the result. Its report gains `environments` in place of `environmentCount`. |
| `src/coding/local-executor.ts` | **New leaf.** Which Agents make a local coding executor necessary. Consumed by both `src/app.ts` and `src/aerie/readiness.ts`, so it cannot live in either — `app.ts` already imports readiness. |
| `src/app.ts` | Composition root. Replaces its inline `codingConfigured` scan with the leaf's predicate. |
| `src/aerie/readiness.ts` | Aerie readiness probe. Replaces two more inline scans of the same shape — `configured` and `configuredModelIds`. |
| `src/admin/admin-service.ts` | Console-facing operations. Gains the optional `qcaReadiness` port and `qcaCatalog()`. |
| `src/admin/console-server.ts` | HTTP surface. Wires the port and adds the catalog route. |
| `src/admin/console-assets.ts` | The browser bundle. Gains catalog state and loading, the kind selector, the two remote dropdowns, the local-only field group, the submit body, and the list badge. |
| `tests/qca-readiness.test.ts` | Report shape. |
| `tests/app-qca-composition.test.ts` | All three startup predicates: `runsCodingLocally`, `localCodingAgents`, `requiresLocalCodingExecutor`. |
| `tests/admin-service.test.ts` | The port and `qcaCatalog()`. |
| `tests/console-server.test.ts` | The route, its auth, what it cannot leak, and the bundle's source-level shape. |

Task order matters: Tasks 1–2 land the startup fix before any dialog work, because shipping the form without it would let every remote Agent created through the UI stop `serve` from starting.

---

### Task 1: `runsCodingLocally`

**Files:**
- Modify: `src/qca/remote-agent.ts`
- Test: `tests/app-qca-composition.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/app-qca-composition.test.ts`. Add `runsCodingLocally` to the existing import from `../src/app.ts`? No — it lives in `remote-agent.ts`. Add a new import line after the existing `../src/app.ts` import:

```ts
import type { AgentKind } from "../src/domain.ts";
import { runsCodingLocally } from "../src/qca/remote-agent.ts";
```

Then append at the end of the file:

```ts
test("runsCodingLocally refuses to guess about an unrecognised kind", () => {
  expect(runsCodingLocally({ kind: "local" })).toBe(true);
  expect(runsCodingLocally({ kind: "qca" })).toBe(false);
  // The enum is closed, so the third case needs a cast. It is the reason this
  // predicate is a switch rather than an equality: returning false for an
  // unknown kind would leave aerieRequired false, serve would start without a
  // ready executor, and the failure would surface at task time instead of at
  // startup. canFrontConversation has the opposite safe default, which is why
  // the two predicates stay separate despite identical extensions today.
  expect(() => runsCodingLocally({ kind: "hosted" as AgentKind })).toThrow(
    /unrecognized Agent kind hosted/u,
  );
});
```

- [ ] **Step 2: Run it and verify it fails**

Run: `bun test ./tests/app-qca-composition.test.ts`
Expected: FAIL. The import cannot resolve `runsCodingLocally` — Bun reports `SyntaxError: Export named 'runsCodingLocally' not found in module` or the test fails as undefined. Either is the correct RED: the function does not exist yet.

- [ ] **Step 3: Write the implementation**

In `src/qca/remote-agent.ts`, add after the existing `canFrontConversation`:

```ts
/**
 * Whether an Agent's coding work runs on this machine.
 *
 * Same extension as canFrontConversation today, and deliberately a separate
 * function: their safe defaults for an unrecognised kind are opposite. Refusing
 * to let an unknown kind front a conversation is fail-closed, because the
 * Registry rejects the binding loudly at the write. Assuming an unknown kind
 * runs its coding remotely is fail-open — aerieRequired stays false, serve
 * starts without a ready executor, and the failure moves to task time, where
 * executor-router.ts rejects an identity it cannot match. So this one refuses
 * to guess. The throw shape follows executor-router.ts's own `satisfies never`.
 */
export function runsCodingLocally(
  agent: Pick<AgentDefinition, "kind">,
): boolean {
  switch (agent.kind) {
    case "local":
      return true;
    case "qca":
      return false;
    default:
      throw new Error(
        `unrecognized Agent kind ${agent.kind satisfies never as string}`,
      );
  }
}
```

- [ ] **Step 4: Run it and verify it passes**

Run: `bun test ./tests/app-qca-composition.test.ts`
Expected: PASS, all tests in the file green.

- [ ] **Step 5: Typecheck**

Run: `bun run typecheck`
Expected: no output, exit 0. If `satisfies never` errors, the switch is missing a case — do not weaken it to a cast.

- [ ] **Step 6: Commit**

```bash
git add src/qca/remote-agent.ts tests/app-qca-composition.test.ts
git commit -m "feat: add a predicate for whether an Agent codes on this machine"
```

---

### Task 2: the local-executor rule, applied at all three sites (spec §7)

**Files:**
- Create: `src/coding/local-executor.ts`
- Modify: `src/app.ts` — the startup scan
- Modify: `src/aerie/readiness.ts` — two more scans of the same shape
- Test: `tests/app-qca-composition.test.ts`

This is the prerequisite for the dialog. Three places decide whether an Agent needs a local coding executor by scanning every enabled Agent for the `coding` pack, including remote ones whose coding runs on the QCA platform:

- `src/app.ts` — `codingConfigured`, which feeds `aerieRequired` and can make `serve` throw at startup. On 2026-09-04 that produced a 24-attempt crash loop.
- `src/aerie/readiness.ts` — `configured`, which feeds `required`. The app call site passes `requireAerie: true` unconditionally, so this probe runs regardless of what `app.ts` decides, and it would report `status: "failed"` for a remote-only installation. That is a false alarm in `doctor`.
- `src/aerie/readiness.ts` — `configuredModelIds`, which collects `agent.modelId` for every enabled `coding` Agent and then requires the Aerie model probe to recognise each one. A remote Agent contributes the `qca:remote` sentinel from Task 7, which no probe will ever return, so `modelsReady` is false. Once the operator later adds a local coding Agent, `aerieRequired` turns true and `serve` refuses to start because of the *remote* Agent's sentinel — the same outage by a second route.

The rule cannot live in `src/app.ts`: `app.ts` already imports `inspectAerieReadiness`, so `readiness.ts` importing back would be a cycle. It goes in a new leaf. `src/aerie/` already imports from `src/coding/` elsewhere (`canonical-digest`), and nothing in `src/coding/` imports `src/aerie/`, so the direction is established and acyclic.

- [ ] **Step 1: Write the failing test**

Append to `tests/app-qca-composition.test.ts`. Add the import:

```ts
import {
  localCodingAgents,
  requiresLocalCodingExecutor,
} from "../src/coding/local-executor.ts";
```

The tests need Agent-shaped values. The functions read only `enabled`, `kind`, `capabilityPacks` and `modelId`, but the parameter type is `readonly AgentDefinition[]`, so build real ones rather than casting — a cast would let the input contract drift unnoticed:

```ts
function agent(overriding: {
  enabled?: boolean;
  kind?: AgentKind;
  capabilityPacks?: AgentDefinition["capabilityPacks"];
  modelId?: string;
}): AgentDefinition {
  return {
    agentId: crypto.randomUUID(),
    displayName: "fixture",
    instructions: "fixture",
    modelId: overriding.modelId ?? "fixture:model",
    capabilityPacks: overriding.capabilityPacks ?? ["assistant"],
    codingExecutionMode: "background",
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    knowloomKbs: [],
    dreamTime: null,
    kind: overriding.kind ?? "local",
    qcaAgentId: overriding.kind === "qca" ? "agent_00o8tennlspa8gg24bn9" : "",
    qcaEnvironmentId:
      overriding.kind === "qca" ? "env_00o8t90v62cxtaibrvv3" : "",
    enabled: overriding.enabled ?? true,
    revision: 1,
  };
}

test("requiresLocalCodingExecutor ignores remote Agents", () => {
  // A remote Agent's coding runs on the QCA platform through QcaTaskExecutor,
  // selected by the router on the task's own executorKind. It never touches a
  // local executor, so it must not make one mandatory at startup.
  expect(requiresLocalCodingExecutor([])).toBe(false);
  expect(requiresLocalCodingExecutor([agent({ kind: "qca", capabilityPacks: ["coding"] })])).toBe(false);
  expect(requiresLocalCodingExecutor([agent({ capabilityPacks: ["assistant"] })])).toBe(false);
  expect(requiresLocalCodingExecutor([agent({ enabled: false, capabilityPacks: ["coding"] })])).toBe(false);
  expect(requiresLocalCodingExecutor([agent({ capabilityPacks: ["assistant", "coding"] })])).toBe(true);
  expect(requiresLocalCodingExecutor([
    agent({ kind: "qca", capabilityPacks: ["coding"] }),
    agent({ capabilityPacks: ["coding"] }),
  ])).toBe(true);
});

test("localCodingAgents keeps a remote Agent's modelId out of the local set", () => {
  // The list, not just the boolean, is what src/aerie/readiness.ts maps to
  // configuredModelIds — and modelsReady requires the Aerie model probe to
  // recognise every id in it. A remote Agent carries the qca:remote sentinel,
  // which no probe returns, so leaking it here fails the Aerie readiness probe
  // and can stop serve from starting once any local Agent also codes.
  const remote = agent({ kind: "qca", capabilityPacks: ["coding"], modelId: "qca:remote" });
  const local = agent({ capabilityPacks: ["coding"], modelId: "bailian:qwen3.8-flash" });

  expect(localCodingAgents([remote])).toEqual([]);
  expect(localCodingAgents([remote, local])).toEqual([local]);
  expect(localCodingAgents([remote, local]).map((item) => item.modelId)).toEqual([
    "bailian:qwen3.8-flash",
  ]);
});
```

Extend the `../src/domain.ts` type import that Task 1 added, so the file keeps one import from that module:

```ts
import type { AgentDefinition, AgentKind } from "../src/domain.ts";
```

**And a second test, in `tests/aerie-readiness.test.ts`.** Without it, reverting either `readiness.ts` site to its inline scan survives the entire suite — the leaf-module tests never call `inspectAerieReadiness`, so nothing observes those two call sites. This one is cheap because the `codingExecutor === "runtime"` branch returns before probing anything, so no Aerie binary is needed and `status` is driven purely by `configured`.

Add the imports that file does not yet have:

```ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectAerieReadiness } from "../src/aerie/readiness.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
```

and the test:

```ts
describe("inspectAerieReadiness when only a remote Agent codes", () => {
  test("a remote-only installation does not claim the local executor is configured", async () => {
    // Reached without an Aerie binary: with codingExecutor "runtime" and no
    // requireAerie, inspectAerieReadiness returns before probing, and its
    // status is driven purely by `configured`. Before the filter, one remote
    // Agent carrying `coding` made this "ready" — a claim that this machine is
    // set up for local coding when nothing local will ever run, which is what
    // doctor would then report to an operator.
    const root = mkdtempSync(join(tmpdir(), "voxloom-local-executor-"));
    const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const registry = Registry.open(paths.registryDb);
    try {
      registry.createAgent({
        displayName: "远端编码专家",
        instructions: "在远端环境里执行编码工作。",
        modelId: "qca:remote",
        capabilityPacks: ["coding"],
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      });

      const report = await inspectAerieReadiness(paths, registry);

      expect(report.kind).toBe("runtime");
      expect(report.status).toBe("unused");
    } finally {
      registry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a local coding Agent still makes it configured", async () => {
    // The companion case: the filter must withdraw remote Agents only. Without
    // this, a mutation that makes `configured` constant false would pass the
    // test above.
    const root = mkdtempSync(join(tmpdir(), "voxloom-local-executor-"));
    const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const registry = Registry.open(paths.registryDb);
    try {
      registry.createAgent({
        displayName: "本地编码者",
        instructions: "在本机执行编码工作。",
        modelId: "bailian:qwen3.8-flash",
        capabilityPacks: ["assistant", "coding"],
      });

      const report = await inspectAerieReadiness(paths, registry);

      expect(report.status).toBe("ready");
    } finally {
      registry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
```

Note what this pair does **not** cover: the `configuredModelIds` site is only reached when `codingExecutor === "aerie"`, which requires a binary answering three probes plus an execution lease. Reverting that one site survives the suite. Task 9 records this as a known surviving mutation rather than pretending otherwise; the compensating controls are Task 2 Step 7's grep and the leaf's own modelId test.

- [ ] **Step 2: Run them and verify they fail**

Run: `bun test ./tests/app-qca-composition.test.ts`
Expected: FAIL — the module `../src/coding/local-executor.ts` does not exist, so the import cannot resolve.

Run: `bun test ./tests/aerie-readiness.test.ts`
Expected: FAIL on `a remote-only installation does not claim the local executor is configured`, with `status` received as `"ready"` and expected `"unused"`. That is the defect, observed. The companion test `a local coding Agent still makes it configured` should already PASS — it pins the behaviour that must not change, and a test that fails both before and after proves nothing.

Both together are the correct RED.

- [ ] **Step 3: Create the leaf module**

Create `src/coding/local-executor.ts`:

```ts
import type { AgentDefinition } from "../domain.ts";
import { runsCodingLocally } from "../qca/remote-agent.ts";

/**
 * The Agents whose coding work needs an executor on this machine: enabled,
 * local, and carrying the coding pack.
 *
 * A remote Agent is excluded because its coding runs on the QCA platform
 * through QcaTaskExecutor, selected by the router on the task's own
 * executorKind. Including one has two consequences, both bad: it makes the
 * local Aerie executor mandatory at startup for work that will never use it,
 * and its modelId — a sentinel, since no local model runs — lands in the Aerie
 * model requirement set, which the probe then fails on an id it cannot know.
 *
 * A leaf module because src/app.ts already imports src/aerie/readiness.ts and
 * both need this rule; putting it in either would be a cycle.
 */
export function localCodingAgents(
  agents: readonly AgentDefinition[],
): AgentDefinition[] {
  return agents.filter(
    (agent) =>
      agent.enabled &&
      runsCodingLocally(agent) &&
      agent.capabilityPacks.includes("coding"),
  );
}

export function requiresLocalCodingExecutor(
  agents: readonly AgentDefinition[],
): boolean {
  return localCodingAgents(agents).length > 0;
}
```

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/app-qca-composition.test.ts`
Expected: PASS, both new tests green.

- [ ] **Step 5: Apply it at the `src/app.ts` site**

Add the import beside the existing `./coding/` imports:

```ts
import { requiresLocalCodingExecutor } from "./coding/local-executor.ts";
```

`src/app.ts` does **not** need `AgentDefinition` or `runsCodingLocally` — the leaf owns both. Find:

```ts
      const codingConfigured = registry.listAgents().some(
        (agent) => agent.enabled && agent.capabilityPacks.includes("coding"),
      );
```

and replace it with:

```ts
      const codingConfigured = requiresLocalCodingExecutor(registry.listAgents());
```

Leave the `aerieRequired` and `shouldCreateAerie` lines that follow unchanged.

- [ ] **Step 6: Apply it at the two `src/aerie/readiness.ts` sites**

Add the import beside the existing `../` imports:

```ts
import { localCodingAgents } from "../coding/local-executor.ts";
```

In `inspectAerieReadiness`, find:

```ts
  const configured = registry.listAgents().some(
    (agent) => agent.enabled && agent.capabilityPacks.includes("coding"),
  );
```

and replace it with:

```ts
  const configured = localCodingAgents(registry.listAgents()).length > 0;
```

Then find:

```ts
  const configuredModelIds = new Set(paths.codingExecutor === "aerie"
    ? registry.listAgents()
      .filter((agent) => agent.enabled && agent.capabilityPacks.includes("coding"))
      .map((agent) => agent.modelId)
    : []);
```

and replace it with:

```ts
  const configuredModelIds = new Set(paths.codingExecutor === "aerie"
    ? localCodingAgents(registry.listAgents()).map((agent) => agent.modelId)
    : []);
```

Leave the `paths.codingExecutor === "aerie"` condition alone — under the `runtime` executor this set is empty by design, and that is unrelated to the kind filter.

Then verify the second test file went green here, not later:

Run: `bun test ./tests/aerie-readiness.test.ts`
Expected: PASS, both tests — the remote-only one now reports `unused`, and the local one still reports `ready`.

- [ ] **Step 7: Confirm no fourth site was missed**

Run: `grep -rn 'capabilityPacks.includes("coding")' src/`

Expected: the remaining hits are `src/dispatch/intake-router.ts` (the facade capability gate, which short-circuits before the model is called), `src/dispatch/dispatcher.ts` twice, `src/coding/task-service.ts` twice (admission guards on the facade), and `src/admin/console-assets.ts` twice (rendering). **None of those decide whether a local executor is needed**, so none of them take the filter. If a new hit appears that does decide it, stop and raise it rather than guessing.

- [ ] **Step 8: Full suite and typecheck**

Run: `bun test`
Expected: `0 fail`. If an Aerie-related test now fails, it was asserting the old behaviour of counting remote Agents; read it before changing it, and do not weaken it just to go green.

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 9: Commit**

```bash
git status --porcelain
git add src/coding/local-executor.ts src/app.ts src/aerie/readiness.ts tests/app-qca-composition.test.ts tests/aerie-readiness.test.ts
git commit -m "fix: stop a remote Agent requiring a local coding executor"
```

Add exactly the files you changed — never `git add -A`, because other sessions work on this branch. If Task 1 was not committed separately, `src/qca/remote-agent.ts` belongs in this commit too.

---

### Task 3: `QcaReadinessReport` carries the environment list (spec §3)

**Files:**
- Modify: `src/qca/readiness.ts`
- Test: `tests/qca-readiness.test.ts`

- [ ] **Step 1: Update the four existing assertions and add the new one**

In `tests/qca-readiness.test.ts` there are exactly four `environmentCount` assertions, at lines 69, 114, 151 and 192. Replace each.

Line 69, inside `an absent endpoint is unused rather than failed`:

```ts
    expect(report.environments).toEqual([]);
```

Line 114, inside `a reachable endpoint is ready and reports the environments and agent versions`:

```ts
    expect(report.environments).toEqual([
      { id: ENVIRONMENT_ID, name: "Default" },
      { id: OTHER_ENVIRONMENT_ID, name: "Sandbox" },
    ]);
```

Line 151, inside `no visible environment is still ready but reports the gap`:

```ts
    expect(report.environments).toEqual([]);
```

Line 192, inside `a rejected token fails with the status and the server message`:

```ts
    expect(report.environments).toEqual([]);
```

Then add one new test at the end of the `inspectQcaReadiness when the plane answers` describe block, after `an empty plane reports both gaps and remains ready`:

```ts
  test("the environment list carries the id the console must store, not just a count", async () => {
    // A count cannot populate a dropdown, and an operator transcribing an
    // env_* id is the failure this report exists to prevent: a well-formed but
    // non-existent id passes the schema regex and then makes pinRemoteDelegate
    // return null, which degrades to the facade answering inline with no error
    // anywhere.
    const fake = listingPort({
      environments: [{ id: ENVIRONMENT_ID, name: "Default" }],
    });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.environments).toEqual([{ id: ENVIRONMENT_ID, name: "Default" }]);
  });
```

- [ ] **Step 2: Run it and verify it fails**

Run: `bun test ./tests/qca-readiness.test.ts`
Expected: FAIL. TypeScript reports `Property 'environments' does not exist on type 'QcaReadinessReport'`, and at runtime every `report.environments` is `undefined`. Both are the correct RED.

- [ ] **Step 3: Write the implementation**

In `src/qca/readiness.ts`, add the new interface above `QcaReadinessReport` and change the field:

```ts
export interface QcaReadinessEnvironment {
  id: string;
  name: string;
}

export interface QcaReadinessReport {
  kind: "qca";
  status: "ready" | "unused" | "failed";
  endpointConfigured: boolean;
  tokenConfigured: boolean;
  environments: QcaReadinessEnvironment[];
  agents: QcaReadinessAgent[];
  issues: string[];
}
```

In the `ready` branch, replace `environmentCount: environments.length,` with:

```ts
      environments: environments.map((environment) => ({
        id: environment.id,
        name: environment.name,
      })),
```

The two `issues` entries that test `environments.length === 0` and `agents.length === 0` are unchanged — they read the local `environments` array, not the report field.

In the `report()` helper's parameter type, replace `environmentCount?: number;` with `environments?: QcaReadinessEnvironment[];`, and in its return object replace `environmentCount: fields.environmentCount ?? 0,` with `environments: fields.environments ?? [],`. That default is what makes the `unused` and `failed` branches return an empty list without each of them stating one.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/qca-readiness.test.ts`
Expected: PASS, all tests in the file green.

Then the full suite — `src/doctor.ts` puts the whole report into its JSON output, so a doctor test may assert on the old key:

Run: `bun test`
Expected: `0 fail`. If a doctor test asserts `environmentCount`, update it to assert on `environments`; that is the intended contract change (spec D5), not a regression.

Run: `bun run typecheck`
Expected: exit 0. Any remaining `environmentCount` reference is a compile error now, which is the point of replacing rather than supplementing.

- [ ] **Step 5: Commit**

```bash
git add src/qca/readiness.ts tests/qca-readiness.test.ts
git status --porcelain
git commit -m "feat: report the QCA environment list, not just its length"
```

If `git status --porcelain` shows a doctor test you also had to change, add it to the same commit.

---

### Task 4: the `qcaReadiness` port and `AdminService.qcaCatalog()`

**Files:**
- Modify: `src/admin/admin-service.ts`
- Test: `tests/admin-service.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/admin-service.test.ts` has a `fixture()` returning `{ root, codeRoot, paths, registry, workspaces, credentials, service }`. Its `service` is built without `paths` and without the new port, so these tests construct their own `AdminService` from the same handles. That file's `afterEach` removes the temp roots and never closes the registry or workspace manager — follow that convention rather than adding `finally` blocks the rest of the file does not use.

Add the type import beside the existing ones:

```ts
import type { QcaReadinessReport } from "../src/qca/readiness.ts";
```

Then append two tests:

```ts
function catalogReport(): QcaReadinessReport {
  return {
    kind: "qca",
    status: "ready",
    endpointConfigured: true,
    tokenConfigured: true,
    environments: [{ id: "env_00o8t90v62cxtaibrvv3", name: "Default" }],
    agents: [{ id: "agent_00o8tennlspa8gg24bn9", name: "flymj", version: 1 }],
    issues: [],
  };
}

test("qcaCatalog returns the port's report unchanged and does not cache it", async () => {
  const value = fixture();
  const calls: number[] = [];
  const admin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
    paths: value.paths,
    qcaReadiness: async () => {
      calls.push(1);
      return catalogReport();
    },
  });

  expect(await admin.qcaCatalog()).toEqual(catalogReport());
  expect(await admin.qcaCatalog()).toEqual(catalogReport());
  // Two calls must reach the port twice. A cache would offer identifiers the
  // platform no longer lists, which is the silent delegation failure the spec
  // exists to prevent: pinRemoteDelegate returns null for an agent the platform
  // does not list, and the router degrades to the facade answering inline.
  expect(calls).toHaveLength(2);
});

test("qcaCatalog rejects when the host cannot reach QCA", async () => {
  const value = fixture();
  const admin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
    paths: value.paths,
  });

  // qcaCatalog is async, so the guard's throw surfaces as a rejection, not a
  // synchronous throw. Asserting expect(() => …).toThrow here would pass
  // vacuously against a function that never throws synchronously.
  await expect(admin.qcaCatalog()).rejects.toThrow(/unavailable in this host/u);
});
```

- [ ] **Step 2: Run it and verify it tests fail**

Run: `bun test ./tests/admin-service.test.ts`
Expected: FAIL — `qcaCatalog is not a function`, and TypeScript rejects the unknown `qcaReadiness` option because `AdminServiceOptions` is not a loose record.

- [ ] **Step 3: Write the implementation**

In `src/admin/admin-service.ts`, add the type import:

```ts
import type { QcaReadinessReport } from "../qca/readiness.ts";
```

Add the port to `AdminServiceOptions`, inside the block whose comment reads "Optional faces wired by hosts that can reach them":

```ts
  qcaReadiness?: () => Promise<QcaReadinessReport>;
```

Add the private field beside the other `readonly #…` declarations:

```ts
  readonly #qcaReadiness: (() => Promise<QcaReadinessReport>) | null;
```

Assign it in the constructor next to `this.#runtimeConfig = options.runtimeConfig ?? null;`:

```ts
    this.#qcaReadiness = options.qcaReadiness ?? null;
```

Add the accessor and its requirement guard beside `#requireRuntimeConfig`:

```ts
  async qcaCatalog(): Promise<QcaReadinessReport> {
    return await this.#requireQcaReadiness()();
  }

  #requireQcaReadiness(): () => Promise<QcaReadinessReport> {
    if (this.#qcaReadiness === null) {
      throw new Error("QCA platform catalog is unavailable in this host");
    }
    return this.#qcaReadiness;
  }
```

Note the deliberate absence of an unconfigured branch. `inspectQcaReadiness` called with an empty endpoint and token already returns `status: "unused"` with `endpointConfigured: false`, so synthesising a second "not configured" shape here would give the classification two owners.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/admin-service.test.ts`
Expected: PASS.

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/admin/admin-service.ts tests/admin-service.test.ts
git commit -m "feat: give the admin service a QCA catalog port"
```

---

### Task 5: wire the port and add the route (spec §5)

**Files:**
- Modify: `src/admin/console-server.ts`
- Test: `tests/console-server.test.ts`

- [ ] **Step 1: Write the failing test**

`startAdminConsole` takes `{ paths, hostname?, port?, token?, runtimeConfig?, announcementDraft? }` and opens its own registry, workspace manager and credential store from `paths` — it does not accept those as options. It returns `AdminConsoleHost`, which is `{ origin, openUrl, token, stop() }`. `tests/console-server.test.ts` has a `fixture()` returning `{ root, paths }`, a `headers(origin, token = "test-console-token")` helper that supplies authorization, origin and content-type together, and a module-level `stops` array drained by `afterEach`. Use all three exactly as the neighbouring tests do.

Add `qcaReadiness` to the options type in Step 3 before this test can compile.

```ts
test("serves the QCA catalog to an authorized caller and leaks neither credential", async () => {
  const value = fixture();
  // Built with a non-empty endpoint on purpose. A fresh temp data dir resolves
  // qcaEndpoint to "", and not.toContain("") is trivially true of any string,
  // so the leak assertion below would pass vacuously without this.
  const paths = resolvePaths(value.root, {
    VOXLOOM_QCA_ENDPOINT: "https://qca.example.internal/api/v1",
  });
  const report = {
    kind: "qca" as const,
    status: "ready" as const,
    endpointConfigured: true,
    tokenConfigured: true,
    environments: [{ id: "env_00o8t90v62cxtaibrvv3", name: "Default" }],
    agents: [{ id: "agent_00o8tennlspa8gg24bn9", name: "flymj", version: 1 }],
    issues: [],
  };
  const console = await startAdminConsole({
    paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
    qcaReadiness: async () => report,
  });
  stops.push(console.stop);

  const unauthorized = await fetch(`${console.origin}/api/admin/v1/qca/catalog`);
  expect(unauthorized.status).toBe(401);

  const response = await fetch(`${console.origin}/api/admin/v1/qca/catalog`, {
    headers: headers(console.origin),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toEqual(report);

  // QcaReadinessReport has no endpoint field and no token field, so this holds
  // by construction rather than by a filter that could be forgotten. Assert it
  // anyway: this route is where a future field would leak first.
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(paths.qcaEndpoint);
  expect(serialized).not.toContain(console.token);
});

test("the QCA catalog route reports an unwired host instead of failing silently", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  // routeRequest is called inside a try whose catch maps an unclassified Error
  // to a 400 carrying publicErrorMessage(error), so the guard's throw becomes a
  // response rather than a crash.
  const response = await fetch(`${console.origin}/api/admin/v1/qca/catalog`, {
    headers: headers(console.origin),
  });
  expect(response.status).toBe(400);
  const body = await response.json() as { message: string };
  expect(body.message).toContain("unavailable in this host");
});
```

`resolvePaths` takes `(input?, environment?)`, so passing the endpoint this way does not touch `process.env`.

- [ ] **Step 2: Run them and verify they fail**

Run: `bun test ./tests/console-server.test.ts`
Expected: FAIL — 404 from the missing route, and TypeScript rejecting `qcaReadiness` in the `startAdminConsole` options, whose type is explicit.

- [ ] **Step 3: Write the implementation**

In `src/admin/console-server.ts`, add the imports:

```ts
import { inspectQcaReadiness } from "../qca/readiness.ts";
import { readInjectedQcaPat } from "../secrets/credential-store.ts";
```

`startAdminConsole`'s options type is explicit and declares `paths: VoxLoomPaths` as required, so add the key to it directly:

```ts
  // Test seam and console wiring: the platform catalog behind the Agent
  // dialog's two remote dropdowns.
  qcaReadiness?: () => Promise<QcaReadinessReport>;
```

with the matching type import:

```ts
import type { QcaReadinessReport } from "../qca/readiness.ts";
```

Where `startAdminConsole` constructs the service (the `const admin = new AdminService({…})` block), add the port. It must be built from the same two inputs `src/app.ts` feeds `qcaDelegateProbe`, so the console and `serve` cannot disagree about which platform they are looking at:

```ts
    qcaReadiness: options.qcaReadiness ??
      (() =>
        inspectQcaReadiness({
          endpoint: options.paths.qcaEndpoint,
          token: readInjectedQcaPat() ?? "",
        })),
```

`options.qcaReadiness ??` first so a test can inject a report; the fallback is what the real console uses. No `paths === undefined` guard — `paths` is required, so that branch would be dead code.

Read the token **inside** the thunk, not when composing it, so a credential rotated after the console started is picked up on the next fetch rather than frozen at boot.

Add the route beside the other GET routes, after the `/api/admin/v1/models` block:

```ts
  if (request.method === "GET" && path === "/api/admin/v1/qca/catalog") {
    return jsonResponse(200, await admin.qcaCatalog());
  }
```

It is a GET, so the same-origin mutation guard does not apply; the bearer-token check already ran for every `/api/admin/v1` path before routing.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/console-server.test.ts`
Expected: PASS, including the previously added picker test.

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console-server.ts tests/console-server.test.ts
git commit -m "feat: serve the QCA platform catalog to the console"
```

---

### Task 6: catalog state in the bundle, and make `openForm` re-entrant

**Files:**
- Modify: `src/admin/console-assets.ts`
- Test: `tests/console-server.test.ts`

Nothing in this task is user-visible yet. It lands the plumbing the next two tasks need, and the `openForm` guard on its own — without which Task 7's kind switch would throw `InvalidStateError` the first time an operator changes the selector.

- [ ] **Step 1: Write the failing test**

Append to `tests/console-server.test.ts`:

```ts
test("the console bundle can load the QCA catalog and re-render an open dialog", () => {
  // Both are invisible to an operator but load-bearing for the dialog: the
  // loader is what makes the dropdowns reflect the platform, and the showModal
  // guard is what lets a kind change re-render the form instead of throwing
  // InvalidStateError on an already-open dialog. Three other renderers in the
  // same file already guard this way; openForm did not.
  expect(CONSOLE_JS).toContain('async function ensureQcaCatalog(force)');
  expect(CONSOLE_JS).toContain('api("/qca/catalog")');
  expect(CONSOLE_JS).toContain("qcaCatalog: null");
  expect(CONSOLE_JS).toContain("function snapshotAgentForm(form)");
  expect(CONSOLE_JS).not.toContain("formShell(kind, fields, revision); dialog.showModal();");
  expect(CONSOLE_JS).toContain("formShell(kind, fields, revision); if (!dialog.open) dialog.showModal();");
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});
```

- [ ] **Step 2: Run it and verify it fails**

Run: `bun test ./tests/console-server.test.ts -t "can load the QCA catalog"`
Expected: FAIL on the first `toContain` — none of these exist yet.

- [ ] **Step 3: Write the implementation**

In the `const state = { … }` literal, add two fields after `knowloomError: ""`:

```js
qcaCatalog: null, qcaCatalogError: ""
```

Add the loader next to `ensureModels`, following its exact shape:

```js
async function ensureQcaCatalog(force) { if (state.qcaCatalog !== null && !force) return; try { state.qcaCatalog = await api("/qca/catalog"); state.qcaCatalogError = ""; } catch (error) { if (state.qcaCatalog === null) state.qcaCatalog = null; state.qcaCatalogError = error.message || "无法读取 QCA 平台目录"; } }
```

Add the form snapshot helper next to `numberOrNull`. It exists so a kind change or a catalog refresh can re-render the dialog without discarding what the operator already typed:

```js
function snapshotAgentForm(form) {
  const values = new FormData(form);
  const limits = {};
  ["maxConcurrentTasks", "maxChildAgentsPerTask", "maxTaskRuntimeSeconds", "maxChildRuntimeSeconds", "maxToolCallsPerTask"].forEach(function(name) { limits[name] = numberOrNull(String(values.get(name) || "")); });
  // In remote mode the capability checkboxes are not rendered, so reading them
  // would yield an empty list and the switch back to local would show neither
  // checked. Carry the fixed remote value instead.
  const hasCapabilityInputs = form.querySelector('input[name="assistant"]') !== null;
  const capabilityPacks = hasCapabilityInputs
    ? [values.get("assistant") ? "assistant" : null, values.get("coding") ? "coding" : null].filter(Boolean)
    : ["coding"];
  return {
    displayName: String(values.get("displayName") || ""),
    modelId: String(values.get("modelId") || ""),
    instructions: String(values.get("instructions") || ""),
    capabilityPacks: capabilityPacks,
    codingExecutionMode: String(values.get("codingExecutionMode") || "background"),
    knowloomKbs: Array.from(form.querySelectorAll('input[name="knowloomKb"]:checked')).map(function(input) { return input.value; }),
    dreamTime: String(values.get("dreamTime") || "").trim() || null,
    limits: limits,
    kind: String(values.get("kind") || "local"),
    qcaAgentId: String(values.get("qcaAgentId") || ""),
    qcaEnvironmentId: String(values.get("qcaEnvironmentId") || ""),
    revision: Number(form.dataset.revision || 0)
  };
}
```

Make `openForm` re-entrant. Find its last line, which currently ends:

```js
dialogBody.innerHTML = formShell(kind, fields, revision); dialog.showModal(); setConnection(
```

and change only the `dialog.showModal();` call:

```js
dialogBody.innerHTML = formShell(kind, fields, revision); if (!dialog.open) dialog.showModal(); setConnection(
```

Make the two Agent dialog actions load the catalog before rendering. Find:

```js
  if (action === "agent-create") { await ensureModels(); if (state.knowloomKbs === null) await loadKnowloomKbs(); return openForm("agent", null); }
  if (action === "agent-edit") { await ensureModels(); if (state.knowloomKbs === null) await loadKnowloomKbs(); const item = state.agents.find(function(a) { return a.agentId === element.dataset.id; }); openForm("agent", item); document.querySelector("#editor-form").dataset.objectId = item.agentId; return; }
```

and add `await ensureQcaCatalog();` after `await ensureModels();` in both.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/console-server.test.ts`
Expected: PASS, including the `new Function(CONSOLE_JS)` syntax check — that is what proves the concatenation did not break the bundle.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console-assets.ts tests/console-server.test.ts
git commit -m "feat: load the QCA catalog in the console and make openForm re-entrant"
```

---

### Task 7: the Agent dialog's kind selector and remote identity fields (spec §6)

**Files:**
- Modify: `src/admin/console-assets.ts`
- Test: `tests/console-server.test.ts`

The largest task. It changes what the dialog renders and what it submits.

One row of the spec's §8 needs no new test here: switching an Agent that fronts a conversation to 远端 is rejected by the Registry, and `tests/registry.test.ts` already pins that under `refuses to convert a referenced Agent to remote until it is released`. The console's job is only to surface the resulting 400, which the existing mutation path already does. Do not write a second copy of that guard test.

- [ ] **Step 1: Write the failing test**

Append to `tests/console-server.test.ts`. The call-count assertions are what make this non-vacuous: reverting one site leaves every other assertion holding, which is the technique that caught the picker regression earlier the same day.

```ts
test("the Agent dialog offers a kind selector fed by the platform catalog", () => {
  expect(CONSOLE_JS).toContain("function agentKindField(item)");
  expect(CONSOLE_JS).toContain("function qcaIdentityFields(item)");
  expect(CONSOLE_JS).toContain("function agentLocalFields(item)");
  // Each renderer must appear exactly twice: once as its definition and once as
  // its call from openForm. Defining one and forgetting to wire it in would
  // satisfy every toContain below while the dialog stayed unchanged, which is
  // the failure a count catches and a substring cannot.
  expect(CONSOLE_JS.match(/agentKindField\(item\)/gu)?.length).toBe(2);
  expect(CONSOLE_JS.match(/qcaIdentityFields\(item\)/gu)?.length).toBe(2);
  expect(CONSOLE_JS.match(/agentLocalFields\(item\)/gu)?.length).toBe(2);
  expect(CONSOLE_JS).toContain('id="agent-kind"');
  // Both dropdowns are built from the catalog, never from a text input.
  expect(CONSOLE_JS).toContain('field("qcaAgentId", "远端 Agent"');
  expect(CONSOLE_JS).toContain('field("qcaEnvironmentId", "远端环境"');
  expect(CONSOLE_JS).toContain("state.qcaCatalog");
  // The remote option is disabled unless the catalog is ready, and the reason
  // comes from the report rather than being invented in the bundle.
  expect(CONSOLE_JS).toContain('catalog.status === "ready"');
  expect(CONSOLE_JS).toContain("catalog.issues[0]");
  // A platform agent that is already registered locally is annotated rather
  // than blocked: qca_agent_id has no uniqueness constraint or index, so a
  // second local Agent pointing at the same remote one is legal and only worth
  // making visible.
  expect(CONSOLE_JS).toContain("已注册为「");
  // Loading state, bounded by the probe's 8 second timeout.
  expect(CONSOLE_JS).toContain("正在读取 QCA 平台…");
  // Fixed values for the two inert-but-required fields (spec D7), and the
  // sentinel that is never displayed because the list card shows qcaAgentId.
  expect(CONSOLE_JS).toContain('"qca:remote"');
  // Switching back to local clears both identifiers, because the domain
  // refinement rejects a local Agent carrying either.
  expect(CONSOLE_JS).toContain('qcaAgentId: remote ? values.get("qcaAgentId") : ""');
  expect(CONSOLE_JS).toContain('qcaEnvironmentId: remote ? values.get("qcaEnvironmentId") : ""');
  // A refresh control, so a fixed environment does not require reopening.
  expect(CONSOLE_JS).toContain('data-action="qca-catalog-refresh"');
  expect(CONSOLE_JS).toContain("ensureQcaCatalog(true)");
  // The kind change re-renders through openForm rather than patching the DOM.
  expect(CONSOLE_JS).toContain('event.target.id === "agent-kind"');
  // Switching remote -> local must yield an empty modelId, not the sentinel:
  // qca:remote is not a runnable model, and pre-filling it would invite
  // submitting an Agent that cannot answer anything. Pinned at the snapshot
  // line that produces the value, since that is where a fallback to the
  // sentinel would be introduced.
  expect(CONSOLE_JS).toContain('modelId: String(values.get("modelId") || "")');
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});
```

- [ ] **Step 2: Run it and verify it fails**

Run: `bun test ./tests/console-server.test.ts -t "kind selector fed by the platform catalog"`
Expected: FAIL on the first `toContain`.

- [ ] **Step 3: Write the implementation**

Add three renderers next to `codingExecutionModeField`. Remember: no `${}` anywhere in this file.

```js
function agentKindField(item) {
  const catalog = state.qcaCatalog;
  const ready = Boolean(catalog && catalog.status === "ready");
  const reason = ready
    ? "远端 Agent 在 Qoder Cloud Agents 上执行编码任务，不能接待会话。"
    : (catalog && catalog.issues && catalog.issues.length ? catalog.issues[0] : (state.qcaCatalogError || "正在读取 QCA 平台…"));
  return '<label class="field is-wide"><span>Agent 类型</span><select name="kind" id="agent-kind">'
    + '<option value="local"' + (item.kind === "qca" ? "" : " selected") + '>本地</option>'
    + '<option value="qca"' + (item.kind === "qca" ? " selected" : "") + (ready ? "" : " disabled") + '>远端（QCA）</option>'
    + '</select><small>' + esc(reason) + '</small></label>'
    + (ready ? "" : '<div class="form-note is-wide"><button type="button" class="quiet-button small-button" data-action="qca-catalog-refresh">重新拉取</button></div>');
}
function qcaIdentityFields(item) {
  const catalog = state.qcaCatalog || { agents: [], environments: [] };
  const registered = {};
  state.agents.forEach(function(agent) { if (agent.qcaAgentId) registered[agent.qcaAgentId] = agent.displayName; });
  const agentItems = (catalog.agents || []).map(function(remote) {
    const local = registered[remote.id];
    return { value: remote.id, label: remote.name + " (" + remote.id + ")" + (local ? " — 已注册为「" + local + "」" : "") };
  });
  const environmentItems = (catalog.environments || []).map(function(environment) {
    return { value: environment.id, label: environment.name + " (" + environment.id + ")" };
  });
  return field("qcaAgentId", "远端 Agent", item.qcaAgentId || "", { type: "select", choices: choices(agentItems, item.qcaAgentId || "", "请选择远端 Agent"), hint: "版本在每次委派时按平台当时的值钉住，不保存在这条记录里。" })
    + field("qcaEnvironmentId", "远端环境", item.qcaEnvironmentId || "", { type: "select", choices: choices(environmentItems, item.qcaEnvironmentId || "", "请选择环境"), hint: "远端会话在这个环境里运行。" });
}
```

Extract the local-only fields from the existing `openForm` agent branch into `agentLocalFields(item)`, moving the existing expressions verbatim — `modelIdField`, `knowloomKbField`, the `dreamTime` field, the capability checkbox block, `codingExecutionModeField`, and the five limit fields. Do not rewrite them; cut and paste so the diff shows only the move.

Then rewrite the `kind === "agent"` branch of `openForm`. Its `fields` assignment becomes:

```js
    const remote = item.kind === "qca";
    fields = agentKindField(item)
      + field("displayName", "名称", item.displayName || "", { hint: "例如：研发小助手" })
      + (remote ? qcaIdentityFields(item) : agentLocalFields(item))
      + field("instructions", "行为说明", item.instructions || builtinAgentInstructions, { type: "textarea", wide: true, hint: remote ? "这段会被截到 240 字，作为路由模型判断是否委派时看到的远端执行者摘要。写得越具体，越容易被正确选中。" : "新 Agent 默认使用内置模板；你可以直接修改，已有 Agent 不会随模板更新而改变。" })
      + '<div class="form-note is-wide"><button type="button" class="quiet-button small-button" data-action="agent-reset-instructions">恢复内置模板</button></div>';
```

and its `const item = data || {…}` default gains the three new keys:

```js
    const item = data || { capabilityPacks: ["assistant"], limits: {}, instructions: builtinAgentInstructions, kind: "local", qcaAgentId: "", qcaEnvironmentId: "" };
```

Update `submitForm`'s `kind === "agent"` branch. Replace the capability line and the body construction:

```js
    const agentKind = values.get("kind") === "qca" ? "qca" : "local";
    const remote = agentKind === "qca";
    const capabilities = remote ? ["coding"] : [values.get("assistant") ? "assistant" : null, values.get("coding") ? "coding" : null].filter(Boolean);
    if (!capabilities.length) throw new Error("请至少选择一种能力。");
```

and in the `body = { … }` literal, change these keys:

```js
modelId: remote ? "qca:remote" : values.get("modelId"),
capabilityPacks: capabilities,
codingExecutionMode: remote ? "background" : values.get("codingExecutionMode"),
knowloomKbs: remote ? [] : (selectedKbs.length ? selectedKbs : typedKbs),
dreamTime: remote ? null : (String(values.get("dreamTime") || "").trim() || null),
limits: remote
  ? { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: null, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null }
  : { maxConcurrentTasks: numberOrNull(values.get("maxConcurrentTasks")), maxChildAgentsPerTask: numberOrNull(values.get("maxChildAgentsPerTask")), maxTaskRuntimeSeconds: numberOrNull(values.get("maxTaskRuntimeSeconds")), maxChildRuntimeSeconds: numberOrNull(values.get("maxChildRuntimeSeconds")), maxToolCallsPerTask: numberOrNull(values.get("maxToolCallsPerTask")) },
kind: agentKind,
qcaAgentId: remote ? values.get("qcaAgentId") : "",
qcaEnvironmentId: remote ? values.get("qcaEnvironmentId") : ""
```

Send explicit nulls for a remote Agent's limits rather than `{}`: `agentLimitsSchema` is `.strict()` with per-field optionality, and an explicit null set is unambiguous where an empty object depends on how zod applies the object-level default.

Add the refresh action inside the `document.addEventListener("click", …)` handler, next to the other `action ===` branches. It must capture the form's identity before re-rendering, because `openForm` replaces `dialogBody.innerHTML` and destroys the element:

```js
  if (action === "qca-catalog-refresh") { const form = element.closest("form"); if (!form) return; const objectId = form.dataset.objectId || ""; const revision = form.dataset.revision || ""; const snapshot = snapshotAgentForm(form); setBusy(true); try { await ensureQcaCatalog(true); } finally { setBusy(false); } openForm("agent", snapshot); const rebuilt = document.querySelector("#editor-form"); if (objectId) rebuilt.dataset.objectId = objectId; rebuilt.dataset.revision = revision; return; }
```

Add the kind-change branch inside the existing `document.addEventListener("change", …)` handler:

```js
  if (event.target.id === "agent-kind") { const form = event.target.closest("form"); if (!form) return; const objectId = form.dataset.objectId || ""; const revision = form.dataset.revision || ""; const snapshot = snapshotAgentForm(form); snapshot.kind = event.target.value; openForm("agent", snapshot); const rebuilt = document.querySelector("#editor-form"); if (objectId) rebuilt.dataset.objectId = objectId; rebuilt.dataset.revision = revision; return; }
```

`snapshotAgentForm` reads `modelId` from the form, so switching remote → local yields an empty `modelId` rather than the `qca:remote` sentinel. That is the specified behaviour: the sentinel is not a runnable model, and pre-filling it would invite submitting an Agent that cannot answer anything.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/console-server.test.ts`
Expected: PASS, including `new Function(CONSOLE_JS)` and the earlier picker test's `facadeAgents()` call count — verify that count did not change, since `agentLocalFields` must not touch the binding pickers.

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console-assets.ts tests/console-server.test.ts
git commit -m "feat: author a remote QCA Agent from the console dialog"
```

---

### Task 8: distinguish a remote Agent in the list (spec §6)

**Files:**
- Modify: `src/admin/console-assets.ts` — `renderAgents`
- Test: `tests/console-server.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/console-server.test.ts`:

```ts
test("the Agents list distinguishes a remote Agent and shows what it points at", () => {
  // renderAgents never read agent.kind, so a remote Agent was visually
  // identical to a local one. Its modelId is inert — the remote session uses
  // the platform agent's own model — so printing that in the card's monospace
  // line is printing a value that means nothing.
  expect(CONSOLE_JS).toContain('agent.kind === "qca" ? agent.qcaAgentId : agent.modelId');
  expect(CONSOLE_JS).toContain("远端 QCA");
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});
```

- [ ] **Step 2: Run it and verify it fails**

Run: `bun test ./tests/console-server.test.ts -t "distinguishes a remote Agent"`
Expected: FAIL on the first `toContain`.

- [ ] **Step 3: Write the implementation**

In `renderAgents`, the card's monospace line currently reads:

```js
'<p class="mono">' + esc(agent.modelId) + '</p>'
```

Change it to:

```js
'<p class="mono">' + esc(agent.kind === "qca" ? agent.qcaAgentId : agent.modelId) + '</p>'
```

In the same card's `chip-row`, after the existing `agent.capabilityPacks.map(chip).join("")`, add:

```js
+ (agent.kind === "qca" ? '<span class="chip is-coding">远端 QCA</span>' : "")
```

- [ ] **Step 4: Run the tests and verify they pass**

Run: `bun test ./tests/console-server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/admin/console-assets.ts tests/console-server.test.ts
git commit -m "feat: show which console Agents delegate to a remote platform"
```

---

### Task 9: full verification and mutation testing

**Files:** none modified. This task only runs checks and, temporarily, mutates production code to prove the new tests are not vacuous.

- [ ] **Step 1: Full suite and typecheck**

Run: `bun test`
Expected: `0 fail`, and a total equal to the count before Task 1 plus the tests added in Tasks 1, 2, 3, 5, 6, 7 and 8.

Run: `bun run typecheck`
Expected: exit 0.

- [ ] **Step 2: Confirm the tree is clean before mutating anything**

Run: `git status --porcelain`
Expected: no output. If anything is listed, stop and commit or investigate it first — a mutation applied on top of someone else's uncommitted work cannot be cleanly reverted, and other sessions do work on this branch.

Record the revision you are mutating against:

Run: `git rev-parse --short HEAD`

- [ ] **Step 3: Run the mutations, one at a time**

For each row: apply the change, run the command, record which test failed, then restore with `git checkout -- <path>` and confirm `git status --porcelain` is empty before the next row.

| # | mutation | command | must be caught by |
|---|---|---|---|
| M1 | `runsCodingLocally`: delete the `default:` throw and `return false` instead | `bun test ./tests/app-qca-composition.test.ts` | `runsCodingLocally refuses to guess about an unrecognised kind` |
| M2 | `runsCodingLocally`: swap `case "local"` and `case "qca"` return values | `bun test` | both new predicate tests and the Aerie readiness tests |
| M3 | `local-executor.ts`: delete `runsCodingLocally(agent) &&` from `localCodingAgents` | `bun test` | `requiresLocalCodingExecutor ignores remote Agents`, `localCodingAgents keeps a remote Agent's modelId out of the local set`, and `a remote-only installation does not claim the local executor is configured` |
| M4 | `local-executor.ts`: delete `agent.enabled &&` | `bun test ./tests/app-qca-composition.test.ts` | the disabled-local case in `requiresLocalCodingExecutor ignores remote Agents` |
| M4b | `local-executor.ts`: make `requiresLocalCodingExecutor` return `agents.length > 0`, bypassing the filter | `bun test ./tests/app-qca-composition.test.ts` | `requiresLocalCodingExecutor ignores remote Agents` |
| M4c | `aerie/readiness.ts`: revert `configured` to the inline `registry.listAgents().some(…)` scan | `bun test ./tests/aerie-readiness.test.ts` | `a remote-only installation does not claim the local executor is configured` |
| M4d | `aerie/readiness.ts`: hardcode `const configured = false` | `bun test ./tests/aerie-readiness.test.ts` | `a local coding Agent still makes it configured` |
| M4e | `aerie/readiness.ts`: revert `configuredModelIds` to the inline scan | `bun test` | **expected to SURVIVE.** That site is reached only when `codingExecutor === "aerie"`, which needs a binary answering three probes plus an execution lease. Record it as survived with this reason; do not claim it killed. The compensating controls are M3 (the shared filter the site calls), Task 2 Step 7's grep for a fourth site, and `localCodingAgents keeps a remote Agent's modelId out of the local set`, which pins the exact list this site maps over. |
| M5 | `qca/readiness.ts`: revert `environments` to `environments.length` under the old key | `bun run typecheck` | compile error, plus the four updated readiness assertions |
| M6 | `qca/readiness.ts`: in the ready branch, hardcode `environments: []` | `bun test ./tests/qca-readiness.test.ts` | `the environment list carries the id the console must store` |
| M7 | `admin-service.ts`: make `qcaCatalog()` cache its first result in a field | `bun test ./tests/admin-service.test.ts` | `qcaCatalog returns the port's report unchanged and does not cache it` (the two-call count) |
| M8 | `admin-service.ts`: make `#requireQcaReadiness` return a synthesised `unused` report instead of throwing | `bun test ./tests/admin-service.test.ts` | `qcaCatalog rejects when the host cannot reach QCA` |
| M9 | `console-server.ts`: move the catalog route above the authorization check | `bun test ./tests/console-server.test.ts` | the 401 assertion in `serves the QCA catalog to an authorized caller` |
| M10 | `console-assets.ts`: drop the `disabled` attribute from the remote `<option>` | `bun test ./tests/console-server.test.ts` | `the Agent dialog offers a kind selector fed by the platform catalog` |
| M11 | `console-assets.ts`: change `qcaAgentId: remote ? values.get("qcaAgentId") : ""` to omit the field when local | `bun test ./tests/console-server.test.ts` | the same test's clearing assertion |
| M12 | `console-assets.ts`: revert `if (!dialog.open) dialog.showModal()` to the unguarded call in `openForm` only | `bun test ./tests/console-server.test.ts` | `the console bundle can load the QCA catalog and re-render an open dialog` |
| M13 | `console-assets.ts`: revert the list card to `esc(agent.modelId)` | `bun test ./tests/console-server.test.ts` | `the Agents list distinguishes a remote Agent` |

A mutation that **survives** is a finding: it means an assertion is vacuous or a behaviour is unpinned. Do not paper over it — either strengthen the test or record why the mutation is equivalent, with the reasoning.

- [ ] **Step 4: Restore and confirm**

Run: `git status --porcelain`
Expected: no output.

Run: `git rev-parse --short HEAD`
Expected: the same revision recorded in Step 2.

Run: `bun test`
Expected: `0 fail`.

- [ ] **Step 5: The four gates**

Run: `bun run verify`
Expected: exit 0 — the full suite, `tsc --noEmit`, `bun scripts/build.ts`, and `smoke:compiled` reporting `"status":"passed"`.

Then confirm what the binary now claims:

Run: `./dist/voxloom --json version`
Expected: `sourceRevision` equal to your HEAD, `sourceDirty` false, `runtimeDirty` false.

If the fourth gate reports `compiled provenance is dirty`, your tree or the sibling `../flyclaw-runtime` tree has uncommitted changes. Never modify the sibling repo to make this pass.

- [ ] **Step 6: Report the mutation table**

Write out the table from Step 3 with the actual result for each row — killed by which named test, or SURVIVED. Do not report "all mutations killed" without the per-row evidence.

---

## After the plan is executed

Restart the local services onto the new binary, because a running Bun executable keeps the image it loaded at start and recompiling does not affect it:

```bash
launchctl kickstart -k "gui/$(id -u)/com.voxloom.serve"
sleep 4
launchctl kickstart -k "gui/$(id -u)/com.voxloom.console"
```

Then confirm the running processes loaded the new image: `stat -f '%Sm' dist/voxloom` must precede `ps -o lstart= -p <pid>` for both listeners, and `./dist/voxloom --json version` must report the current HEAD.

The console's catalog route reads `VOXLOOM_QCA_PAT` from its own environment. Under launchd that arrives through `deploy/launchd/load-qca-env.sh`; in a bare shell it arrives only if the profile was sourced. If the dialog reports QCA as unconfigured while `doctor` reports it ready, that difference is the reason — the two processes have different environments.
