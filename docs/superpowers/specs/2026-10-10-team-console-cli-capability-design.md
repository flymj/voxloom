---
status: awaiting-written-spec-review
date: 2026-10-10
code-baseline: 3227da5
supersedes: 2026-10-08-agent-team-workflow-design.md 的 Console 布局、能力摘要、团队选择与成员调用语义
---

# Agent 能力、团队分工与 Console / CLI 协作闭环

## 1. 已确认的目标

个人用户能以最少配置组成团队、理解分工、运行任务并查看协作过程。团队管理和新建界面沿用现有 Agent 页的视觉语言。Console 和命令行管理同一账号的数据、使用相同校验和调用规则。

用户已确认：

- 用第一性原则确定必须设置的内容，其余放入高级设置。
- Agent 的能力与可做事项需要清楚；团队中的职责默认复用已有能力说明。
- Lead 负责分工、汇总和最终交付；默认集中协调，高级设置可允许成员相互调用。
- Agent 通过宿主的 `agent_call.list` 发现可调用对象；本地子任务和外部 A2A 采用统一的选择入口。
- 一起完善 Agent 能力说明、团队分工、调用逻辑、Console 和 CLI。

本稿将上述方向细化为接口与兼容行为，尚待书面设计审阅。它不代表产品代码已经修改。

## 2. 第一性原则与配置层级

团队配置解决三个问题：谁协调、谁参与、各自承担什么。具体任务目标属于运行输入，不作为创建团队的必填项。

| 内容 | 默认呈现与行为 |
| --- | --- |
| 协调 Agent | 必选，本账号已启用的本地 Agent |
| 成员 Agent | 可逐步添加；可运行团队需要 1–12 名成员 |
| 团队名称 | 用“协调者名称的团队”预填，可直接改名 |
| 成员角色名 | 选择成员时按 Agent 名称生成，可直接修改 |
| 团队内职责 | 默认继承 Agent 能力说明；需要不同分工时填写覆盖说明 |
| 团队说明 | 可选，置于折叠的补充信息 |
| 调用时机、期望产出、建议等待 | 成员的高级设置 |
| 限定调用、成员互调、次数、深度、附加指令 | 团队高级设置 |
| 技能 | 默认沿用 Agent 已有技能，按需打开技能管理 |
| 启停 | 保存后的状态操作，不作为新建表单的大块复选项 |

默认策略保持 `restrictCalls=true`、`allowMemberToMember=false`，次数和深度继承系统上限。当前上限为每个任务 3 次子调用、深度 2 层；团队只能收紧，不能提高全局上限。

允许保存成员尚未完整的团队，但保存为停用状态；协调者仍须有效。成员完整后主操作为“保存并启用”。已有完整团队的主操作为“保存更改”。保存配置不启动 Agent、不消耗一次真实试运行。

## 3. Agent 能力说明与团队职责

### 3.1 复用已有公开资料

继续使用 `AgentDefinition.serviceProfile`，不新建平行的能力介绍表。

- `intro` 在个人 Agent 编辑器中显示为“能力说明”，放在常用设置；解释擅长什么、能完成什么、通常交付什么。沿用 600 字符纯文本限制。
- `tagline` 作为可选的一句话摘要；`specialty`、`example`、头像等展示细节放入高级设置。
- 私有 `instructions` 仍是执行指令，保留原有编辑与权限边界；不从中自动摘录公开能力，也不把公开能力文本当作工具授权。
- 能力说明不足时提示完善；既有 Agent 不因缺少新必填字段而无法读取或运行。团队职责覆盖可以补足当前团队的分工，但不自动改写 Agent 本身。

统一公开能力摘要函数：去掉首尾空白，依次取非空 `intro → tagline → specialty`。均为空时显示“尚未填写能力说明”，名称只作识别，不假装为能力介绍。Console（包括首页）、CLI、团队预览、工具列表和对外 Agent Card 共用此规则；不从私有 instructions 兜底。

### 3.2 覆盖与继承

- `member.role` 保持现有非空字段。初次选人时生成，随后作为团队中的稳定角色名保存；Agent 改名不会自动重命名团队角色。
- 自动角色名限制 60 字符；与已有角色冲突时添加确定的短标识后缀。用户手工设置的角色仍须不重复。
- `member.brief` 为空表示“使用 Agent 能力说明”；非空表示团队职责覆盖。清空覆盖即可恢复继承。
- 默认文本以提示/预览展示，不把继承内容偷偷写入 `brief`。每次新任务解析最新可见的公开能力，随后随本次团队快照冻结。
- 既有非空角色与职责原样保留，空职责获得继承语义；无需更改团队成员表的非空角色约束。

