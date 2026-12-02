# Generic Long-Running Async Task Monitor & Wake-Up (`Watches`)

- **Date**: 2026-11-29
- **Status**: Approved for implementation (Phases 1, 2, and 3)
- **Scope**: VoxLoom (`src/accounts/personal-tools/`, `src/mcp/`, `src/agents/api/`, `sdk/agent-client/`) and Flybots (`src/shared/`, `src/main/`, `src/preload/`, `src/renderer/`)

---

## 1. Problem Statement

Personal Agents frequently invoke external MCP tools or long-running workflows that return immediately with an **asynchronous receipt** — a queued build, an executing remote job, an in-progress export, a pending review/ticket, or an MCP Task handle — rather than a final answer.

Today, an Agent has three unsatisfactory choices:
1. **Sleep-poll inside the turn**: burns context and turn runtime budget, blocks the conversation (`conversation_busy`), and dies if the app or process restarts.
2. **`agent_self.run_in_background`**: a one-shot background turn; cannot wait quietly across minutes or hours without holding an executor slot.
3. **`agent_self.schedule_create`**: designed for recurring human schedules, with a hard 15-minute minimum interval (`SCHEDULE_MIN_INTERVAL_SECONDS = 900`), boots a full LLM run on every tick, and explicitly forbids a routine run from deleting/cancelling itself (`self_scheduled_run`), making auto-disarm impossible.

We need a **first-class, persistent, vendor-agnostic `Watch` primitive** owned by the VoxLoom host so any Agent can monitor any long-running async operation cheaply, survive restarts, auto-disarm on completion, and proactively wake up and report back to the user in the originating conversation.

### Core Design Invariant: Strictly Generic (Zero Vendor Hardcoding)

Nothing in the Watch engine, discovery heuristics, API, or UI may hardcode any specific MCP server, product, or proprietary tool name. Every capability works uniformly across:
- Any mounted MCP server (streamable HTTP or stdio)
- Standard MCP Tasks (`capabilities.tasks`)
- Arbitrary non-MCP background conditions (via bounded `agent_check`)
- External push notifications (via opaque per-watch wake tokens)

---

## 2. Three-Tier Generic Async Discovery

How does an Agent discover that an operation is asynchronous and set up a watch without bespoke per-server code?

### Tier 1 — Protocol Standard (Phase 3): MCP Tasks & Progress
When an upstream MCP server advertises `capabilities.tasks` during `initialize`, `McpClient` supports:
- `tools/call` with optional task augmentation / task handle detection (`task.taskId` / `task.status`)
- `tasks/get` and `tasks/result`
- Streaming `notifications/progress` and `notifications/tasks/status` inside SSE responses

When a tool call returns an MCP Task handle, `mount-server.ts` preserves the task metadata and appends a protocol hint pointing to `agent_self.watch_create` with `probe: { kind: "mcp_task", serverId, taskId }`.

### Tier 2 — Self-Discovery via Tool Schemas & Universal Prompting (Phase 1)
Every run already receives the mounted MCP tool catalog (separated into `read` vs `write`/`high`) in `MCP SERVERS` (`src/executor/mcp-mount.ts`) and self-capabilities in `关于你自己` (`src/accounts/personal-tools/self-context.ts`). We add concise, vendor-agnostic instructions:
- Never busy-sleep in-turn waiting for an external async job.
- When any tool returns a non-terminal receipt (pending/queued/running/in-progress/submitted + handle/id), prefer `agent_self.watch_create`:
  - **`mcp_tool` mode (preferred, 0 LLM cost)**: whenever a `read`-tier query tool exists on the same mounted MCP server.
  - **`mcp_task` mode (0 LLM cost)**: whenever the tool returned an MCP Task handle (`taskId`).
  - **`agent_check` mode (bounded fallback)**: when status requires multi-step logic, shell commands, or non-MCP inspection.
  - **`event` mode (push-first)**: when an external system can POST to a wake webhook (optionally paired with a low-frequency fallback probe).
- After registering the watch, immediately inform the user in one concise sentence and end the turn.

