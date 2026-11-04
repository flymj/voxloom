# VoxLoom agent path that Aerie calls — gap analysis (read-only)

Date: 2026-11-05 · VoxLoom `687aba83` (local main) · Aerie checkout `/workspace/fly-family/aerie` (same day) · No code changed.

Aerie reaches a VoxLoom Agent over **two independent surfaces**. Both exist and are tested; they differ sharply in what the Agent can actually do when called.

| | Path A — Chat "advisors" | Path B — MCP task tools |
|---|---|---|
| Transport | HTTPS JSON + SSE, `/api/chat/v1/*` | stdio JSON-RPC bridge (`voxloom mcp serve`) → HTTPS `/api/mcp/v1` |
| Credential | `vlu_` user token (14 d) or auto-issued `vlg_` guest token | `voxloom login` cookie profile → mcp-scoped bearer; `--account` / `--anonymous` / `VOXLOOM_MCP_TOKEN` |
| What runs | a **tool-less** model completion in a dedicated chat worker, 10 min cap, whole reply at once | a full personal task (tools, KB, MCP, skills, approvals, artifacts), durable, asynchronous |
| Aerie tools | `aerie_voxloom`: `list_advisors`, `consult`, `history` | `voxloom_tasks_<host>_<hash>`: `submit_task`, `get_task`, `task_events`, `reply_task`, `cancel_task`, artifacts, … |

## 1. Path location (VoxLoom side)

| File | Role |
|---|---|
| `src/chat/http.ts` | Path A HTTP: `/session`, `/agents`, `/rooms`, `/rooms/direct`, `/rooms/:id/messages` (GET/POST, `Idempotency-Key`), `/rooms/:id/messages/:mid/cancel`, `/rooms/:id/notices`, `/live` (SSE), `/tasks`. Session advertises `replyCorrelation:true`, `tokenStreaming:false`, `toolExecution:false`. |
| `src/channels/workbench/adapter.ts:735` | Mounts `ChatHttp` in `serve` whenever account workers exist. **Not gated by `channel:chat`** (that flag only registers the chat channel adapter in `app.ts:1069`). |
| `src/chat/coordinator.ts`, `src/chat/worker-client.ts`, `src/channels/chat/run-context.ts` | Path A execution: queued → dispatched to a chat worker, polled, failed after 10 min (`coordinator.ts:86`); prompt states "You have no tools or Agent-execution capability" (`run-context.ts:77`). |
| `src/chat/directory.ts`, `src/chat/store.ts` | Agent visibility (`pzoneAccess` off/registered/public), direct-room reuse per (account, Agent), reply correlation `triggerMessageId`, guest tokens. |
| `src/mcp/inbound/http.ts` | Path B transport: stateless Streamable-HTTP JSON-RPC on `/api/mcp/v1` (POST only, bearer only, 413/415 guards, anonymous initialize with recovery code). |
| `src/control/catalog.ts`, `src/control/execute.ts` | Path B tools (≈70) and execution; task tools: `submit_task{agent, input≤64000, idempotencyKey, teamId?, teamRevision?}`, `get_task`, `list_tasks`, `task_events{after,limit}`, `list_task_artifacts`, `get_task_artifact` (≤1 MiB), `reply_task`, `cancel_task`, `approve_task`, `revoke_task_receipt`. Error codes: `not_found`, `revision_conflict`, `invalid_arguments`, `unavailable`, `auth_required`, `not_granted`, `anonymous_execution_required`, `idempotency_conflict`, `confirmation_required`, `payload_too_large`, `internal_error`. |
| `src/accounts/personal-tools/mcp-entry-store.ts` | Publication entries (`granted`/`registered`/`public`, `anonymousExecution`, shared capabilities, shared KB refs) that make an Agent callable by another principal. |
| `src/cli/mcp-bridge/{command,session,stdio,login}.ts` | `voxloom mcp serve --server ORIGIN [--account ID | --anonymous]` stdio bridge used by Aerie as the Runtime MCP child; `voxloom mcp profiles --json` read-only profile discovery; `relogin_required` on identity mismatch. |
| `src/cli/my/commands.ts` (`my discover`, `my task …`) | CLI directory Aerie shells out to for task-Agent metadata (`ref`, `handle`, `entry`). |
| `skills/voxloom/references/remote.md` | The contract Aerie's bundled skill ships to the model (handles, `ref`, async `submit_task`, "end the turn", management tools). |
| `src/accounts/personal-tools/a2a-server.ts` | Inbound A2A (`/a2a/agents/:id`, agent card, JSON-RPC `SendMessage`). **Not used by Aerie** (no `/a2a/` or agent-card reference in the Aerie checkout); gated by feature `a2a`. |