可调用名单同时保留能力和分工，停止用团队 brief 覆盖基础能力。使用现有工具结果字段：`summary` 以“能力：…；本队职责：…”标明两层含义，并继续提供 `role / when_to_call / expected_outputs / suggested_wait_seconds`；职责继承时不重复同一段文本。summary 按完整 Unicode 字符截断到 400 字符，为两个非重复部分各保留最多 180 字符，完整文本放在宿主注入的通讯录中。所有团队成员都获得分工注释，无论协调者是否限定调用。不增加工具结果 wire 字段，避免旧 executor 的 strict schema 拒绝新增字段。

## 4. 团队属于一次任务的上下文

### 4.1 显式选择与兼容入口

`POST /api/auth/v1/personal-tasks` 增加可选：

```ts
team?: { teamId: string; revision: number }
```

Console 的团队运行、CLI 的 `team run` 必须传入该引用。团队 owner 来自已认证用户，不能由客户端的 owner 字段或 JSON 文件反推操作者。服务端验证团队版本、启用状态、协调者与提交的 Agent 一致，以及发起人当前可使用全部配置成员。

对于历史上只提交 Agent 的入口，保留一个明确的兼容规则：若当前用户自有的该 Agent 恰好协调一个当前用户的启用团队，在 admission 时解析一次并持久化；若协调多个启用团队，返回 `team_selection_required`，不能按创建时间选第一个；确认不存在启用团队则作为普通 Agent 任务。读取失败是服务不可用，不能当作零团队后放开调用。普通成员的独立任务不会因其属于某个团队而隐式选择团队；使用他人授权的 Agent 也不隐式加载对方私有团队。跨账号成员只有在调用者自己显式选择的团队里才获得该团队上下文。

同一协调者可以复用于多个团队，同一成员也可以属于多个团队。显式团队运行始终可消除歧义，不要求用户复制 Agent。

显式团队引用不存在、停用、版本过期、成员不可用或读取失败时，明确拒绝；不得降级为普通 Agent 任务。提交前的关键团队读取绕过 5 秒缓存。

团队绑定点是服务端读取并验证当前配置的时刻。已经通过验证的提交采用该快照，随后发生的修改或停用不追溯取消这次提交；不承诺跨租户 registry 与个人任务库的分布式原子事务。

### 4.2 可信快照

宿主在 admission 前生成 `teamSnapshot`，包含格式版本、owner、teamId、revision、名称、完整配置，以及本次解析出的协调者/成员完整 ref、Agent revision、公开能力和生效职责。快照不可由客户端、模型或 executor 提供；内部子任务通过独立可信参数继承，public create schema 不接受 snapshot。

`personal_requests` 增加可空 `team_context_json`，个人任务存储从当前 v16 升至 v17；fresh schema 和逐版迁移同时更新。旧行保持 SQL NULL；所有新 admission 写入版本化 envelope `{schemaVersion: 1, team: snapshot | null}`，其中 JSON 的 `team:null` 明确表示已解析的普通任务，避免以后误套团队。完整快照属于 authoritative request，公共任务视图只增加 `{ ownerAccountId, teamId, revision, name }` 摘要。非 NULL 但格式错误或版本不支持的内容明确拒绝，不能按普通任务继续。

每个内部 `agent_call` 子任务继承同一快照并持久化。名单、团队指令和团队限额从该快照统一计算，停止运行中按 Agent 查询 `memberTeams()[0]` 或重新选团队。executor 只接收宿主生成的说明及既有能力绑定，不获得团队注册表或额外授权。

幂等比较采用客户端原始意图（包括 teamId、revision，以及显式选择/省略团队的区别）。认证当前用户之后，先匹配已有请求，再解析新请求的团队；相同键重试返回原任务，即使团队之后修改或删除；不得先解析最新配置再把同一请求误判成新任务。复用同一键更换团队、版本或选择方式返回冲突。

