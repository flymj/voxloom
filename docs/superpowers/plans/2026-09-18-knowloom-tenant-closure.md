# Per-account KnowLoom closure implementation plan

> For agentic workers: use subagent-driven-development, with focused regression tests and an independent final review.

**Goal:** Complete authenticated, account-isolated knowledge access and reliable tenant lifecycle, then merge and publish the reviewed changes.

**Architecture:** VoxLoom resolves a single `{ url, token }` connection for all knowledge consumers. An independently launched KnowLoom supervisor owns per-account processes; repeated client requests are safe. Knowledge remains optional for VoxLoom installation and ordinary chat.

**Tech stack:** Bun/TypeScript, Python/Click, HTTP MCP, macOS launchd.

## Constraints

- Do not launch Python or KnowLoom from VoxLoom application processes.
- Preserve unrelated local changes, including KnowLoom's local AGENTS.md and architecture notes and Runtime's untracked task-board files.
- Tokens must not appear in API responses, model-facing content, logs, or diagnostics. The canonical token belongs to the tenant endpoint; derived Runtime transport configuration is private and must be permission-restricted.
- Explicit endpoints do not inherit managed tenant credentials.
- Work against the current KnowLoom upstream while preserving its purpose/structured-MCP changes.
- Do not restart deployed services during implementation or testing.
- Publish VoxLoom to both independent histories using separate commits; never merge those histories or force-push.

## Task 1: Authenticated connection for all query paths

Files: `src/knowledge/endpoint.ts`, `src/knowledge/knowloom-runtime.ts`, `src/knowledge/knowloom-bridge.ts`, `src/runtime/runtime-host.ts`, `src/aerie/aerie-coding-runtime.ts`, `src/app.ts`, corresponding tests.

- [x] Add failing coverage for a managed endpoint with empty settings and an authenticated MCP; assert actual Runtime tools are registered and callable.
- [x] Pass the resolved connection through Runtime and Aerie, including bearer headers and credential-sensitive cache invalidation.
- [x] Cover token rotation, endpoint removal/failure, explicit endpoint override, private persistence, and redaction.
- [x] Verify two accounts cannot read each other's catalog or use the other's bearer token.

## Task 2: Supervisor lifecycle

Files in KnowLoom: `knowloom/core/supervise/`, `knowloom/cli/supervise.py`, MCP auth and CLI files, `tests/test_supervise.py`, `tests/test_mcp_http_auth.py`.

- [x] Preserve both sides of the pending CLI/upstream conflicts.
- [x] Reproduce concurrent ensure, ensure/stop, startup failure, and SIGTERM cleanup in tests.
- [x] Serialize per-account lifecycle; prevent old requests from stopping replacement children and prevent close from creating new children.
- [x] Shut down HTTP outside its serving thread, close children reliably, and remove stale published endpoints on stop/failure.
- [x] Keep disabled accounts stopped across supervisor restart; use explicit desired-state ownership instead of inferring enablement from a directory alone.
- [x] Run focused tests, the Python suite, and package validation with verified imports.

## Task 3: Client lifecycle and optional deployment

Files: `src/knowledge/supervise-client.ts`, `src/accounts/http.ts`, `src/admin/console-server.ts`, `src/channels/workbench/adapter.ts`, `deploy/launchd/`, relevant tests.

- [x] Add regressions for supervisor outage during registration, coalesced reconciliation, disabling, and shutdown.
- [x] Keep background knowledge reconciliation separate from account-worker health and startup; bound requests and avoid stale enabled snapshots.
- [x] Make launchd supervisor installation opt-in; validate its executable/port only when requested and keep credentials out of plists.
- [x] Test rendered commands using temporary launchctl/plutil fixtures without touching user services.

## Task 4: Review, validation, and publication

- [x] Independently review the complete cross-repository diff and fix actionable findings.
- [x] Run frozen Bun install, full tests, typecheck, compile, and compiled smoke from clean committed sources. Isolate unrelated proxy settings in the general suite, and separately prove zero proxy traffic under hostile proxy settings.
- [x] Run a real local two-tenant supervisor/MCP integration against temporary data, with deterministic knowledge fixtures and no external model calls.
- [x] Update design/verification documentation with actual evidence and limitations.
- [x] Commit only task-owned paths, merge task branches into master, and perform non-force pushes with explicit refspecs.
- [x] Prove local/tracking/remote SHA parity for KnowLoom and both VoxLoom/Runtime/Aerie publication lines.

## Shared Runtime transport follow-up

Independent review reproduced credential forwarding through inherited proxies on Bun 1.3.14, including native fetch and node:http. The closure therefore also updates the canonical TypeScript Runtime: a direct loopback HTTP helper using pinned npm Undici (the explicit package subpath), no redirects, bounded cancellation, and consumer regression coverage. VoxLoom shares that helper for bridge and supervisor requests. Runtime remote provider transport is unchanged. The Runtime task branch incorporates current upstream MCP sessionless/fallback work before applying this fix; its unrelated task-board files remain outside the change.

## Completion evidence

See [the closure receipt](../../verification/2026-09-18-knowloom-tenant-closure-receipt.md) for source identities, actual test counts, clean compiled smoke, seven-target publication parity, and baseline limitations. The required Aerie consumer follow-up changes only `cli/bun.lock`; its installed consumer, source CLI, and related tests pass. Runtime full-suite failures and Aerie compiled startup SIGKILL were separately reproduced on untouched baselines and were not represented as passing gates.
