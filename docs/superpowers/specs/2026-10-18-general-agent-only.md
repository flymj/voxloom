# 只剩「通用 Agent」：删掉编程能力包与仓库绑定，知识库 Agent 退化为只读标记

日期：2026-10-18 · 基线：origin/main `7b0d19a`（减法计划 R1–R10 已落地，见 `2026-10-17-voxloom-subtraction-analysis.md` §12）· 性质：设计 + 分片，Sonnet 5.5 实施

## 0. 结论

减法计划之后，Agent 仍然有三个「类型维度」：`capabilityPacks: assistant|coding|exec`、`codingExecutionMode`、`kind: local|qca|a2a`，以及一套只为「编程」存在的平行机器（coding task 管线、Aerie/QCA 执行器、workspace pool / node / job / lease、会话级 `repositoryBindings` 与 `codingWorkspaceId`）。对照两条主线：

- 「编程」不是一种能力，而是通用 Agent 在**自己的工作目录**里用 shell + git 干活，写操作用**发起人本人的身份**（a1 / acode / gh 连接）推送——这正是 R6 定下的规则。后台长任务已经是个人任务的属性（后台运行 + 运行时限），不需要第二种运行类型。
- 「知识库问答 Agent」不是一种类型，而是一个**只读标记**：绑定知识库、关闭联网、没有插件、没有可写目录；它永远不需要身份，所以所有发送者都走只读路由，注册 / 暂停 / 登录链接整条路径对它都不存在。

做完本文的 R11–R14 之后，VoxLoom 只有一种 Agent：**通用 Agent** = 指令 + 模型 + 工作目录 + 绑定的知识库 + Skill + MCP 服务器；身份来自发起人的插件连接；`readOnly` 是一个标记；`kind: qca|a2a` 只在编译进对应 feature 时存在。

## 1. 决策（已按推荐执行；D12 请留意）

| # | 决策 | 结果 |
|---|---|---|
| D9 | 编程管线（coding task service/scheduler/runner、Aerie 运行时、QCA task executor、workspace pool/node/job/lease、`codingExecutionMode`、`capabilityPacks`）| **藏**到 feature `coding-pipeline`，默认关；`capabilityPacks` 与 `codingExecutionMode` 从 Agent 定义删除（存量值忽略） |
| D10 | 会话级 `repositoryBindings` / `codingWorkspaceId` / coding workspaces | **删**，由工作目录规则取代（§3）；迁移时把存量绑定打印成一条 operator 可复制的指令句 |
| D11 | 知识库 Agent | Agent 新增 `readOnly: boolean` + 创建抽屉里的「知识库问答」预设；只读 Agent 的所有消息走只读共享路由 |
| D12 | 群知识 / 记忆（candidates、digest、forget、tombstones、stewards、群知识折叠）与 Dream | **藏**到 feature `group-memory`，**默认关**（与 R10 的默认一致；部署若在用群知识，需在 `VOXLOOM_FEATURES` 里加上）。Dream 随该 feature 一起开关 |

## 2. R11 Agent 即通用 Agent；编程管线成为 feature