团队修改、停用、删除只影响后续 admission；在途任务沿用已保存版本。停止在途任务使用现有取消功能。旧任务的 SQL NULL 不回填、不在恢复时重绑定后来修改的团队；历史任务仍可读取。现有服务不在重启后自动重建旧运行，保持此边界；需要重新执行时创建新任务。若其它恢复入口试图为没有可证明团队上下文的旧任务启动 Agent 子调用，拒绝并要求重新提交，不能落入普通授权目录。

快照内的成员 Agent revision 与实际执行保持一致：list 和 call 均检查当前定义仍匹配该 revision；定义已变化则显示成员配置已更新、目标不可用，要求发起新任务。不声称支持按历史定义运行。A2A 的 revision 钉住本地登记资料和连接配置，不能保证远端服务实现不会自行变化。

### 4.3 名单与调用规则

| 本次角色 | 可调用集合 |
| --- | --- |
| 协调者，限定调用开启 | 本次团队成员 ∩ 发起人实时可用集合 |
| 协调者，限定调用关闭 | 发起人实时可用集合，团队成员附带本团队分工 |
| 成员，互调关闭 | 无 Agent 子调用；正常使用自身已授权工具并交回结果 |
| 成员，互调开启 | 本次团队的其他成员 ∩ 发起人实时可用集合 |
| 协调者额外调用的非团队本地目标 | 作为临时协作者完成子任务，无 Agent 子调用；继承当前链的期限与团队上下文，不套它名下的其它团队 |
| 普通任务，无团队 | 使用现有自有/用户组授权目录 |

列表排除自身、祖先和不可运行目标；实际 call 再次验证，猜测 ID 不能绕过。成员不能借互调开关调用团队之外的 Agent，也不能重新调用 Lead 形成回环。结果交回实际调用者，Lead 对最终任务负责。

团队次数、深度限制应用到调用链中的每个内部任务，保留全局总量、截止时间、循环检查和产物访问控制。快照不是权限快照：用户停用、Agent 停用或授权撤回后，后续调用按当前权限拒绝。

所有内部成员收到同一份团队通讯录：协调者、队友能力、角色、职责和互调规则，同时标明自身角色及结果应交给实际调用者。`agent_call.list` 返回当前真正可调用的子集，不把通讯录当成授权证明。

### 4.4 A2A 边界

本地和跨账号本地 Agent 均使用内部个人子任务，无需对外发布。已登记的外部 A2A Agent 通过同一目录选择，由宿主在调用时读取配置的 Agent Card 并发送请求。

向外部成员发送明确任务、当前分工和必要产物；不会因此向远端授予内部 `agent_call`、团队注册表或用户凭据。外部成员能否自行组织协作由远端服务决定。Console 对外部成员显示这一能力边界；互调承诺仅涵盖 VoxLoom 执行的成员。

## 5. 检查、预览、运行和历史

新增 root 侧个人账号接口，复用 cookie session、账号标记和 Origin 校验：

- `GET /api/auth/v1/teams/:teamId/check`：返回结构化阻断项、提醒项和配置 revision。使用当前引用、成员可用性、能力说明、限额和用户组授权事实；检查不执行 Agent，不修改授权。
- `GET /api/auth/v1/teams/:teamId/preview?revision=N`：与真实 admission 共用生效分工及指令 renderer。返回协调者与成员数组，每项使用完整 `{ownerAccountId, agentId}`，避免不同账号同名 agentId 冲突。
- `GET /api/auth/v1/personal-tasks?teamId=ID`：按账号与团队读取根任务引用，排除内部成员子任务，并沿用列表分页/数量限制。

协调者无效、成员不可用、无成员、团队停用和提交版本过期属于阻断。能力说明缺失、对其他用户组的授权覆盖不足、等待/运行预算可能不足属于提醒。不能在存在不可用成员时同时显示“检查通过”。多团队复用协调者只提示旧 Agent 入口需要选择，不阻断显式运行。

预览和运行基于保存版本。编辑器有未保存更改时显示“先保存再运行”，禁用对应动作；不偷偷运行上一次保存内容。运行输入保留用户文字，默认建议按任务需要选人协作，不再要求最多 12 名成员各调用一次，避免与每任务 3 次调用上限矛盾。

提交成功后返回 requestId、团队版本和任务链接；Console 打开任务“协作”页签。CLI 可以查询同一任务的状态、问题、结果与协作明细，并使用现有接口回复问题、取消任务；个人操作与自配置审批仍遵守已有审批机制。

