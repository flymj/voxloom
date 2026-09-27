# Robot Delivery Targets Implementation Plan

**Status:** V0–V9 implemented and independently reviewed (2026-09-27). Review fixes: host grants only for human senders (PZone/Chat bots, unknown senders and Workbench team delegations excluded; owner surface = local Workbench operator); stricter intent anchor (name/alias ≥2 chars, ASCII whole-word; a push verb needs 群/机器人); the host, not the model, sends the requester the exact content and confirmation code; robot rows with an expired lease dead-letter as outcome_unknown instead of resending; disabled robots are not claimed; only pre-send failures are transient; public-HTTPS link checks cover trailing dots, IPv6 literals and special IPv4 ranges; titles and body links sanitized; grants pruned after 14 days. Open: console UI views, live DingTalk gate and the five pending measurements (V10), `bun run verify`.

> **For agentic workers:** Implement slice by slice, test-first. Each slice ends with `bun run typecheck` and the slice's tests green. The full `bun test` runs at the end and is compared against the pre-change baseline. Do not commit or push. The owner reviews the change first and then submits it to both remotes per `AGENTS.md`.

**Goal:** Deliver the design in [2026-09-27-robot-delivery-targets-design.md](../specs/2026-09-27-robot-delivery-targets-design.md):

- DingTalk custom robots become first-class announcement delivery targets.
- Agents are bound to robots explicitly.
- A narrow, Agent-aware `robot_push` host capability queues requested pushes through the announcement pipeline.

**Architecture:**

| Concern | Where |
|---|---|
| Robot protocol, rendering, credentials, store, broker, host capability provider | new `src/notify/` module |
| Delivery | announcements gain a `robot` target kind; a robot sink is added beside the existing channel sink |
| Robot rate limit | a SQLite sliding window, checked inside the announcement claim transaction |
| Agent identity for tool calls | Flyclaw Runtime host capability binding (`@aerie/agent-core` 0.1.7); VoxLoom persists a run grant keyed by `client_request_id` |

**Dependency:** `../flyclaw-runtime/agent-core` at 0.1.7 (Host Capability Providers). It is in the owner's working tree and not yet published.

## Global constraints

- Webhook credentials exist only in the 0600 credential store, never in the registry, events, logs, API responses or tool results.
- Nothing about robots enters `agents` or `agent_revisions`. Editing an Agent, pinning a revision or running `host_skills.enable` never touches bindings.
- Registry migrations are forward-only, with one step 42 → 43. Historical migration steps are not edited.
- Host grants (`host_skills` and `robot_push`) are attached only to runs triggered by a human: conversation turns and coding tasks started from them. Dream, observer, team, routine, announcement-draft and chat runs never receive them.
- The robot rate limit holds across Agents and processes: no more than `rate_per_minute` sends in any 60 s window.
- Message bodies are never truncated after the requester has seen them.

## Slice V0: host grants only for human-triggered runs

Files: `src/runtime/runtime-host.ts`, `src/runtime/coding-task-runtime.ts`, `src/dispatch/dispatcher.ts`, `src/coding/task-runner.ts`.

- [x] Add a `HostRunGrant` type: `{ source: "conversation" | "coding_task"; sourceId; installationId; senderId; senderDisplayName; requestText }`.
- [x] Add an optional `hostGrant` field to `GenericRunInput` and `CodingRuntimeTaskInput`.
- [x] The dispatcher sets `hostGrant` only for the human conversation turn. The task runner sets it for coding tasks, using the task's installation, actor and request.
- [x] `#hostSkillBinding` returns `undefined` unless `hostGrant` is present.
- [x] Tests: a dream run and a routine run carry no host Skill binding; a conversation turn and a coding task keep it.

## Slice V1: robot protocol and rendering

Files: `src/notify/dingtalk-robot.ts` (new), `tests/notify-dingtalk-robot.test.ts`.

- [x] Signing (openssl vector), the signed URL, and a send built on `createDingTalkFetch` (IPv4).
- [x] Classify `errcode`:

  | Outcome | Cause |
  |---|---|
  | `delivered` | success |
  | `transient` | failure before the request was sent, `errcode -1`, or a non-JSON response |
  | `throttled` | `errcode 410100` |
  | `robot_rejected` | signature, keyword, IP or token errors |
  | `outcome_unknown` | timeout after the request body was sent |

- [x] Renderer: no links produces `markdown`; one link produces a single-button `actionCard`; two or three links produce a multi-button `actionCard` with `btnOrientation=0`. The title is repeated in the `actionCard` text.
- [x] Markdown subset sanitizer:
  - Keep headings, bold, quotes, lists and links.
  - Convert tables into key: value lists, and fenced code into quoted lines.
  - Drop HTML and images.
- [x] The attribution footer includes the keyword when the robot uses keyword mode.
- [x] Link validation: HTTPS only, no userinfo, no loopback, private or link-local literal, no `.local` or `localhost` host.
- [x] A body limit constant. Oversize is rejected, never truncated.

## Slice V2: structured credentials

Files: `src/notify/robot-credentials.ts` (new), `src/secrets/credential-store.ts`.

- [x] `notify-robot:<robotId>` holds `{schemaVersion:1, accessToken, secret?, keyword?}`.
- [x] `redactionSecrets()` also emits each string field of structured JSON credential documents.
- [x] Tests: round trip, a malformed document, and redaction of each field.

## Slice V3: Registry v43

Files: `src/storage/registry.ts`, `tests/notify-robot-registry.test.ts`.

- [x] New tables:
  - `notify_robots`
  - `notify_robot_sends`
  - `agent_robot_bindings`
  - `robot_push_grants`, keyed by `client_request_id`, recording the agent, source, installation, sender and request text