- `src/domain.ts`：删 `capabilityPacks`、`agentCapabilitiesSchema`、`codingExecutionMode`、`codingExecutionModeSchema`；解析存量 JSON 时忽略这两个键（宽容读）。`kind` 保留（R10 已按 feature 门控 qca/a2a）。
- 所有 `capabilityPacks` 判定（39 处：`runtime/pack.ts`、`dispatch/intake-router.ts`、`personal-tools/agent-run.ts`、`automation/routine-broker.ts`、`coding/task-service.ts`、`dispatch/dispatcher.ts`、`ops/*`、Console、CLI 的 `--capabilities`）：assistant 判定一律为真；coding 判定改为 `featureEnabled("coding-pipeline")`；exec 判定改为 `featureEnabled("ops")`（R10 已有）。
- `src/config/features.ts` 新增 `coding-pipeline`：关时不启动 coding task scheduler/runner/execution coordinator、Aerie coding runtime、QCA task executor、workspace pool / node / job / lease 服务；`intake-router` 不再产生 coding 路由（每个请求都是通用运行，写能力由工作目录决定）；admin 路由 `/api/admin/v1/{coding,coding-workspaces,nodes,workspace-pools,jobs,leases}` 404 `feature_disabled`；CLI `coding`、`coding-workspace`、`node`、`workspace-pool`、`job`、`lease`、`workspace`（池相关子命令）打印「该功能未在本构建中启用（VOXLOOM_FEATURES）」退出 2；Console 的 任务看板/执行机器 已在 `ops` 下，代码仓库页在 R12 删除。
- Runtime 能力：`requestedCapabilities` 只由工作目录决定（有 `read_write` 目录 → `["read","write"]`，否则 `["read"]`），`isolation.localExecution=disabled` 仍强制只读；`workspaceWriteWithoutSandbox` 与 write-isolation 不动。
- Trace：`run.prepared` 增加 `workspace: {dirs: n, write: boolean}`；删除 `capabilities` 里的 pack 名。
- 文档：AGENTS.md 里「embedded Runtime 是默认 coding executor / Aerie 可选」改写为「通用 Agent 在工作目录里编程；Aerie 管线是 `coding-pipeline` feature」。

## 3. R12 仓库是工作目录的行为，不是配置

- 删 `ConversationInstallation.repositoryBindings`、`codingWorkspaceId`（registry 迁移：列保留、不再读写；启动时若存量非空，打印 `repository_bindings_dropped {installationId, repos}` 日志并在 operator「需要处理」页给出一条可复制的句子「本群的 Agent 常用仓库：<url>」，供写进 Agent 指令）；删 coding workspaces 的 registry 表读写、`coding-workspace` CLI、`conversation bind --coding-workspace|--repositories`、Console 代码仓库页与安装编辑器里的仓库授权区；`registry-continuity` 快照同步。
- 新平台设置 `gitHosts: string[]`（默认 `github.com, gitlab.com, code.alibaba-inc.com`，与 `skillSourceHosts` 同形）；运行时 `git clone/fetch/remote add` 只允许白名单主机（在 shell 工具的命令前置检查或 git 的 `url.<base>.insteadOf` 配置里实现，二选一并说明）。
- 克隆规则（写进 `agentWorkspaceInstruction` 与 agent-awareness）：仓库放在 Agent 的 `projects/<host>/<org>/<repo>`；读可复用这份检出；改动在 `voxloom/<task-id>` 分支（或 worktree）上做；推送只用发起人的插件 CLI（`acode` / `gh`），shell 环境里不注入任何 git 凭据；永不 `--force`。
- 缓存卫生：`projects/` 的仓库检出按 LRU 清理（平台设置 `repoCache: {maxBytes, maxAgeDays}`，默认 20 GiB / 30 天），在 Dream 之外的一个独立 tick 里执行并写 `workspace.pruned` 日志。
- 发起人身份：R6-3 的插件路由已经保证推送走本人连接；本片只需确认 shell 里没有共享身份的凭据可用（测试：共享 a1 的群里，成员运行 `git push` 不能成功，除非自己连接了）。

## 4. R13 只读 Agent 与 group-memory feature

- `AgentDefinition.readOnly: boolean`（默认 false）。只读 Agent：`workspaceDirectories` 全部 `read`，`mcpServers` 只允许 read 级工具（挂载时按 `tools.levels` 钳制），没有插件动作，`webAccess` 默认 off（会话仍可用 R8 的 on 覆盖），Runtime `["read"]`。
- 路由：dispatcher 在 `route.decided` 之前判断 Agent `readOnly` → 一律 `shared_read`（reason `agent_read_only`），群与私聊相同；不建号、不暂停、不发链接；访客/open 主体也一样回答。只读 Agent 的共享来源只挂 MCP 读工具与 Skill（共享插件不挂）。
- 预设：Agent 创建抽屉新增「知识库问答」预设 = `readOnly: true` + 绑定 KB 多选 + 指令模板「只根据已绑定的知识库回答；知识库里没有的内容请直接说明没有，不要猜测，也不要使用外部信息。」；Agent 列表显示 只读 徽标；CLI `agent add --read-only`。
- feature `group-memory`：关时不启动 conversation observer / memory lifecycle / digest / Dream 调度器，不注册 `group_memory` 工具，隐藏 Console 群知识折叠、`knowledge candidate|forget|digest|member-setting` CLI 返回「未启用」，admin 路由 404 `feature_disabled`；`dreamTime` / `dreamTimeOverride` / `memoryModelId` 字段保留但无效。
- Trace：`route.decided {route: shared_read, reason: agent_read_only}`；`run.prepared.read_only: true`。