### Tier 3 — Host-Side Generic Soft Receipt Heuristic (Phase 1)
In `src/mcp/mount-server.ts`, after any successful `tools/call`, a pure, vendor-agnostic inspector checks the structured JSON payload (`structuredContent` or parsed JSON text):
- Does the JSON object (top-level or 1-level nested `data`/`result`/`job`/`task`/`run`) contain a status/state field whose string value matches a generic non-terminal state (`queued`, `pending`, `running`, `in_progress`, `in-progress`, `submitted`, `accepted`, `processing`, `building`, `waiting`, `scheduled`, `working`, `initializing`, `starting`)?
- AND does it contain an identifier/handle field (`id`, `*Id`, `*_id`, `handle`, `token`, `url`, `href`)?
- AND does the same server expose at least one visible `read`-tier tool in the current grant?

If all three hold, the proxy appends a short, non-intrusive system note to the tool's text content reminding the model that it may register a zero-LLM background monitor with `agent_self.watch_create` rather than polling inside the turn. The heuristic never mutates the upstream JSON data and never names any vendor.

---

## 3. Data Model & Persistence (`personal_watches`)

Stored in the existing `PersonalControlStore` SQLite database (`src/accounts/personal-tools/watch-store.ts`), scoped strictly by `user_id`:

| Column | Type | Notes |
|---|---|---|
| `watch_id` | `TEXT PRIMARY KEY` | Lowercase UUID |
| `user_id` | `TEXT NOT NULL` | Owner account id |
| `owner_account_id` | `TEXT NOT NULL` | Target Agent owner |
| `agent_id` | `TEXT NOT NULL` | Target Agent id |
| `conversation_id` | `TEXT` | Originating Agent API thread id (if `agent_thread`) |
| `title` | `TEXT NOT NULL` | Human-readable short summary (1–160 chars) |
| `mode` | `TEXT NOT NULL` | `mcp_tool` \| `agent_check` \| `mcp_task` \| `event` |
| `probe_json` | `TEXT NOT NULL` | Frozen probe specification |
| `condition_json` | `TEXT` | Optional `{ until, notifyOn }` predicate tree |
| `cadence_json` | `TEXT NOT NULL` | Intervals, backoff policy, maxDuration, maxChecks |
| `on_wake_json` | `TEXT NOT NULL` | `{ message, includePayload }` |
| `destination_json` | `TEXT NOT NULL` | Reuses `ScheduleDestination` (`agent_thread`, `conversation`, `initiator`, `task_page`) |
| `execution_source_json` | `TEXT` | Captured provenance (same model as schedules) |
| `wake_token_hash` | `TEXT UNIQUE` | SHA-256 hex of opaque push wake token (nullable; plaintext never stored) |
| `status` | `TEXT NOT NULL` | `active` \| `triggered` \| `completed` \| `expired` \| `cancelled` \| `failed` |
| `checks_run` | `INTEGER NOT NULL DEFAULT 0` | Number of probes/checks executed |
| `consecutive_errors` | `INTEGER NOT NULL DEFAULT 0` | Circuit-breaker counter |
| `last_probe_at` | `INTEGER` | Epoch ms of last probe |
| `last_probe_summary` | `TEXT` | Sanitized short summary (<= 300 chars) for UI |
| `last_notified_digest` | `TEXT` | SHA-256 of last intermediate `notifyOn` payload (dedup) |
| `last_error` | `TEXT` | Fixed sanitized error summary (<= 240 chars) |
| `next_check_at` | `INTEGER` | Next due epoch ms (`NULL` when settled or pure push) |
| `expires_at` | `INTEGER NOT NULL` | Hard expiry epoch ms |
| `triggered_request_id` | `TEXT` | Latest wake run request id |
| `created_from_request_id` | `TEXT` | Originating task request id |
| `created_at` | `INTEGER NOT NULL` | Epoch ms |
| `updated_at` | `INTEGER NOT NULL` | Epoch ms |

### Condition Predicate Language (Pure & Safe)

No `eval`, no arbitrary code execution. Predicates inspect JSON values via safe dot/bracket paths (e.g. `status`, `data.job.state`, `items[0].done`, max depth 8):

