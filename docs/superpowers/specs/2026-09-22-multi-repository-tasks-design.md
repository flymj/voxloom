# Multi-repository coding tasks

## User intent and status

The user approved one conversation binding multiple repositories and one task
reading, changing, and validating across those repositories. This document
records the proposed implementation contract for review. No runtime behavior
has changed. Source baseline: VoxLoom `aa855222`.

Agent-specific Skills and scheduled knowledge refresh are related follow-up
capabilities. They must share account ownership and explicit resource authority,
but a knowledge-refresh routine must not require a coding repository merely to
execute a collection tool. This document specifies the coding capability only.

## Existing boundaries

`ConversationInstallation.workspaceId` identifies private conversation storage;
it is separate from a code repository. `CodingWorkspaceDefinition` currently
represents a registered directory with one `rootPath`. Installations, task
records, permission snapshots, TaskSpecs, and executor inputs each reference
one such directory. Registering a directory does not establish that it is a Git
repository.

The implementation must preserve conversation isolation and the ownership
boundary between VoxLoom orchestration, Aerie coding execution, and shared
Runtime capabilities. VoxLoom must not implement a second Git execution engine.

## Repository bindings and task scope

- Retain the single-root CodingWorkspace registration entity. Give each
  installation an ordered collection of explicit repository bindings, with one
  default repository and a maximum access mode for each binding.
- Each task selects a nonempty subset of its installation's bindings. Repository
  identities and names are available during planning; essential ambiguity is
  resolved before writes. A single-repository installation retains its existing
  default selection behavior.
- Freeze repository ID, registration revision, canonical root digest, and access
  mode for every selected repository in the attempt permission snapshot. Freeze
  relevant base revisions before applying repository changes.
- The default repository determines the initial working context only. It must
  not implicitly authorize siblings or turn a common parent directory into an
  authorized repository. Resolve aliases and symbolic paths before comparing
  resource identity.
- Bindings remain conversation-owned. Reusing an Agent definition in another
  conversation does not transfer repository access.

## Execution and results

Expose one durable user-facing task and one overall plan. Internally associate
every repository run, change set, validation command, and artifact with an
explicit repository identity. Repository-scoped execution uses existing Aerie
and Runtime mechanisms; dependencies between repository steps remain explicit.

Require executor capability negotiation before admitting a multi-repository
attempt. A legacy executor must reject unsupported multi-repository input
visibly; it must not silently operate on the first repository. Versioned
executor contracts and consumer/provider tests are prerequisites to enabling
the feature on that executor.

Preserve relative project layouts when validation depends on sibling checkouts.
The task records the workspace mapping used for validation, so a cross-project
check cannot accidentally import the operator's unrelated checkout.

Record per-repository preparation, changes, verification, integration, and error
results. Acquire integration leases by canonical repository identity, including
across conversations; acquire multiple leases in deterministic order.

Git operations across repositories are not an atomic transaction. A failure
preserves completed work and records exactly which repository steps succeeded.
Retry resumes unfinished steps using durable operation identities. Never reset
successful repository changes to simulate rollback. The overall task cannot be
reported complete while a required repository or cross-repository check remains
unsuccessful. Publication and merge follow the user's task authorization and
each repository's instructions.

## Compatibility and management

Migrate an existing non-null `codingWorkspaceId` into a one-element binding
collection and a null binding into an empty collection. Keep legacy single-root
API/CLI input compatible; reject conflicting legacy and collection input.

Version TaskSpec and permission snapshot formats. Old persisted snapshots keep
their original digests and remain replayable. Historical event import,
projection rebuild, restart recovery, cancellation, and retries must understand
both versions. Do not rewrite old events to manufacture a new digest.

The console and CLI expose repository selection, the default repository, and
access modes. Task detail groups evidence by repository while retaining one
overall status. Apply path-disclosure policy to every selected repository.

## Acceptance evidence

1. Existing single-repository data, commands, and task replay remain compatible.
2. One task reads two repositories and produces evidence attributed to each.
3. One authorized task changes two repositories and runs their required checks
   plus a real cross-repository consumer check against its own workspace mapping.
4. Unbound repositories, revoked bindings, changed root identities, and writes
   exceeding a binding's access mode are rejected before the affected operation.
5. A second-repository failure preserves the first repository's work; restart
   and retry do not duplicate integration or publication.
6. Concurrent tasks in different conversations cannot integrate the same
   repository simultaneously. Cancellation stops all active repository runs.
7. Unsupported executors fail admission explicitly. Supported executor contracts
   are tested through the consumer/provider boundary, not just serialized mocks.
8. Run the repository's full `bun run verify` before claiming the shipped binary
   supports this feature. Keep live model execution evidence distinct from
   deterministic integration and compiled-binary smoke results.
