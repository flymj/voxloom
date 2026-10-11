# Common Agent Awareness Implementation Plan

> **For agentic workers:** Execute the approved design with focused parallel ownership and test-first verification.

**Goal:** Every Agent knows the host's builtin abilities and can consult internal product documentation while actual operations remain scoped to its current authority.

**Architecture:** One common awareness renderer plus embedded internal Skills. Native runs load Skills through Runtime; tool-free Chat uses a bounded embedded-document request protocol.

**Tech Stack:** TypeScript, Bun, embedded Flyclaw Runtime.

**Spec:** `docs/superpowers/specs/2026-10-11-common-agent-awareness.md`

## Global Constraints

- Preserve current ownership, grants, approval, isolation and frozen-revision behavior.
- Keep builtin packages out of user-managed catalogs; no actual secrets or account paths in product docs.
- Preserve unrelated dirty files and do not start KnowLoom.
- User explicitly authorized implementation; execute continuously without another design approval.

## Review Focus

- An unprivileged/shared/background run knows capabilities without gaining management tools.
- Plain Chat can answer product questions with no arbitrary file reads or action authority.
- Current Skill snapshot and pinned revisions never claim a hot reload.
- Embedded resources cannot be replaced by a same-name user Skill or arbitrary document path.
- Existing personal details, remote execution and resumed/cancelled runs retain their correct boundary.

## Tasks

- [x] Internal Skills: test default discovery, allowlisted reads and user-catalog separation; implement embedded product guide and self-management corrections; verify strict discovery and bundle integrity.
- [x] Common runtime awareness: test native model-visible context and actual operation availability; implement pure renderer and common injection; consolidate procedural strings and retain personal dynamic facts.
- [x] Tool-free Chat: test on-demand embedded docs, rejected arbitrary paths, silent internal protocol, cancellation and replay; implement bounded resolver and integrate the Chat branch.
- [x] Audit external adapters and internal helper calls; cover or explicitly describe their host-awareness boundary without granting local controls.
- [x] Run focused integration tests, default validation and compiled checks; independent review and fix findings; record any baseline failures separately.

## Execution record

- Work continues in the existing shared checkout because the approved earlier scheduling changes are uncommitted here. File ownership is assigned to avoid the concurrent Skill UI work.
- Root owns common renderer, native Runtime injection and dynamic self-context cleanup. Worker A owns embedded Skills and materialization. Worker B owns the tool-free Chat resolver and its focused integration. Shared Runtime edits use disjoint methods.
- Native discovery uses one exact package container per builtin; the legacy materialization export remains compatible. Builtins precede custom roots and a selected user Skill with a reserved builtin name fails closed.
- Common lists bound tool entries, not authorization decisions. Personal self-context and describe retain owner/source restrictions, with live host checks on every invocation. No management grant was added.
- Self-management documentation distinguishes native management (local path/Git sources) from personal executor management (Git-only sources and approval receipts). Both preserve current snapshots.
- External Aerie/QCA/A2A paths carry static product context only. They cannot load caller-local builtin resources without an explicit remote tool bridge; no bridge or authority was invented.
- Independent review prompted bounded handling of fenced/truncated Chat document requests and avoiding repeated awareness text on A2A continuation, preserving user input limits. Both fixes passed final focused verification.
- The reserved-name guard also runs during user Skill source inspection, installation and selection, before management can save an unusable Agent revision. Runtime admission retains its defensive guard; legacy installed files remain removable.
- A2A sends caller awareness on initial admission only, when the combined text/attachment budget permits it; task text and attachments are never truncated to fit optional context. The remote execution environment remains authoritative for its own tools and limits.

## Final focused validation

- `bun install --frozen-lockfile`: passed without lockfile changes.
- Final targeted suite: **228 passed, 0 failed, 1,363 assertions across 16 files**. Covers common awareness, embedded bundles, user Skill management, native loading/grants, Chat protocol and isolation/replay, intake, Aerie, QCA and both A2A wire fixtures. Log: `/private/tmp/voxloom-common-focused-final.log`.
- Independent review additionally validated catalog and personal Skill callers after reserved-name rejection; no unresolved review findings.
- Full typecheck (server, Console and workbench IME) and binary compilation passed after all production edits. Compiled output embeds both builtin packages.
- `bun run smoke:compiled` stops at the existing `compiled provenance is dirty` gate because this shared checkout and Runtime dependency are uncommitted. The gate was not bypassed. Log: `/private/tmp/voxloom-common-smoke.log`.
- Full `bun run verify`: **8,345 passed, 3 skipped, 5 todo, 90 failed across 506 files** in 704.62s; the command stopped at the test stage. Log: `/private/tmp/voxloom-common-verify.log`. This long-lived process began before the review fixes and while another task was editing Console/Skill browsing, so its cached modules saw intermediate states.
- Classification against fresh final-code reruns: 24 failures cleared in the 228-test focused suite; another two (a compiled account fixture during a concurrent missing export and a team ordering assertion) cleared in a 27-pass/0-fail rerun of their complete files (`/private/tmp/voxloom-common-suite-recheck.log`).
- The remaining 64 failures are 62 already recorded in the scheduling baseline (60 Console assertions, two native worker startup failures) and two Console generated-bundle/source mismatch checks still affected by the concurrent UI edits. Rechecked those two explicitly: `/private/tmp/voxloom-common-bundle-recheck.log`; did not overwrite the other task's generated UI artifact.
- Final full typecheck passed again after the concurrent source edits (`/private/tmp/voxloom-common-typecheck-final.log`); whitespace/diff checks are clean. This feature's implementation and independent review are complete; the repository-wide and release gates above are reported as not passing, not bypassed.

