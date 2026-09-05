# VoxLoom console QCA Agent authoring

**Author:** VoxLoom engineering

**Date:** 2026-09-04

**Status:** Proposed design

**Scope:** An operator surface in the administration console for creating and
editing a `kind:"qca"` Agent, with the platform's own agent and environment
lists as the source of the two remote identifiers

This specification completes the operator surface for the Agent kind introduced
by `2026-09-03-voxloom-qca-remote-delegate-design.md` §6.1. It does not change
the delegation route, the remote delegate roster filter, attribution, the
durable delegation trace, or the unified intake decision contract.

It does change two things established elsewhere:

- `QcaReadinessReport`, from the Plan 2 transport-and-readiness work, gains the
  environment list it already fetches and currently discards (§3).
- One startup predicate in `src/app.ts`, which today decides whether the local
  Aerie coding executor is mandatory by scanning every enabled Agent for the
  `coding` capability pack, including remote Agents whose coding runs on the
  platform and never touches a local executor (§7).

---

## 1. Summary

The backend has accepted `kind:"qca"`, `qcaAgentId` and `qcaEnvironmentId` since
Plan 2.1: `agentCreateSchema` in `src/domain.ts` validates them, the registry
persists them, and `POST`/`PATCH /api/admin/v1/agents` carry them. No operator
surface can set them. Measured on 2026-09-04 at `9491378`:

- `src/admin/console-assets.ts` contains `qcaAgentId` **zero** times and
  `qcaEnvironmentId` **zero** times. Its Agent dialog offers displayName,
  modelId, instructions, the two capability checkboxes, codingExecutionMode,
  knowloomKbs, dreamTime and five limits — and `submitForm` builds a body with
  exactly those fields.
- `src/cli.ts` contains `qca` **zero** times.
- `renderAgents` in `console-assets.ts` never reads `agent.kind`, so a remote
  Agent is visually indistinguishable from a local one. The only occurrence of
  `agent.kind` in the whole file is inside `facadeAgents()`, added the same day
  to keep remote Agents out of the conversation-binding pickers.

The only way to create one is a hand-written authenticated `POST`. That is how
the local installation's single remote Agent was created, and it is not an
operator surface.

This spec adds the console surface. Its defining property is that **the two
remote identifiers are never transcribed by a human**: both come from dropdowns
populated by the QCA platform itself. A mistyped `qcaAgentId` does not fail
loudly — `pinRemoteDelegate` returns `null` for an agent the platform does not
list, and `IntakeRouter`'s `remote_delegate` branch then degrades to the facade
answering inline. The observable symptom is "it stopped delegating", with no
error anywhere. Removing transcription is the entire justification for pulling
from the platform rather than accepting text.

Section 7 is a **prerequisite** for D7, not a companion fix. D7 has the dialog
submit `capabilityPacks: ["coding"]` for every remote Agent, since the field is
hidden and the schema requires one or two entries. `src/app.ts` today decides
whether the local Aerie executor is mandatory by scanning every enabled Agent
for that pack, including remote ones whose coding runs on the platform. So
without §7, every remote Agent created through the new dialog would make `serve`
refuse to start under `VOXLOOM_CODING_EXECUTOR=aerie` — automatically, with
nothing in the dialog to hint at the consequence. That failure mode is not
hypothetical — it put the local installation into a 24-attempt crash loop on
2026-09-04, though §7's scope note records why that incident had a second
trigger this change would not have removed.

## 2. Decisions

**D1 — Console only; the CLI is not extended.**
Rejected: adding `--kind qca --qca-agent-id … --qca-environment-id` to
`voxloom agent add`. A one-shot command cannot offer a choice from the
platform, so the CLI variant would necessarily take hand-typed IDs — preserving
exactly the failure mode this feature exists to remove. If a scripted path is
wanted later it should resolve the IDs from the platform first, which is a
different design.

