---
status: draft-for-review
date: 2026-10-12
revised: 2026-10-12 第二稿，按用户反馈改为"统一项目克隆 + 每个请求一个 worktree + 以发起人身份提交"，删除按会话的长期根与串行点
code-baseline: 6b8d8b5 (origin/main；含 2026-10-11 的 Agent 工作目录第一阶段)
supersedes: 会话级代码仓库绑定（coding-workspace / conversation bind --repositories / installation rebind）
related: 2026-10-11-agent-workspace-directories-design.md
---

# Agent 项目取代会话级仓库绑定：模型、并发与迁移

## 1. 结论

用户看不见服务器上的目录。现在的"代码仓库"是管理员登记的一条服务器路径，再按会话授权给 Agent；对远端用户来说这是一个空概念。真实的来源是 git 远端：Agent 既然能在自己的工作目录里 `git clone`，"仓库"就应该是 Agent 自己克隆出来、自己管理的项目，而不是预先登记的路径。

本稿把 2026-10-11 落地的"Agent 工作目录"扩成**Agent 项目**，让它完整接管会话级绑定今天承担的三件事（授权范围、后台编程任务的仓库作用域、Aerie 的单一根目录），补上多会话共用一个 Agent 时的并发隔离，并给出从绑定到项目的迁移路径。会话级绑定进入废弃周期，三个阶段后删除。

用户已确认的方向：

- 会话绑定不是正确的模型；Agent 自己的工作目录可以自然地取代它。
- 先写 spec，包含迁移和并发处理。

## 2. 第一性原则

1. **项目属于 Agent，不属于会话。** 谁来对话不改变 Agent 能碰哪些代码；会话最多只能收窄（只读 / 关闭），不能扩大。
2. **仓库来自远端 URL。** 本地目录只是克隆结果或缓存。管理员登记服务器路径的入口保留给确实在本机的目录（`path` 项目），不再是主路径。
3. **一个 Agent 一份项目克隆，一个请求一个 worktree。** 群聊里多个人共用一个 Agent 时，项目只有一份规范克隆；每个请求在自己的 worktree 和分支上工作，以发起人的身份提交；共享只发生在远端（push / PR）和宿主对规范克隆的 fetch。
4. **权限门不变。** 写入只在账号沙箱激活或账号确认无沙箱写入时生效；agent shell 不继承宿主密钥。这些是 P0 已经落地的规则，本稿不改。

## 3. 数据模型

### 3.1 Agent 项目（扩展 `workspaceDirectories`）

沿用 `agents.workspace_directories_json`，条目 `kind` 从 `home | path` 扩成 `home | path | git`，不改列：

```ts
type AgentProject =
  | { kind: "home"; access; isDefault }                               // 隐含，恒存在
  | { kind: "path"; path: string; access; isDefault }                  // 本机目录（原"工作目录"路径条目；也是绑定迁移的落点）
  | { kind: "git"; name: string; url: string; ref?: string; access; isDefault };
// access: "read_write" | "read_only"；恰好一个 isDefault；总数 ≤ 16
```

- `git` 项目的克隆位置固定为 `agent-homes/<agentId>/projects/<name>/`（`name` 为 `[A-Za-z0-9._-]{1,64}`，默认取 URL 末段去 `.git`）。URL 只允许 `https://` 与 `ssh://`/`git@` 形式；`ref` 可选（分支或 tag），缺省用远端 HEAD。
- `path` 项目继续受 `assertAgentWorkspacePathAllowed` 约束（账号 worker 内只能在 `projects/` 或 `agent-homes/` 下）。
- 规范化规则（`normalizeAgentWorkspaceDirectories`）扩展：`git` 项目的 `name` 唯一且不与 `path` 项目的目录重名；`git` 与 `path` 的落地路径不得重叠。
- 变更分级沿用 P0：新增条目 confirm，`read_only → read_write` 或改默认 confirm，删除 direct。Agent 不能修改自己的项目（self-apply 继续拒绝）。

### 3.2 Agent 主目录布局

```
agent-homes/<agentId>/
  projects/<name>/              # git 项目的规范克隆（统一的一份）；运行时只读，只由宿主 fetch
  runs/<requestId>/             # 每个请求的工作区：默认 cwd（非项目文件、临时产物）
  runs/<requestId>/<name>/      # 该请求为项目 <name> 开的 git worktree
```

