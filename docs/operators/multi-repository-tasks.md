# Repositories in the Agent workspace

Since R11/R12 (spec `docs/superpowers/specs/2026-10-18-general-agent-only.md`)
a repository is not configuration. There are no repository bindings, no
registered coding workspaces and no per-conversation repository grants. A
general Agent reads and changes a repository the way a person would: it clones
it into its own workspace and works there with shell and git. This page
replaces the former "one task across multiple repositories" guide.

## What a member gets

A member asks an Agent to read or change a repository ("看一下 acme/app 的
登录流程", "给 acme/app 加上这个修复并提交 MR"). The Agent follows the rules
in its workspace instruction:

- Checkouts live under the Agent home at `projects/<host>/<org>/<repo>`. A read
  reuses an existing checkout (fetch first); several repositories are simply
  several directories.
- Changes are made on a branch named `voxloom/<task-id>`, never on the default
  branch, and the checkout is left clean.
- Pushing and merge requests use only the requester's own plugin connection
  (`acode` or `gh`). No shared identity or git credential is available in the
  shell: the managed gitconfig has no credential helper, no askpass and no ssh
  keys, so `git push` fails unless the requester connected their own account.
  Never `--force`.
- Write ability comes from the workspace: a run can modify files only if the
  Agent has a write-effective `read_write` directory. A conversation in the
  仅问答 (`answer_only`) task mode never does.

If an operator wants an Agent to know its usual repositories, write them into
the Agent's instructions ("常用仓库：https://github.com/acme/app"). Groups that
had bindings before R12 get a one-time `repository_bindings_dropped` notice
with this sentence ready to copy.

## Operator settings

| setting | default | where |
|---|---|---|
| `gitHosts` | `github.com, gitlab.com, code.alibaba-inc.com` | 平台设置 → 运行设置 → 代码仓库主机; `voxloom config set --git-hosts a.com,b.com\|default` |
| `repoCache` | 20 GiB / 30 days | `voxloom config set --repo-cache-max-bytes N --repo-cache-max-age-days N` |

`gitHosts` lists the hosts a run's shell may clone from or push to (local paths
and `file://` are always allowed). It applies to the next run. The check is
the instruction plus a post-hoc audit: at run settle a `workspace.repos` step
lists the remotes of every checkout and warns on a non-whitelisted host,
because the Runtime has no pre-effect hook that sees command text.

An hourly maintenance tick prunes `projects/` checkouts by age and total size
(least recently used first), never a dirty checkout, and logs
`workspace.pruned`.

### Security follow-up

The Runtime's native `git_push` / `git_fetch` tools strip `GIT_CONFIG_*` and
use the OS user's own gitconfig, so they bypass the managed gitconfig and the
host whitelist. Until agent runs use a dedicated Unix user (and/or a `git` PATH
shim), do not leave a git credential helper or ssh key in the gitconfig of the
OS account that runs VoxLoom.

## The coding pipeline

The durable coding-task pipeline (Aerie executor, workspace pool, node, job and
lease services) is the optional `coding-pipeline` feature, off by default. It
is configured with `VOXLOOM_FEATURES`; see "Optional features" in the README
and [Aerie coding executor](aerie-coding-agent.md). It has no operator
repository surface either: a coding task resolves its root from its own record.

Agent-owned Skills are configured separately; see [Agent Skills](agent-skills.md).
