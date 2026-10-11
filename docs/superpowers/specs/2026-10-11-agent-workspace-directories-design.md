# Agent workspace directories (default writable agent home + configurable directories)

Date: 2026-10-11. Steer: `/workspace/steers/voxloom-agent-workspace-20261011.txt`.

## Problem

Today a run only gets a writable root when the conversation binds a coding workspace
(`conversation bind --coding-workspace|--repositories`). An Agent has no working
directory of its own: an unbound conversation with a `coding` Agent is read-only
(`conversationRunAuthority`, `src/runtime/runtime-host.ts`), scheduled routines are
hard-coded read-only (`src/automation/scheduler.ts`), and the per-Agent
`workspaces/<id>/runtime-root` plus `resource-workspaces/run-*` directories are never
writable.

## Goals (from the steer)

1. Every Agent has a default read-write working directory (the **agent home**),
   created automatically. An unbound conversation with a `coding` Agent uses it as the
   writable root (edit files, bash, `git clone`).
2. An Agent can configure several working directories (home + user-added paths), each
   `read_write` or `read_only`, exactly one marked default. Configured paths that do
   not exist are created, never required to pre-exist.
3. Console: an Agent configuration section "工作目录" (add/remove, access, default);
   Workbench shows the directories in effect for the current conversation.
4. CLI parity: configuration = CLI command + skill doc; writes preview first and take
   effect only with `--ack`.
5. Routines: an optional per-routine switch that allows writing the Agent's working
   directories (default off). Other approval rules unchanged.
6. Security: with the OS sandbox active only the account tree is writable and the
   agent shell never sees secrets; without a sandbox, writes need an explicit
   account-level confirmation and the risk is visible in `agent show`, the Console and
   `trial check`. Secrets are never exposed to the agent shell as the normal state.

## Non-goals

- Changing how bound coding workspaces / repository bindings work (they keep
  precedence: when a conversation binds repositories, the bound set is the run scope).
- Background coding tasks (`coding_task` route) keep requiring bound repositories.
- Personal schedules (`agent_self.schedule_*`) stay read-only.
- Per-command OS sandboxing inside the Runtime (agent-core change; not in scope).

## Data model

### Agent field `workspaceDirectories`

`src/domain.ts`:

```ts
export const agentWorkspaceAccessSchema = z.enum(["read_write", "read_only"]);
export type AgentWorkspaceAccess = z.infer<typeof agentWorkspaceAccessSchema>;

export const agentWorkspaceDirectorySchema = z.object({
  kind: z.enum(["home", "path"]).default("path"),
  // "" for kind=home (resolved from the data root); absolute path for kind=path.
  path: z.string().trim().max(1024).default(""),
  access: agentWorkspaceAccessSchema.default("read_write"),
  isDefault: z.boolean().default(false),
}).strict();

export const DEFAULT_AGENT_WORKSPACE_DIRECTORIES: AgentWorkspaceDirectory[] =
  [{ kind: "home", path: "", access: "read_write", isDefault: true }];

export const agentWorkspaceDirectoriesSchema = z.array(agentWorkspaceDirectorySchema)
  .max(16).default([]).transform(normalizeAgentWorkspaceDirectories);
```

`normalizeAgentWorkspaceDirectories(list)` (in `src/workspaces/agent-workspaces.ts`,
imported by domain.ts) returns a canonical list and throws `AgentWorkspaceError`
(message in Chinese is fine; code strings: `path_invalid`, `path_duplicate`,
`default_ambiguous`, `too_many`, `home_duplicate`) when:

- more than one `home` entry;
- a `path` entry is not absolute, contains `..` segments, control characters, a
  backslash, or is empty; trailing slashes are stripped; path must not equal the
  agent home (that is the `home` entry);
- two entries resolve to the same path (string comparison after normalization);
- more than one entry has `isDefault`;
- more than 16 entries after the home is inserted.

Normalization: if no `home` entry exists one is inserted first (`read_write`); if no
entry is default the home becomes default; the home entry always sorts first, path
entries keep their order. Legacy rows (`[]`) therefore become
`DEFAULT_AGENT_WORKSPACE_DIRECTORIES`.

