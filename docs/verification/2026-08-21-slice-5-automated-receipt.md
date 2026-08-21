# VoxLoom Slice 5 automated verification receipt

**Date:** 2026-08-21

**Local administration console status:** PASS

**Real DingTalk provider status:** NOT RUN

This receipt freezes the local console, API, browser, compiled-binary, and
single-process evidence. It does not convert local provider fixtures, request
shape tests, or screenshots into a real DingTalk claim.

## Frozen identities

- VoxLoom evidenced source revision:
  `caf0e3a6ab0b992a7ddbdff4e36315df881305ed`
- TypeScript Flyclaw Runtime source revision:
  `9df24f7e8c3f3f6462da515c1bce0992443c2965`
- Runtime `agent-core` tracked-file inventory digest:
  `27f13a648fd6af6a83e360d16eb08d8b65f7d7063a4d2d2c4177d98d4226c6d4`
- Compiled VoxLoom executable SHA-256:
  `1cf3d180481df7b776155b31ce90ba709c7a5bb985ef95bafea8284032d07bd9`
- Desktop screenshot SHA-256:
  `d100aa1ba71cc23c41136330ade360c86fbde7b0aa61af9a2f3b384e84d8c0db`
- Narrow screenshot SHA-256:
  `f3de0a1fbfc7f7c481225b8a32beb6a078b83ebaeb7671e3354a46869cefe8f4`
- Bun: `1.3.14`
- Headless Chromium used for visual verification: `149.0.7827.55`
- `dingtalk-stream`: `2.1.7-beta.1`
- `@alicloud/dingtalk`: `2.2.46`

The final compiled deep doctor reported:

```text
binaryMode=compiled
runtimeMode=in_process
voxloomSourceRevision=caf0e3a6ab0b992a7ddbdff4e36315df881305ed
voxloomSourceDirty=false
runtimeSourceRevision=9df24f7e8c3f3f6462da515c1bce0992443c2965
runtimeSourceDirty=false
runtimePack=ready
deepVerticalLoop=passed
```

The declared `file:../flyclaw-runtime/agent-core` dependency resolved to the
Runtime worktree package used by the build. Every Git-tracked package file was
compared byte-for-byte with the installed package before compilation. The
Runtime worktree contained two untracked `.bun-build` artifacts and no tracked
or other product-source changes; this build-artifact pattern is excluded by the
provenance dirty check.

## Commands and final results

From the evidenced clean VoxLoom revision:

```text
bun test
153 passed, 0 failed, 745 expectations, 18 files

bun run typecheck
passed

bun run compile
passed; one Bun executable produced

bun run smoke:compiled
passed
deep-doctor process-tree samples: 43
deep-doctor forbidden Python/sidecar descendants: 0
deep-doctor persistent descendants: 0
deep-doctor observed descendants: 0
console process-tree samples: 12
console observed descendants: 0
console forbidden Python/sidecar descendants: 0

git diff --check
passed

git status --short
clean
```

The smoke started `dist/voxloom` from a source-free working directory. The
same compiled executable ran the in-process TypeScript Runtime deep doctor and
then served the embedded console. No Python interpreter, frontend server,
Runtime sidecar, worker executable, or other persistent descendant was
started.

## Compiled console gate

The source-free compiled smoke proved:

- `voxloom console` selected a free loopback port and printed one startup URL;
- the fragment token was parsed only inside the smoke and was not printed in
  the receipt or smoke result;
- unauthenticated startup HTML loaded with a restrictive Content Security
  Policy and contained localized Chinese navigation;
- the startup token did not appear in HTML;
- the token authenticated `/api/admin/v1/overview` through a Bearer header;
- the compiled API created a reusable Agent at revision `1`;
- a revision-checked update changed the same Agent to revision `2`; and
- twelve process-tree samples observed no child process at all.

## Service, API, and security evidence

Automated tests prove that the CLI and HTTP handlers use one `AdminService` for
Agent, Channel, installation, coding-workspace, knowledge, and coding-task
operations. The browser never writes SQLite or credential files directly.

The HTTP gate proves:

- listeners other than `127.0.0.1`, `::1`, or `localhost` are rejected;
- APIs require the in-memory Bearer token;
- mutations additionally require the exact local Origin and JSON content type;
- request bodies are size bounded and unknown fields fail closed;
- responses use `Cache-Control: no-store`, no framing, no cross-origin access,
  no referrer, and a restrictive CSP;
- stale Agent, installation, workspace, knowledge, and task operations return
  safe `409 revision_conflict` responses with the current non-sensitive
  revision;
- Channel results use an explicit public shape that omits the credential
  reference and raw provider health detail;
- DingTalk ClientSecret is accepted as a write-only value and never appears in
  HTML, API results, list output, test logs, screenshots, build metadata, or
  this receipt; and
- unscoped task output contains only aggregate counts, while
  installation-scoped lists omit actor, request content, repository paths, and
  secrets.

Exact task detail remains the intentional attribution surface. It exposes the
originating actor and request together with Runtime parents and children,
events, integration state, completion-notification state, and the exact
completed or partial result and failure detail. When both are present, both are
shown.

## Operator workflow evidence

Tests and browser verification covered:

- creating and editing a reusable Agent, including `assistant` and `coding`
  capability selection and configurable limits;
- an intentionally induced stale Agent edit, with the latest state refreshed
  and the unsaved form retained for review;
- an intentionally induced task-action conflict, with the exact task reloaded,
  mutation controls withheld, and an explicit latest-revision adoption step;
- adding a DingTalk Channel without reflecting its ClientSecret;
- discovering a group, authorizing an existing coding workspace, and binding
  the group to the reusable Agent and workspace;
- one Agent definition remaining separate from the bound conversation
  installation;
- installation pause, resume, rebind, and unbind-retain commands;
- installation-scoped static bundle import/disable and dynamic candidate
  edit/confirm/reject operations through revision-checked service/API paths;
- aggregate and installation-scoped task views plus exact task detail,
  cancellation, and retry controls;
- completed and failed task detail displaying escaped result and error text;
- cancelled task detail displaying both partial result and cancellation reason,
  without offering the failed-task-only retry operation;
- enabled stopped and connecting Channels counted as needing attention while
  disabled Channels do not inflate readiness;
- bounded polling that pauses while hidden, marks stale data, backs off after
  errors, and disables mutation during connection loss; and
- token removal from browser history without local or session storage.

## Visual evidence

The browser verification ran in a real headless Chromium process outside the
product process tree. That test driver is not shipped or required by VoxLoom.
It exercised all seven top-level views, the guided create/bind flow, long mixed
Chinese/English names, the conflict state, responsive navigation, and reduced
motion. It reported zero unexpected browser-console errors.

- [Desktop workbench, 1440 × 1271](assets/slice-5-desktop.png)
- [Narrow workbench, 390 × 996](assets/slice-5-narrow.png)

The final narrow geometry recorded `scrollX=0`, a `390px` workbench beginning
at `x=0`, a closed navigation rail ending at `x=-15.2`, and keyboard focus on
the main content. Visual review found no clipped heading, leaked token, visible
skip link, overlapping navigation rail, or unresolved long-name overflow.

## Boundaries and remaining external acceptance

The following remain **NOT RUN** for this revision:

- a real DingTalk Stream direct or group callback;
- a visible DingTalk AI card with streaming updates;
- real reaction application and removal using tenant-valid emotion IDs;
- exact callback replay with provider ACK and no duplicate visible reply;
- real process restart with the same DingTalk connection;
- a real group coding task while foreground responses remain active;
- a proactive direct completion reminder to its real originator; and
- a safely exercised fallback after a permanent direct-recipient failure.

The console is Channel-extensible at the application boundary, but no Feishu
adapter is implemented or claimed. The current group fallback is textual
attribution, not a provider-native DingTalk mention.

Follow `docs/verification/live-dingtalk-gate.md` for provider acceptance. A
failed, partial, or unrun provider gate cannot be replaced by this local PASS.
Publication, merge, and deployment remain separately unauthorized.