`home` 条目对运行暴露的是 `runs/<requestId>/`（而不是 `agent-homes/<agentId>/` 本身），这是 P0 之后的行为变化，见 §5。

### 3.3 会话级收窄

`installations` 新增一列 `workspace_access TEXT NOT NULL DEFAULT 'inherit'`（`inherit | read_only | off`）：

- `inherit`：按 Agent 项目配置。
- `read_only`：这个会话的运行即使 Agent 项目是 `read_write` 也只读；用于把一个有写权限的 Agent 放进一个只允许看的群。
- `off`：不暴露任何项目，退回纯问答。

这是会话能表达的全部，不再有"这个会话绑了哪几个仓库"。

### 3.4 废弃对象

| 对象 | 处理 |
| --- | --- |
| `coding_workspaces` 表、`CodingWorkspaceDefinition` | P2 停止读取，P3 用 rename→drop 的既有模式删除 |
| `installation_repository_bindings`、`installations.coding_workspace_id` | P2 迁移进 Agent 项目后置为休眠列（同 `installations.knowloom_kb` 先例），P3 删除 |
| `coding_tasks.coding_workspace_id / _revision / _root_digest`（会话库 v24）、`coding_tasks_v2.coding_workspace_id`、权限快照里的 `codingWorkspace*` 字段 | 列名不改，语义改为"项目 id / Agent 修订 / 根摘要"（§6.2），避免重建会话库 |
| `coding_repository_integration_leases` | 保留，租约对象改为项目根或会话根（§5） |
| `registry-continuity` 快照里的 `codingWorkspaces` 与 `repositoryBindings` | P2 起改为导出 Agent 项目与 `workspace_access` |

## 4. 授权与安全

- **谁能加项目**：账号所有者 / 管理员，经 Console 或 CLI，走 preview + `--ack`。群聊成员、定时任务、Agent 自身都不能。
- **写入门**：`workspaceWriteDecision` 不变（沙箱激活或账号确认）。决定为只读时，所有项目按只读暴露，说明文字进 instructions。
- **会话收窄**在写入门之后再收一层：`effective = min(agentProjectAccess, installation.workspace_access, writeDecision)`。
- **路径披露**：`PublicPathPolicy` 的根从绑定的工作区根改为 Agent 项目根集合（规范克隆与会话根都算），`discloseCodePaths` 语义不变。对用户只显示项目名和相对路径。
- **git 凭据**：本稿不解决私有仓库凭据。P1 只保证公开 HTTPS/SSH 可达仓库（账号 worker 内没有 `~/.ssh`、没有 credential helper，这是现状）。后续另立设计：把凭据放进个人资源 / 凭证库，通过 `GIT_ASKPASS` 辅助进程按需读取，不进 shell 环境。

## 5. 并发与提交身份

### 5.1 现状

- 前台对话 lane 按发送者划分，Runtime 会话也按发送者划分；两个人在同一个群里可以同时以写权限跑在同一个根上。
- 只有后台编程任务在 `controlled_write` 时取仓库租约（按 git common dir 识别，30 s 续租）。对话运行和 `workspaceWrite` 定时任务都不取。
- Runtime 侧没有工作根锁；`withMutation` 只保护它的注册表元数据。
- VoxLoom 从不请求 worktree 会话，只合并子任务 worktree。

也就是说 P0 之后，"多个会话共用一个 Agent 的 home"确实会互相踩，绑定模型只是因为"各会话各绑各的"而偶然回避了它。

### 5.2 设计：统一克隆，每个请求一个 worktree

**请求**（request）= 一次需要写权限的运行：一条前台消息触发的会话运行、一个后台编程任务、一次定时任务执行。`requestId` 取对应的 inboxId / taskId / jobId。

宿主在提交运行前组装 repository scope：