**D2 — Reuse `inspectQcaReadiness`; do not build a second platform client.**
`src/qca/readiness.ts` already calls both `client.listAgents()` and
`client.listEnvironments()`, and its report already carries `status`
(`ready`/`unused`/`failed`), `endpointConfigured`, `tokenConfigured` and
`issues[]`. Those are precisely the four states the UI must distinguish in order
to explain *why* remote authoring is unavailable (D3).

Rejected: `QcaDelegateProbe` from `src/qca/delegate-roster.ts`. It returns both
lists, but its factory `qcaDelegateProbe()` in `src/app.ts` returns `undefined`
when the endpoint or token is empty, collapsing "not configured", "unreachable"
and "nothing visible to this token" into one indistinguishable value. Recovering
the distinction would mean reimplementing readiness's classification in the
admin layer — a second copy of logic that would drift.

Rejected: proxying through `serve`. `serve` is not guaranteed to be running (it
crash-looped 24 times on 2026-09-04 for an unrelated reason), it exposes no
internal API for this, and it would couple two independently supervised
processes.

Note: `docs/superpowers/plans/2026-09-04-qca-remote-delegate-intake.md` at line
39 recorded that `inspectQcaReadiness` "reports only `environmentCount`, so it
cannot verify a specific `qcaEnvironmentId` and is not reusable here". That was
correct then and is the reason `pinRemoteDelegate` has its own probe. This spec
removes that obstacle by adding the list; it does **not** follow by refactoring
`pinRemoteDelegate`, which needs a specific agent's version and is correctly
served by its own port. The historical plan document is left as written.

**D3 — When the platform is unavailable, block remote authoring and offer a
retry. Never fall back to hand-typed IDs.**
The 远端（QCA）option is disabled, the reason is taken verbatim from the report's
`issues[]`, and a 重新拉取 control re-fetches without closing the dialog.
Rejected: degrading to two free-text inputs. That reintroduces the silent
delegation failure described in §1, and the schema's only defence would be the
`agent_*` / `env_*` regular expressions in `src/domain.ts`, which cannot tell a
well-formed non-existent ID from a real one.

**D4 — `kind` is switchable when editing an existing Agent.**
Rejected: making it create-only. **An Agent cannot be deleted at all** — there is
no `deleteAgent` in `src/storage/registry.ts`, no `DELETE` route in
`src/admin/console-server.ts`, and no remove command in `src/cli.ts`; the only
lifecycle actions are edit and enable/disable. A create-only `kind` would make a
wrong choice permanent, with disabling as the only recourse and the row retained
forever.

Two consequences the UI must handle:

- Switching to 本地 must send `qcaAgentId: ""` and `qcaEnvironmentId: ""`
  alongside `kind: "local"`. `validateAgentKindIdentity` in `src/domain.ts`
  rejects a local Agent carrying either, so sending `kind` alone produces
  "a local Agent must not carry a qcaAgentId" — true, and unactionable for an
  operator who never typed one. `nextKnowloomKbs`-style merge logic in the
  registry uses `patch.X ?? current.X`, so an explicit empty string does clear.
- Switching to 远端 on an Agent that fronts a conversation is rejected by
  `#assertAgentFrontsNoConversation` in `src/storage/registry.ts`. That is
  correct and is surfaced as-is (§8).

**D5 — `environmentCount` is replaced by `environments`, not supplemented.**
The count is derivable from the list and keeping both invites divergence.
`environmentCount` has no consumer anywhere in `src/`; the change costs four
assertions in `tests/qca-readiness.test.ts` and renames one key in `doctor
--json`'s `qca` section. There is no external script depending on that output.

**D6 — Two predicates, with deliberately different shapes.**
`canFrontConversation` (existing) and `runsCodingLocally` (new) have the same
extension today — both are true only for `kind === "local"` — so no test can
distinguish them and a mutation swapping one for the other would survive. They
are still separate, because **their safe defaults for an unrecognised kind are
opposite**:

| predicate | unknown kind → `false` means | direction |
|---|---|---|
| `canFrontConversation` | the Registry refuses to bind it, loudly, at the write | fail-closed |
| `runsCodingLocally` | `aerieRequired` is false, `serve` starts, and the failure moves to task time (`src/coding/executor-router.ts` rejects an executor identity it cannot match) | fail-open |

So `canFrontConversation` stays a one-expression `=== "local"`, which is
fail-closed by construction, while `runsCodingLocally` is an exhaustive `switch`
whose `default` throws. The throw shape is not new: `executor-router.ts` already
writes `task.executorKind satisfies never as string` for the same reason.

This revises a decision taken earlier the same day, when an exhaustive switch was
declined for `canFrontConversation` as ceremony. That reasoning holds for a
predicate whose plain form is already fail-closed. It does not hold for one
whose plain form is not.

**D7 — The dialog hides the fields that are inert for a remote Agent.**
Established by reading every consumer, not assumed:

| field | status for a remote Agent | evidence |
|---|---|---|
| `displayName` | **live** | it is the attribution name and the roster entry's name |
| `instructions` | **live, and the most consequential** | `buildRemoteDelegateRoster` uses it as the delegate `summary`, clipped to 240 characters, and that summary is what the routing model reads to decide whether to delegate |
| `capabilityPacks` | **not inert — see §7** | the delegation path does not read it (`admitDelegated`'s `coding` check applies to the facade, proven by its `installation.agentId !== agent.agentId` comparison), but `src/app.ts` scans it at startup |
| `modelId` | inert **only once §7 lands** | the remote session uses the platform agent's own model, but `src/aerie/readiness.ts` feeds every enabled `coding` Agent's `modelId` into the Aerie model requirement set and fails the probe on any id it does not recognise |
| `codingExecutionMode` | inert | `IntakeRouter` reads the facade's |
| `knowloomKbs` | inert | retrieval is per conversation, and a remote Agent can never own one |
| `dreamTime` | inert | the dream scheduler runs per installation |
| `limits` | inert | `admitDelegated` reads only `enabled` and `capabilityPacks` |

Showing editable inputs whose values are discarded is the same defect class as
the roster bug fixed the same day: the surface offers something that cannot
work. The hidden fields still get schema-valid values on submit, because
`modelId` requires a non-empty string and `agentCapabilitiesSchema` requires one
or two unique entries.

**D8 — The agent dropdown does not show the platform version.**
`pinRemoteDelegate` resolves `qcaAgentVersion` from the platform at each
delegation and the registry never stores it. Rendering `flymj · v1` in the
picker implies a pin that does not exist. A form note states instead that the
version is pinned per delegation from whatever the platform reports at that
moment.

## 3. Contract change: `QcaReadinessReport`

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
  environments: QcaReadinessEnvironment[];   // was: environmentCount: number
  agents: QcaReadinessAgent[];
  issues: string[];
}
```

`inspectQcaReadiness` already awaits `client.listEnvironments()`; the change maps
the result instead of taking its length. The existing `issues[]` entry for an
empty environment list keeps working off `environments.length === 0`. The
`unused` and `failed` branches return `environments: []`.

`QcaReadinessAgent` is unchanged: `{ id, name, version }`. It carries `version`
even though D8 keeps it out of the picker, because doctor's readiness section
reports it.

## 4. Components

**`src/qca/remote-agent.ts`** — gains `runsCodingLocally` (D6) beside the
existing `canFrontConversation` and `assertConversationFacadeAgent`. The file
remains the single home of "what a `kind` may and may not do".

**`src/qca/readiness.ts`** — the report change in §3.

**`src/coding/local-executor.ts`** (new leaf) — owns `localCodingAgents(agents)`
and `requiresLocalCodingExecutor(agents)`, the rule deciding which Agents make a
local coding executor necessary (§7). A leaf importing only `AgentDefinition` and
`runsCodingLocally`, because `src/app.ts` already imports
`src/aerie/readiness.ts` and both need this rule, so it cannot live in either.
Exported as pure functions because `serveApp` is too heavy an entry point to test
the decision through, and `inspectAerieReadiness` would need a registry, a temp
data dir and an Aerie binary that answers three probes.

**`src/app.ts`** — replaces its inline `codingConfigured` scan with
`requiresLocalCodingExecutor` (§7).

**`src/aerie/readiness.ts`** — replaces its two inline scans with
`localCodingAgents` (§7).

**`src/admin/admin-service.ts`** — `AdminServiceOptions` gains one optional
port, following the file's existing convention that its comment states as
"Optional faces wired by hosts that can reach them":

```ts
qcaReadiness?: () => Promise<QcaReadinessReport>;
```

`qcaCatalog(): Promise<QcaReadinessReport>` returns the port's report, or throws
the same "unavailable in this host" style as `#requireRuntimeConfig()` when the
port is absent. **No unconfigured state is synthesised here**: calling
`inspectQcaReadiness` with an empty endpoint and token already returns
`status: "unused"` with `endpointConfigured: false`, so the classification has
one owner.

