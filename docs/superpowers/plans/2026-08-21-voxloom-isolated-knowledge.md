# VoxLoom isolated workspace and static knowledge implementation plan

**Goal:** Give every conversation installation a physically isolated workspace,
import immutable KnowLoom releases without a Python runtime, retrieve only that
workspace's static evidence, and retain normalized messages for exactly 30
days.

**Design:**
`docs/superpowers/specs/2026-08-21-voxloom-isolated-knowledge-design.md`

**Method:** Implement each task test-first. Preserve the existing Runtime and
Channel boundaries, use explicit schema migrations, and commit each coherent
green task independently.

## Task 1: Add safe workspace paths and the workspace store

**Files:**

- Modify `src/config/paths.ts`
- Create `src/workspaces/workspace-store.ts`
- Create `src/workspaces/workspace-manager.ts`
- Create `tests/workspace-store.test.ts`

- [ ] Add failing tests for UUID-only paths, distinct physical roots, `0700`
      directories, `0600` databases, metadata identity, concurrent first open,
      and mismatch refusal.
- [ ] Add schema-v1 tables for metadata, retained messages, static bundles,
      static segments/terms, and query traces.
- [ ] Implement on-demand open/close with no shared connection across workspace
      IDs.
- [ ] Run focused tests and typecheck.
- [ ] Commit `feat: isolate installation workspaces`.

## Task 2: Verify and copy immutable KnowLoom releases

**Files:**

- Create `src/knowledge/knowloom-release.ts`
- Create `src/knowledge/import-service.ts`
- Create `tests/knowledge-import.test.ts`

- [ ] Build a minimal release-v2 fixture with real SHA-256 inventory and
      `store/segments.jsonl`.
- [ ] Add failing tests for valid import, idempotent re-import, unsafe paths,
      source/copy symlinks, inventory mismatch, checksum mismatch, build-ID
      mismatch, source bounds, and staging rollback.
- [ ] Implement verify -> private staging copy -> copied-byte verify -> atomic
      publish without following links.
- [ ] Persist bundle revision and import manifest only after full success.
- [ ] Run focused tests, full tests, and typecheck.
- [ ] Commit `feat: import immutable KnowLoom releases`.

## Task 3: Build and query the TypeScript lexical index

**Files:**

- Create `src/knowledge/tokenizer.ts`
- Create `src/knowledge/retriever.ts`
- Modify `src/knowledge/import-service.ts`
- Create `tests/knowledge-retriever.test.ts`

- [ ] Add failing tokenization tests for NFKC, ASCII case, identifiers, Latin
      terms, and CJK unigram/bigram output.
- [ ] Add failing retrieval tests for deterministic IDF order, document cap,
      citation identity, evidence budget, no-hit, and active-revision filtering.
- [ ] Build ordinary-SQLite terms from verified KnowLoom segments during import.
- [ ] Store bounded query traces without full query/evidence text.
- [ ] Run focused tests and typecheck.
- [ ] Commit `feat: retrieve isolated static knowledge`.

## Task 4: Retain messages and purge after 30 days

**Files:**

- Modify `src/workspaces/workspace-store.ts`
- Modify `src/dispatch/dispatcher.ts`
- Modify `src/app.ts`
- Create `tests/message-retention.test.ts`
- Modify `tests/dispatcher.test.ts`

- [ ] Add failing tests for idempotent inbound capture, canonical assistant
      capture, duplicate/restart behavior, exact expiration boundary, purge,
      bound delivered non-mentions, and disabled/unbound exclusions.
- [ ] Inject workspace services and clock into Dispatcher.
- [ ] Retain inbound after installation resolution and before eligibility
      gating; retain canonical assistant result after Runtime receipt.
- [ ] Run bounded startup and hourly purge without crossing workspaces.
- [ ] Run focused/full tests and typecheck.
- [ ] Commit `feat: retain isolated conversation history`.

## Task 5: Inject static evidence into generic Runtime requests

**Files:**

- Create `src/knowledge/context.ts`
- Modify `src/dispatch/dispatcher.ts`
- Modify `tests/dispatcher.test.ts`
- Modify `tests/runtime-host.test.ts`

- [ ] Add failing tests that one workspace receives its own cited evidence and
      another workspace with the same Agent sees none.
- [ ] Add poisoned-knowledge tests proving evidence cannot change authority,
      tools, selected Agent, or Runtime envelope fields.
- [ ] Add no-hit and retriever-failure context tests.
- [ ] Compile a bounded untrusted-reference instruction and keep Runtime input
      application-neutral.
- [ ] Run focused/full tests and typecheck.
- [ ] Commit `feat: ground replies in workspace knowledge`.

## Task 6: Add revision-checked operator commands and diagnostics

**Files:**

- Modify `src/cli.ts`
- Modify `src/doctor.ts`
- Modify `tests/cli.test.ts`
- Modify `tests/doctor.test.ts`
- Create `docs/operators/static-knowledge.md`

- [ ] Add failing CLI tests for import/list/show/disable/search and
      workspace status/purge operations.
- [ ] Reject stale revisions, inactive installations, missing releases, and
      workspace identity mismatches with secret-safe output.
- [ ] Add doctor counts/digests without paths, sender IDs, queries, excerpts,
      or provider identifiers.
- [ ] Document the offline KnowLoom release -> VoxLoom import flow and the
      no-Python runtime boundary.
- [ ] Run focused/full tests and typecheck.
- [ ] Commit `feat: operate isolated knowledge workspaces`.

## Task 7: Extend compiled and acceptance evidence

**Files:**

- Modify `scripts/smoke-compiled.ts`
- Modify `src/doctor.ts`
- Create `docs/verification/2026-08-21-slice-2-automated-receipt.md`
- Create a real-platform receipt only after an actual run

- [ ] Extend the source-free compiled fixture with two installations, one
      imported release, cross-workspace negative retrieval, retained messages,
      expiration, and restart.
- [ ] Prove the compiled process still starts no Python or sidecar.
- [ ] Run clean dependency install, VoxLoom full verification, Runtime consumer
      verification, and diff checks.
- [ ] Commit implementation before building the exact-SHA executable; generate
      the receipt as a child documentation commit.
- [ ] Record every unperformed real DingTalk observation as `NOT RUN`.
- [ ] Request code review and resolve all Critical/Important findings.
- [ ] Commit `test: verify isolated static knowledge`.

## Completion boundary

Automated Slice 2 completion does not imply DingTalk delivers passive group
traffic. A real static-knowledge answer can be tested with a direct message or
mentioned group message. Any passive non-mention accumulation claim remains
blocked until a real provider receipt demonstrates delivery.
