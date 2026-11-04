# Twin solidity and background missions — implementation plan

**Spec:** ../specs/2026-11-05-twin-solidity-and-background-missions-design.md
**Rules:** one commit per slice; no schema change; do not touch the two untracked legacy docs under docs/superpowers/specs (2026-10-18-*); affected test files run alone; `bun run typecheck` must pass; console bundle regenerated once at the end.

## Slice A — Unicode trigger names (T1)
Files: `src/accounts/personal-tools/digital-twin/aliases.ts`, `digital-twin/http.ts` (legacy `aliases` zod), `digital-twin/instance-http.ts` (`aliases` zod), `src/admin/console/client/features/personal-account/twin-instance-contract.ts` (`instanceAliases`), help text in `features/personal-account/digital-twin.ts`, `docs/operators/personal-digital-twin.md`, `tests/personal-digital-twin-alias.test.ts` (+ any http/contract test asserting the old regex).
- `normalizeTwinAliases`: `/^[\p{L}\p{N}_-]{1,32}$/u` after `normalize("NFC")`; lowercase; dedupe; max 8.
- `matchesTwinAlias`: whitespace segments as today; same URL/path/email exclusions; at each `@`, prefix-compare the NFC-lowercased remainder against aliases (longest first); `before` rule unchanged; `after` must not match `/[A-Za-z0-9_@/+-]/` (and the existing `.` + alnum rule). Keep the bounded-time test green.

## Slice B — Telemetry by real facts (T3)
Files: `digital-twin/receipts.ts` (`telemetry()` + types), `digital-twin/instance-http.ts` (`twinInstanceTelemetryView`, additive optional fields), client `digital-twin.ts` (`telemetryOf`, telemetry tab rendering), `tests/personal-digital-twin-receipts.test.ts`, `tests/personal-digital-twin-instance-http.test.ts` if it asserts the view.
- Totals/groups: `triggers` (routed messages, deduped across triggers ∪ active ∪ personal_requests with `json_extract(source_json,'$.digitalTwin.twinId')`), `refused`, `tasks {active,completed,failed,cancelled}`, `replies {…10 statuses}`; keep `pending`, `active`, `messages`, `senders`, `messages24h`, `lastMessageAt`.
- Messages: add `outcome`, `reason`, `taskId`, `replyStatus`; keep `triggered` = outcome !== null.

## Slice C — Tick cost (T2)
Files: `digital-twin/composition.ts`, `tests/personal-digital-twin-composition*.test.ts`.
- In `tick()`, the first `deliveryPending` loop uses `resourcesCurrent` instead of `prepareGroup`; the `resumePending` loop keeps `prepareGroup` but with `{allowRecent:true}`.
- `prepareGroup(owner, group, options?)`: memo `Map<fingerprint, at>` of successful fresh checks; `allowRecent` within 15 s skips `refreshIssue` and uses `resources.current`. Admission (`guardTwinAdmission`, `instanceConsumer.admit`, `prepareForAdmission`, `decide`) stays fresh.
- Test: a fixture `resources` counting `refreshIssue` calls; with one awaiting_approval draft and MCP scope, N ticks → 0 refreshes; `decide(approve)` → exactly 1.

## Slice D — Background missions (B1–B4)
Files: `src/accounts/personal-tools/schedule-store.ts` (limit + list filter), `self-protocol.ts` (op, args/result schema, invocation union), `self-context.ts` (ALL/IMPLEMENTED ops, availability, 关于你自己 line), `self-schedule.ts` (`run_in_background` handler), `service.ts` (dispatch: treat like SCHEDULE_OPERATIONS incl. shared-run whitelist and digital_twin refusal), `src/executor/link-server.ts` (invocation schema), `src/executor/self-capability.ts` (tool definition, grants, result schema map), tests: `tests/personal-self-schedule.test.ts`, `tests/personal-schedule-store.test.ts`, `tests/personal-self-context.test.ts`, `tests/personal-self-capability.test.ts`; docs: `docs/operators/dingtalk.md` or the schedule section it links to.
- Store: `#activeCount(userId)` and `list(userId, {includeFinished?:boolean})`; finished := `json_extract(schedule_json,'$.kind')='once' AND next_run_at IS NULL AND last_fired_at IS NOT NULL AND NOT EXISTS pending run/delivery`.
- Handler: compute `at = new Date(now+1000).toISOString()`, timezone `Asia/Shanghai` (schedule default), destination selection per spec §2.5, `store.create(...)`, return `{schedule_id, report_to, starts_at}`.

## Slice E — `agent_self.twin_context` (T4) — after D lands
Files: `digital-twin/receipts.ts` (`ownerContext`), `self-protocol.ts`, `self-context.ts`, `service.ts`, `link-server.ts`, `self-capability.ts`, tests (`personal-digital-twin-receipts`, `personal-self-context`, `personal-self-capability`), `docs/operators/personal-digital-twin.md` (观察者 section).

## Wrap-up
- `bun run console:build`, `bun run typecheck`, affected suites, commit per slice, push `origin HEAD:main`.
