# VoxLoom Slice 5 local administration console implementation plan

**Goal:** Ship a polished loopback-only administration console inside the same
compiled TypeScript executable, backed by the same revision-checked operations
as the CLI and covering Agent, Channel, conversation binding, installation,
knowledge, coding workspace, task attribution, and notification workflows.

**Architecture:** Extract safe result shaping and mutations into an
`AdminService`. The CLI and a new authenticated loopback HTTP server use that
service. HTML, CSS, and browser JavaScript are embedded at build time; there is
no frontend server, Node process, Python process, or direct browser database
access.

## Task 1: Shared administration service

- Create `src/admin/admin-service.ts` with overview, Agent, Channel,
  conversation/installation, coding-workspace, knowledge-summary, and task
  read/mutation operations.
- Move CLI Agent, coding-workspace, binding/lifecycle, and task operations onto
  the service without changing output contracts.
- Test revision conflicts, safe list/detail shaping, and cross-installation
  isolation.
- Commit: `refactor: share administration operations`.

## Task 2: Secure local HTTP server

- Create `src/admin/console-server.ts` and route `/api/admin/v1` to
  `AdminService`.
- Require loopback host, bearer token, allowed Origin, JSON mutation bodies,
  strict schemas, no-store responses, and safe error mapping.
- Add `voxloom console --port N` and a testable shutdown boundary.
- Test unauthorized, wrong-origin, unknown-field, ClientSecret redaction, and
  `409` revision conflict cases.
- Commit: `feat: serve secure local administration api`.

## Task 3: Embedded editorial workbench UI

- Create embedded HTML/CSS/JS assets with the approved operations-loom visual
  direction.
- Implement overview, Agents, Channels/conversations, installations, knowledge,
  coding workspaces, and tasks views.
- Implement guided create/bind flows, revision-aware forms, task detail,
  cancel/retry, polling, stale state, keyboard focus, reduced motion, and narrow
  layouts.
- Test asset security, route rendering, API interactions, and no secret
  reflection.
- Commit: `feat: build voxloom administration workbench`.

## Task 4: Browser and responsive verification

- Start the local console with fixture data and test it through a real browser.
- Capture desktop and narrow screenshots; check navigation, empty/ready/degraded
  states, form validation, mutation confirmation, conflicts, and task density.
- Fix all visual and browser-console findings.
- Commit any fixes as `fix: refine administration workbench`.

## Task 5: Compiled single-binary gate

- Extend `scripts/smoke-compiled.ts` to start the compiled console, obtain the
  fragment token from stdout, load HTML, authenticate the API, create and update
  an Agent by revision, and confirm no Python/sidecar descendants.
- Run full tests, strict typecheck, compile, compiled smoke, and diff check.
- Commit: `test: verify compiled administration console`.

## Task 6: Operator documentation and receipts

- Document `voxloom console`, loopback/token behavior, first-run flow, revision
  conflicts, task privacy, and coexistence with `voxloom serve`.
- Write a Slice 5 automated receipt with exact source/Runtime/binary identities,
  counts, screenshots, commands, and limitations.
- Keep real DingTalk provider acceptance separate and unchanged.
- Commit docs, regenerate the receipt against that commit, then commit the
  receipt alone as `docs: verify voxloom administration console`.

## Task 7: Completion review

- Review the full CLI/service/API/UI/compiled path and all untracked files.
- Classify local console acceptance separately from DingTalk live acceptance.
- Do not merge or push without explicit authorization.
