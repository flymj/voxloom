# VoxLoom CLI reference

## Bootstrap and configuration

```text
voxloom --data-dir DATA init --json
voxloom --data-dir DATA config show|set --json
voxloom --data-dir DATA provider list|upsert|delete|discover|import --json
voxloom --data-dir DATA model list|upsert|delete|test --json
voxloom --data-dir DATA skill-root list|add|sync|refresh --json
voxloom --data-dir DATA doctor --deep --json
```

`connect` remains the shortest path for adding one provider/model credential
and can optionally update an existing Agent model binding.

## Agents and knowledge

```text
voxloom --data-dir DATA agent add|list|show|update|enable|disable --json
voxloom --data-dir DATA coding-workspace add|list|show|enable|disable --json
voxloom --data-dir DATA knowledge import|list|show|disable|search --json
voxloom --data-dir DATA knowledge candidate list|show|edit|confirm|reject --json
```

Agent changes are revisioned. Knowledge candidates stay scoped to the
conversation Installation until the Bot/Thread migration promotes that scope.
`agent add` requires `--name` and `--model`; `--instructions` is optional and
defaults to the built-in natural-answer behavior. Supplying it stores the
custom text, while later built-in template updates leave existing Agents
unchanged.

Coding-capable Agents accept:

```text
--coding-execution-mode background|foreground
```

Omission defaults to `background` on create and preserves the current value on
update. The property applies only to coding requests that require writes;
knowledge and read-only repository questions stay foreground. At capacity or
without Channel streaming, foreground write work visibly falls back to the
durable background queue.

## Background work and resources

```text
voxloom --data-dir DATA node list|show|configure|enable|disable --json
voxloom --data-dir DATA workspace-pool add|list|show|configure|enable|disable --json
voxloom --data-dir DATA routine add|list|show|update|enable|disable|run-now --json
voxloom --data-dir DATA job list|show|plan|cancel|retry --json
voxloom --data-dir DATA lease list --json
voxloom --data-dir DATA tick --until-idle --json
voxloom --data-dir DATA serve
```

If `routine add` omits `--workspace-pool`, the scheduler selects an enabled
Pool on the local Node with available Node and Pool capacity. `job plan`
previews that placement without claiming a Lease. `routine run-now` enqueues a
new durable Job without changing the periodic next-run time.

## DingTalk Channel

```text
voxloom --data-dir DATA channel add|list|show|configure|rotate-secret|enable|disable|status --json
voxloom --data-dir DATA channel default-agent --json
voxloom --data-dir DATA channel smoke --json
voxloom --data-dir DATA conversation discovered|list|show|bind|unbind --json
voxloom --data-dir DATA installation pause|resume|rebind|unbind --json
```

The `group` command is a compatibility alias for `conversation`. Channel
configuration owns DingTalk credentials, rendering, reactions, and connection
health. The conversation Installation owns the isolated workspace and Agent
binding until it is migrated to the general Thread/SurfaceBinding model.

For live verification, run the repository's DingTalk live gate and retain its
redacted receipt. Do not treat a local smoke response as provider acceptance.

## Existing coding tasks

Coding Tasks and Automation Jobs are distinct durable queues:

```text
voxloom --data-dir DATA task list|show|cancel|retry --json
voxloom --data-dir DATA job list|show|plan|cancel|retry --json
```

`task` refers to Channel-admitted coding work with Runtime authority snapshots
and notification recovery. `job` refers to scheduled Routine work and carries
a machine/Workspace Lease.

Task detail includes execution mode, protocol, completion-delivery disposition,
and message-effect states. Protocol-v2 group work orders acceptance before its
independent group-summary and originator-direct completion effects. A completed
foreground source stream does not send duplicate proactive effects.
