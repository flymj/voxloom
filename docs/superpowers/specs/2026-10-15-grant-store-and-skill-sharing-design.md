# 统一 grant store（G2）与 skill 共享设计

日期：2026-10-15。前置：`2026-10-14-capability-grant-architecture-review.md`（G0、G1 已落地，`RunAuthority` 在 `src/accounts/run-authority.ts`）。实施计划：

- 第一阶段 `docs/superpowers/plans/2026-10-15-g2-grant-store.md`
- 第二阶段 `docs/superpowers/plans/2026-10-15-skill-sharing.md`

## 0. 范围与阶段

| 阶段 | 做什么 | 不做什么 |
|---|---|---|
| 一：G2 | 统一 grant store（schema 可容纳 mcp、plugin、skill 三族）、解析器、写入授权规则、HTTP 接口、CLI、不变量测试 | 不迁移 MCP 共享与 plugin 共享，运行时行为完全不变；不做 G3 统一代理 |
| 二：skill 共享 | 账号级 skill 库；群共享 skill 以 grant 存储并由解析器下发；上传；对话内安装闭环；executor 运行获取 skill；Agent 的位置与优先级说明 | MCP 与 plugin 仍走 installation 字段 |

## 1. 现状要点

以下事实决定了设计取舍：

- **skill 只存在于 Agent 之内**：路径为 `agents/<id>/skills|skill-snapshots|skill-metadata`。运行时 `AgentSkillStore.scope(agentId, refs)` 只解析该 Agent 自己的 snapshot。“共享 skill 根”和 catalog 根只是复制来源，从不直接进入运行。
- **skill 本身不执行任何东西**：它只是说明文字和文件，通过 `skill.*` 工具渐进加载。运行能做什么完全取决于该运行自己的工具，public_read 运行固定为 `["read"]`。共享 skill 的风险在于内容本身，它不带凭据。
- **每次运行的 skill 集在提交时冻结**：通过 `skill_scope.roots` 传给 Runtime。新装或新选的 skill 从下一次运行起可见。
- **executor 运行**：executor 用自己的 `--data-dir` 解析 Agent snapshot，link 上没有传 skill 内容的方法，因此 Agent skill 在 executor 运行里很可能取不到（现有缺口）。
- **对话内安装**：`host_skills.install|enable` 支持 Git 和本地路径。启用前需要 Agent 所有者确认，但钉钉里只能提示“去 Console 确认”。在 `agent-homes/` 里 clone 下来的目录不能作为安装来源（与账号资源规则不一致）。不支持 zip 或 https 归档，也没有上传入口。

## 2. G2：统一 grant store

### 2.1 位置与理由

数据库为平台根下的 `control/capability-grants.sqlite`，只有 root 进程打开，理由如下：

- grant 天然跨租户，principal 是账号 X，audience 是平台安装；
- 它属于“谁有权决定”层面的数据，不应跟着 tenant registry 走（见 review §2.5）；
- 账号 worker 本期不读 grant：账号自有安装的群共享 skill 没有必要（见 3.3），以后若需要再经 IPC 读取。

### 2.2 Schema（v1，三族共用）

