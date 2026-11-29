# Agent-owned Skills

Each local Agent has a private installed package directory and an explicit list
of enabled Skills. Installation does not enable a Skill automatically.

In the console's **Agent Skills** page, the top table summarizes every Agent's
saved selection. Configure shared discovery directories before choosing an
Agent; the operator can add up to 16 shared directories. The **添加目录** dialog
provides common locations, folder navigation, an optional pasted path and a
display name. **添加并保存** persists the directory, confirms it with a fresh read,
then refreshes the Skill table. Ordinary accounts see these directories and
choose Skills for their Agents; they cannot add or remove discovery directories.
Existing account-specific directories remain readable. Select an Agent on the left, then use
the fixed-height table on the right to search, filter and check individual
Skills across the available directories. Checks save automatically after a
short pause. The status and summary confirm successful saves; failed saves
preserve the selection for an explicit retry. Replacing an installed version
still asks for confirmation.

Directory updates and saved selections need no service restart. New Runs in
follow-latest conversations use the new selection; running Runs, pinned
conversations and queued jobs retain their original snapshots. In the full
Agent editor, the same table participates in the editor's unified **保存配置**
action so Skills and other unsaved Agent fields are saved together.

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
64 MiB per file, 512 MiB total, and 32 directory levels. A selected scope is also
limited to 16,384 filesystem entries and 1 GiB across all packages. Account console sources must lie within that account's project
resource root or an operator-approved shared discovery directory. Credentials belong in account-managed configuration, not in a
Skill package.

## Vivarium marketplace

VoxLoom reads the Vivarium catalog from
`git@code.alibaba-inc.com:luoti.mj/vivarium.git` when Skills first opens.
Set `VOXLOOM_VIVARIUM_SOURCE` to use a trusted mirror that publishes
`catalog.json`, or set it to an empty value to turn off the marketplace.
Use an absolute local Git repository path, an HTTPS URL, or an SSH Git URL.
Git uses the server process's credentials and reads the repository's
default branch. Restart the server after changing the source.

In Flybots, select the Bot, VoxLoom backend and Agent before opening its
Skills market. Search shows the candidate version, installed version on
that Agent, and whether that Agent has enabled the installed skills.
Refreshing the market updates the catalog independently of installed
versions. An install or update downloads from the Git revision shown in
the catalog and validates each skill before publishing the package. An
update carries forward the Agent's existing selection. To select every
skill in the package, use the enable action.

The Agent API advertises `marketplaceSkills` when configured. Search and
installation require a management-preset key for the account that owns
the selected local Agent. The SDK provides `searchMarketplaceSkills` and
`installMarketplaceSkill`. If installation succeeds and selection fails,
the install response records the installed version and the binding error.
The owner can retry selection against that package.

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

Every embedded Runtime Run receives an explicit Skill scope. Only the selected
user packages are searchable/loadable; an empty user selection excludes ambient
HOME, global, project and plugin Skills. The Host separately supplies its deployed
provider bundle and the internal `voxloom-self-management`,
`voxloom-product-guide` and `voxloom-connected-accounts` packages. Internal packages are absent from the user
installation/selection catalog, and their names are reserved. Runtime freezes
resources for children, resume, replay and restart. A missing or modified retained
user package fails explicitly instead of widening discovery.

Skills add reusable instructions and resources. They do not add shell, network,
knowledge-write or other execution permissions. This is catalog isolation, not
an OS filesystem sandbox between Agents in the same account process. Shared
Chat remains completion-only, with bounded read-only access to embedded product
documents and no management or arbitrary file access. Remote QCA Agents reject local Skills; the Aerie
CLI coding executor currently rejects nonempty Skill selections. Use the
embedded Runtime executor for this capability.

## Agent self-management

Every Agent receives common awareness of scheduling, Skill activation rules and
its capability boundaries. Local Runs can load internal product documentation on
demand, including configuration fields and logical directories. Real directories
and current state come from authorized tool receipts, not guessed paths.