## 2. Aerie-side callers

| File | Role / behaviour |
|---|---|
| `packages/voxloom-plugin/src/client.ts` | `VoxLoomChatClient`: 10 s per request (`cancel` 5 s), `redirect:"error"`, error codes whitelisted (`REMOTE_ERROR_CODES`) so echoed credentials never surface; `live()` SSE with `last-event-id` cursor; `tasks()` tolerates 404. |
| `packages/voxloom-plugin/src/ask-agent.ts` | `askVoxLoomAgentWithPlugin`: requires `capabilities.replyCorrelation`, opens the direct room, snapshots existing messages, sends with a fresh UUID idempotency key, **replays the same key once** on an uncertain send (`VoxLoomAdmissionUnknownError` if still unknown), waits on live frames + polling for a reply whose `triggerMessageId` matches, 10 min 30 s deadline, per-Agent serial queue, **targeted cancel in `finally`** when no answer (`VoxLoomCancellationUnknownError` if cancel fails). |
| `packages/voxloom-plugin/src/index.ts` | Credential model: `token` bearer, `cookie` (non-browser), or auto-claimed `vlg_` guest token from `/session`; `setCredential` resets cursor and guest identity. |
| `cli-tui/src/adapter/v2/voxloom-advisor-mcp.ts` | Loopback MCP server `aerie-voxloom-advisors` (random bearer, refuses `Origin`, 32 concurrent calls, 270 s per call, SSE response so Runtime disconnect aborts exactly one remote message). Unknown admission/cancellation returned as a **successful** tool result with `retry_safe:false` so the model sees uncertainty. |
| `cli-tui/src/adapter/v2/voxloom-directory.ts` | Per-server plugin instances, single-flight guest bootstrap, snapshot of advisors + task Agents, `ask`/`history`; errors reduced to `Authentication required (401/403)` / `VoxLoom request failed (status)`. |
| `cli-tui/src/adapter/v2/voxloom-tasks-mcp.ts` | Builds one Runtime MCP server per VoxLoom origin: `[voxloom, mcp, serve, --server, ORIGIN, (--account ID | --anonymous)]`, `timeout:300`, explicit empty `VOXLOOM_MCP_TOKEN`/`ORIGIN` env unless a saved token wins; canonical origin check (http only for loopback); `readVoxLoomTaskDirectory` shells `voxloom my discover --json` (15 s); `resolveVoxLoomTaskMentions` for `@owner:Agent`. |
| `cli-tui/src/adapter/v2/voxloom-task-tracker.ts` | Observes `*_submit_task` calls, extracts `taskId`, later spawns a one-shot bridge child to `get_task`; maps `relogin_required`/`forbidden`/`not_found`/`token_expired`/`token_revoked` to `credential_unavailable`; 8 MiB stdout cap. |
| `cli-tui/src/upstream/prompt/host-note.ts` | Host note injected beside the user text: exact `service + ref (+ entry)` for each mention; unresolved handles must be asked, never guessed. |
| `packages/cline-bridge/src/voxloom-commands.ts`, `voxloom-discussion.ts`, `voxloom-push.ts` | Desktop bridge `/voxloom` commands (connections, directory, discussion, robot push). Robot push is a separate confirmed flow (`push_intent` envelope, `vlu_` token with `robot_push:initiate`). |
| Tests | Aerie: `packages/voxloom-plugin/test/*` (16), `cli-tui/test/voxloom-advisor-mcp.test.ts` (4), `v2-voxloom-*` (9 files), `voxloom-tasks-mcp.test.ts`. VoxLoom: `tests/chat-http.test.ts` (13), `tests/mcp-inbound.test.ts` (31, incl. "voxloom login then voxloom mcp serve works end to end", anonymous public entry, group grant), `tests/mcp-entry-*.test.ts`. Last cross-repo receipt: Aerie `docs/validation/2026-10-17-voxloom-advisor-capabilities.md`. |