```sql
grants(
  grant_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL,
  family TEXT NOT NULL CHECK(family IN ('mcp','plugin','skill')),
  status TEXT NOT NULL CHECK(status IN ('active','suspended','revoked')), status_reason TEXT,
  principal_kind TEXT NOT NULL CHECK(principal_kind IN ('account','platform')), principal_account_id TEXT,
  audience_kind TEXT NOT NULL CHECK(audience_kind IN ('installation_members','self','a2a_key','schedule','child_of')),
  audience_host_account_id TEXT NOT NULL, audience_ref TEXT NOT NULL, audience_binding_epoch INTEGER,
  policy_json TEXT NOT NULL, bindings_json TEXT NOT NULL,
  issued_by_kind TEXT NOT NULL CHECK(issued_by_kind IN ('operator','account')), issued_by_account_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK((principal_kind='account') = (principal_account_id IS NOT NULL)))
-- 同一 audience、同一族最多一个未撤销的 grant
CREATE UNIQUE INDEX grants_live ON grants(family, audience_kind, audience_host_account_id, audience_ref) WHERE status <> 'revoked';
grant_items(grant_id TEXT NOT NULL REFERENCES grants, ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('mcp_tool','plugin','skill','skill_library')),
  ref_json TEXT NOT NULL, access TEXT CHECK(access IN ('read','write')), PRIMARY KEY(grant_id, ordinal))
grant_audit(audit_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, action TEXT NOT NULL
  CHECK(action IN ('created','updated','suspended','resumed','revoked','withdrawn')),
  actor_kind TEXT NOT NULL, actor_account_id TEXT, revision INTEGER NOT NULL, detail_json TEXT NOT NULL, at INTEGER NOT NULL)
```

**各族允许的 item**：

| 族 | 允许的 item |
|---|---|
| `mcp` | `mcp_tool {serverId, tool}`，并带 `access` |
| `plugin` | `plugin {pluginId}` |
| `skill` | `skill {name}`，或 `skill_library {all: true}` |

`skill` 与 `skill_library` 二选一。`skill_library` 表示“全部”，包含以后新加入库的 skill，预览中会写明这一点。

**policy**（以下为默认值，按族给出）：

```ts
{
  confirmWrites: "requester" | "principal" | "none",
  delivery: "audience_public" | "requester_private",
  budgets: { perRun?, perRunWrites?, perHourWrites?, concurrentRuns? },
  network: boolean,
}
```

**bindings**（失效判定依据）：

- `{ fingerprints?: Record<serverId, fp>, pluginGenerations?: Record<pluginId, n> }`，供以后 MCP 和 plugin 迁移使用；
- skill 族没有需要绑定的条目。

**跨族不变量**：同一个 audience 最多一个未撤销的**凭据族**（`mcp` 或 `plugin`）grant。这与现在 installation 上 MCP 模式和账号模式互斥一致。`skill` 是**内容族**，可以与凭据族并存，因为它不改变运行的 principal（见 3.4）。

### 2.3 读写与 RunAuthority

**解析**：`GrantResolver.forRun(authority: RunAuthority, context: { installationId, hostAccountId, bindingEpoch } | null, family)` 只返回同时满足以下条件的 grant：

- 未撤销且 `active`；
- audience 与 context 匹配，且 `binding_epoch` 一致；
- principal 账号仍为启用状态。

各族的结果用途：

- `skill` 族的结果是该运行可见的共享内容；
- `mcp` 和 `plugin` 族的结果在以后迁移时，用于计算运行的凭据 principal；本期没有调用方。

**写入授权**：`GrantActor = { kind: "operator" } | { kind: "account"; accountId }`。从 RunAuthority 发起时，用 `actorFromAuthority(a)` 取 `principalAccountId(a)`。

| 动作 | 允许的执行者 |
|---|---|
| 创建、更新 | operator：audience 为平台安装（`audience_host_account_id = 平台`），principal 可以是平台或任一启用账号。账号：principal 与 audience 宿主都只能是本人 |
| 暂停、恢复 | operator，或签发人 |
| 撤销 | operator、签发人，或 principal 账号；principal 撤销时记为 `withdrawn`，即来源方撤回 |

- 所有写入都带 `expectedRevision`（CAS），并写入 `grant_audit`。
- 新增 grant，或扩大 item 与 policy 时，需要 `acknowledged: ["grant:<family>"]`，否则返回 409 和预览。

### 2.4 接口与 CLI（第一阶段）

**HTTP**（root 进程）：

- `GET/POST /api/admin/v1/grants`、`GET/PUT/DELETE /api/admin/v1/grants/:id`，以及 `POST …/:id/suspend|resume`，operator 使用；
- `GET /api/auth/v1/grants`：列出本人作为 principal 的 grant；
- `POST /api/auth/v1/grants/:id/withdraw`：来源方撤回。