## 5. R14 收尾

docs/operators、README、CHANGELOG、本文 §6 实施状态；`bun run verify` 两种构建；截图：只读 Agent 预设抽屉、Agent 列表徽标、operator 平台设置里的 `gitHosts` 行。

## 6. 实施状态

以下为 R11–R14 落地后的状态（实施：Sonnet 5.5；评审：Fable）。基线之后的无关提交（`63c9e0a` 群任务回执、`7f45152` Runtime 协议重置分类、`b3733e5` 不变量测试修正）不属于本程序。

| 片 | 提交 | 落地内容 | 偏离 / 遗留 |
|---|---|---|---|
| R11 | `4ec788b` | `capabilityPacks`、`codingExecutionMode` 从 Agent 定义删除（存量 JSON 宽容读，registry 列保留）；assistant 判定恒真、coding 判定 = `coding-pipeline`、exec 判定 = `ops`；新 feature `coding-pipeline`（默认关）门控 coding task 服务 / 调度 / runner / 协调器、Aerie 运行时、QCA task 执行器、pool/node/job/lease、intake 的 coding 路由、admin 路由（404 `feature_disabled`）与 CLI 组；`requestedCapabilities` 由工作目录推导；`run.prepared` 记录 `workspace {dirs, write}`；`--capabilities` / `--coding-execution-mode` 报「该参数已移除」；AGENTS.md 改写 | Aerie 的协议类型仍要求固定的 `capabilityPacks` 列表，由 runtime-authority 提供；`node/workspace-pool/job/lease` CLI 需要 `routines` **和** `coding-pipeline` 同时启用；前台 coding 路径在生产中不可达但保留；内置默认指令里仍有「授权代码仓库只读检查」一句（文案，未改） （R14 收尾时已改为「在工作目录里读取实际代码核对事实」）|
| R12 | `9fc20a3` | 删 `repositoryBindings` / `codingWorkspaceId`（列与表保留，不再读写）、`coding-workspace` CLI 组、`/api/admin/v1/coding-workspaces`、`conversation bind --coding-workspace\|--repositories`、编辑器的仓库授权折叠、operator 代码仓库页（别名落到 #supply）；一次性 `repository_bindings_dropped` 提示（审计标记 + 可复制句子）；平台设置 `gitHosts`、`repoCache`（运行设置里的 代码仓库主机 行与 `config set --git-hosts / --repo-cache-*`）；每次运行的托管 gitconfig（无 credential helper、askpass `/bin/false`、无 ssh key、`protocol.ext` never）；工作目录指令写入克隆规则；运行结算时的 `workspace.repos` 审计步骤；每小时一次的 `projects/` 清理（按时间与 LRU，跳过脏检出，写 `workspace.pruned`） | git 主机白名单是「指令 + 事后 `workspace.repos` 审计」，因为 Runtime 没有能看到命令文本的前置钩子（与 §3 的二选一不同，两者都没采用 `insteadOf`）；**安全遗留**：Runtime 原生 `git_push` / `git_fetch` 会清掉 `GIT_CONFIG_*` 并使用 OS 用户自己的 gitconfig，因此绕过托管 gitconfig 与白名单，需要给 Agent 运行使用专用 Unix 用户（参见「Agent OS account isolation」方向）和/或 `git` PATH shim；`coding_workspaces` registry 方法保留（无 operator 入口），因为 task 记录只存 workspace id；intake 的 `codingRepositories` 接缝仅测试使用；`taskMode` installation 字段仍在；公告投递在 group-memory 关闭时仍会校验已排队的 `memory_digest` 行 |
| R13 | `7a65fb1`（+ 测试修正 `b3733e5`） | `AgentDefinition.readOnly`（registry v74）：只读目录（否则 400 `read_only_agent`）、无插件动作、MCP 读上限、Runtime `["read"]`、inherit 的网页访问解析为关；dispatcher 对只读 Agent 一律 `shared_read`（`route.decided agent_read_only`，群 / 私聊、成员 / 访客相同，不建号、不暂停、不发链接）；创建抽屉预设「知识库问答」、只读徽标、编辑器开关、`agent add --read-only` / `--preset kb`；feature `group-memory`（默认关）门控观察者、记忆生命周期 / digest / tombstone / outbox、Dream、`group_memory` 工具、候选与自省日志路由、`knowledge ...` CLI 与 Console 折叠；`dreamTime` / `dreamTimeOverride` / `memoryModelId` 字段保留但无效 | 部署须知：源码运行或默认二进制**不启用任何**可选 feature；原先使用群知识 / Dream 的部署必须在 `VOXLOOM_FEATURES` 里显式加入 `group-memory`（需要编程管线则加 `coding-pipeline`），或使用 `dist/voxloom-all` |
| R14 | 本提交（由主人 squash） | operator 文档（console、dingtalk、aerie、multi-repository-tasks、agent-skills 的引用）、README 的 feature 表与 operator 流程、CHANGELOG `Unreleased`（Added / Changed / Removed + 部署须知）、本节、截图；`docs/operators/multi-repository-tasks.md` **改写**为「Agent 工作目录里的仓库」（保留文件名，因 README / agent-skills / 历史文档已链接）；AGENTS.md 的 executor 句子已由 R11 改好，核对无误 | `docs/verification/*` 与 `docs/superpowers/*` 里的历史回执 / 规格保持原样（仍含 capabilityPacks 等旧词）；`bun run verify` 两种构建未在本片重跑（无代码改动） |