```ts
type WatchLeafPredicate = {
  path: string;
  equals?: string | number | boolean | null;
  notEquals?: string | number | boolean | null;
  in?: Array<string | number | boolean | null>;
  notIn?: Array<string | number | boolean | null>;
  exists?: boolean;
  regex?: string; // bounded length <= 128, safe timeout-free check
};

type WatchPredicate =
  | WatchLeafPredicate
  | { all: WatchPredicate[] } // max 8 branches, max depth 3
  | { any: WatchPredicate[] };
```

---

## 4. Execution Modes & State Machine (`WatchHost`)

`PersonalWatchHost` (`src/accounts/personal-tools/watch-host.ts`) runs a single-flight background ticker (default 2s interval, injectable clock for deterministic tests).

### Mode A: `mcp_tool` (Zero-LLM Deterministic Probe)
1. **Security Re-Verification on Every Tick**:
   - User is enabled; Agent exists & is enabled; `serverId` is still mounted on the Agent.
   - `McpMountHost.callReadTool(ownerAccountId, serverId, tool, args, signal)` fetches/verifies the tool catalog and **refuses** if `classifyTool(config, def)` is anything other than `allowed && level === "read" && !confirm`. Write/high/denied tools are **never** polled automatically.
   - Arguments are frozen at creation time; credentials never leave the host process; output text is scrubbed via `client.redact(...)`.
2. **Evaluation**:
   - Extract JSON payload from `structuredContent` or JSON-parsed `text` (fallback `{ text }`).
   - If `condition.until` matches: atomically transition `active -> triggered` (auto-disarm!), then wake the Agent (see "Wake delivery" below) with `onWake.message` + bounded JSON snapshot (<= 8 KiB).
   - Else if `condition.notifyOn` matches and `sha256(summary/payload) !== last_notified_digest`: update `last_notified_digest`, send an intermediate wake while keeping watch `active`.
   - Else: increment `checks_run`, compute next backoff delay, update `last_probe_summary` and `next_check_at`. **0 LLM tokens consumed.**
3. **Failure & Expiry**:
   - `unauthorized` / `unknown_server` / `tool_not_read_tier` / `unknown_tool`: immediate `failed` + wake Agent so user knows why monitoring stopped.
   - Transient network/5xx errors: increment `consecutive_errors`; at `>= 5`, trip circuit breaker -> `failed` + wake Agent.
   - `now >= expires_at` or `checks_run >= maxChecks`: transition `active -> expired` + wake Agent with last observed summary.

### Wake delivery (`agent_thread` destination)