1. **规范克隆**：对作用域内每个 `git` 项目，保证 `projects/<name>/` 存在（首次 `git clone --filter=blob:none`，之后按 §5.4 的节奏 `git fetch`）。更新时持 `projects/<name>.lock` 文件锁；运行永远不直接看到规范克隆。
2. **请求工作区**：`mkdir -p runs/<requestId>/`（0700），作为默认 cwd，对应 `home` 条目。
3. **worktree**：为默认项目立即执行 `git worktree add runs/<requestId>/<name> -b vox/<requester>/<requestId 前 8 位> <ref 或远端 HEAD>`；作用域里的其它 git 项目通过宿主能力 `project.checkout(name[, branch])` 按需创建（同样落在 `runs/<requestId>/<name>`），避免每个请求预开 16 个 worktree。运行看到的成员是这些 worktree，access 按配置。
4. **续做**：请求默认从远端 HEAD 开新分支。用户要"接着上次改"时，Agent 调 `project.checkout(name, branch)` 把已有分支（例如上一条消息产生的 `vox/alice/1a2b3c4d`）检出到本请求自己的 worktree；一个分支同一时刻只允许一个 worktree 检出（git 本身的约束），冲突时宿主返回「该分支正被另一请求使用」。
5. **path 项目**：无法 worktree，仍直接暴露原路径；`read_write` 时取仓库租约（复用 `coding_repository_integration_leases`，identity 为根的 realpath），被占用时对话运行等待至多 60 s，超时回复「项目 X 正被另一个运行使用，请稍后再试」；定时任务在该次运行里把该项目降为只读并写入说明。
6. **合并**：不自动合并回规范克隆。写回远端由 Agent `git push`（Runtime `local_git` 的 push 走冻结的远端别名）或建 PR；规范克隆只由宿主 fetch 更新。后台编程任务现有的子任务 worktree 合并逻辑不变，它合并的是请求 worktree 内部的子 worktree。

因为每个请求都有自己的 worktree 和分支，前台 lane 不需要新增串行点：同一群里两个人、同一个人连发两条，都是并行的独立请求。唯一的锁是规范克隆的 fetch 锁和 `path` 项目的租约。

### 5.3 提交身份

每个写运行的 git 提交以**发起人**的身份记录，不是 Agent 的：

- 宿主按发起人解析 `GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL / GIT_COMMITTER_NAME / GIT_COMMITTER_EMAIL`，通过 Runtime 的运行级环境覆盖注入（managed process 的 `environment` 覆盖，不进账号 worker 的全局环境）。
- 解析顺序：(1) 账号配置的 git 身份（`我的账号` 新增「代码提交身份」：姓名、邮箱；CLI `my account git-identity set`）；(2) 没有配置时用账号显示名 + `<userId>@users.voxloom.invalid`；(3) 钉钉/飞书群成员若已绑定账号（`account_dingtalk_bindings`）走 (1)/(2)，未绑定用发送者显示名 + `<senderId>@<provider>.voxloom.invalid`；(4) 定时任务用创建者身份，操作员创建的用 Agent 名 + `<agentId>@agents.voxloom.invalid`。
- 提交信息末尾由宿主要求 Agent 附一行 `Requested-by: <显示名> via VoxLoom <provider>`（instructions 规则，不强制改写提交）。
- **推送凭据**（用发起人自己的账号 push）不在本稿：P1 只能推送到账号 worker 环境本身可达的远端（公开仓库、或宿主配置的部署密钥），每个用户自己的 token 由后续的凭据设计（个人资源 + `GIT_ASKPASS` 辅助进程）补上。分支名里带发起人，是为了那时能直接按人授权。

### 5.4 生命周期

- `runs/<requestId>/` 在运行结束后保留（供回看、续做、push），默认保留 14 天或最多 50 个请求（先到为准），超出时按最后使用时间清理未推送提示后再删；分支不删（在规范克隆里仍可见）。阈值放 settings（`agentRunRetention`）。
- `voxloom workspace purge --agent ID [--request ID]` 与 Console Agent 详情里的「清理请求工作区」入口。
- 规范克隆 fetch：写运行前若距上次 fetch ≥ 10 分钟则 fetch（后台任务总是 fetch）；`agent workspace sync` 手动触发。
- Runtime 会话：`repositoryRootDigest` 覆盖请求工作区 + worktree 成员，因此每个请求天然是新的 Runtime 会话；前台的"同一会话复用 Runtime 会话"只对只读运行保留。绑定纪元（`binding_epoch`）在 P2 后只由 `workspace_access` 变化推进。

## 6. 运行接线

### 6.1 前台对话