**CLI**：

- `voxloom grant list [--family F] [--audience installation:ID] [--principal account:ID|platform] [--json]`
- `voxloom grant show --id ID`
- `voxloom grant create --family F --principal … --audience … --items JSON [--policy JSON] --ack`
- `voxloom grant update --id ID --items JSON --expected-revision N [--ack]`
- `voxloom grant suspend|resume|revoke --id ID --expected-revision N`
- `voxloom my grants list|withdraw --id ID`

**第一阶段的保护**：在对应迁移完成前，接口和 CLI 拒绝创建 `mcp` 或 `plugin` 族 grant，错误码为 `grant_family_not_enforced`，以免写入不生效的配置。store 层仍完整支持这两族，并有测试覆盖。`skill` 族可以创建，第二阶段起在运行时生效。

### 2.5 以后迁移 MCP 与 plugin（不在本期）

| 现有字段 | grant 表达 |
|---|---|
| `groupShareMode = "mcp"`、`shareSourceAccountId`、`sharedMcp[]` | `family mcp`；principal 为来源账号或平台；`audience installation_members`；每个工具对应一条 `mcp_tool` item 并带 access；`bindings.fingerprints` 来自各条目的 fingerprint；policy 为 `{confirmWrites:"requester", delivery:"audience_public", budgets:{perRun:16, perRunWrites:4, perHourWrites:20}, network:false}` |
| `groupShareMode = "account"`、`sharedPluginIds` | `family plugin`；principal 为 X；每个插件一条 item；`bindings.pluginGenerations`；policy 为 `{confirmWrites:"none", delivery:"audience_public", budgets:{concurrentRuns:2}}` |

**迁移步骤**（schema 不变）：

1. 双写：installation 字段与 grant 同时写。
2. 读取切到解析器：dispatcher 的 shared MCP 挂载，以及 coordinator 的 `resolveShareSource`，都改为 `GrantResolver.forRun`。
3. 统一来源可见页：`capability-shares` 改为按 principal 列出 grant。
4. 删除 installation 上的旧字段：`groupShareMode` 改为由 grant 推导。

“同一 audience 最多一个凭据族 grant”这条不变量保证迁移前后语义一致。

## 3. skill 共享（第二阶段）

### 3.1 存放布局

“个人”指 Agent 级，“账号级”指账号的 skill 库，“群共享”是 grant。

| 层级 | 位置（相对于所属数据根） | 写入方 | 可见范围 |
|---|---|---|---|
| 内置 | `host-skills/`（随二进制） | 发布 | 所有运行，名字保留 |
| 插件 | `pluginId:skill`，每次运行准备 | 插件安装 | 带该插件快照的运行 |
| **Agent 级**（个人） | `agents/<agentId>/skills`、`skill-snapshots/<digest>`、`skill-metadata` | Console Agent 编辑、CLI `skill --agent`、对话内 `host_skills.install/enable` | 该 Agent 的运行，按 `agent.skills` 选择 |
| **账号级 skill 库**（新） | 账号：`users/<accountId>/skill-library/{skills,snapshots/<digest>,metadata,.staging}`；平台：`<platformRoot>/skill-library/…` | Console「Skill 库」上传或安装、CLI `skill-library`、`my skill-library` | 该账号**拥有的所有 Agent** 的运行（平台库对应平台 Agent），自动可见，不需要选择 |
| **群共享** | 不复制；grant `family skill` 指向 principal X 的账号级库（全部或所选） | operator 在 Console 的会话编辑页或 CLI `grant` 中配置 | 该群 installation 的所有运行：前台问答，以及从该群发起的私人任务或账号共享任务；不包括单聊和其他群 |

账号级库的实现：把 `AgentSkillStore` 泛化为以目录为单位的 `SkillStore(root)`，Agent 级继续沿用原路径，只是同一套代码。

### 3.2 查找顺序与冲突