## Connected accounts follow-up

- [x] Register current account integrations (DWS, Aone/Code, GitHub) in a typed descriptor table; embed a hidden usage guide and per-provider references. Basic docs do not depend on a separately deployed provider bundle or login.
- [x] Project only the initiating user's connection/capability/runtime state and the captured execution routes; append host context without carrying credentials, identity, raw error or directory fields. Preserve the same per-call authority checks.
- [x] Refresh current account awareness through `agent_self.describe`, without acquiring a bridge or legacy action missing from the original dispatch. Cover shared Agent isolation and live revoke followed by blocked execution.
- [x] Avoid claiming a separate executor has the parent's provider bundle. Keep the unified common index available to native runs and documentation-only isolated Chat.
- [x] Review and repair compatibility with old executors: optional `self.describe_context` RPC, fallback only for a missing method, legacy `self.invoke` describe keeps its original shape. No handshake or dispatch version change.
- [x] Finish full-suite verification and classify remaining repository/release gates.

### Follow-up final validation

- Tests observed failing before builtin embedding and before host account injection; final core suite passed **78 tests / 408 assertions**, native/Chat suite **56 tests**, compatibility suite **64 tests / 310 assertions**.
- Real compiled executor regression: **3 passed / 25 assertions**, covering shared-Agent caller identity, revoke/describe refresh and subsequent waiting-for-account, and native route versus legacy policy. `/private/tmp/voxloom-accounts-compiled-routing.log`.
- Frozen install, full typecheck and compilation passed; Console bundle check also passed. Production changes were frozen before starting the full verify run to avoid cached intermediate modules.
- Compiled smoke was rerun outside the sandbox's process-list restriction; it reaches and stops at `compiled provenance is dirty`, since VoxLoom and the Runtime source are uncommitted. The gate was not bypassed. `/private/tmp/voxloom-accounts-smoke.log`.
- Full `bun run verify`: **8,408 passed, 3 skipped, 5 todo, 63 failed**, 80,302 assertions across 511 files, 763.85s. The command stops at its test stage. `/private/tmp/voxloom-accounts-verify.log`.
- Compared unique failure names with both earlier verification logs: **62 failures match the prior baseline** (60 Console assertions and two native worker/compiled-entry tests). The remaining failure is `tests/account-tool-boundary.test.ts`: its copied application fixture omits `src/config/skill-roots.ts`, now imported by the concurrent shared-Skill-directory change in `tenant-layout.ts`. The builtin account work does not modify that module or fixture; their changes were preserved.
- Full typecheck completed with exit 0 after all production edits (`/private/tmp/voxloom-accounts-typecheck-final.log`). Compilation completed with exit 0 (`/private/tmp/voxloom-accounts-compile.log`); compiled account regressions completed with exit 0. No lockfile/package changes; `git diff --check` passed.
- No unresolved findings in the connected-account feature review. Repository-wide and release gates above remain explicitly not passing. No commit or push was performed for this follow-up.


### Submission verification (2026-10-11)

- Reconstructed an isolated submission tree from `32ca715`, selecting only this thread's scheduling UI, common awareness and connected-account work. Unrelated shared-Skill UI, run-deadline and guest onboarding changes remain in the working checkout. Mixed generated Console output was rebuilt from the selected sources.
- Independent scope audit checked all selected relative imports and removed concurrent onboarding/unbounded-runtime documentation that depends on excluded code.
- Isolated source verification: **300 passed / 1,705 assertions** across 18 core files; **65 passed / 876 assertions** across three scheduling Console files. Full server/Console/IME typecheck and Console bundle consistency passed.
- Final builtin-document regression: **16 passed / 126 assertions**. Binary compilation passed, and the actual compiled executor passed all three initiator-isolation, account-revocation and native-route cases (**25 assertions**).
- Earlier full-suite and release-gate failures remain recorded above; focused submission checks do not claim that the entire suite is green. The user explicitly requested commit and dual-remote push with those results already reported.