A wake (`triggered` / `notify` / `expired` / `failed`) of a watch whose destination is `agent_thread` is **not** a fresh-session run any more. The host first writes it to the durable wake queue
(`personal_wakes`, `src/accounts/personal-tools/wake-store.ts`; one row per wake, unique `source_key` = `watch:<id>:<suffix>`), because the watch is already disarmed and this row is the only thing that
still tells the Agent. The service's delivery pass then admits the oldest pending wake of the conversation as an ordinary **foreground turn of that conversation** (provider `mcp`, the conversation's
session key, idempotency key `wake:<wakeId>`), with a host-written notice that quotes the payload as `<untrusted_agent_output>` data. `conversation_busy` (the user's own turn is running), an executor that
is not connected and any other transient failure leave the wake pending and retried (on enqueue, whenever a run finishes, every few seconds, at service start); only a user disabled, an Agent gone or a
conversation of another Agent drops it, with the reason, and a wake not admitted within 24 h is dropped `expired`. Wakes of one conversation are delivered one at a time, in order (not coalesced). The turn is
announced by the account event `conversation.run_started { origin: "wake" }` and listed in `GET /conversations/:id/runs` as `origin: "wake"` with `wake: { kind: "watch", title }`.
`run_in_background` schedules (marked in `personal_schedule_background`) use the same queue when their run ends. A wake that cannot be queued falls back to the old fresh-session admit.
Watches with another destination keep the fresh-session admit; a failing admit is now recorded in the watch's `last_error` (`wake_failed: ...`). `agent_check` runs are checks and never go through the queue.

### Mode B: `agent_check` (Bounded Agent Reasoning Fallback)
- On each due tick, admits a personal run tagged with `source.watch = { watchId, mode: "agent_check", checkNumber }`.
- Host injects a dedicated instruction block:
  - Identifies the `watch_id`, title, check number (`k / maxChecks`), and check instruction.
  - Instructs the Agent to inspect state and call `agent_self.watch_resolve({ watch_id, outcome: "done" | "continue", next_delay_seconds?, summary? })`.
  - If `outcome === "continue"`, output ONLY `NO_REPLY` (leveraging `run-outcome-kind.ts` `silenceAllowed`, so `outcomeKind === "silent"` keeps the user's conversation quiet!).
  - If `outcome === "done"`, summarize results normally for the user; `watch_resolve` marks the watch `completed` and disarms it immediately.
- **Permission Rule**: Unlike `schedule_*`, a watch-triggered run IS allowed to call `watch_resolve` / `watch_get` / `watch_list` / `watch_cancel` (scoped strictly to its own `watch_id` for mutations), while still blocked from `update_config` / `schedule_*` / admin writes.

### Mode C: `mcp_task` & `event` Push Wake (Phase 3)
- **`mcp_task`**: `McpMountHost.pollTask(...)` calls standard MCP `tasks/get`.
  - `completed` -> calls `tasks/result`, atomically marks `triggered`, wakes Agent with result payload.
  - `failed` | `cancelled` -> atomically marks `failed` / `cancelled`, wakes Agent with status message.
  - `input_required` -> deduped intermediate wake (`notifyOn` semantics) while remaining `active`.
  - `working` -> stays `active`; uses upstream `pollInterval` (clamped `[10_000, 300_000]` ms) when provided, otherwise backoff cadence.
- **`event` / Push Webhook Wake**:
  - Creating a watch with `mode: "event"` (or `enable_wake_webhook: true` on `mcp_tool`/`mcp_task`) generates 32 random bytes (`base64url`), stores `sha256(token)` in `wake_token_hash`, and returns `{ wake_path: "/api/agent/v1/watches/wake/<token>" }` **once** in the `watch_create` result (never persisted in plaintext, never returned by `watch_list`/`watch_get` or Agent API).
  - `POST /api/agent/v1/watches/wake/:token` (unauthenticated, scoped solely by constant-time token hash lookup, max 32 KiB JSON body) atomically disarms an `active` watch (`status = "triggered"`) and immediately wakes the Agent (queued for an `agent_thread` destination, see "Wake delivery") with the sanitized payload. Replays return `200 { ok: true, alreadySettled: true }` idempotently.
  - If `fallbackProbe` is configured on an `event` watch, `WatchHost` runs it at low frequency (default 300s) as a safety net against dropped webhooks.

---

## 5. Resource Limits & Security Invariants

| Guardrail | Limit / Rule |
|---|---|
| Max active watches per user | `20` |
| Minimum probe interval | `10` seconds |
| Maximum probe interval | `3600` seconds (1 hour) |
| Default / Maximum watch duration | `7200`s (2h) default, `86400`s (24h) hard cap |
| Default / Maximum check count | `120` (`mcp_tool`/`mcp_task`), `20` (`agent_check`); hard cap `500` |
| Exponential backoff progression | `interval * 2^n` capped at `maxIntervalSeconds` (default `15s -> 30s -> 60s -> 120s -> 300s`) |
| Consecutive transient error circuit breaker | `5` errors -> `failed` + wake |
| `mcp_tool` tier enforcement | Strictly `read`-tier only at creation AND every tick |
| Wake token secrecy | 256-bit random, stored as SHA-256 hash only, never sent to Flybots renderer |
| Probe payload cap into wake prompt | `8 KiB` UTF-8, scrubbed by `client.redact` |

---

## 6. Agent API, SDK & Flybots UX (Phase 2)

### VoxLoom Agent API (`capabilities.watches: true`)
- `GET /api/agent/v1/watches?agentId=&status=active|all` (management preset) -> `{ watches: WatchView[] }`
- `POST /api/agent/v1/watches/:id/check` (management preset) -> triggers an immediate probe/check and returns `{ watch: WatchView }`
- `DELETE /api/agent/v1/watches/:id` (management preset) -> cancels an active watch and returns `{ watch: WatchView }`
- `POST /api/agent/v1/watches/wake/:token` (`auth: false`, token-scoped) -> `{ ok: true, watchId, status, alreadySettled? }`
- Account Events (`GET /events`):
  - `watch.changed { watchId, status }`
  - `watch.triggered { watchId, status, title, ownerAccountId, agentId, conversationId? }`

`WatchView` is strictly sanitized: contains `watchId`, `ownerAccountId`, `agentId`, `conversationId`, `title`, `mode`, `status`, `checksRun`, `maxChecks`, `lastProbeAt`, `lastProbeSummary`, `lastError`, `nextCheckAt`, `expiresAt`, `createdAt`, `updatedAt`, `triggeredRequestId`. Never contains credentials, upstream URLs, raw probe arguments with secrets, or wake tokens.

### Flybots Integration
- **Main process (`src/main/`)**:
  - `Backend` methods: `listWatches`, `checkWatch`, `cancelWatch` (gated by `supportsWatches(meta)`).
  - Typed IPC channels (`src/shared/ipc.ts`): `watchesList`, `watchesCheck`, `watchesCancel` (zero secret-sounding words in preload surface).
  - `AccountEventsService`: maps `watch.changed` & `watch.triggered` to `AccountHintKind: "watches"`; additionally invokes an optional `onWatchTriggered` callback in `main/index.ts` so if the main window is unfocused when a watch triggers/expires/fails, Flybots shows a native desktop `Notification` that focuses the window and navigates to that conversation on click.
- **Renderer (`src/renderer/components/WatchDock.tsx`)**:
  - Compact strip docked directly above the composer (alongside `ApprovalDock`) when the selected Agent/conversation has active watches.
  - Shows each active watch's `title`, mode badge (`后台轮询` / `任务跟踪` / `等待回调` / `智能巡检`), elapsed duration, check count & next check countdown, latest probe status summary, plus `[立即检查]` and `[取消]` actions.
  - Automatically refreshes on `AccountHint` `"watches"` / `"reset"` and ticks countdown labels smoothly alongside the existing clock.

---

## 7. Implementation Plan

1. **Phase 1 (VoxLoom Core & Generic Discovery)**:
   - `McpMountHost.callReadTool` (strict read-tier enforcement) & `mount-server.ts` generic async receipt soft hint
   - `watch-store.ts`, `watch-host.ts`, `self-watch.ts`
   - `control-store.ts`, `self-protocol.ts`, `self-capability.ts`, `self-context.ts`, `mcp-mount.ts`, `service.ts`, `run-outcome-kind.ts`, `silent-run-instructions.ts`
   - Unit & integration tests (`tests/watch-monitor.test.ts`)
2. **Phase 2 (Agent API, SDK & Flybots UI/Notifications)**:
   - Agent API routes, contract update (`voxloom-agent-api.v1.json`), Account Events (`watch.changed` / `watch.triggered`), `console-server.ts` wiring
   - `@voxloom/agent-client` SDK updates & sync to `flybots/vendor/voxloom-agent-client/`
   - Flybots IPC, `WatchDock`, unfocused OS notification, unit tests (`tests/watches-ui.test.tsx`)
3. **Phase 3 (Protocol-Level MCP Tasks, Progress & Push Wake)**:
   - `McpClient`: `capabilities.tasks` detection, `notifications/progress` & `notifications/tasks/status` SSE forwarding, `getTask` (`tasks/get`), `getTaskResult` (`tasks/result`), task-aware `callTool`
   - `McpMountHost.pollTask` & `mount-server.ts` MCP task handle hint
   - `WatchHost` `mcp_task` & `event` push wake (`POST /watches/wake/:token`)
   - Protocol & push-wake tests (`tests/mcp-tasks-watch.test.ts`)