运行提交时，宿主按以下顺序解析出**唯一名字**的列表，Runtime 收到的列表中不会有同名项：

1. 内置（保留名）；
2. 插件（独立命名空间）；
3. Agent 级已选；
4. Agent 所有者的账号级库；
5. 群共享 grant（来自 X 的库）。

在第 3 到第 5 层之间，同名时**前者胜出**，后者被遮蔽。运行说明会列出被遮蔽的名字及其来源，这些 skill 的版本在提交时冻结（digest）。

### 3.3 群共享的可见范围

- 只对 grant 的 audience（该 installation）生效，绑定 `bindingEpoch`，改绑后自动失效。
- **只用于平台安装**（operator 配置）。账号自有安装的 Agent 属于宿主账号，宿主的账号级库本来就自动可见，所以不需要也不提供该场景的群共享。

### 3.4 在群里使用时以谁的身份运行，谁确认写操作

skill 是内容，不是凭据：**使用共享 skill 不改变运行的 principal**。

| 群里的运行 | principal（凭据） | 写操作确认 |
|---|---|---|
| 前台共享问答 | 宿主，没有个人凭据 | 只有群共享 MCP 的写工具；由发起人在群里确认 |
| 成员本人的私人任务 | 成员本人账号 | 与现在一致：MCP 写由本人回确认码；遗留写动作在 Console 审批 |
| 账号能力共享任务 | 账号 X | 与现在一致：需审批的动作已移除 |

skill 的来源账号不出借任何凭据。即使 skill 文本要求执行写操作，也只能通过该运行已有的工具完成，并受这些工具自身的确认约束。

### 3.5 上传

Console「Skill 库」页（operator 可以选平台或任一账号，普通账号只能选本人），上传方式：

- zip 文件；
- 文件夹（`webkitdirectory` 的多文件表单）；
- 单个 `SKILL.md`。

校验与现有 store 一致，再加上归档专用规则：

- 每个文件最大 8 MiB，总计最大 64 MiB，最多 1024 个文件，深度不超过 32；
- 不允许符号链接和特殊文件；条目路径不得是绝对路径或包含 `..`；
- zip 只支持 stored 和 deflate，不支持加密；压缩比大于 100 时拒绝；
- 只能有一个顶层目录，或在根目录放 `SKILL.md`；
- frontmatter 必须包含合法的 `name` 和 `description`，且名字不能是内置保留名。

同名覆盖需要显式勾选“覆盖”。每次上传都记录库审计：`skill_library_audit(owner, name, digest, source:"upload"|"git"|"archive"|"path", actor, at)`。

### 3.6 对话内安装闭环（含钉钉）

目标：用户说“帮我装 X skill”，Agent 自己完成全过程。

1. **找来源**：
   - 用户给的 Git 地址；
   - https 归档地址（`.zip`、`.tar.gz`、`.tgz`），这是新增的解析器，只允许 https，不跟随跨主机重定向，大小上限 64 MiB，记录 sha256；
   - Agent 在自己的工作目录（`agent-homes/`）中 clone 或下载得到的目录，这一点是修复现有不一致。
   - 不在网上自行搜索陌生来源：没有给定来源时，Agent 要先请用户确认来源。
2. **安装**：沿用 `host_skills.install`，写入 **Agent 级**（预发布，`enable: false`）。来源及其解析结果（Git commit 或归档 sha256）写入 metadata。
3. **启用**：`host_skills.enable` 是扩大 Agent 能力的写操作，需要 **Agent 所有者**确认。
   - 新增**钉钉内确认**：自修改审批（`agent_skills`、`agent_config`）也带上确认码。所有者在对话中回复「确认 CODE」即可，规则与 MCP 确认码相同：只有同一 sender 有效；群里只显示安全摘要，确认码私信给本人。如果企业禁止私信，就在群里 @ 所有者。
   - Console 和 Workbench 的确认方式不变。
