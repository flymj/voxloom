# Knowledge Sharing Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task.

**Goal:** Owners offer knowledge bases for discovery; administrators select offered resources and request existing per-group approval.

**Architecture:** Persist per-owner, per-KB discoverability independently of read grants. Owner APIs expose own resources and flags; group candidates expose offered IDs/names only. Request-time validation closes the UI bypass.

**Tech Stack:** TypeScript, Bun SQLite, existing Console DOM UI and authenticated account HTTP.

## Global Constraints

- Default discoverability is false; only self-owned KBs can be offered.
- Offers grant no content, MCP or credential access; per-group owner confirmation remains required.
- Turning off discovery does not revoke existing confirmed grants; existing revoke controls remain authoritative.
- Preserve unrelated changes and publish equivalents to both independent remotes.

## Task 1: Owner offers and request authorization

Files: knowledge offer store/service (new focused modules as needed), `src/knowledge/knowledge-shares-http.ts`, `src/storage/registry.ts`, `src/admin/admin-service.ts`, Console/CLI wiring; backend tests.

API contract: authenticated `GET /api/auth/v1/knowledge-shares/offers` returns `{kbs: Array<{kbId:string,name:string,discoverable:boolean}>}`. Authenticated same-origin `POST` to that path accepts `{kbId:string,discoverable:boolean}` and returns the updated offer. Group candidate rows add `knowledgeBases: Array<{kbId:string,name:string}>`. Only offered current owned KBs may be requested.

- [ ] Add failing persistence/default-off, owner-boundary, HTTP and filtered candidate/request tests; run focused tests to observe missing behavior.
- [ ] Implement owner-scoped offers, strict authenticated writes and current-source filtering.
- [ ] Validate pending requests at save time while retaining confirmed share echoes and withdrawal behavior; test forged/stale/unavailable choices.
- [ ] Run backend regressions/typecheck; self-review and commit only owned files.

## Task 2: Owner and administrator UI

Files: `src/admin/console/client/features/managed-knowledge/view.ts`, focused owner offer controller (new), `src/admin/console/client/features/installations/share-source.ts`, corresponding Console tests.

Consumes the Task 1 contract above. The owner control is offered only in account context for own KBs. A dedicated controller can load own offers and render the matching KB checkbox without modifying borrowed rows. Administrator checkboxes replace typed IDs; pending unavailable entries remain removable and cannot be submitted as new offers. Current confirmed grants remain separately removable.

- [ ] Add failing owner toggle and admin checkbox/private filtering tests, including source switch/load failure/disposal.
- [ ] Implement the matching owner controller and admin checkboxes with current-scope guards, error feedback and no hardcoded IDs.
- [ ] Run Console regressions and Console typecheck, inspect rendering and commit only owned files.

## Task 3: Review, integration and release

- [ ] Review Task 1 and Task 2 against the approved spec and fix concrete findings with regression tests.
- [ ] Run combined tests and default repository validation; run verify for shipped binary. Retain existing suite failures rather than claiming an all-green outcome.
- [ ] Generate shipped assets, commit and publish equivalent commits to GitLab master and Origin main with explicit refspecs.
- [ ] Verify live service configuration before deployment, preserve unrelated production files and perform read-only health checks without changing owner offers or sending group messages.