**`src/admin/console-server.ts`** — wires the port where it constructs
`AdminService`, from `options.paths.qcaEndpoint` and `readInjectedQcaPat()`.
These are the same two inputs `src/app.ts` feeds `qcaDelegateProbe`, so the
console and `serve` cannot disagree about which platform they are looking at.
Adds the route in §5.

**`src/admin/console-assets.ts`** — the dialog and list changes in §6.

## 5. Admin API

```
GET /api/admin/v1/qca/catalog
  → 200 QcaReadinessReport
```

Named for the `/knowloom/status` and `/knowloom/kbs` precedent. A GET, so the
same-origin mutation guard does not apply; the bearer token check does, as for
every `/api/admin/v1` path.

Fetched live on every request, never cached. The dialog opens rarely, and a
cache would offer identifiers the platform no longer lists — the exact silent
delegation failure §1 exists to prevent. `inspectQcaReadiness` constructs its own
client per call, so there is nothing to cache; the 重新拉取 control is another
GET. The inherited `PROBE_TIMEOUT_MS` of 8 seconds bounds the wait, which the
dialog renders as a loading state.

**The response cannot carry the credential.** `QcaReadinessReport` has no
endpoint field and no token field, so this is a property of the type rather than
of a filter that could be forgotten. The error path is likewise already covered:
`probeIssue` in `src/qca/readiness.ts` runs the message through
`redactSensitiveText(…, [token])` before it can reach `issues[]`.

## 6. Console UI

**Agent dialog.** A 「Agent 类型」selector is the first field, because it changes
the meaning of everything below it. Options: 本地 / 远端（QCA）.

With 远端（QCA）selected:

- Two dropdowns appear, `qcaAgentId` from `catalog.agents` and
  `qcaEnvironmentId` from `catalog.environments`. Both label their options
  `name (id)` so the operator sees the human name and the value being stored.
- An agent the platform lists that is already registered locally is annotated
  with the local display name. This does not block: `qca_agent_id` has no
  uniqueness constraint or index in the registry schema, so a second local Agent
  pointing at the same remote one is legal. It is only made visible.
- The inert fields from D7 are hidden, and the dialog submits fixed values for
  the two the schema requires: `modelId: "qca:remote"` and
  `capabilityPacks: ["coding"]`. The sentinel is never displayed, because the
  Agents list change below replaces the card's monospace line.
  `capabilityPacks: ["coding"]` is what makes §7 a prerequisite rather than a
  companion fix.

  The sentinel's safety is **conditional on §7**, and an earlier draft of this
  spec got that wrong. It claimed nothing validates an Agent's `modelId` against
  a model catalog, which was checked only against `inspectModelCatalog` in
  `src/doctor.ts` — that one does read only the catalog file and never iterates
  Agents. But `src/aerie/readiness.ts` collects `agent.modelId` for every enabled
  Agent carrying `coding` and then requires the Aerie model probe to recognise
  each one, reporting `status: "failed"` when any is missing. So an unfiltered
  remote Agent would contribute `qca:remote` to that set and fail the probe.
  §7's filter is what keeps the sentinel away from it. `src/dispatch/dispatcher.ts`
  already uses the non-catalog value `"unknown"` where no model applies, and
  `"qca:remote"` is preferred here because the absence is a positive fact rather
  than a failure to determine one.
