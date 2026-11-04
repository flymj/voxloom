# VoxLoom ↔ Aerie call path: P0/P1 fixes

Date: 2026-11-05 · Follows `2026-11-05-voxloom-aerie-call-path-gaps.md` · Baselines: VoxLoom `687aba83`, Aerie `824f3059` (both local main) · Approved: "fix the P0/P1 gaps, implement with sonnet and steer by yourself".

## 0. Decisions

| # | Gap | Decision |
|---|---|---|
| P0-1 | `consult` runs a tool-less completion while Aerie says the advisor "may use its own tools" | Keep the chat worker tool-less (its isolation is a deliberate boundary, see `docs/operators/chat.md`). Fix the contract instead: VoxLoom states the facts on `/session` and `/agents`; Aerie labels `consult` as instructions-only and hands the model the **task ref** so tool/knowledge work goes through `voxloom_tasks_*.submit_task`. |
| P0-2 | Two directories, two identities | Both directories already share the stable identity `<ownerAccountId>/<agentId>`. VoxLoom adds `taskRef` to every chat agent row; Aerie joins advisors with its task directory on `(origin, taskRef)` and exposes `task_ref` / `task_server` / `callable_as_task` in `list_advisors`. |
| P0-3 | 270 s tool budget vs 600 s chat run; timeout cancels the run | VoxLoom advertises `runTimeoutSeconds` on `/session`. Aerie `consult` takes `wait_seconds` (≤ 240); when the budget ends the call returns `status:"pending"` with `room_id` / `trigger_message_id` **without cancelling** the remote run, and tells the model to read `history` later. Cancellation stays only for explicit aborts (Runtime disconnect). |
| P1-4 | Completion is pull-only | VoxLoom `get_task` and `task_events` accept `waitSeconds` (0–60): server-side long poll until the task reaches a terminal status / changes revision (or new events arrive). Aerie's tracker long-polls through the same bridge child instead of respawning it every retry. |
| P1-5 | Credential expiry invisible | VoxLoom `/session` and `server_info` return `credential: {kind, expiresAt}`. Aerie shows `identity` and `credential_expires_at` per connection, marks a connection `relogin_required` on 401 / `relogin_required`, and every related error names the remedy (`voxloom login --server <origin>` or edit the saved token). |
| P1-6 | Silent guest / anonymous downgrade | Aerie records *why* a task server is anonymous and surfaces `identity` in `list_advisors`, in the host resolution note and in tracker notices. No behaviour change on VoxLoom (anonymous execution stays opt-in per entry). |
| P1-7 | `submit_task` text only | VoxLoom `submit_task.files[]` (`{name, mediaType, contentBase64}`; ≤ 8 files, ≤ 512 KiB decoded each, ≤ 2 MiB total; authenticated principals only) stored through the existing task-file path and attached as `RuntimeFileAttachment`s. |
| P1-8 | Error vocabularies differ | VoxLoom publishes `docs/contracts/voxloom-aerie-bridge.v1.json` (chat error codes, MCP tool error codes, bridge codes, server name, protocol version, `/session` capability keys, task payload keys). A VoxLoom test derives the lists from code and fails when the JSON drifts. Aerie vendors the JSON and tests its whitelists and code maps against it (and against the sibling checkout when present). |
| P1-9 | No cross-repo e2e on current revisions | The contract JSON + both tests are the executable contract. In addition VoxLoom's `mcp-inbound` suite gains a case that drives the real `voxloom mcp serve` with `get_task{waitSeconds}` and `submit_task{files}`. |

Out of scope: tool-capable chat runs, A2A, robot push, server-push notifications beyond long polling, schema changes.

## 1. VoxLoom changes

### 1.1 Chat session and directory (P0-1, P0-2, P0-3, P1-5)
`src/chat/http.ts` `/session`:
```json
"capabilities": { ..., "toolExecution": false, "runTimeoutSeconds": 600, "taskRef": true },
"credential": { "kind": "user_token" | "guest" | "cookie", "expiresAt": <ms epoch> | null }
```
`/agents` rows gain `taskRef: "<ownerAccountId>/<agentId>"` and `execution: "instructions_only"` (constant for now; the field exists so a future tool-capable mode can say `"tools"`). Guest `expiresAt` comes from the guest token store; user tokens from the token store (14 d); cookie sessions from the session expiry.

### 1.2 Control plane long poll (P1-4)
`src/control/catalog.ts`: `get_task` and `task_events` accept `waitSeconds` (integer 0–60, default 0). `src/control/execute.ts`: when `waitSeconds > 0`, re-read every 500 ms until (a) `status` is terminal, (b) `revision` differs from the optional `afterRevision` (`get_task`), or (c) new events exist after `after` (`task_events`), or the budget ends. Result adds `waited: <ms>` and `timedOut: boolean`. The stdio bridge (`src/cli/mcp-bridge/stdio.ts`) must not time out a 60 s upstream call: raise its per-request timeout to ≥ 75 s for these two tools (or generally).

### 1.3 `server_info` credential facts (P1-5)
`serverInfo(context)` adds `credential: { kind: "mcp_token" | "anonymous" | "guest" | "worker", expiresAt }`. Anonymous sessions report `kind:"anonymous"`.

### 1.4 `submit_task.files` (P1-7)
Schema: `files: [{ name (1–255, no path separators), mediaType (RFC 6838 token, ≤ 128), contentBase64 }]`, `maxItems: 8`. Limits enforced after decoding: 512 KiB per file, 2 MiB total; refuse with `invalid_arguments` (bad shape) or `payload_too_large`. Anonymous/guest principals: `auth_required`. Storage: reuse `task-files.ts` / inbound file store as the channel path does (`channel-ledger.ts:815`), then pass `files` into `createTask` (extend `PersonalTaskCreateInput` with optional `files`; HTTP schema unchanged for now). Task payload exposes `files: [{name, mediaType, sizeBytes}]` (no bytes, no paths).

