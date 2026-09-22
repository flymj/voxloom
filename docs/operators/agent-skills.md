# Agent-owned Skills

Each local Agent has a private installed package directory and an explicit list
of enabled Skills. Installation does not enable a Skill automatically. In the
console, edit an Agent, expand **安装 Skill**, enter a source directory containing
`SKILL.md`, then choose which installed versions to enable and save the Agent.
Existing unsaved Agent fields are retained while installing.

## CLI

```bash
# Use the same data directory as the VoxLoom service.
voxloom --data-dir /path/to/data skill install /path/to/research --agent AGENT_ID
voxloom --data-dir /path/to/data skill list --agent AGENT_ID --json
voxloom --data-dir /path/to/data agent update --agent AGENT_ID --expected-revision 1 --skills research

# Install a replacement; explicitly select it in a new Agent revision to upgrade.
voxloom --data-dir /path/to/data skill install /path/to/research --agent AGENT_ID --force
voxloom --data-dir /path/to/data agent update --agent AGENT_ID --expected-revision 2 --skills research

# Disable all Skills before removing an enabled package.
voxloom --data-dir /path/to/data agent update --agent AGENT_ID --expected-revision 3 --skills ""
voxloom --data-dir /path/to/data skill remove research --agent AGENT_ID
```

Read the current revision with `agent show --agent AGENT_ID --json`; the numbers
above assume a new Agent and no other edits. Select several names with
`--skills research,another-skill`. Omitting `--skills` preserves the selection.
`--agent` cannot be combined with `--root`. Existing unscoped operator commands
remain available, but their global roots do not enable Skills for VoxLoom Agents.

The source is an existing local directory, not a Git URL or archive. Its
`SKILL.md` needs YAML frontmatter with `name` and `description`. The name uses
lowercase letters, digits and hyphens. Select at most 64 Skills per Agent. `--name`, if supplied, must match that
manifest name. Packages may include instructions, scripts and resources;
symlinks and special files are rejected. Each package is limited to 1024 files,
8 MiB per file, 64 MiB total, and 32 directory levels. A selected scope is also
limited to 16,384 filesystem entries and 128 MiB across all packages. Account console sources must lie within that account's project
resource root. Credentials belong in account-managed configuration, not in a
Skill package.

## Storage and execution

Under the active account/service data directory:

- `agents/<agentId>/skills/<name>/SKILL.md`: currently installed package.
- `agents/<agentId>/skill-snapshots/<digest>/<name>/`: retained package contents.
- The Agent revision stores the enabled `{name, digest}` references.

An install or replacement publishes a validated complete copy. Selection creates
an Agent revision. Fixed revisions, queued Routine jobs, admitted coding tasks
and running Runs keep the selected contents; updating the installed package does
not silently upgrade them. Removing a currently enabled package is rejected.
Historical content remains available after it is disabled and uninstalled.

Every embedded Runtime Run receives an explicit Skill scope. Only the enabled
packages are searchable/loadable; an empty selection means no Skills, including
ambient HOME, global, project and plugin Skills. Runtime freezes resources for
children, resume, replay and restart. A missing or modified retained package
fails explicitly instead of widening discovery.

Skills add reusable instructions and resources. They do not add shell, network,
knowledge-write or other execution permissions. This is catalog isolation, not
an OS filesystem sandbox between Agents in the same account process. Shared
Chat remains completion-only. Remote QCA Agents reject local Skills; the Aerie
CLI coding executor currently rejects nonempty Skill selections. Use the
embedded Runtime executor for this capability.

## Following slices

Agent self-installation will use this same package service with Host-bound Agent
identity and configured per-Agent source policy. Periodic curl/DWS collection
needs a separately authorized Routine execution profile and KnowLoom publication
receipts. Neither self-installation nor knowledge-refresh scheduling is enabled
by installing a Skill. Multi-repository work has a separate design in
`docs/superpowers/specs/2026-09-22-multi-repository-tasks-design.md`.