最近运行依据服务端任务引用，删除 localStorage 的权威历史含义。历史只保证任务关联和版本持久；状态/结果显示以现有任务服务可确认的内容为准，服务重启后结果不可恢复时明确显示未知或不可用，不推断成功。

## 6. Console 设计

### 6.1 团队列表

沿用个人 Agent 工作区的 1280px 内容上限、字号、间距、表单控件及按钮位置。单一页头提供搜索、状态过滤、团队数量和“新建团队”。

团队使用紧凑行展示名称、能力/用途摘要、协调者、成员数和状态；选中后看到组成、检查摘要及“编辑 / 运行任务”。删除放入次级操作。空状态提供一条明确说明和创建入口，不保留空的六列表头。

### 6.2 团队编辑器

单一标题与操作栏显示名称、保存状态、revision、返回/取消及保存动作。基本区域集中呈现协调者与成员；成员采用紧凑名单和选中成员详情，不再在八列表格里嵌入多个 textarea。

成员行显示名称、角色、职责摘要和可用状态。选择成员后展示“在本团队负责什么”，标注继承或覆盖来源；调用时机、产出格式、等待时间折叠。添加、排序、删除保留已有草稿，不因选中另一成员而丢失输入。

下方“高级设置”折叠团队调用策略、附加说明、补充展示信息和技能管理；摘要显示当前有效规则。检查与运行保持为附近的明确操作，实际问题直接出现在对应字段/成员旁，不要求展开高级才能发现阻断。

技能选择使用有边界的抽屉/对话框，保留单人和批量分配。明确说明技能立即修改 Agent 自身，与保存团队是两个操作；外部/他人 Agent 不提供本地技能写入。批量追加保留已有技能，沿用同名替换确认与逐成员部分成功报告。

### 6.3 路由与交互完整性

增加 `#teams/new`、`#teams/:id` 稳定路由，Agent 的所属团队链接指向具体团队；任务详情支持地址中选择“协作”页签，返回后恢复选中的团队。

统一 dirty 提示与离开保护；保存和技能应用期间锁定相关表单与导航。revision 冲突保留用户草稿并提供重新读取。技能选择器单独保护未应用选择。异步读取使用团队/编辑器 request identity，旧响应不能覆盖新团队。

窄屏名单与详情上下排列，控件均使用现有 `.field` 样式；键盘、焦点返回、折叠状态和按钮禁用态可用。不新增重型 UI 框架。

## 7. CLI 与个人 Console 使用同一账号

### 7.1 复用现有登录

新增 `voxloom auth login|status|logout`，登录调用现有 `/api/auth/v1/login`，使用返回的独立 session cookie；不复制浏览器会话、不使用 operator token，不扩展现有 chat/a2a bearer key 的权限。

```text
voxloom auth login --url http://127.0.0.1:47821 --username USER [--password-stdin]
voxloom auth status [--url URL] [--json]
voxloom auth logout [--url URL]
```

交互模式复用已有隐藏密码输入，脚本从 stdin 输入；不提供明文密码 argv 参数。复用 `CredentialStore` 的锁、原子写入、0600 文件和 0700 目录；key 为 `cli-session:<sha256(canonicalOrigin)>`，内部 value 保存 `{schemaVersion:1, origin, accountId, username, expiresAt, secret}`，secret 是 43 字符 session 值，并进入现有脱敏机制。按 Set-Cookie Max-Age 保守估计到期时间，实际有效性以服务端为准。凭据 generation 保护并发登录/注销，旧响应不能清除新会话。保存最近登录的服务地址供新增 team / personal task / auth 命令默认使用，`--url` 可显式选择已登录服务。logout 成功后才删除对应凭据；网络失败明确报告未完成，保留凭据以便重试，不声称远端会话已撤销。

请求携带该服务的 cookie、`x-voxloom-account-id` 和匹配 Origin，沿用现有账号 worker 代理与个人 HTTP 校验。拒绝跨 origin 重定向；非 loopback 只允许 HTTPS。会话过期、账号变化、服务不可达均明确报错，不降级读本地 platform registry。不能用 `--account` 或配置文件中的 owner 冒充其它账号。

本次不新增本地管理员跨租户 team 编辑入口。现有无 `--url` 的平台 Agent CLI 保持原有含义；登录个人服务后，`team` 命令默认走该服务，个人 Agent/技能操作必须明确使用服务上下文，帮助中展示区分。

