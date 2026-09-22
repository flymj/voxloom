# Agent-owned skills and autonomous work

## Accepted direction

Each Agent owns a persistent skill directory. Operators choose which installed
skills empower that Agent. The same Agent identity must retain its skills
across conversations and scheduled jobs. The user also wants future self-service
skill installation and periodic curl/DWS collection into knowledge bases.

The first implementation delivers Agent-owned installation, explicit selection,
and actual Runtime isolation. Subsequent delivery adds self-installation tools
and knowledge-refresh jobs on this foundation. Multi-repository work remains
specified in `2026-09-22-multi-repository-tasks-design.md`.

## Ownership and selection

Store packages at `<voxloom-data-dir>/agents/<agentId>/skills/<name>/SKILL.md`.
For account workers the data directory is already account-owned. Resolve roots
from the active data directory and immutable Agent ID, never the operator HOME,
display name, conversation path, or model-supplied filesystem destination.

Installation and enablement are separate. Store selected `{name, digest}` package
references in the revisioned Agent configuration. Old Agents default to an empty selection.
Each selected name must refer to a valid installed package; selection changes
create a new Agent revision. Store immutable package copies at
`agents/<agentId>/skill-snapshots/<digest>/<name>/`; pinned revisions and queued
jobs resolve those exact bytes even after the installed package is replaced.
Different Agents may install different packages
with the same name. Package installation never registers an Agent directory as
a shared Runtime skill root.

Reuse the existing `voxloom skill` entrypoint with explicit `--agent ID` for
Agent-owned list, install, and removal. Keep the existing unscoped operator CLI
compatible. Agent configuration and the console expose the selected skills.
Reject removal of an enabled package until its selection is cleared. Existing
Run snapshots remain available after package replacement or removal.

## Run contract

Every tool-capable Agent Run passes an explicit skill scope to Runtime. The
scope selects only that Agent's enabled packages. Empty scope means no skills;
it never falls back to process HOME, shared roots, sibling Agents, repository
skills, or a Steering base. Keep Skill scope separate from Steering memory.

Runtime validates the request, discovers the selected packages, freezes their
instructions and resources, and persists the snapshot with the Run. Execution,
children, resume, and replay read that snapshot. A new Run using the latest
Agent revision sees newly selected content; pinned revisions and already
admitted Runs keep their old content. Skill scope
participates in request identity and cannot be replaced on a replay.

VoxLoom passes the selected revision's scope through conversation and Routine
execution, and through supported coding executors. Unsupported external
executors reject a nonempty selection explicitly until their contract supports
it. They must not silently ignore selected skills or install them globally.
Shared Chat remains completion-only: selection is visible in management, but
scripts and tools are not enabled through this change. Its limited execution
mode must be visible rather than falsely reporting executable skill support.

Skills supply instructions and resources, not additional command or network
permissions. Catalog isolation is enforced by Runtime; it must not be presented
as OS filesystem isolation between Agents sharing an account process.

## Installation lifecycle

Validate names and packages before replacing anything. Reject path traversal,
symbolic links escaping the package, malformed manifests, and excessive package
sizes. Stage a complete copy, then publish it atomically. Failed validation or
replacement preserves the previously installed package. Retain source identity
and content digest for inspection.

The future Agent install tool calls the same installer with a Host-bound Agent
identity. A model cannot select another Agent or widen its command permissions.
Self-install policy is per Agent: disabled or enabled for configured sources.
Within enabled policy, installation and activation need no per-run operator
confirmation. Credentials remain account-managed references outside SKILL.md.

## Scheduled knowledge refresh

Reuse Routine/Job persistence. Extend it with a separately authorized collection
execution profile and an explicit knowledge target. A collection task must not
need a code repository to execute curl or DWS. The intended flow is source read,
staging, deduplication/validation, KnowLoom-owned build/publish, then a query check.
Keep source cursor/content digest and KnowLoom job/build receipts so retry does
not duplicate imports. Failed refresh keeps the previous published release.
Do not merge private conversation memory into shared knowledge implicitly.

## Verification

- Two concurrent Agents using the same Runtime and same skill name receive
  different packages, and neither discovers the other's disabled/private skills.
- An empty selection exposes no ambient skills. Selected package disappearance
  is an explicit configuration failure rather than a fallback to global roots.
- Installation under a tenant uses that tenant's data directory even when the
  invoking CLI has a different HOME. Traversal, links, and failed replacement
  preserve account boundaries and old package content.
- A Run started before replacement and its child/resume retain original bytes;
  a new Run receives the new bytes. Exercise real skill search/load/resources.
- Agent revisions, console/CLI mutations, scheduled execution, and pinned
  configuration retain selection. Existing unscoped CLI remains compatible.
- Run meaningful Runtime scope tests and VoxLoom tests/typecheck/compiled smoke;
  report configured support separately from any live model/DWS/KnowLoom proof.