4. **生效**：确认后 Agent revision 更新，**从下一条消息起**可用。当前运行的 skill 集已冻结，这是 Runtime 契约。Agent 会明确告诉用户“已装好，下一条消息起可用”。
5. **限制**：
   - 只有 Agent 所有者能在对话中安装；其他成员发起时，Agent 说明需要所有者或 operator 操作。
   - 账号共享（委托）运行、计划任务和子任务不能安装。
6. **审计**：
   - `agent_skill_operations`：已有，记录每次调用；
   - 审批记录：记录谁在哪个渠道确认；
   - metadata 中的来源和 digest。

### 3.7 executor 运行获取 skill

executor 和 parent 的数据根不同，所以新增 link 方法 `skills.fetch { digest, name }`：

- parent 只返回本次运行 scope 内、已冻结的 digest 对应的包，内容为文件列表，大小受同样的上限约束；
- executor 写入 `<executorRoot>/skill-cache/<digest>/<name>/`，校验 digest 后再作为 root 传给 Runtime；
- 运行 scope 由 parent 在准入时确定，并以 `{ name, digest, origin }` 的形式下发，同样属于 `FORBIDDEN_INPUT` 之外的可信字段；
- executor 不能请求 scope 之外的 digest。

这同时修复了 Agent 级 skill 在 executor 运行中无法使用的缺口。

### 3.8 Agent 的说明（系统提示与能力说明）

运行说明中新增固定段落「SKILL 位置」，由宿主根据本次运行的实际情况生成：

- 本次可见的 skill 及其来源层级，以及被遮蔽的同名项；
- 查找顺序与可见范围（3.1、3.2）；
- 安装位置：对话内只能装到本 Agent（Agent 级），并需要所有者确认；账号级库由 Console「Skill 库」管理；群共享由 operator 配置。
- 可接受的来源（Git、https 归档、本 Agent 工作目录中的路径），不得自行搜索陌生来源；
- “下一条消息起生效”。

同步更新 `skills/voxloom-self-management/SKILL.md` 和产品指南。

### 3.9 Console 与 CLI（第二阶段）

**Console**：

- 新页面「Skill 库」：operator 可以选择平台或账号，账号用户看到本人的库。支持列表、上传、删除、查看来源与 digest。
- 会话编辑页「群共享」下新增「共享 Skill」：
  - 选择来源账号，可以与 MCP 或插件共享的来源不同；
  - 共享方式：全部，或在 X 的库中多选；
  - 显示预览并勾选确认后，保存为 `family skill` grant。
- 「我的能力被共享到」同时列出 skill grant，并可撤回。

**CLI**：

- `voxloom skill-library list|install SOURCE|remove NAME (--account ID|--platform) [--force]`：本地管理。
- `voxloom my skill-library list|install|remove`
- 群共享：`voxloom grant create --family skill --principal account:X --audience installation:ID --items '[{"kind":"skill_library","ref":{"all":true}}]' --ack`，并提供便捷形式 `voxloom installation shared-skills --installation ID --source X (--all | --skills a,b) [--ack]`。

## 4. 安全措施汇总

| 环节 | 措施 |
|---|---|
| 来源校验 | Git 加固（已有，无 hook、无 submodule、不跟随重定向）；https 归档只允许 https、不跨主机重定向、有大小与条目上限、记录 sha256；路径来源只允许本 Agent 的 skill-sources、projects 和 agent-homes |
| 包校验 | frontmatter、保留名、上限、符号链接、路径穿越、压缩比 |
| 确认 | 对话内启用需要所有者确认（Console、Workbench 或钉钉确认码）；群共享需要 operator 确认预览；grant 扩大需要 ack |
| 可见与撤回 | 来源账号在「我的能力被共享到」中看到 skill grant 并可撤回；operator 可以暂停或撤销 |
| 审计 | `grant_audit`、`skill_library_audit`、`agent_skill_operations`、审批记录 |
| 运行隔离 | 共享 skill 不改变 principal；委托运行与计划任务不能安装；executor 只获取 scope 内的 digest |