- `instructions` stays, with a hint that it is clipped to 240 characters and is
  what the routing model reads when deciding whether to delegate.
- A form note states that the remote version is pinned per delegation (D8).

The 远端（QCA）option is disabled unless the catalog is **usable**, the reason is
`catalog.issues[0]`, and a 重新拉取 control re-fetches. Usable is stricter than
`catalog.status === "ready"`: the probe reports `ready` whenever the credential
works, including for a plane that lists no agent or no environment, and both
identity selects are required — so enabling the option on an empty catalog would
leave only the placeholder and `reportValidity()` would refuse the whole form.
The ready branch already populates an issue naming that gap, so the reason still
comes from the report rather than being invented in the bundle.

An `unused` report carries no issues, because nothing is wrong — the integration
is simply not configured. That is not a loading state, and showing the loading
string for it would leave the most common install there is reading "正在读取 QCA
平台…" permanently, next to a 重新拉取 button that could only return the same
report. The dialog says it is unconfigured instead, and names the restart the
fix actually requires, since the console process reads `VOXLOOM_QCA_ENDPOINT`
from its own environment. The loading state stays reserved for the one case it
describes: no report has arrived yet, bounded by the 8 second probe timeout.

Switching back to 本地 clears both identifiers in the submitted body (D4) and
makes the hidden fields reappear. `modelId` comes back **empty rather than
showing the `qca:remote` sentinel**, because the sentinel is not a runnable model
and pre-filling it would invite submitting an Agent that cannot answer anything;
the operator must pick a real one. `capabilityPacks` comes back with `coding`
checked and is editable. The remaining hidden fields return with their stored
values, which are the schema defaults for an Agent that was created remote.

`submitForm`'s `kind === "agent"` branch gains `kind`, `qcaAgentId` and
`qcaEnvironmentId`. The existing PATCH path already adds `expectedRevision`, and
`console-server.ts` filters only `undefined` values out of a patch, so explicit
empty strings survive to clear the fields.

**Agents list.** `renderAgents` gains a badge distinguishing a remote Agent, and
the card's monospace line shows `qcaAgentId` instead of `modelId` for one —
`modelId` is inert for a remote Agent (D7), so printing it there is printing a
value that means nothing.

## 7. Startup predicate fix

`src/app.ts` today computes, at startup:

```ts
const codingConfigured = registry.listAgents().some(
  (agent) => agent.enabled && agent.capabilityPacks.includes("coding"),
);
const aerieRequired =
  unfinishedAerieTasks || (paths.codingExecutor === "aerie" && codingConfigured);
```

and throws if `aerieRequired` and the strict Aerie readiness probe is not
`ready`. The scan includes remote Agents. A remote Agent's coding runs on the
QCA platform through `QcaTaskExecutor`, selected by `CodingTaskExecutorRouter`
on the task's own `executorKind`; it never touches a local executor. So a remote
Agent should not make one mandatory.

This is not hypothetical. On 2026-09-04 the local installation's `serve`
crash-looped 24 times, exiting 2 each time with "Aerie coding executor version
probe failed", because the installed CLI answers `version --json` with plain
text rather than the `aerie.cli.output.v1` envelope the probe parses. The
trigger was registering Agents carrying the `coding` pack. Because both launchd
agents are `KeepAlive`-supervised, the result was not one error line but a
permanent outage with no listener on either port.

