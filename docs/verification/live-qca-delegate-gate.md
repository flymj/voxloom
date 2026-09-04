# Live QCA remote delegate gate

This gate verifies the observable contract of a delegated coding task: that a
VoxLoom facade handed the work to a pre-provisioned Qoder Cloud Agent and that
the conversation shows both halves under the right identities. It produces a
redacted `voxloom.qca-delegate-live.v1` receipt.

The gate itself makes no network call and reads no credential. It only inspects
local state, so running it is free. What costs real QCA quota is producing the
state it inspects: one delegated task has to have run to completion against a
real remote agent first. That is why the gate sits outside `bun run verify` —
not because it is slow, but because no test environment has a pre-provisioned
remote agent to point at.

## Prerequisites

1. `VOXLOOM_QCA_ENDPOINT` set to an https URL and `VOXLOOM_QCA_PAT` set to a
   personal access token that can reach it. `bun run start doctor` green on the
   QCA section confirms both.
2. A remote Agent registered in VoxLoom with `kind: "qca"` and `qcaAgentId` /
   `qcaEnvironmentId` filled in, and enabled. The roster that offers delegates to
   the routing model — `buildRemoteDelegateRoster` in `src/qca/delegate-roster.ts`
   — filters on `enabled && kind === "qca"` alone, so no capability pack is
   required of it. `capabilityPacks` still cannot be empty, since
   `agentCapabilitiesSchema` in `src/domain.ts` wants one or two entries. The
   `coding` pack that actually gates delegation belongs to the **facade**:
   `IntakeRouter` returns an inline answer before the model is called when the
   facade has `assistant` but not `coding`, and `admitDelegated` in
   `src/coding/task-service.ts` throws "Agent does not grant coding capability"
   for a facade without it.
3. One real message sent to a facade Agent in a group or direct conversation the
   installation serves, routed to that remote delegate, and allowed to finish.
   Wait for the conversation to receive the completion reply before running the
   gate. Both kinds qualify — anything else trips "coding task source
   conversation is unsupported" in `src/dispatch/intake-router.ts` — and the
   workbench provider always reports `direct`.

## Running it

```bash
bun run gate:qca:live -- \
  --data-dir /path/to/voxloom-data \
  --installation INSTALLATION_ID \
  --task TASK_ID
```

`--task` is optional. Without it the gate selects the most recently admitted
delegated task in that installation. Pass it explicitly when the installation
has run more than one delegation, since the newest task is not necessarily the
one you mean.

Exit code 0 means every automated check passed. Exit code 1 means at least one
failed; the receipt says which. The receipt is written to
`<data-dir>/receipts/qca-delegate-<epoch-ms>.json` with mode 0600.

## What the automated half verifies

The task reached `completed` status and carries a non-empty answer. The
acknowledgement names the delegate using the same sanitized display name the
renderers use, and was retained in workspace history under the facade's actor
id. The completion carries the delegate's signature and was retained under the
delegate's actor id, not the facade's. Both messages were actually delivered,
not merely queued. A `CodingTaskDelegated` domain event exists and its session
id agrees with the persisted delegate record. The facade's context precedes the
delegate's in retained history.

The completion text is resolved per message kind, not unioned across the two
delivery families. When the legacy effect for a kind is already delivered, the
durable delivery of that same kind is marked delivered without being sent, so a
delivered durable row is not evidence that its content reached the channel. The
gate reports the one body that was actually sent.

Three receipt fields are informational rather than independent evidence. The
`sess_` prefix and the pinned agent version are both already enforced when the
record is written, so they cannot be wrong on legitimately persisted data; they
are reported so a future relaxation of those write guards shows up here.
`completion.answered` and `completion.signedByDelegate` are redundant with each
other on every state currently reachable: dropping either one from the pass
condition was measured to leave all five harness receipts unchanged. `answered`
is kept because it states the gate's defining property from the record instead
of inferring it from rendered text, so it stays honest if the signature wording
or the renderer ever changes.

`actorChain` order is not stable across runs. The terminal facade context and
the delegate result share a recorded time and tie-break on a random message id,
so the last two entries can swap between two runs of the same healthy task. The
ordering check compares first occurrences and holds either way. Do not read a
difference in this array as a difference in behaviour.

## What the operator confirms

Three visible facts in the group. Two of them no local state can prove: the
acknowledgement read as a handoff to a named remote delegate rather than as the
facade answering for itself, and the completion reply was signed by that same
delegate rather than by the facade.

The third is now only partly the operator's. That the completion body carries
the remote answer rather than restating the request is pinned locally by
`tests/coding-task-delegated.test.ts`, and `completion.answered` reports it in
the receipt. What remains for the operator is whether that answer actually
addresses the question asked — local state can show which text was sent, never
whether it is a good answer.

## On failure

Read `taskStatus` and `integrationState` in the receipt first. A task that is
still `running` or `waiting` has not finished, and the gate is simply being run
too early — wait and rerun. `failed` or `cancelled` means the delegation itself
did not work; diagnose that before looking at the retention fields. A task that
reached `completed` with `completion.answered` false is the remote agent going
idle without answering: the delegation transport worked and the delegate
produced nothing, so look at the QCA session rather than at VoxLoom. Only once
the task genuinely completed with an answer does a false retention or signature
field indicate a defect in the delegation path.

Never rerun the gate to "get a clean receipt". It reports what happened, and a
failed receipt from a real run is worth more than a passed one from a task that
was not the one under test.

Receipts contain opaque ids and booleans only. Never paste credentials, message
bodies, raw prompts, or local repository paths into a receipt.
