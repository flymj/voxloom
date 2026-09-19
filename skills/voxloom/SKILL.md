---
name: voxloom
description: Configure and operate a VoxLoom Agent host through its CLI, including models, Agents, DingTalk channels, workspace resources, scheduled routines, jobs, knowledge, and recovery. Use for VoxLoom setup, administration, health checks, or background-work operations; not for changing VoxLoom source code.
---

# VoxLoom operations

Use the VoxLoom CLI as the authoritative control surface. Prefer `--json` for
reads and mutations so identifiers, revisions, health, and failure states stay
machine-readable. Pass the intended `--data-dir` on every command unless the
default `~/.voxloom` instance is explicitly in scope.

Run `voxloom help` when command availability is uncertain. Read
[references/cli.md](references/cli.md) for resource setup, scheduled work,
DingTalk recovery, and the current command groups.

## Operating contract

- Initialize the data directory before configuring resources. Initialization
  creates one local execution node and a managed default Workspace Pool.
- Treat Agent, Node, Pool, Routine, Channel, and Installation revisions as
  optimistic-concurrency guards. Read the current object immediately before a
  revision-checked mutation.
- New Agents snapshot the built-in behavior instructions when no custom text is
  supplied. Existing Agent revisions are never rewritten by later template
  changes; reset or replace their instructions only through an explicit update.
- For read-only repository questions on a coding-capable Agent with an enabled
  bound workspace, collect workspace evidence concurrently with knowledge and
  synthesize one foreground answer. Keep writes on the durable coding-task path.
- Treat `codingExecutionMode` as an Agent property for write-required coding
  tasks only. `background` acknowledges intent and steps, releases the
  conversation, and reports completion proactively. `foreground` waits and
  streams in the source conversation. Capacity or missing streaming support
  must visibly degrade foreground work to background recovery.
- For protocol-v2 group tasks, acceptance precedes independent group-summary
  and originator-direct completion effects. Successful foreground delivery
  must not also send those effects; recovered foreground work may use them.
- Treat an Agent announcement as a separate external-effect resource. Creating
  or editing its isolated draft does not authorize sending. Select each target
  explicitly, inspect the frozen Markdown and recipients, then require the
  operator's explicit confirmation before queueing delivery. Retry only a
  named dead-letter target so already delivered conversations are not repeated.
- Register only explicitly authorized workspace roots. Automatic allocation
  must remain beneath an enabled Workspace Pool; never scan a machine for
  writable directories.
- A Routine currently runs one bounded, read-only `assistant` Agent job. Do not
  present it as authority for coding or external side effects.
- Use `voxloom serve` for an always-on Channel and scheduler host. Use
  `voxloom tick --until-idle` for cron, systemd timer, or manually awakened
  operation. Both consume the same durable Routine, Job, and Lease state.
- Inspect `job show` and `lease list` when scheduled work fails or stalls.
  A released Lease is normal after a terminal Job.
- Keep model API keys and DingTalk secrets out of output, files, and chat.
  Supply them only through supported credential inputs. Never echo or export
  stored credentials.
- Treat `provisions` as the only registry for platform-level provider and
  DingTalk channel credentials. It is managed on the platform root only;
  account workers reject it. Every mutation bumps one revision, and listings
  report whether each secret is configured, never its value. Account tenants
  receive the provider model catalog under the same provider ID without the
  API key, and channel credentials under the same key. The console
  "分发 Provisioning" page manages the same registry for operators.
- Use `doctor --deep` after configuration changes. A real DingTalk receipt is a
  separate acceptance gate from local tests and SDK request-shape checks.
- Treat Registry and workspace migrations as forward-only. Back up the data
  directory before upgrade rehearsals and never suggest opening a migrated
  store with an older binary.

## Skill maintenance

When VoxLoom gains or changes an operator-visible capability, update this Skill
in the same change. Keep stable safety and decision rules here; put volatile
command detail in the CLI reference. Validate the package with the Codex Skill
validator and exercise meaningful example commands against a temporary data
directory.