**The same unfiltered scan exists in two more places**, both inside
`src/aerie/readiness.ts`, and fixing only `src/app.ts` leaves the goal half met:

- `configured`, computed the same way, feeds `required`. The app call site passes
  `requireAerie: true` unconditionally, so the readiness probe runs its full
  sequence regardless of what `src/app.ts` decides — and reports `status:
  "failed"` for a remote-only installation. `doctor` would then show an Aerie
  failure caused entirely by an Agent that will never touch Aerie.
- `configuredModelIds` collects `agent.modelId` for every enabled Agent carrying
  `coding`, and `modelsReady` requires the Aerie model probe to recognise each
  one. A remote Agent contributes the `qca:remote` sentinel, which no probe will
  ever return, so `modelsReady` is false and `status` becomes `"failed"`. Once
  the operator later adds a *local* coding Agent, `aerieRequired` turns true and
  `serve` refuses to start — because of the remote Agent's sentinel. That is the
  outage this section exists to prevent, arriving by a second route.

So all three sites filter on the same rule. It cannot live in `src/app.ts`:
`app.ts` already imports `inspectAerieReadiness`, so `readiness.ts` importing
back would be a cycle. It goes in a new leaf module, `src/coding/local-executor.ts`,
importing only `AgentDefinition` and `runsCodingLocally`. `src/aerie/` already
imports from `src/coding/` elsewhere (`canonical-digest`), and nothing in
`src/coding/` imports `src/aerie/`, so the direction is established and acyclic.