## 3. Gaps, ranked

### P0 — the advisor path does not call the Agent people configured

1. **`consult` never runs the Agent's tools, knowledge or MCP.** Path A executes a tool-less completion (`toolExecution:false`; `run-context.ts:77`); `docs/operators/chat.md` states project execution, background tasks, KB/MCP and self tools are "尚不开放给直连用户". Yet `aerie_voxloom.consult` tells the model "The advisor has its own LLM and may use its own tools" (`voxloom-advisor-mcp.ts:12`). A VoxLoom Agent with a knowledge base or MCP servers answers from its instructions alone. Contract asymmetry between what Aerie promises and what VoxLoom runs. Fix direction: either route `consult` through a personal task (Path B) when the caller is signed in, or make the tool description and `list_advisors` state "instructions-only, no tools/knowledge" and surface `toolExecution` from `/session`.
2. **Two directories, two identities, no bridge between them.** Advisors come from `/api/chat/v1/agents` with a `vlu_`/guest token; task Agents come from `voxloom my discover` with the login cookie profile. The same VoxLoom Agent appears twice (`label` vs `@owner:Agent` handle, `ChatAgent.id` vs `ref`) with different reachability rules (`pzoneAccess` vs publication entry/grant). A model that consulted an advisor cannot continue that work as a task, and vice versa. No shared id, no "this advisor is also callable as task ref X" hint.
3. **Reply-correlation deadline mismatch is only tolerated, not negotiated.** VoxLoom fails a chat run at exactly 10 min (`coordinator.ts:86`); Aerie's `ask-agent` waits 10 min 30 s; the advisor MCP call aborts at 270 s and the Runtime server timeout is 280 s. A consult that needs more than ~4.5 min always ends as `advisor_request_failed` from the model's point of view even though VoxLoom keeps running up to 10 min, then cancels on `finally`. Wasted model usage and a confusing outcome; no `expected_seconds` or long-poll handshake.

### P1 — correctness and operability holes on the working paths

4. **Path B completion is pull-only from Aerie.** `voxloom-task-tracker.ts` learns of completion by spawning a bridge child and calling `get_task` once; `task_events` is documented "do not poll in a loop"; `remote.md` promises "Aerie's host watches the task in the background and injects a completion notice". There is no server-side push (`/live` exists only for Chat). Long tasks surface late or not at all if the tracker's retry budget is exhausted; the retry policy lives only in the tracker code, undocumented.
5. **Credential lifetimes and re-login are not propagated.** Chat `vlu_` tokens expire after 14 days; the mcp profile cookie is per-origin and any mismatch yields `relogin_required` (`session.ts:17`). Aerie collapses all of this into `credential_unavailable` / `Authentication required (401)` with no instruction to run `voxloom login` again, and the saved connection keeps the dead token until a human edits it. No proactive expiry check at adapter start.
6. **Anonymous/guest execution is a silent downgrade.** `voxloomTasksMcpConfig` emits `--anonymous` whenever a saved connection has an empty token and no profile exists; `submit_task` then only works for entries with `anonymousExecution:true` and returns `anonymous_execution_required` otherwise. The advisor directory likewise falls back to a guest token that can see only `public` Agents. Neither path tells the person they are operating as a guest. Operationally this looks like "my Agent is missing".
7. **`submit_task` carries text only.** Input ≤ 64 000 chars, no attachments, no repository/working-set reference, no structured context; artifacts flow back (≤ 1 MiB) but never in. Aerie code reviews or file-heavy requests have to inline content or point at paths the VoxLoom Agent cannot read.
8. **Error vocabulary is not shared.** VoxLoom chat returns `ChatError` codes (`agent_unavailable`, `account_required`, `origin_rejected`, `push_intent_*`, `chat_unavailable`); the Aerie client whitelists a fixed set (`REMOTE_ERROR_CODES`) and maps everything else to `request_failed`. `agent_unavailable` (an Agent withdrawn or set to `off`) is **not** in the whitelist, so the most common operational refusal reaches the model as a generic failure. On Path B the tracker's code list (`token_expired`, `token_revoked`, `unauthorized`) does not match VoxLoom's actual `toolError` codes (`auth_required`, `not_granted`, `revision_conflict`, …); only `relogin_required`/`forbidden`/`not_found` overlap.
9. **No end-to-end test that crosses the repository boundary on today's revisions.** VoxLoom's `mcp-inbound` suite drives the real `voxloom mcp serve`; Aerie's suites use fixtures and recorded shapes. The last joint receipt is 2026-10-17 (Aerie `ddbbc898` / VoxLoom at that time); VoxLoom has since changed the control-plane catalogue (memory tools, agent exports, knowledge shares, `run_in_background`) without an Aerie-side contract check. Nothing pins the `serverInfo.name`/protocol version Aerie's tracker parses.

