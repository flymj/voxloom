# VoxLoom Slice 4 automated verification receipt

**Date:** 2026-08-21

**Automated implementation status:** PASS

**Real DingTalk provider status:** NOT RUN

This receipt freezes the automated implementation evidence. It does not turn
SDK mocks, a compiled smoke, or operator instructions into a live DingTalk
claim.

## Frozen identities

- VoxLoom evidenced source revision:
  `d87524d4dd7ea7f65b9c1faf1976deee7a1f34aa`
- TypeScript Flyclaw Runtime source revision:
  `9df24f7e8c3f3f6462da515c1bce0992443c2965`
- Runtime `agent-core` tracked-file inventory digest:
  `27f13a648fd6af6a83e360d16eb08d8b65f7d7063a4d2d2c4177d98d4226c6d4`
- Compiled VoxLoom executable SHA-256:
  `24b853d83068150533b2065885c4fd2f40afebcd4e7fb2ef80586519703463bb`
- Bun: `1.3.14`
- `dingtalk-stream`: `2.1.7-beta.1`
- `@alicloud/dingtalk`: `2.2.46`

The executable's deep doctor reported:

```text
binaryMode=compiled
runtimeMode=in_process
voxloomSourceRevision=d87524d4dd7ea7f65b9c1faf1976deee7a1f34aa
voxloomSourceDirty=false
runtimeSourceRevision=9df24f7e8c3f3f6462da515c1bce0992443c2965
runtimeSourceDirty=false
```

The declared `file:../flyclaw-runtime/agent-core` source was resolved from the
Runtime worktree, every Git-tracked package file was compared byte-for-byte
with the installed package, and the same source revision was embedded in the
binary. Two temporary untracked `.bun-build` artifacts exist at the Runtime
worktree root; the provenance code explicitly recognizes this build-artifact
pattern, and tracked Runtime changes are empty.

## Commands and results

From the evidenced VoxLoom revision:

```text
bun test
140 passed, 0 failed, 653 expectations, 15 files

bun run typecheck
passed

bun run compile
passed; one Bun executable produced

bun run smoke:compiled
passed
process-tree samples: 46
forbidden Python/sidecar descendants: 0
persistent descendants: 0
sampled transient descendant: (git), one sample

git diff --check
passed
```

The smoke executed the binary from a source-free working directory. Its main
compiled process ran the real in-process TypeScript Runtime. Two additional
compiled-process invocations prepared and resumed seeded durable foreground
state. That second check is named `restartSeededDurableRunRecovery`; it is not
presented as evidence that the prepare process executed Runtime.

## Agent, authority, and isolation evidence

Automated tests and the compiled deep doctor prove:

- default Agent creation grants only `assistant`, with every configurable limit
  unbounded (`null`);
- one reusable Agent definition can back multiple isolated installations;
- `assistant` runs receive only read authority and no repository root or coding
  tool disclosure;
- coding admission requires the Agent's `coding` capability and an explicitly
  bound coding workspace;
- coding tasks snapshot Agent revision, authority, limits, knowledge revisions,
  request digest, actor attribution, and workspace-root digest;
- task content, actor attribution, Runtime receipts, integration state, and
  notification state exist only in the installation workspace;
- global scheduling tables contain only minimal task/installation IDs, state,
  attempts, timing, and leases;
- a blocked background coding task does not prevent a normal response in the
  same group or another installation;
- foreground lanes preserve order per installation while different
  installations remain concurrent; and
- rebind retains the installation workspace and prior task snapshot while a
  revision change creates a new foreground Runtime scope.

## Runtime execution and recovery evidence

The implementation and tests prove:

- one task uses one stable Runtime parent correlation per execution generation;
- Runtime `agent_task.spawn/list/wait/cancel` is exposed only inside the coding
  authority envelope;
- parent and child run IDs and receipts are persisted under the originating
  task;
- child integration is serialized per installation and conflicts fail without
  force-applying changes;
- queued and running cancellation are revision checked and durable;
- an operator retry is allowed only from `failed`, retains prior receipts, and
  uses a new Runtime client-request generation instead of replaying the old
  terminal result;
- expired task leases preserve the same Runtime correlation; the compiled deep
  doctor submitted through the real Runtime, reclaimed the lease, and observed
  the same Runtime run ID after recovery; and
- a terminal local task closes a reclaimed global schedule without rerunning
  Runtime or integration.

## DingTalk notification evidence

Automated request-shape and state-machine tests prove:

- a terminal coding task creates one installation-local notification effect and
  one minimal global claim index;
- the stored originating user is the proactive direct-message recipient;
- transient failures retry through a separate durable notification lease;
- DingTalk filtered/invalid direct recipients are classified as permanent,
  while flow control and transport/receipt failures remain transient;
- a permanent direct failure falls back at most once only when the task began
  in a group; a direct-origin task never leaks into a group;
- a notification failure does not roll back a completed task or rerun Runtime;
  and
- an expired notification lease resumes delivery once in the compiled deep
  doctor.

The group fallback currently renders textual `@DisplayName` attribution. The
documented organization-group request has no provider-native at-user field in
the generated SDK request. Therefore this receipt does not claim a native
DingTalk mention or notification for that fallback.

## Operator surfaces

The revision-checked CLI supports Agent definitions, coding workspaces,
conversation discovery/binding, installation pause/resume/rebind/unbind,
knowledge operations, and:

```text
voxloom task list [--installation ID] [--state STATE]
voxloom task show --task ID
voxloom task cancel --task ID --expected-revision N
voxloom task retry --task ID --expected-revision N
```

Unscoped task listing returns aggregate state counts only. Installation lists
omit task content, actors, and paths. Exact task inspection is the intentional
surface for attribution, original request, events, Runtime receipts,
integration, and notification status.

## Remaining external acceptance

The following are **NOT RUN**:

- a real DingTalk Stream direct callback and automatic direct installation;
- visible native reaction application/removal and one-card streaming updates;
- replay of the exact callback with provider ACK and no duplicate visible
  reply;
- real process restart with the same DingTalk connection;
- real group discovery and revision-checked binding;
- continued real group responsiveness while a coding task remains active;
- proactive direct completion notification to the real group originator;
- a safely induced permanent direct-recipient failure; and
- a provider-native group mention fallback (no documented implementation is
  currently claimed).

Follow `docs/verification/live-dingtalk-gate.md`. A failed or partial receipt
remains failed/partial. Provider acceptance and publication are separately
unauthorized.