`AgentDefinition` gains `workspaceDirectories: AgentWorkspaceDirectory[]`.

### Storage

`src/storage/registry.ts`: `REGISTRY_SCHEMA_VERSION` 62 → 63. Migration step
`current === 62`: `addColumnIfMissing` `workspace_directories_json TEXT NOT NULL DEFAULT '[]'`
on `agents` and `agent_revisions`; `workspace_write INTEGER NOT NULL DEFAULT 0` on
`routines`. Base DDL, `AgentRow`, `agentFromRow`, create INSERT, update merge/UPDATE
and the revision copy all carry the new column. Routine rows map `workspaceWrite`.

### Routine field `workspaceWrite`

`src/automation/model.ts`: `routineCreateSchema` and `Routine` gain
`workspaceWrite: z.boolean().default(false)`. `routine-service.ts` create/update
propagate it. The conversation `schedule.*` tool never sets it (stays false).

### Account setting `workspaceWriteWithoutSandbox`

`src/config/settings.ts`: `workspaceWriteWithoutSandbox: z.boolean().default(false)`
(+ `updateSettings` patch key). Read on every run decision (not cached).

## Paths and resolution (`src/workspaces/agent-workspaces.ts`)

- `paths.agentHomesDir = join(root, "agent-homes")` (`src/config/paths.ts`).
- `agentHomePath(paths, agentId) = join(paths.agentHomesDir, agentId)`.
- `assertAccountResourcePath` (`src/accounts/tenant-layout.ts`) accepts, in
  account-worker mode, the `projects` subtree **or** the `agent-homes` subtree of the
  tenant root.
- `assertAgentWorkspacePathAllowed(paths, path)`: config-time check for `path`
  entries. In account-worker mode (`VOXLOOM_ACCOUNT_WORKER=1`) the path must be inside
  `<root>/projects` or `<root>/agent-homes` (string prefix on the normalized path, plus
  `realpathSync` of the deepest existing ancestor must stay inside the same subtree).
  Outside worker mode any absolute path is allowed except the data root's own private
  files/dirs (`settings.json`, `registry.sqlite`, `credentials.json`, `control/`,
  `runtime/`, `runtime-pack/`, `host-skills/`, `provider-skills/`, `agents/` …): a
  `path` entry must not be the data root itself and must not be under a child of the
  data root other than `projects/`, `agent-homes/`, `workspaces/`, `resource-workspaces/`.

```ts
export interface ResolvedAgentWorkspace {
  id: string;            // "agent-home" | "dir-" + sha256(path).slice(0, 12)
  kind: "home" | "path";
  label: string;         // "默认工作目录" for home, basename for path
  path: string;          // absolute (not realpath'd until ensured)
  access: AgentWorkspaceAccess;
  isDefault: boolean;
}
export function resolveAgentWorkspaces(paths, agent: Pick<AgentDefinition, "agentId" | "workspaceDirectories">): ResolvedAgentWorkspace[];
// mkdir -p every directory (home with mode 0o700), then realpath each; throws AgentWorkspaceError("create_failed") on failure.
export function ensureAgentWorkspaces(paths, agent): ResolvedAgentWorkspace[];
export interface AgentWorkspaceRunScope {
  requestedCapabilities: readonly RuntimeCapability[];   // ["read","write"] when any member is controlled_write, else ["read"]
  repositoryRoot: string;                                 // default member realpath
  defaultRepositoryId: string;
  repositories: Array<{ repositoryId: string; rootPath: string; accessMode: "read_only" | "controlled_write" }>;
  directories: ResolvedAgentWorkspace[];
  writeAllowed: boolean;                                  // the decision used
}
// Builds the Runtime repository scope. read_write → controlled_write only when writeAllowed; otherwise read_only.
export function agentWorkspaceRunScope(paths, agent, decision: WorkspaceWriteDecision): AgentWorkspaceRunScope;
// Chinese instruction block listing each directory (label, access in effect, default marker) and the rule that
// absolute machine paths are not to be repeated to users; refer to directories by label. Mentions when writes
// were downgraded to read-only and why (decision.reason).
export function agentWorkspaceInstruction(scope: AgentWorkspaceRunScope): string;
```