### P2 — documentation, hygiene, dead ends

10. **Three overlapping Aerie integrations with different vocab.** Advisors (`@voxloom:` labels, cline-bridge discussion), tasks (`@owner:Agent` refs), and the robot push flow each have their own resolver, directory and docs (`docs/design/voxloom-advisors.md`, `remote.md`, `2026-09-28-voxloom-robot-push-plugin.md`). `legacy-discussion.ts` is retained "for historical replay only". No single operator page explains which one to use.
11. **`/api/chat/v1/tasks` board is a stub** (`listTasks` optional; `tasks()` tolerates 404; VoxLoom test "task board is empty until a host supplies cards"). Aerie's `board()` exists but nothing feeds it.
12. **`channel:chat` naming confusion.** README lists `channel:chat` as a feature switch, but Path A's HTTP is served by the Workbench adapter regardless; the flag only affects the chat channel adapter/dispatcher path. Operators reading the README will believe Path A is off in default builds.
13. **Inbound A2A is a parallel, unused door.** `a2a-server.ts` (feature `a2a`) exposes the same Agents via agent cards and `SendMessage`; Aerie does not use it, and its authority model (API key) is separate from both Path A and Path B. Either Aerie adopts it or it stays a maintenance cost with no caller.
14. **Chat `limit` query is unbounded in the client contract** (`messages?limit=50` hard-coded; server parses `Number(limit)`), and the advisor `history` truncates bodies at 4 096 chars with a `truncated` flag but no way to fetch the rest.
15. **Docs drift.** `remote.md` says `submit_task` continues "without the MCP connection" and that Aerie injects a completion notice; `chat.md` says tool execution is not open to direct users; neither document references the other or states which path `@owner:Agent` versus `@label` takes.

## 4. Status (2026-11-05, same day)

P0-1…P0-3 and P1-4…P1-9 were addressed per `2026-11-05-voxloom-aerie-call-path-fixes-design.md` (VoxLoom: chat session/agent facts, `get_task`/`task_events` long poll, `server_info` credential, `submit_task.files`, executable bridge contract; Aerie: instructions-only `consult` with `task_ref` hand-off and pending results, long-polling tracker with VoxLoom's real error codes, identity and remedy visibility, vendored contract test). P2 items remain open.

## 5. Readiness judgment

Path B (`voxloom mcp serve` → `/api/mcp/v1` `submit_task`) is production-usable with documented limits, while Path A (`aerie_voxloom.consult`) is reliable as transport but calls a tool-less shadow of the Agent, so the "Aerie calls a VoxLoom Agent" story is only half true until `consult` is either rerouted through tasks or honestly labelled.
