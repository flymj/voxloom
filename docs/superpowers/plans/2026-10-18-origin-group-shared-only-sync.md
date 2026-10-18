# Origin group shared-only reconciliation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repair remaining full-suite failures, adapt GitLab shared-only group routing to Origin, establish a reviewed merge baseline, and deploy locally.

**Architecture:** Origin remains the canonical product tree. Preserve the unified shareSource writer and sender-based routing. Adapt GitLab 0fddf689 as an opt-in MCP-only `shareSource.sharedOnly` flag, exposed as legacy `mcp_shared_only`; never reintroduce retired intent classification. A reconciliation merge records GitLab snapshot 05846b06 as the future integration baseline after the semantic port.

**Tech Stack:** TypeScript, Bun, SQLite, existing Console and Runtime.

**Spec:** User request in this chat, GitLab 05846b06/0fddf689, and AGENTS.md group identity/delivery requirements.

## Global constraints
- Push only Origin main; GitLab reads only. Preserve unrelated worktree changes.
- Shared-only applies only to opted-in group messages. Direct chats and current account sharing retain their behavior.
- Never select a sender's personal credentials or create their task in shared-only mode, including bound/source-account senders and pending-question replies.
- Retain shared MCP authorization, write confirmation, revocation and original-group delivery. Explain insufficient scope in the original group, without automatic personal fallback.
- No production KnowLoom startup. Exercise the existing offline test with explicitly pinned trusted source and interpreter.

## Review focus
- Canonical shareSource and legacy view must round-trip and preserve sharedOnly across tool updates and confirmations.
- Bound, unbound and source-account senders take the same shared-only route; direct and mention-only behavior stay unchanged.
- Shared-only never exposes personal account status or revives an old private question.
- Switching source or withdrawing sharing revokes existing grants; ordinary account-sharing behavior is unchanged.
- A real two-parent reconciliation commit must not pretend the two product trees are byte-identical; record retained Origin changes and superseded GitLab classifier work.

## Tasks
- [x] Reproduce and repair console isolation, SQLite holder lifetime, current IME expectations and the pinned real offline KB fixture; agents own only these test domains.
- [x] Add failing Origin-native shared-only route, round-trip and Console tests before product edits.
- [x] Extend src/domain.ts, src/share-source.ts, Registry/admin/CLI adapters and the unified Console editor; route shared-only groups before private intake. Do not resurrect removed files.
- [ ] Verify focused sharing/authorization suites, typecheck, generated assets and full suite; investigate every new failure by name.
- [ ] Commit the port with original source trailers; create an explicit reconciled merge parent at 05846b06 with durable synchronization notes.
- [ ] Build and smoke-test a clean candidate, push explicit HEAD:main only, guard active runs/installed revision, back up and deploy; archive actual evidence.