### 7.2 最小完整命令族

```text
voxloom team list|show [--team ID] [--url URL] [--json]
voxloom team add --coordinator ID --member ID [--member ID ...] [--name NAME]
voxloom team add --file team.json
voxloom team update --team ID --file patch.json [--expected-revision N] [--dry-run]
voxloom team member add --team ID --agent REF [--role NAME] [--brief TEXT]
voxloom team member update --team ID --agent REF --file member-patch.json
voxloom team member remove --team ID --agent REF
voxloom team member move --team ID --agent REF --position N
voxloom team enable|disable|delete --team ID [--expected-revision N] [--dry-run]
voxloom team check|preview --team ID
voxloom team run --team ID --input TEXT [--expected-revision N] [--idempotency-key KEY]
voxloom team runs --team ID
voxloom team export --team ID
voxloom team skills list|apply --team ID [--members ID,ID] [--file selection.json]
voxloom personal task show|collaboration|cancel --task ID
voxloom personal task reply --task ID --input TEXT [--expected-revision N]
```

各命令支持 `--json` 和 `--url`；add 的快速路径使用同一默认名称、角色和职责继承规则。当前账号自己的 Agent 可以用 ID；跨账号引用使用明确 owner/id，在重名时拒绝猜测。

member 写操作均支持 `--expected-revision N`；move 的 position 从 1 开始，须在现有成员数范围内。member update 的 patch 只修改被明确提供的字段，不能更换成员 ref；更换 Agent 使用 remove/add。空字符串 brief 恢复继承，省略 brief 保持原值。reply 未指定任务 revision 时先读一次并传入，冲突不自动重试。

导出只包含可移植团队配置，不含凭据、执行指令、技能文件或任务快照；用 `add --file` 导入。外部成员引用在目标账号再次验证；不静默删除失效成员。高级配置通过文件或明确选项设置，不要求用户在快速创建时填写完整 JSON。

个人 Agent 能力编辑复用 `agent show/update --url URL`，支持 `--ability TEXT` 映射 `serviceProfile.intro`，或完整 profile 文件；`agent list --url` 同时给出自有与已授权成员的公开能力，只有自己的 Agent 可更新。省略字段保持原值，禁止能力简介更新清空其余 profile。既有本地 agent add/update 同样支持能力资料编辑，但必须保持无 --url 时的原有本地语义；个人远程 agent 操作始终显式提供 --url。远程 CLI 分支在打开本地 Registry 之前分流。

团队/Agent/技能写操作共享服务端校验和 CAS。用户未指定 revision 时，CLI 先读取一次并把该 revision 传给写入，不进行冲突后自动重试。批量技能逐 Agent 返回结果，不能宣称整体原子成功。任务回复/取消复用现有任务协议；取消沿用空 body，不为本任务新增 expectedRevision 约束。审批动作不自动批准。

更新顶层帮助、CLI 文档和 `skills/voxloom/references/cli.md`，提供从登录、快速组队到运行和查看协作的一套可直接执行示例。

## 8. 修改影响与生命周期

启停和删除不删除 Agent 或其技能。删除增加 `expectedRevision` 校验，新 Console/CLI 使用同一冲突处理。未提供 revision 的旧删除请求返回可解释的校验错误，而非盲目删除。

保留唯一团队自动解析的兼容入口意味着团队修改可能改变旧协调 Agent 入口的可调用范围。共享操作影响预览比较当前与操作后的有效自动团队、成员范围和规则；扩大配置允许的调用范围时沿用现有 `--ack KEY` / Console 精确变更确认机制，只确认实际改变的部分。多团队歧义、切换到另一团队和恢复普通授权目录分别说明，不能一概写“恢复无限制调用”。显式团队运行不受其它团队排序影响。

确认依据绑定受影响协调者的启用团队集合摘要及 before/after 规则，不能只绑定当前团队 revision。服务端在同一写事务重算；其它团队并发新增、启停、改协调者导致摘要改变时返回冲突，不接受过期确认。普通版本冲突与确认冲突均保留客户端草稿。

## 9. 范围与实现触点

按相互依赖的切片实现：

