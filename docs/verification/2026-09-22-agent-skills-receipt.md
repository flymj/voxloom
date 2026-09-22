# Agent Skills verification receipt — 2026-09-22

## Delivered boundary

Local Agents own installed packages and select immutable `{name,digest}` refs in
revisioned configuration. CLI and console support install/list/select/remove.
Every embedded Runtime Run receives an explicit scope; empty scopes exclude
ambient Skills. Conversation, Routine, dream, announcement, coding snapshots and
children preserve identity and selected contents. Running/resumed/replayed tasks
use frozen resources. Shared Chat remains tool-free; QCA and external Aerie CLI
reject unsupported local Skill execution explicitly.

The installer uses Runtime's canonical manifest scanner and complete resource
preflight before publishing and when combining selections. Invalid metadata,
unsafe resources, over-limit packages, duplicate Runtime IDs and more than 64
selected packages fail before creating an unusable Agent revision. Replacements
preserve old pinned bytes. Agent self-install tools and curl/DWS→KnowLoom scheduled
publication are not delivered by this slice. Multi-repository work is separate.

## Verification

- **Exact `bun run verify`: PASS**, in clean paired detached snapshots.
  VoxLoom: **1639 pass, 1 skip, 0 fail**, 11283 expectations, 148 files.
  TypeScript checking, compile, source-free compiled deep doctor, two-process
  durable restart, console API and Agent Skill install/select/readback all passed.
- Runtime scoped-tool regression: 150 pass; final scope-only 20 pass. After
  extracting the shared complete validator, its four affected files produced
  **64 pass / 0 fail**, with final Runtime typecheck and diff-check passing.
  These are overlapping targeted suites, not a claim that every Runtime test ran.
- Independent review: spec PASS / quality PASS. Both discovered P2s were fixed
  and independently reproduced as rejected inputs. Reviewer boundary tests
  include 64 valid installed/selected packages and failed replacement preservation.
- Actual Runtime concurrent A/B/empty test searches, loads instructions and
  reads resources with a scripted model gateway. Same-name packages stay separate;
  the empty selection sees no ambient package. Provider networking is mocked.
- Actual browser test: install another package, preserve unsaved Agent edits,
  retain an older selected version, enable, save and reopen. Desktop/mobile
  screenshots inspected; no browser page errors. Knowledge catalog is a UI
  fixture; no live DWS or KnowLoom publication is claimed.

Initial default-timeout runs exposed cumulative CLI/deep-doctor 5-second budgets
and fixture interpreter startup exceeding two existing 1-second process budgets.
The affected tests now have explicit bounded budgets; the process timeout/kill,
streaming-order and independent 50 ms deadline assertions remain. Schema-version
assertions were migrated to 38. The final clean run above includes these fixes.

## Exact source and artifact identity

Development branches remain uncommitted. To satisfy the repository's strict
clean-source binary provenance check without merging or publishing, validation
used detached local-only snapshot commits of the complete candidate trees:

- VoxLoom: `f57a0bd80688cfb40913bfc8b509b3ced3385aec`; tree `f96863533f0221ca7f90f070b4dbee03e30c489f`;
  base `aa855222b1ed83b9ff4b0b433c09ffdffa134372`.
- Runtime: `dd1e09d696d19f886f23ae8093f2c8301d96b96f`; tree `7343e167c8f6faf49fed1fa84193b0fcc4a148aa`;
  base `36e62fe0552cd066a9e11fcb9712938104d12205`.
- Validation checkout: `/var/folders/q9/_hrs1g6x5837f47g855_7kyw0000gn/T/voxloom-agent-skills-verify-t57sjm4f/voxloom`.
- Binary: `/var/folders/q9/_hrs1g6x5837f47g855_7kyw0000gn/T/voxloom-agent-skills-verify-t57sjm4f/voxloom/dist/voxloom`.

These snapshot commits are verification artifacts, not publication commits.
No feature merge, remote push, live service restart or deployment occurred.
Both source repositories are required for building this feature. If published,
both unrelated remotes of each repository must receive equivalent changes using
their required cherry-pick workflow.

## Local evidence

- Full final gate: `/tmp/voxloom-agent-skills-clean-verify.log`.
- Snapshot identities: `/tmp/voxloom-agent-skills-snapshot.json`.
- Review: `/tmp/agent-skills-review-report.md`.
- Runtime report: `/tmp/voxloom-agent-skills-runtime-report.md`.
- Store report: `/tmp/voxloom-agent-skills-store-report.md`.
- Browser run: `/tmp/voxloom-agent-skills-visual.log`.
- Screenshots: `/tmp/voxloom-agent-skills-desktop.png`,
  `/tmp/voxloom-agent-skills-mobile.png`.