### 1.5 Contract document (P1-8, P1-9)
`docs/contracts/voxloom-aerie-bridge.v1.json`:
```json
{ "version": 1,
  "mcp": { "serverName": "voxloom-inbound-mcp", "protocolVersion": "2024-11-05", "path": "/api/mcp/v1",
           "toolErrorCodes": [...], "taskPayloadKeys": ["taskId","status","revision","agent","result","question","attention"],
           "terminalStatuses": ["completed","failed","cancelled"] },
  "bridge": { "errorCodes": ["relogin_required","bridge_upstream_error","bridge_unavailable", ...] },
  "chat": { "path": "/api/chat/v1", "errorCodes": [...], "sessionCapabilityKeys": [...], "agentRowKeys": [...] } }
```
`tests/aerie-bridge-contract.test.ts` builds the same object from code (`MCP_TOOLS`, `toolError` codes collected from `execute.ts` via a static scan or an exported list, `ChatError` codes via an exported `CHAT_ERROR_CODES`, bridge codes from `stdio.ts`) and `expect(...).toEqual(json)`.

## 2. Aerie changes

### 2.1 `aerie_voxloom` advisor adapter (P0-1, P0-2, P0-3, P1-5, P1-6)
`cli-tui/src/adapter/v2/voxloom-advisor-mcp.ts`:
- `list_advisors` → `{ advisors: [{ label, name, owner, online, server, execution: "instructions_only", task_ref, task_server, callable_as_task }], connections: [{ server, source, status, identity, credential_expires_at, error, remedy }] }`. `task_ref` = `${ownerAccountId}/${agentId}`; `task_server` = `voxloomTasksServerName(origin)` when the task directory lists that ref for the same origin; `callable_as_task` = that row's entry/grant says callable.
- `consult` description: "Instructions-only answer from the Agent's model (no tools, knowledge bases or MCP). For work that needs the Agent's tools or knowledge, call `<task_server>.submit_task` with `task_ref`." New optional `wait_seconds` (1–240, default 240). On budget end: `{ advisor, status: "pending", room_id, trigger_message_id, message: "The advisor is still answering (VoxLoom allows up to <runTimeoutSeconds> s). Read history later; do not resend." }` and the remote run is **not** cancelled.
- `history` gains optional `limit` (1–50) and returns `has_more`.
`packages/voxloom-plugin/src/ask-agent.ts`: option `{ budgetMs, onBudgetExceeded: "cancel" | "detach" }`; detach returns `{ pending: true, roomId, triggerMessageId }` instead of throwing, and skips the `finally` cancel. Explicit abort (signal) still cancels.
`cli-tui/src/adapter/v2/voxloom-directory.ts`: connection status gains `relogin_required`; `publicError` returns `{ message, remedy }` where remedy is `voxloom login --server <origin>` for profile connections and "update the saved token (/voxloom connections)" for token connections; snapshot carries `identity` and `credentialExpiresAt` read from `/session.credential`.

### 2.2 Task tracker and task MCP config (P1-4, P1-5, P1-6, P1-8)
`voxloom-task-tracker.ts`: `watchVoxLoomTaskBridge` sends `get_task { taskId, waitSeconds: 55 }`; `hostTimeoutMs` default 70 000; retry only after a long poll returns non-terminal; error-code map uses the contract's MCP codes (`auth_required`, `not_granted`, `forbidden`, `not_found`, `revision_conflict` → `credential_unavailable` only for `auth_required`/`relogin_required`/`forbidden`/`unauthorized`; `not_found` → `task_missing` (stop retrying, notify "unknown")). Notices name the remedy and the identity (`as anonymous` when applicable).
`voxloom-tasks-mcp.ts`: `voxloomTasksMcpConfig` also returns (or exposes via a sibling function) `identities: Record<origin, { identity: "token" | "account:<id>" | "anonymous", reason: "saved_token" | "login_profile" | "saved_without_token_no_profile" | "explicit_anonymous" }>`; the directory snapshot and `voxloomResolutionNote` include it ("submitting as anonymous guest: only entries with anonymousExecution accept; sign in with `voxloom login --server <origin>` to use granted Agents").

### 2.3 Contract test (P1-8, P1-9)
`contracts/voxloom-aerie-bridge.v1.json` (vendored copy). `cli-tui/test/voxloom-contract.test.ts`: `REMOTE_ERROR_CODES` ⊇ chat `errorCodes`; tracker code map keys ⊆ `mcp.toolErrorCodes ∪ bridge.errorCodes`; `serverInfo.name` and protocol version the tracker expects equal the JSON; when `../voxloom/docs/contracts/voxloom-aerie-bridge.v1.json` exists, it must equal the vendored copy (else `test.skip` with the reason).

## 3. Validation
- VoxLoom: `tests/chat-http.test.ts` (session/agents fields), `tests/mcp-inbound.test.ts` (waitSeconds long poll returns early on completion and times out cleanly; `submit_task.files` stored and listed; anonymous refused), `tests/control-catalog.test.ts`, new contract test; `bun run typecheck`.
- Aerie: `cli-tui/test/voxloom-advisor-mcp.test.ts` (pending result without cancel; identity/task_ref in list), `v2-voxloom-task-tracker.test.ts` (long poll request shape, code map), `voxloom-tasks-mcp.test.ts` (identities), `packages/voxloom-plugin/test/ask-agent.test.ts` (detach mode), new contract test; `cli-tui` typecheck.
- Both repos: one commit each on local `main`, pushed to `origin` (GitLab sync by the user, as before).