Personal account integrations contribute builtin usage references through
`CONNECTED_ACCOUNT_SKILLS` (currently DWS, Aone/Code and GitHub). The basic guides
are embedded even when an executor has no optional DWS/a1 provider bundle.
Personal tasks receive the initiating user's connection and capability state,
plus this run's available native CLI and fixed-action routes. This snapshot
contains no account identity, credential, raw error or account directory.
`agent_self.describe` refreshes it on current executors; execution always checks
live authority. Tool-free Chat can read the same documentation without receiving
personal account state or tools. Importing a Plugin/Skill does not by itself
register a connected service or activate its instructions for every Agent.
When the Host grants Skill management, these native tools are available:

- `host_skills.info`: installed/snapshot/source directories, current profile
  revision, and the selections for this Run and the latest Agent revision.
- `host_skills.list`: installed packages and selection state.
- `host_skills.install`: install from `source`; optional `subdirectory`, `ref`,
  `force`, and `enable`. Installation alone is the default. `enable: true` adds
  that package to the latest selection for future Runs.
- `host_skills.enable`: replace the complete enabled `names` list, with
  `expected_revision` from info/list. An empty list disables all Skills.

These tools work in ordinary assistant conversations without repository write
or shell access. Their identity is bound by the Host; model arguments cannot
choose another Agent. Anonymous execution, completion-only Chat and remote QCA
execution do not gain management tools. A Skill does not need to be preinstalled
for its Agent to discover or use these management tools.

For example, an Agent can call:

```json
{"source":"https://github.com/your-team/skills.git","subdirectory":"skills/research","ref":"v1.0.0","enable":true}
```

Use a repository URL with HTTPS or SSH (including `git@host:path`), not a browser
`tree/` URL. Inline HTTP credentials and file/ext transports are rejected. Git
uses existing host credentials noninteractively; SSH requires an existing trusted
host key. The resolved commit is recorded. Git exports regular package files
without a worktree checkout, hooks, working-tree clean/smudge filters, or
submodules; temporary downloads are removed.
The Git operation has a 75-second deadline and respects Run cancellation. Its
temporary bare repository is checked during transfer and after each Git command
against 1 GiB / 16,384 entries; exceeding either aborts and removes the download.
This periodic check is not a kernel disk quota. Exported package limits still apply.

Local sources use absolute paths. Account workers accept account project sources
and their own `agents/<agentId>/skill-sources` directory. Private service state
and other Agents' directories are excluded. A local package must already exist
with a valid `SKILL.md`, staged by an operator or an already-authorized write
workflow. Reporting `sources_dir` neither creates a source package nor grants
filesystem write access. Git installation needs no local source preparation.
The operator CLI above remains a local-directory installer; Git resolution is
provided by the Agent tool.

Installing updates the private installed catalog. Enabling creates a new Agent
revision and leaves this Run's frozen Skill scope unchanged. Selecting is a
host-verified write rather than an owner approval: the account worker resolves
the source allowlist, the package's `SKILL.md` and the installed digest itself,
so `install` with `enable: true` (or a later `enable`) applies at once and the
`host_skills.*` tools never answer with `awaiting_user_approval`. Only
`agent_self.update_config` can still ask the owner to confirm a widening change.
Follow-latest
conversations pick up the newly enabled selection on their next Run;
pinned conversations retain their selected revision. Concurrent revision changes
cause a visible conflict. If a package was installed but enablement conflicts,
the result explicitly reports that the package remains installed but not enabled.
Repeated operation IDs preserve the original request/result and staged contents.
A retry cannot replace a later package installation. Replaying an existing Run
keeps its original binding even if the same Agent has since advanced revisions;
it does not activate new tools or Skills in that Run. Legacy unbound Runs remain
readable, while replay under a different Agent identity is rejected.

## Following slice

Periodic curl/DWS collection still needs a Routine execution profile and KnowLoom
publication receipts; installing a Skill does not enable scheduled knowledge
refresh. See [repositories in the Agent workspace](multi-repository-tasks.md) for how
an Agent works with repositories.