1. 公开能力摘要及团队继承解析：`domain.ts`、公开目录、Agent 编辑器与工具 DTO。
2. 团队任务引用、可信快照、v17 迁移、幂等、子任务继承与权限计算。
3. root 检查/预览、任务团队过滤、删除 CAS 和操作影响预览。
4. 紧凑团队列表/编辑器、成员详情、高级折叠、路由与协作页。
5. 个人 CLI 登录客户端、团队/能力/技能/任务命令与文档。
6. 兼容与端到端验证、生成资源及编译产物。

复用已有 Registry、AdminService、PersonalAgentResolver、PersonalTaskService、SkillCatalogService 与 Runtime host capability。Flyclaw Runtime 本身不需要新团队协议；团队选择和权限保留在 VoxLoom 宿主。

不新增流程图编排、固定顺序/条件分支引擎、中央技能库、全网 A2A 自动发现或独立认证系统。不在本任务中重做 Room / Workbench / QCA 导航或启动 KnowLoom。

## 10. 验收与验证

必须验证以下真实行为，而非仅对 CSS 类名断言：

- 仅选协调者和成员即可保存可运行团队；名称/角色自动生成，能力继承可见；高级默认折叠，已有自定义内容不丢失。
- 同一 Lead 的 A/B 团队显式运行 B，只采用 B 的分工、名单和限额；同一成员跨团队不会串上下文。
- 所有内部成员能看到清晰队友分工；互调关闭无 Agent 子调用，开启只能调队友；直接伪造非队友 ID、调用祖先、超次数/深度均拒绝。
- 在成员子任务中严格限额仍生效；授权撤回及时拒绝；外部 A2A 接收任务/产物而不获得内部宿主工具。
- 修改团队、并发保存、重复提交、服务重启及删除后重放均不换已提交任务的团队版本，不重复创建任务。
- 旧任务和 v16 数据可迁移；唯一协调团队兼容、多个团队明确选取、普通成员独立任务不误归属。
- 同 agentId 的不同账号成员预览与调用不会串行；缺权限和缺能力说明的提示相互独立且准确。
- 保存/选人/排序/技能抽屉保持草稿；离开保护、写锁、陈旧异步响应、冲突恢复及深链接正确。
- CLI 登录账号与 Console 一致；跨账号冒充、跨 origin 凭据发送、旧 chat/a2a key 扩权均不可行；密码/cookie 不出现在输出、导出或日志。
- CLI 从登录到创建、修改、检查、运行、回复、查看协作、停用和删除全程完成；每个写入的 CAS 与 Console 一致。
- 在桌面和窄屏实际查看空列表、多个团队、新建、长成员名称、多成员、问题状态、高级展开及技能抽屉；页面无横向大表格或重复标题。

执行仓库默认 `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`，并运行 `bun run verify` 验证编译与 compiled smoke。记录已有失败与本次新增回归，不能把不完整测试宣称通过。

实现使用隔离工作区，保留当前 `src/admin/console/generated.ts` 的用户改动；生成资源使用与仓库一致的 Bun 工具链，不在主工作区覆盖它。需要落地的提交按仓库要求分别进入 alibaba/master 与 origin/main，不能合并两条不相干历史。

## 11. 当前代码依据

- `src/domain.ts:131–146,624–695`：公开能力资料、团队字段和默认策略。
- `src/accounts/agent-catalog.ts:22–35`、`personal-tools/agents.ts:23–38`：公开目录与自有/授权过滤。
- `src/accounts/agent-teams.ts:39–75`：当前按 Agent 取第一个团队及成员规则的漏洞。
- `src/accounts/personal-tools/agent-run.ts:48–73`：当前只有协调者拿到完整分工。
- `src/accounts/personal-tools/agent-calls.ts:129–136,179–238,340–350`：工具名单、二次校验、预算/回环和本地/A2A 分流。
- `src/accounts/personal-tools/model.ts`、`http-contract.ts:26–30`、`control-store.ts:146–178,356–366`、`service.ts:994–1065,1947–1954`：admission、持久化与团队上下文缺口。
- `src/accounts/http.ts:98–122,162–204`、`personal-tools/http.ts:302–317`：cookie 登录、账号标记与 Origin；当前 bearer 并不具有个人管理权限。
- `src/admin/console/client/features/teams/{model,view,index}.ts`：现有团队表单、技能、检查和试运行。
- `src/admin/console/client/features/agents/view.ts:186–198`、`styles/layout.css:522–590`：Agent 资料字段与个人工作区视觉基线。
