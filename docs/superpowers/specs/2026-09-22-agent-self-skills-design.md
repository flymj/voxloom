# Agent Skill self-management

The user explicitly moved directory awareness and self-installation into this
release. This extends the already implemented Agent-owned Skill store and keeps
its versioned selections; it does not add scheduled knowledge publication.

Every local Agent Run receives host instructions naming its own installed Skill
directory and native `host_skills.info/list/install/enable` tools. Binding is a
host-only in-process dispatch option, frozen with the Run. Model arguments never
choose an Agent ID. Runtime journals calls through its existing control-tool
service, so an assistant does not need repository write or shell authority.
Anonymous, completion-only Chat and remote QCA execution do not gain these tools.

VoxLoom resolves that frozen identity in the active account Registry. The service
can only install packages and update that Agent's Skill selection. It reports
current Run selections separately from the latest Agent revision. Installing
does not enable by default; optional enable or explicit selection updates a
revision, with compare-and-swap for selection. Current Runs retain frozen bytes;
follow-latest conversations use new selections next Run, while pinned revisions
stay pinned. A disabled/deleted/nonlocal Agent cannot mutate packages.

Local source directories must respect account resources and cannot read another
Agent or private service state. Git sources export a selected directory at a
resolved commit without running hooks, filters or submodules. Existing package
validation and limits remain authoritative. Temporary downloads are removed.
Durable operation identity uses subject, Run and call IDs plus request digest;
replay cannot apply a second revision or silently accept different arguments.

Provider availability/version and retained binding are checked on replay and
resume. Child Runs receive no implicit management grant. Management receipts
are not counted as repository work. Source instructions and installed Skills
cannot grant general filesystem, network or knowledge-write permissions.

Acceptance: actual readonly assistant learns directories, installs and selects
a package, current Run retains its old catalog, next Run loads the package,
another Agent sees none of it, repeated calls/restart are idempotent, malformed
identity attempts fail, and management works alongside explicit repository
scopes. Run focused tests, independent review and clean paired `bun run verify`.