- [x] Rebuild `agent_announcement_events` so it accepts the new event types. Keep `sequence` values and the AUTOINCREMENT cursor.
- [x] Rebuild `agent_announcements` with the added columns:
  - `origin`
  - requester fields
  - `source_*`
  - `intent_anchor`
  - `confirm_code`
  - `expires_at`
  - status values `expired` and `cancelled`
- [x] Rebuild `agent_announcement_delivery_schedule` with the added columns:
  - `target_kind`
  - `binding_id`
  - `robot_id`
  - `destination_key`
  - conversation columns become nullable
  - `UNIQUE(announcement_id, destination_key)`
- [x] Tests: upgrading an existing announcement database keeps its rows and events, and the projection rebuild is identical afterwards.

## Slice V4: robot and binding services

Files: `src/notify/robot-store.ts` (new), `src/admin/admin-service.ts`.

- [x] Robots: add, rotate, enable/disable and remove, with revision checks and `registry.audit`. `token_fingerprint` is unique, and removing a robot deletes its credential.
- [x] Bindings: bind, unbind, update the confirmation mode and quotas, and report the informed-consent data (number of affected conversations, including those auto-bound through a channel default).

## Slice V5: generalize announcements

Files: `src/announcements/model.ts`, `src/announcements/store.ts`, `src/admin/admin-service.ts`, `src/announcements/draft-service.ts`.

- [x] Targets become a union of `conversation` and `robot`. Old events without a `kind` replay as conversation targets.
- [x] `listAnnouncementTargets` returns conversations plus bound robots. `createAnnouncementDraft` accepts a `targets` list and keeps accepting `installationIds`.
- [x] Agent requests:
  - `createAgentRequest` either queues directly or creates a confirmation draft with a code and a 30 min expiry.
  - The requester confirms or cancels by code, and only the same installation and sender may do so.
  - Expiry is enforced by the scheduler tick.
- [x] Quota queries: hourly per requester, daily per binding.

## Slice V6: throttle in the claim

Files: `src/announcements/store.ts`, `tests/announcement-robot-throttle.test.ts`.

- [x] The claim runs in an immediate transaction.
- [x] A robot row is skipped while its robot is suspended, blocked, or at its rate limit. A robot row whose robot was removed is still claimable, so it can be dead-lettered.
- [x] Claiming a robot row reserves one send in the window. When a row is deferred because of the throttle, `available_at` moves to the next slot and the attempt does not count.
- [x] Tests:
  - two bindings on one robot
  - a throttled robot does not block a conversation row
  - two stores on one database file
  - 410100 cooldown

## Slice V7: sinks and outcomes

Files: `src/announcements/scheduler.ts`, `src/notify/robot-sink.ts` (new).

- [x] Route each target to its sink by kind.
- [x] The robot sink rechecks the binding, the agent, the robot being enabled and the credential generation. It renders, sanitizes with `PublicPathPolicy` and redaction, and sends.
- [x] New outcomes:

  | Outcome | Handling |
  |---|---|
  | `throttled` | robot blocked for 10 min plus jitter; the row is rescheduled without counting an attempt |
  | `robot_rejected` | the row is dead-lettered and the robot is marked `suspended` |
  | `outcome_unknown` | the row is dead-lettered with a flag |

- [x] On `agent_request` delivery, record the push in the origin conversation's memory. On a dead letter, send a best-effort notice to the origin conversation.

## Slice V8: `robot_push` host capability

Files: `src/notify/robot-push-broker.ts` and `src/notify/robot-push-provider.ts` (new), `src/runtime/runtime-host.ts`, `src/dispatch/dispatcher.ts`, `src/app.ts`.

- [x] Provider `voxloom.robot-push`, namespace `robot_push`, with operations `list` and `send {robot, title, text, links?}`.
- [x] Before submitting, the runtime host persists the `robot_push_grants` row for the run. It attaches `hostCapabilityBinding` only when the run has a `hostGrant` and the Agent has at least one enabled binding. It appends the instruction that lists the Agent's robots.
- [x] The broker resolves the grant by `client_request_id` and uses `(run_id, call_id)` as the command id.
- [x] The broker also:
  - resolves the robot by name, alias or ID
  - checks the intent anchor (robot name, alias or push verb in the triggering human text), where owner workbench runs and bindings set to `always` override the default
  - enforces quotas and validates links
  - creates the agent request
- [x] The dispatcher handles `确认推送 <code>` and `取消推送 <code>` before calling the Runtime.

## Slice V9: CLI, API and doctor

Files: `src/cli.ts`, `src/admin/console-server.ts`, `src/doctor.ts`.

- [x] CLI:
  - `robot add|list|show|rotate|enable|disable|remove|test`, with credentials read from files only
  - `robot bind|unbind|policy`
  - `announcement draft --targets installation:ID,robot:ID`
- [x] Console HTTP API routes for robots, bindings, and robot targets on announcements.
- [x] Doctor: missing credential, generation mismatch, suspended robot. (Bindings are deleted with their robot, so a binding to a missing robot cannot exist.)
- [ ] The console UI views (robot list, binding panel) follow in the console redesign. The API added here is what that UI will use.

## Slice V10: verification

- [x] `bun run typecheck` and the full `bun test` compared against the baseline (no new failures).
- [ ] Run `bun run verify` (compile plus compiled smoke) when the environment allows.
- [ ] Live gate (`VOXLOOM_NOTIFY_GATE=1`), sent through the scheduler: `markdown` plus single- and multi-button `actionCard`, recording the five pending measurements from the spec.
- [x] Update `README.md` and `CHANGELOG.md`, and add `docs/operators/robot-delivery.md`.