`ensureAgentWorkspaces` is called by `AdminService.createAgent` / `updateAgent` (after
the write succeeds; a creation failure is reported but does not roll back the config)
and by every run assembly before building the scope.

## Write isolation (`src/workspaces/write-isolation.ts`)

```ts
export type WorkspaceSandboxState = "active" | "available" | "unavailable" | "off";
export interface WorkspaceWriteDecision {
  allowed: boolean;
  sandbox: WorkspaceSandboxState;
  override: boolean;        // settings.workspaceWriteWithoutSandbox
  shellSecretsSealed: boolean;
  reason: string;           // Chinese, one sentence, for UI/CLI
}
export function workspaceSandboxState(env = process.env): WorkspaceSandboxState;
export function workspaceWriteDecision(paths: VoxLoomPaths, env = process.env): WorkspaceWriteDecision;
```

- `active`: `env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE === "1"` (set by
  `AccountWorkerManager` when `accountWorkerCommand` wraps the worker in bwrap /
  sandbox-exec; see `src/accounts/worker-manager.ts`).
- `off`: account worker started without the wrapper (`VOXLOOM_ACCOUNT_WORKER=1` and not
  active), or a non-worker process where `VOXLOOM_ACCOUNT_SANDBOX` is unset/0 but the
  platform could sandbox (then report `available`).
- `available`: non-worker process, sandbox not enabled, and `/usr/bin/bwrap`
  (linux) or `/usr/bin/sandbox-exec` (darwin) is executable.
- `unavailable`: neither tool is usable on this platform.
- `allowed = sandbox === "active" || settings.workspaceWriteWithoutSandbox`.
- `reason` examples: 「沙箱已启用：工作目录可写」, 「未启用沙箱且未确认无沙箱写入：工作目录按只读生效（voxloom config set --workspace-write-without-sandbox true --ack ...）」, 「已确认无沙箱写入：Agent 命令以当前系统账号权限运行」.

This decision gates **only** agent workspace directories. Bound coding workspaces keep
their existing behaviour.

## Shell secrets sealing (`src/config/shell-secrets.ts`)

The embedded Runtime's managed processes inherit `process.env` of the host process
(`agent-core process-control.ts`). The account worker env carries
`VOXLOOM_LLM_PROXY_TOKEN`, `VOXLOOM_QCA_PAT`, `VOXLOOM_BRAVE_API_KEY`,
`VOXLOOM_EXA_API_KEY`; a root process may carry `ANTHROPIC_API_KEY` etc.

```ts
export const SHELL_SECRET_ENV_NAMES: readonly string[];  // the four VOXLOOM_* above + NATIVE_CLI_FALLTHROUGH_ENV_DENY
export const SHELL_SECRET_ENV_SUFFIXES = ["_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD", "_PAT", "_CREDENTIALS"];
export function sealShellSecrets(env = process.env): string[];   // moves matching vars into a private map, returns names
export function sealedSecret(name: string, env = process.env): string | undefined; // map value ?? env[name]
export function unsealShellSecrets(env = process.env): void;     // restores (RuntimeHost.close)
export function shellSecretsSealed(): boolean;
```

Exclusions: names ending in `_FILE`, `_URL`, `_DIR`, `_PATH` are never sealed; a
name sealed once stays readable through `sealedSecret`. `RuntimeHost.start` calls
`sealShellSecrets()` before `startInProcessRuntime`; `close()` restores. Readers
switch to `sealedSecret`: `src/accounts/provision-connection.ts:65`,
`src/accounts/provision-applier.ts:494`, `src/secrets/credential-store.ts:351-365`
(default `environment` argument), `src/executor/model-connection.ts` (reads previous
through `sealedSecret`), `src/qca/readiness.ts` if it reads env.

## Run wiring

### Conversations (`src/dispatch/dispatcher.ts`, around line 1198)

When `codingWorkspace === null && installation.repositoryBindings.length === 0 &&
event.provider !== "chat" && agent.capabilityPacks.includes("coding") &&
!localExecutionDisabled`:

- `const decision = workspaceWriteDecision(paths)`; `ensureAgentWorkspaces(paths, agent)`;
  `const scope = agentWorkspaceRunScope(paths, agent, decision)`.
- Run input: `requestedCapabilities: scope.requestedCapabilities`,
  `repositoryRoot: scope.repositoryRoot`, `defaultRepositoryId`, `repositories`.
- Instructions: `agentWorkspaceInstruction(scope)` right after the agent instructions,
  and `AUTHORIZED_CODING_AUTONOMY` when `scope.requestedCapabilities` includes write.
- A failure to create directories falls back to the previous read-only behaviour and
  logs a bounded warning.

Everything else (bound repos, multi-binding read-only rule, chat isolation) unchanged.

### Routines (`src/automation/scheduler.ts`)

If `routine.workspaceWrite && agent.capabilityPacks.includes("coding")`:
`decision = workspaceWriteDecision(paths)`, `scope = agentWorkspaceRunScope(...)`.
When `scope.requestedCapabilities` includes write: run with
`requestedCapabilities: ["read","write"]`, `repositoryRoot/defaultRepositoryId/repositories`
from the scope, **no** `workspaceRoot` (a write session cannot use an allocation root;
`workspaceId: allocationId` stays), and the instruction becomes "…Complete one bounded
run. You may modify files only inside the Agent working directories listed below…"
plus `agentWorkspaceInstruction(scope)`. Otherwise the current read-only run is kept
and the instruction gets a line explaining why the write switch did not take effect
(`decision.reason` or "Agent 没有 coding 能力").

## CLI (`src/cli.ts`, `src/agent-config-cli.ts`)

All writes follow the existing preview → `--ack` → exit 3 pattern
(`extractAcks`, `previewOf`, `assertAcksMatch`, `confirmationResult`, `dryRunResult`).

```
voxloom agent workspace list --agent ID [--json]
voxloom agent workspace add --agent ID --path PATH [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]
voxloom agent workspace set --agent ID (--path PATH | --home) [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]
voxloom agent workspace remove --agent ID --path PATH --expected-revision N [--json]
voxloom agent add|update ... [--workspace-dirs JSON]        # full replacement, same --ack rule
voxloom routine add|update ... [--workspace-write true|false] [--ack workspaceWrite]   # enabling needs --ack workspaceWrite; preview + exit 3 otherwise
voxloom config set --workspace-write-without-sandbox true|false [--ack workspace-write-without-sandbox]  # enabling needs the ack; prints the risk first
voxloom config show                                          # includes workspaceWriteWithoutSandbox and the sandbox state
voxloom agent show --agent ID                                # definition + "workspaceStatus"
voxloom trial check                                          # new item "workspace_write"
```

`agent workspace list` / `agent show`'s `workspaceStatus`:

```json
{ "sandbox": "off", "writeAllowed": false, "override": false, "shellSecretsSealed": true,
  "reason": "…", "directories": [{ "id": "agent-home", "kind": "home", "label": "默认工作目录",
  "path": "/…/agent-homes/<id>", "configuredAccess": "read_write", "effectiveAccess": "read_only",
  "isDefault": true, "exists": true }] }
```

Change classification (`src/admin/agent-change.ts`): `workspaceDirectories` joins
`ASSISTANT_FIELDS`; `setItems("workspaceDirectories", …, id = kind === "home" ? "home" : path)`
with: added entry → `confirm`; changed entry → `confirm` when access widens
(`read_only → read_write`) or it becomes default, otherwise `direct`; removed → `direct`.
The self-apply route (`agent_self` / `/agents/:id/self-apply`) must reject patches
touching `workspaceDirectories` (an Agent cannot widen its own filesystem scope).

Routine `workspaceWrite` on/off and the setting use the key names shown above; the
preview text names the risk ("定时任务将获得 Agent 工作目录写权限").

## Console / Workbench