`dispatcher` 不再区分"绑了仓库 / 没绑"。统一流程：取 Agent 项目 → `workspaceWriteDecision` → 会话收窄 → 只读则沿用现有会话根；需要写则 `prepareRequestScope(requestId, requester)`（§5.2、§5.3）→ 提交。`conversationRunAuthority` 的 `codingWorkspaceRoot` 入参删除；`hasCoding && 绑定 ≤ 1` 的条件删除。

### 6.2 后台编程任务

- `admitForIntake` 的 `codingWorkspace / repositories / defaultRepositoryId` 改为 `projects`（来自 Agent 项目，经收窄）与 `defaultProjectId`。
- 冻结的权限快照 `FrozenCodingRepositoryPermission` 字段语义：`codingWorkspaceId ← 项目 id`（`agent-home` / `git-<name>` / `dir-<hash>`），`codingWorkspaceRevision ← Agent 修订`，`rootDigest ← 规范克隆（git）或路径（path）的 realpath 摘要`，`bindingId/bindingRevision ← ""/0`。任务运行时复核：Agent 修订未变、项目仍存在、access 未收窄；否则按现有"绑定失效"路径失败。
- `resolveTaskRepositories` 的输出改为该任务请求工作区里的 worktree 成员；任务租约只对 `path` 项目保留。
- `coding-event-import`、projection verify/repair 跟随字段语义，不改表。
- Aerie 执行器维持单根：它只拿默认项目的 worktree 作为 `cwd`，`repositories` 仍被拒绝（现状）。

### 6.3 定时任务

`workspaceWrite` 为真时按 §5.2 以 `jobId` 为请求组装，提交身份按 §5.3 (4)；为假时维持只读的池分配运行。P0 的"写入未生效说明"保留。

### 6.4 Intake

- 提示词删除 `coding_repositories` 与多仓库选择规则；`coding_workspace.available` 改为"Agent 是否有可写项目"。
- 决策只回答两件事：路由（`sync_answer | coding_task | remote_delegate | clarification`）与 `requiresWrite`。v3 的 `repositories` 字段改为可选的 `project`（项目名），只有 brief 明确指向某个项目时才填；缺省用 Agent 默认项目。
- 多项目不再触发"请说明涉及哪些仓库"澄清——所有项目都在作用域里，Agent 自己 `cd`。
- `CODING_WORKSPACE_UNAVAILABLE` 改为「这个 Agent 还没有可写项目」，只在 Agent 没有 coding 能力或会话 `workspace_access=off` 时出现。

### 6.5 Workbench / 个人任务

Workbench 右栏显示项目列表、生效权限与原因，以及最近一次请求的工作区与分支名；`source: "bindings"` 分支删除。个人任务不变。

### 6.6 宿主能力 `project.*`

新增一个 host capability provider（与 `group_memory`、`robot_push`、`routine` 同机制）：`project.list`（作用域内项目、是否已检出、分支）、`project.checkout(name, branch?)`（在本请求工作区创建 worktree，返回路径）、`project.status(name)`（分支、未推送提交数）。只在写运行里挂载；不提供合并或删除分支。

## 7. 迁移

### 7.1 注册表 v63 → v64

一步完成，可重复执行：

1. `installations` 加列 `workspace_access TEXT NOT NULL DEFAULT 'inherit'`。
2. 对每个有绑定（`installation_repository_bindings` 或 `coding_workspace_id`）且 Agent 为 `local` 的安装：
   - 对每个绑定的、已启用的 `coding_workspaces` 行，若 Agent 项目里尚无同 realpath 的 `path` 条目，追加 `{kind:"path", path: root_path, access: binding.access_mode 映射, isDefault:false}`；已有则 access 取两者较宽者。超过 16 条时停止追加并记录。
   - 若该安装的所有绑定都是 `read_only`，置 `workspace_access='read_only'`。
   - 若 Agent 的全部安装对"默认仓库"意见一致，把对应 `path` 条目设为默认并把 `home` 的 `isDefault` 清掉；否则默认留在 `home`。
   - 为 Agent 写一条 `agent_revisions`，source=`migration`，changedKeys=`workspaceDirectories`，使 `agent revisions` 能看到迁移来源。
