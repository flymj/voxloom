# VoxLoom agent instructions

VoxLoom is a single TypeScript executable for reusable Agent definitions in
isolated conversations (DingTalk or local). It embeds Flyclaw Runtime in
process. The general Agent codes inside its own workspace directories with the
embedded Runtime; Aerie is the external executor of the optional
`coding-pipeline` feature (`VOXLOOM_CODING_EXECUTOR=aerie`).
Do not start KnowLoom from VoxLoom.

## Dual remote submit (required)

This repository is published to **both** remotes. Any commit that is meant to
land must be submitted to both. Pushing only one side is an incomplete submit.

| remote | URL | default branch |
|---|---|---|
| `alibaba` | `git@gitlab.alibaba-inc.com:luoti.mj/voxloom.git` | `master` |
| `origin` | `https://origin.cursor.com/flymj/voxloom.git` | `main` |

Local tracking:

- `master` tracks `alibaba/master`
- `origin-publish` tracks `origin/main`

The two lines **do not share git history** (Origin is a public snapshot). Do
not merge them, and do not push the same SHA to both remotes. Cherry-pick the
commit(s) onto the other line, then push both:

```bash
# after committing on master (GitLab line)
git push alibaba HEAD:master
git checkout origin-publish
git cherry-pick <commit>
git push origin HEAD:main
git checkout master
```

```bash
# after committing on origin-publish (Origin line)
git push origin HEAD:main
git checkout master
git cherry-pick <commit>
git push alibaba HEAD:master
git checkout origin-publish
```

Always push with an explicit refspec (`HEAD:master` / `HEAD:main`). Never
`git push origin HEAD` — that publishes a remote branch named after the local
branch (for example `origin-publish`). Never cherry-pick the Origin root
commit (`Initial public snapshot for Origin`). If the cherry-pick conflicts,
resolve it; do not skip the other remote. A submit is done only when both
`alibaba/master` and `origin/main` contain the change.

## Default validation

```bash
bun install --frozen-lockfile
bun run test
bun run typecheck
```

`bun run test` runs every file on several workers (up to eight, `VOXLOOM_TEST_WORKERS` sets the number), the slowest ones first.
Extra arguments go to `bun test`. While you work, run the test files of what you touched; run everything once before you hand over.
`bun test` alone does the same in one process, which on a machine with many cores takes several times as long. `--changed` does not
help here: most test files import the whole application, so a small edit selects hundreds of them.

`bun test` preloads `tests/support/preload.ts` (bunfig.toml): it creates `<tmpdir>/vxt-<pid>-<random>`, points `TMPDIR`
at it (including `Bun.spawn` children that do not pass their own `env`) and a detached watcher removes it when the run's
process is gone; roots of dead pids are swept at the next start. Tests that need a directory use `mkdtemp(join(tmpdir(), ...))`
or `makeTempDir()` from `tests/support/temp.ts`, and a child spawned with an explicit `env` must forward `TMPDIR` if it
writes temp files. The one exception is a data directory that holds a unix socket: it uses `makeShortTempDir()` from
`tests/support/temp.ts`, because macOS `tmpdir()` alone leaves no room for `control/local-link/executor.sock` inside the
103-byte limit and `/tmp` is a symlink there.

Run `bun run verify` (test + typecheck + compile + compiled smoke) when the
change affects the shipped binary.

## Architecture references

Use the [system map](docs/architecture/current-system.md) to locate production
entry points and state ownership, the [governance inventory](docs/architecture/governance-inventory.md)
to find known gaps and decisions, and the [progress index](docs/architecture/progress.md)
to trace completed changes and verification. Run `bun run architecture:check --json`
to inspect the current dependency graph.

## Repository hygiene

Preserve unrelated dirty files. Stage only files that belong to the current task.