```ts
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

`src/app.ts` replaces its inline scan with `requiresLocalCodingExecutor(registry.listAgents())`.
`src/aerie/readiness.ts` replaces `configured` with
`localCodingAgents(registry.listAgents()).length > 0` and builds
`configuredModelIds` from `localCodingAgents(...).map((agent) => agent.modelId)`.

Extracting a list rather than only a boolean is what lets the model-id site
reuse it; a boolean alone would leave that site with its own filter.

This revises §4, which placed `requiresLocalCodingExecutor` in `src/app.ts` and
listed six touched files. There are seven, and the function lives in the leaf.

Scope note, stated so the fix is not over-credited: on that date **two** Agents
carried `coding` — the remote delegate and the local facade, which was granted
the pack so that `IntakeRouter` would not short-circuit to an inline answer
before consulting the model. Either alone would have triggered the outage, so
this change would not by itself have prevented it. What it does is stop a
remote-only installation from requiring a local executor it will never use, and
stop a remote Agent from poisoning the Aerie model requirements.

## 8. Failure handling

| situation | behaviour |
|---|---|
| port not wired (a CLI host) | `qcaCatalog()` throws "unavailable in this host", mapped to a 400 carrying the message by the console's existing error mapping. The console host always has `paths`, so it always wires the port; only a CLI host reaches this, and no CLI command calls the route. |
| platform unreachable, or credential rejected | does not reach the route as an error. `inspectQcaReadiness` catches and returns `status: "failed"` with one redacted issue. |
| endpoint or token not configured | `status: "unused"` from `inspectQcaReadiness`; nothing synthesised in the admin layer. |
| catalog fetch fails in the browser | `ensureQcaCatalog` catches, leaves `state.qcaCatalog` null and stores the message in `state.qcaCatalogError`, which the dialog shows as the disabled option's reason alongside the 重新拉取 control. It deliberately does not call `notify(message, true)`: the failure belongs to one field of one dialog, and a toast would announce it globally and then vanish while the dialog stays open. This mirrors `ensureModels`. |
| submit rejected by the Registry — switching to 远端 on an Agent that fronts a conversation | 400 carrying `assertConversationFacadeAgent`'s message. The dialog keeps its input and shows the error; the existing mutation path already behaves this way. |
| submit rejected by `validateAgentKindIdentity` — switching to 本地 without clearing the identifiers | prevented by the UI (D4). If it happens anyway, the 400 carries the schema message. |
| stored `qcaAgentId` or `qcaEnvironmentId` is no longer listed by the platform | both selects unshift the stored id labelled `（不在目录中）`, the fallback `modelIdField` and `knowloomKbField` already use. Without it a required `<select>` whose value matches no `<option>` cannot be submitted at all, so archiving a platform agent would make every Agent pointing at it uneditable through the console — the operator could not even rename it or turn it off. Added after review found the shipped dialog had this dead end; before the dialog existed the console sent no `qcaAgentId` on PATCH and the registry preserved the stored value, so a stale id was inert rather than blocking. |

## 9. Testing

Strict TDD: each test is written and observed to fail for the intended reason
before the code that satisfies it exists.

**`tests/qca-readiness.test.ts`** — the four existing `environmentCount`
assertions become assertions on `environments`; a new case asserts the list
carries both `id` and `name`, and that the `unused` and `failed` branches return
an empty list rather than omitting the field.

**`tests/app-qca-composition.test.ts`** — `localCodingAgents` and
`requiresLocalCodingExecutor` from the new leaf: an enabled local Agent with
`coding` is included and makes the executor required; an enabled remote Agent
with `coding` and no local one is excluded and does not; a disabled local Agent
with `coding` is excluded. The remote case must assert on the **returned list**,
not only the boolean, because the list is what `src/aerie/readiness.ts` maps to
`configuredModelIds` — a remote Agent leaking into it puts the `qca:remote`
sentinel into the Aerie model requirements and fails that probe. Plus
`runsCodingLocally`: true for `local`, false for `qca`, and throws for a kind
outside the enum, cast in the test with a comment saying why the cast is
necessary. That last case is what makes D6's asymmetry real rather than
documentary — without it the `default` branch is untested and its polarity could
be flipped unnoticed.

**`tests/admin-service.test.ts`** — `qcaCatalog()` returns the report the port
produces, unchanged; throws the "unavailable in this host" error when the port
is absent.

**`tests/console-server.test.ts`** — the route requires the bearer token; the
response carries `agents` and `environments` and contains neither the endpoint
string nor the token; and, following that file's established idiom for
browser-side JavaScript, source-level assertions on `CONSOLE_JS` covering the
type selector, both dropdowns being built from the catalog, the disabled state
when the catalog is not ready, both identifiers being cleared when switching to
本地, the fixed `qca:remote` / `["coding"]` values submitted for the hidden
fields, `modelId` coming back empty rather than as the sentinel on that same
switch, and the list badge. Those assertions include a call-site count, the
technique that made the same day's picker test non-vacuous: reverting one site
to an unfiltered expression leaves every other assertion holding.

**Mutation testing after implementation**, per the standing rule that a new test
must be shown to fail when the behaviour it pins is removed. Each mutation is
applied to production code, run against the full suite, and restored with the
tree verified clean afterwards.

## 10. Out of scope

- Any CLI support (D1).
- Deleting an Agent. The absence of deletion is what makes D4 necessary, and
  adding it is a separate design with its own questions about installations,
  workspaces and retained history that reference the row.
- Refactoring `pinRemoteDelegate` onto the widened readiness report (D2).
- Any uniqueness constraint on `qcaAgentId`. Two local Agents may point at the
  same platform agent; §6 keeps that legal and merely annotates it in the
  picker. Forbidding it is a separate decision with a migration attached.
- The installed Aerie CLI's contract mismatch described in §7. That is an
  environment problem in `~/.local/bin/aerie-tui`, not a VoxLoom code problem;
  `deploy/launchd/install.sh` already gained a `VOXLOOM_CODING_EXECUTOR`
  override the same day so an installation can choose the in-process Runtime
  instead.
- The separate observation that a local intake decision currently takes about as
  long as the budget that bounds it (`codingBriefTimeoutMs` plus
  `codingBriefSettlementMarginMs`), so a message may need several defer-and-replay
  cycles before it lands. Real, measured, and unrelated to authoring.