### 主线验收

1. **一个通用 Agent**：定义 = 指令 + 模型 + 工作目录（`read_write` 目录决定能否写）+ 绑定的知识库 + Skill + MCP 服务器；没有能力包、没有 coding 模式；身份来自发起人在 个人资源 → 工作帐号 里连接的 a1 / acode / gh / DWS 插件。
2. **知识库问答 Agent**：创建抽屉选「知识库问答」（或 `agent add --preset kb --knowloom-kb ...`）= `readOnly`，只能根据已绑定的知识库回答；任何发送者（已注册、未注册、访客、群成员）都走只读共享路由，没有注册 / 暂停 / 登录链接路径。
3. **成员让通用 Agent 读 / 改仓库**：不需要 operator 配置；Agent 把仓库克隆到自己工作目录的 `projects/<host>/<org>/<repo>`，在 `voxloom/<task-id>` 分支上改动，只通过发起人自己的 `acode` / `gh` 推送（shell 里没有共享凭据），永不 `--force`；主机受 `gitHosts` 约束（见上面的遗留项）。
4. **operator 启用可选 feature**：从源码运行设置 `VOXLOOM_FEATURES=coding-pipeline,group-memory`（或 `all`，可再加 `routines` 等）；编译用 `VOXLOOM_FEATURES=coding-pipeline,group-memory bun run compile`（写到 `dist/voxloom-<list>`）或 `bun run compile:all`。`voxloom version` / `doctor` 打印已启用列表；关闭的 feature 在 CLI 报 `该功能未在本构建中启用（VOXLOOM_FEATURES）`，admin 路由 404 `feature_disabled`。

### 截图（`assets/2026-10-18-general-agent/`，源码 + `VOXLOOM_FEATURES=all` + 临时数据目录，headless Chrome / CDP）

- `agent-create-kb-preset.png`：创建抽屉，预设选「知识库问答」（知识库选择器在前，说明文字）。
- `agent-list-read-only-badge.png`：Agent 列表里「制度问答」带 只读 徽标。
- `agent-editor-no-packs.png`：编辑器，基础区只有「只读问答 Agent」开关，没有能力包 / coding 模式控件。
- `operator-settings-git-hosts.png`：平台设置 → 运行设置，代码仓库主机（`gitHosts`）行与仓库检出缓存上限。