3. 被禁用的工作区、Agent 不是 `local` 的安装：不迁移，写入迁移报告。
4. 迁移报告写到 `<root>/migrations/v64-agent-projects.json`（每个安装的处理结果），`voxloom doctor` 读取并在 `agent show` 的 `workspaceStatus.migration` 里标出"来自会话绑定"的条目，直到管理员编辑过该 Agent 的项目。
5. 绑定表与 `coding_workspace_id` 列保留但不再被读取。

会话库（`workspace.sqlite`）不升版：`coding_tasks` 的三列按 §6.2 改语义，已有任务行在复核时按旧语义（绑定）失败→现有"绑定已变化"处理，等同于迁移时把运行中的任务判为需要重新发起；迁移前把运行中任务跑完是运维要求，写入发布说明。

### 7.2 三个阶段

| 阶段 | 内容 | 兼容 |
| --- | --- | --- |
| P1 | `git` 项目、会话根与 worktree、写运行串行、intake 简化、Console/CLI/Workbench 改造；绑定仍被读取但**优先级反转**：有绑定时把绑定并入该次运行的项目集合（按 `path` 项目处理），不再独占 | `coding-workspace`、`conversation bind --repositories`、`installation rebind --repositories` 继续可用，输出 `deprecated` 警告与替代命令 |
| P2 | v64 迁移；代码停止读取绑定；Console「代码仓库」页、安装编辑器的仓库选择、Agent 页「会话与代码仓库」面板删除；CLI 旧命令改为返回错误并指向 `agent workspace` | 旧命令只在 `--json` 里返回 `{deprecated:true, replacement:...}`，exit 2 |
| P3 | rename→drop 删除两张表与休眠列；清理 `FrozenCodingRepositoryPermission` 的 `binding*` 字段 | 无 |

P1 和 P2 之间至少隔一个发布，让管理员先在 `agent show` 里核对迁移预览（`voxloom agent workspace migrate-preview --agent ID` 只读输出 v64 会做什么）。

## 8. Console 与 CLI

- Agent 配置「工作目录」区更名「项目」：表格列为 名称/来源（默认目录 · git URL · 本机路径）、权限、默认；「添加」有两种：git URL（必填 URL、可选名称与分支）和本机路径。状态行显示规范克隆是否已就绪、最近 fetch 时间、worktree 数。
- 会话（安装）编辑器：仓库选择删除，替换为一个三态「项目访问」（继承 / 只读 / 关闭）。
- Agent 详情：「项目」「最近请求工作区」两行；「写入状态」沿用。「我的账号」新增「代码提交身份」。
- Workbench：§6.5。
- CLI（保留 `agent workspace` 组名，避免 P0 刚上线就改名）：

```text
voxloom agent workspace add --agent ID (--path PATH | --git URL [--name NAME] [--ref REF]) [--access …] [--default] --expected-revision N [--ack KEY ...] [--dry-run]
voxloom agent workspace set|remove ... (--path PATH | --name NAME | --home)
voxloom agent workspace list --agent ID            # 增加 clone 状态、会话根列表
voxloom agent workspace sync --agent ID [--name NAME]   # 宿主侧 fetch 规范克隆，不进运行
voxloom agent workspace migrate-preview --agent ID      # 只读，P1 提供，P2 的迁移按此执行
voxloom installation workspace-access --installation ID --mode inherit|read_only|off --expected-revision N
voxloom my account git-identity show|set --name NAME --email EMAIL       # 发起人提交身份（§5.3）
voxloom workspace purge --agent ID [--request ID]
```

ack 键沿用 `workspaceDirectories+:<name|path>` 等。`conversation bind`/`installation rebind` 的 `--coding-workspace`/`--repositories` 在 P1 打印 deprecated 警告，P2 报错。

## 9. 实施分期与验收

P1 分片（每片一个提交，Fable 审、Sonnet 实现）：

1. 模型：`git` 项目条目、规范化、`installations.workspace_access` 与收窄计算、账号 git 身份、`agent workspace add --git`、迁移预览。
2. 请求工作区：`prepareRequestScope`（规范克隆 clone/fetch 与锁、`runs/<requestId>` 与默认项目 worktree、发起人身份环境覆盖、path 租约与等待）、`project.*` 宿主能力、保留/清理；dispatcher / scheduler / task-runner 接入；Aerie 单根。
3. Intake 简化与提示词；后台任务快照字段语义；projection verify 跟随。
4. Console / Workbench / CLI 其余部分与文档、deprecated 警告。

