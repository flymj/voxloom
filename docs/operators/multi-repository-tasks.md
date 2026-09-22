# One task across multiple repositories

A conversation can bind up to 16 registered coding workspaces. Each binding
has a read-only or controlled-write ceiling and one member is the default.
The Agent definition and its selected Skills remain reusable; repository
authorization belongs to each conversation.

Register each actual repository directory independently:

```sh
voxloom coding-workspace add --name Service --path /projects/service --json
voxloom coding-workspace add --name Client --path /projects/client --json
```

Use the returned IDs when binding the conversation. The default must be one
of the selected members:

```sh
voxloom conversation bind --connection CONNECTION_ID --conversation CONVERSATION_ID \
  --agent AGENT_ID --repositories '[
    {"codingWorkspaceId":"SERVICE_ID","accessMode":"controlled_write","isDefault":true},
    {"codingWorkspaceId":"CLIENT_ID","accessMode":"controlled_write"}
  ]' --json
```

For an existing installation, use `installation rebind --installation ID
--agent AGENT_ID --expected-revision N --repositories JSON`. An empty array
clears repository authorization. `--repositories` conflicts with the legacy
`--coding-workspace` and `--clear-coding-workspace` options. Omitting repository
options preserves existing bindings. A legacy edit that repeats the unchanged
default also preserves all members; explicitly choosing a different scalar
workspace replaces the set with that singleton.

In the console, edit the conversation binding, set each repository to
“不授权”, “只读”, or “允许修改”, and choose its default. Task intake selects an
explicit subset using repository names. An ambiguous multi-repository request
asks which repositories are involved. The default only chooses the initial
working context; a task can choose another bound member as its default.

The task freezes binding identities, revisions, canonical roots and access
modes. Revoking/re-adding a binding does not revive old task authority. Runtime
also retains directory identity, the initial Git HEAD, and a scope digest.
One parent Run handles the whole task. Tool receipts and task detail show
separate outcomes for the selected repositories. An incomplete repository
prevents a successful overall completion; completed work stays in place.

The first version uses the registered directories directly. Preserve sibling
layout when a build imports `../another-project`; there is no automatic
multi-repository worktree allocation. Explicit repository tool routing is not
an OS process sandbox. A scope containing any read-only member disables
command processes. Uniformly writable scopes use the existing host command
execution semantics. Unsupported repository-bound MCP/LSP/resource tools,
child delegation and managed Git wrappers are rejected for explicit scopes;
supported reads, direct writes and commands execute in the selected member.

Runtime submits the same attempt idempotently and returns durable receipts
after restart. A new operator-requested attempt is new work and must inspect
existing changes before continuing. Cancellation retains previous work and
stops the parent Run and its owned processes. Git operations across repositories
remain independent; success in one repository is never rolled back to mimic
an atomic transaction.

Use the default embedded executor (`VOXLOOM_CODING_EXECUTOR=runtime`) when an
existing service explicitly overrides the executor setting. The embedded
Runtime advertises `runtime.repository-scope.v1`. Older external
Aerie CLI executors reject explicit scopes before task acceptance. Existing
V1 single-repository snapshots and their digests remain readable and replayable.

Agent-owned Skills are configured separately; see [Agent Skills](agent-skills.md).
Agent-driven Skill installation uses the separate Host-bound management tools.
Scheduled curl/DWS ingestion into KnowLoom remains a future extension.