- Agent editor (`src/admin/console/client/features/agents/view.ts`): new tab
  `["workspaces", "工作目录"]` (compact layout: inside the `agent-common-grid`). Table
  of entries: label/path (home row shows "默认工作目录（自动创建）" + resolved path from
  `workspaceStatus`), access `<select>` (读写/只读), default radio, 删除 (not for home);
  "添加目录" input (absolute path, validated like `workspaces/model.ts validPath`) +
  button. Draft field `workspaceDirectories`; `parseAgent`/`agentDraft`/`emptyAgentDraft`
  updated. A note under the table shows `workspaceStatus.reason` with the sandbox state.
- Agent detail pane (`createAgentList`): row 「工作目录」 = count + default path, row
  「写入状态」 = reason.
- Settings page: toggle 「无沙箱时允许写入 Agent 工作目录」 with a confirm dialog
  (`window.confirm` or the existing dialog helper) before enabling; uses the existing
  settings route (`/api/admin/v1/config` style; extend `configPatchSchema`).
- Routine editor: checkbox 「允许写入 Agent 工作目录」 (confirm dialog on enable).
- `GET /api/admin/v1/agents` (`admin.agentView`) returns `workspaceStatus`; the PATCH
  route accepts `workspaceDirectories`.
- Workbench (`src/channels/workbench/adapter.ts` `#session`, `#openThread`): each agent
  entry gets `workspace: { source: "bindings" | "agent" | "none", writeAllowed, sandbox,
  reason, directories: [{ label, path, access, isDefault }] }`; the rail footer in
  `assets.ts` renders 「工作目录 · 默认工作目录（读写） · repo-a（只读）」 and the reason
  when writes are downgraded. Account-mode gateway passes it through.
- Regenerate `src/admin/console/generated.ts` (`bun run console:build`).

## trial check

New item `workspace_write` (after `dws_run_mode`): `ok` when sandbox active
(「沙箱已启用：Agent 工作目录按配置可写，命令环境不含密钥」), `warn` when
`workspaceWriteWithoutSandbox` is on (「已确认无沙箱写入：Agent 命令以当前系统账号权限运行…」),
`skip` otherwise (「未启用沙箱、未确认无沙箱写入：工作目录只读」). Update
`tests/trial-check.test.ts` IDS, `tests/trial-runbook.test.ts`, `docs/trial/SINGLE-USER-TRIAL.md`.

## Docs to update in the same change

`skills/voxloom/references/cli.md`, `skills/voxloom/SKILL.md` (routine read-only
statement), `skills/voxloom-product-guide/references/schedules.md` (定时执行只读 →
unless the routine's workspace write switch is on) and `configuration.md` (logical
directory `agent-homes/<Agent ID>/`), `.knowledge/02-usage.md`,
`.knowledge/10-cli-reference.md`, `CHANGELOG.md` (Unreleased), `docs/trial/SINGLE-USER-TRIAL.md`.

## Tests (minimum)

- `tests/agent-workspaces.test.ts`: normalization (home inserted, default fallback,
  duplicates, `..`, non-absolute, >16), `ensureAgentWorkspaces` creates missing
  directories (home + nested path), `agentWorkspaceRunScope` (write only when allowed,
  default member is the repository root, read-only members, all read-only → `["read"]`),
  `assertAgentWorkspacePathAllowed` in worker mode.
- `tests/write-isolation.test.ts`: states and decision with/without override.
- `tests/shell-secrets.test.ts`: sealing removes vars from env, `sealedSecret` still
  returns them, unseal restores, suffix exclusions.
- Registry: migration from a v62 fixture keeps agents (legacy `[]` → home default);
  routine `workspaceWrite` round-trips.
- Dispatcher: unbound conversation with a coding agent runs with
  `["read","write"]` + agent home root when the decision allows, `["read"]` + home root
  when it does not; bound conversation unchanged.
- Scheduler: `workspaceWrite` routine runs with write + home root when allowed; read-only
  otherwise; routine without the flag unchanged.
- CLI: `agent workspace add` preview/exit 3, with `--ack` writes; `remove` direct;
  `routine update --workspace-write true` needs the ack; `config set` ack; help strings.
- Console client: editor tab adds/removes rows and emits the draft; server PATCH
  round-trips `workspaceDirectories`; Workbench session exposes `workspace`.