验收（自动化）：

- 两个发送者在同一群里同时请求写同一个 git 项目：并行执行，各自 worktree 与 `vox/<requester>/…` 分支，提交 author 分别是两人的身份，规范克隆内容不变。
- 同一个人连发两条请求：两个请求工作区；第二条用 `project.checkout(name, 上一分支)` 续做时在新 worktree 里检出同一分支，第一条仍在运行时得到「分支正被使用」。
- `path` 项目被另一运行占用：对话 60 s 内等到或得到明确回复；定时任务降为只读并说明。
- 绑定迁移预览与 v64 迁移：单绑定、多绑定、只读绑定、禁用工作区、非 local Agent、超过 16 条，六种情况的结果与报告。
- 旧 CLI 命令在 P1 的警告、P2 的错误与 `--json` 形状。
- 现有的 coding task 测试在字段语义改变后仍通过（`tests/coding-*`、`multi-repository-intake` 改为多项目）。

手工（box）：flymj-runner 配置一个公开 git 项目，Workbench 以 flymj 连发两条修改请求，确认 `runs/<id>/<name>` 各自的分支和提交 author 为 flymj 的账号身份；再用 `installation workspace-access read_only` 验证收窄。

## 10. 风险与开放问题

- **磁盘**：每个请求一个工作区和 worktree，比按会话更快堆积；§5.4 的保留策略（14 天 / 50 个）是初值，要按 box 实测调。
- **私有仓库与按人推送**：P1 只能提交，推送受限于 worker 环境可达的远端；按发起人账号推送需要凭据设计紧随其后（§5.3）。
- **Aerie**：仍单根，多项目下只拿默认项目；若 Aerie 用户多，需要 Aerie 侧支持 repository scope。
- **运行中任务跨越迁移**：发布说明要求先清空运行中任务；否则这些任务在复核时失败并需要重新发起。
- **规范克隆 fetch 时机**：§5.4 的 10 分钟是初值；大仓库首次 `clone --filter=blob:none` 的耗时要在首响应里向用户说明。
- **非 git 项目**（`path`）无法 per-request 隔离，只能租约串行；迁移后鼓励改成 git 项目。

## 11. 当前代码依据（origin/main 6b8d8b5）

- 绑定读取面：`src/storage/registry.ts` `#validateBinding` L7742-7829、`bindGroup` L5010-5063、`rebindInstallation` L5225-5276；`src/coding/task-service.ts` `#resolveAdmissionRepositories` L1111-1210、复核 L1754-1775/L2237-2278/L2451-2470；`src/coding/task-runner.ts` `resolveTaskRepositories` L938-1015、租约 L859-935；`src/dispatch/intake-router.ts` L282-338/L444-500；`src/dispatch/dispatcher.ts` L1208-1301；`src/aerie/aerie-coding-runtime.ts` L164-168/L224-230；Console `features/workspaces`、`features/installations/editor.ts` L21-51、`features/agents/workspace.ts` L322-326；CLI `src/cli.ts` L868-905/L1994-2014/L2103-2134。
- 并发现状：lane 按发送者 `src/dispatch/dispatcher.ts` L476-499；会话作用域 L134-142；后台任务租约只在 `controlled_write` 时取；Runtime 无根锁（agent-core `rpc-server/repositories.ts` L450-488 仅元数据互斥）；VoxLoom 未请求过 worktree 会话（agent-core `rpc-server/sessions.ts` L433-450 支持）。
- git：VoxLoom 不 clone；技能源用 bare+fetch（`src/skills/agent-skill-source.ts` L63-67/L130-135）；Runtime `local_git` 只有 commit/fetch/fast_forward/push，无 clone；账号 worker 环境无 `SSH_AUTH_SOCK`、无 credential helper（`src/accounts/tenant-layout.ts` L90-111）。
- 迁移先例：rename→copy→drop（`agents` v41 等）、休眠列（`installations.knowloom_kb`）、回填（v38→39 把 `coding_workspace_id` 回填进绑定表）；`REGISTRY_SCHEMA_VERSION = 63`。
- P0 已落地：`src/workspaces/agent-workspaces.ts`、`write-isolation.ts`、`src/config/shell-secrets.ts`、`src/channels/workbench/workspace-view.ts`。
