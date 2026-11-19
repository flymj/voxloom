# 配置、逻辑目录与生效时间

本文描述配置结构，不提供真实部署位置、账号、密钥或运行时值。占位符不能当作工具参数。产品说明只解释能力，不授予读取或写入这些文件的权限。

## 配置分层与优先级

- 进程数据根：命令行 `--data-dir` 优先于 `VOXLOOM_DATA_DIR`，都未指定时使用该进程用户主目录下的 `.voxloom`。相对路径按启动工作目录解析。
- 进程路径和执行器配置由启动参数及相应环境变量决定；`VOXLOOM_CODING_EXECUTOR` 只接受 `runtime` 或 `aerie`，默认 `runtime`。外部 Aerie 可配置 `VOXLOOM_AERIE_BINARY`、`VOXLOOM_AERIE_DATA_DIR`；QCA endpoint 使用 `VOXLOOM_QCA_ENDPOINT`。这不表示任意环境变量都能覆盖 `settings.json`。
- 每个配置作用域的设置在自己的 `settings.json` 中；缺失字段使用代码默认值，未知字段或非法结构会被拒绝。账号 worker 使用自己的账号数据根，不能把平台设置理解为自动合并到每个账号设置。
- Agent 定义存于该作用域的 Registry，带递增的 `revision`。宿主解析当前运行应使用的版本、模型路由、技能选择及资源授权；模型不能以自行构造的身份绕过解析。
- KnowLoom endpoint：非空 `settings.knowloomMcpUrl` 优先；为空时读取该作用域的 `knowloom/endpoint.json`。后者是宿主管理的账号 endpoint 文件，可包含认证信息，不要读取或展示其原始内容。额外的 `knowledgeSources` 与 Agent 知识库绑定、资源授权仍需分别配置。

## Console 导航与各项配置的位置

参与者 Console 只有两层导航：侧栏一级，页内标签二级；详情在同页右侧面板或抽屉里，添加都走右侧抽屉（填写 → 验证 → 确认 → 保存）。

| 侧栏 | 页内标签 | 说明 |
| --- | --- | --- |
| 首页 | — | 选一个助手交代一件事；「需要你处理」列出待批准、待确认、待回答、需授权的账号连接和失败。 |
| 我的任务 | 任务 \| 定时任务 | 任务详情在右侧面板；个人定时任务在这里管理（Agent 编辑页不再有定时任务卡片）。 |
| Agents | 助手 \| 协作团队 | 助手是列表，创建是抽屉；编辑页有概要头（用于 N 个会话、试一试、配置助手、历史）。 |
| 个人资源 | 工作帐号 \| MCP \| Skill \| 知识库 \| 代码仓库 \| 执行机器 | 助手能用的、属于你的能力。 |
| 会话与渠道 | 会话 \| 入站连接 \| 推送机器人 | 消息的进与出；群知识、群共享、会话级代码仓库在会话详情里。 |
| 共享给群 | — | 你的 MCP、插件、Skill 被共享到哪些群，可撤回。 |
| 设置（侧栏底部） | 模型与供应商 \| 运行设置 \| 网页搜索 | 低频、全局。 |
| 我的账号（头像菜单） | — | 身份、访问 Key、钉钉身份。 |

要点：

- 旧的 `#resources/*`、`#personal/*`、`#installations`、`#teams`、`#routines` 等地址都会重定向到新位置；原来的「创建与配置 Agent」十标签页和 Agent 详情页已取消。
- 「知识库」页合并了个人托管知识库、自有 KnowLoom 来源与平台共享知识库；知识服务连接显示「令牌：已配置」并可轮换，不显示值。「代码仓库」登记 `projects/` 下的相对路径，不显示服务器绝对路径；「执行机器」可测试 SSH。仓库的编辑/删除、保存前 SSH 测试、机器使用数据暂无接口，未提供。
- 设置：「运行设置」含群聊并发、无沙箱写入、个人知识服务地址和 QCA 执行器；「网页搜索」含 Exa / Brave 密钥与网页访问开关。密钥统一显示为「已配置 · 轮换 · 清除」，不回显值。编码摘要超时等 coding-brief 参数仅 operator 可见可改。
- 页面与接口不向账号用户显示服务器绝对路径，也不展示 CLI 命令；错误统一映射为中文的「发生了什么 + 怎么办」。

## 主要设置项（settings.json）

| 字段 | 含义与默认值 |
| --- | --- |
| `schemaVersion` | 设置结构版本，当前为 `1`。 |
| `knowloomMcpUrl` | 默认 KnowLoom MCP endpoint；普通数据根默认是本机回环服务地址，新账号初始化为空以使用账号 endpoint。设置地址不会启动服务。 |
| `knowledgeSources` | 旧版字段（兼容保留）：额外知识源，每项 `sourceId`、`label`、`url`。现在知识源是 `mcpServers` 中 `profile: "knowloom"` 的条目：读取设置时旧条目自动按 `{serverId: sourceId, label, url, auth: {kind: "bearer"}, readOnly: true, profile: "knowloom", migratedFrom: "knowledgeSources"}` 呈现（同名 `mcpServers` 条目优先），任意一次设置写入会把迁移后的形式落盘并删除该旧键；旧键永远仍可读取。令牌从 `knowledge-source:<id>` 在首次访问时移到 `mcp:<id>`，旧位置仍可读取。读取结果中的 `knowledgeSources` 只是 `knowloom` 条目的派生视图。URL 规则不变（不含凭证、查询或片段，路径以 `/mcp` 结尾；http 或 https，本机或远程主机均可，因为 KnowLoom 端点多为明文 http），最多 32 项，与普通 MCP 服务器分别计数。 |
| `mcpServers` | 远程 MCP 服务器（streamable HTTP），默认空，最多 32 项，通过 `voxloom mcp add\|remove` 或 Console「个人资源 → MCP」配置（运营者与账号用户同一页面，各管各的范围）。Agent 的 `mcpServers`（挂载哪些服务）由所有者在 Console 或 CLI 里改；Agent 自己只能通过 `agent_self.update_config` 提议，新增挂载需所有者批准，取消挂载直接生效（见 `voxloom-self-management`），也可用 `agent_self.mcp_list` / `mcp_tools` 查看可挂载的服务与工具分级。每项 `serverId`、`label`、`url`（http 或 https，本机或远程均可，不含凭证、查询或片段）、`transport`（`streamable-http`）、`auth`（`none`、`bearer`、`headers`（自定义密钥请求头），或 `oauth` 及可选 `resource`、`authorizationServer`、`clientId`、`scopes`、`headless`）、可选静态非机密 `headers`、`secretHeaderNames`（密钥请求头的名称，最多 8 个，只存名称不存值）、`timeoutMs`（默认 `30000`，`1000–300000`）、`readOnly`（默认 `true`；改为 `false` 需 `--ack write`）、可选 `tools.allow/deny/confirm` 模式（支持 `*`；`confirm` 是旧规则，只会调高级别）、可选 `tools.levels`（逐个工具覆盖级别 `read|write|high`，见「MCP 服务」一节）、可选 `profile`（仅 `knowloom`：KnowLoom 知识源，要求 `bearer` 与只读，URL 路径以 `/mcp` 结尾，通过 `mcp add --profile knowloom` 或兼容别名 `knowledge source add` 配置；它们走知识范围（`u:<id>`），不会挂载到 Agent 运行中，也不计入 32 项上限）、`migratedFrom` 与 `createdAt`。令牌绝不写入设置，保存在凭据库 `mcp:<serverId>`（文件权限 0600）。 |
| `skillRoots` | 技能来源目录，默认空，最多 16 项；每项 `id`、`label`、`path`，ID 与路径分别唯一。目录用于发现、导入，不会自动安装或启用技能。 |
| `skillSourceHosts` | Skill 链接导入允许的来源主机白名单，默认 `github.com`、`gitlab.com`、`code.alibaba-inc.com`；仅 operator 可改（Console「个人资源 → Skill」的「来源与发现目录」），会下发给账号 worker。`github.com` 隐含 `codeload.github.com` 与 `raw.githubusercontent.com`。不在名单内的链接返回 `skill_source_denied`。 |
| `webAccessEnabled` | 网页访问开关，默认 `false`；实际工具仍受当前运行授权约束。 |
| `maxConcurrentInbox` | 入口并发数，默认 `4`，允许 `1–32`。 |
| `codingBriefTimeoutMs` | 仅 operator 可改（账号 worker 修改返回 403 `operator_required`），已不在参与者界面出现。编码任务摘要超时，默认 `30000`，允许 `1000–300000` 毫秒。 |
| `codingBriefSettlementMarginMs` | 仅 operator 可改，同上。编码摘要收尾余量，默认 `5000`，允许 `0–60000` 毫秒。 |
| `personalRunEventStreaming` | 个人运行事件流开关，默认 `true`。 |
| `isolation` | 运行隔离：`mode` 为 `shared_host`（默认，任务权限仅看帐号开关）或 `dedicated_executors`（要求本地执行禁用、Console 与入站隔离、专用执行器在线且边界已验证）；`localExecution` 为 `allowed`（默认）或 `disabled`。 |
| （任务权限） | 不在 settings 中：每个帐号一条「钉钉任务权限」开关（注册或自动建号时默认开启），管理员在 Console 帐号页或 `voxloom channel users enable|disable` 调整。 |
| `agentCallLimits` | Agent 调用的全局限制：`maxChildrenPerTask` 默认 `6`、范围 `1–12`；`maxDepth` 默认 `2`、范围 `1–4`。团队策略只能收紧限制。 |

技能来源目录还受作用域约束：平台来源必须在平台数据根之外；账号来源仅允许在本账号 `projects/` 下，路径需通过验证。不要通过符号链接或手改设置绕过校验。

### MCP 服务：状态、凭据与工具级别

入口：「个人资源 → MCP」。列表为表格（名称/地址、状态、读·写·高工具数、用于哪些 Agent），详情在右侧面板。

- 状态缓存：每个服务的最近探测结果持久化（`connected` 已连接、`missing_credential` 缺凭据、`unauthorized` 凭据被拒、`unreachable` 不可达、`invalid` 协议不符、`no_tools`、`unchecked` 未检查）并带检查时间。打开页面只重新探测超过 10 分钟未检查、从未检查或指纹变化的条目（`GET /mcp/servers?refresh=stale`，并发 4、每个 8 秒）；`refresh=all` 全量刷新，「测试」也会写入缓存。`auth: none` 的服务不会被当成「缺凭据」。
- 草稿测试：添加抽屉按 连接 → 读取工具 → 权限 → 保存 进行，保存前可用 `POST /mcp/test-draft` 对未保存的服务连接并读取工具（密钥只在本次请求中使用，OAuth 草稿不支持）。失败提示固定为中文：非 http/https、连不上、凭据被拒绝、对方不是 MCP 服务、服务没有工具（仍可保存）、标识已被使用。
- 凭据：认证方式为无认证、Bearer、自定义密钥请求头（可多个，如 `X-API-Key`）或 OAuth。值只写入凭据库 `mcp:<id>`，设置里只留密钥请求头名称；界面显示「已配置 · 末 4 位 · 更新时间」（长度不足 12 位不显示末 4 位），值从不回显；编辑时留空表示保留，可「轮换」或「清除」。每次请求都从凭据库读取，所以所有者轮换后新密钥立即生效，已有群共享不需要重新确认；改变认证方式或密钥请求头名称集合则使指纹变化，相关群共享显示「需重新确认」。
- 身份：个人任务只用 Agent 所有者本人的服务与密钥；群共享（MCP 模式）用共享来源的密钥；同一次运行只有一个主体的凭据，不拼接；账号能力模式不挂载 MCP。
- 工具级别：每个工具为 读 / 写 / 高风险。默认来自服务声明的 annotations：`readOnlyHint` → 读；`destructiveHint` → 高（破坏性）；`openWorldHint` 且非只读 → 高（外部发送）；其余包括未声明 → 写。用户可逐个覆盖（`tools.levels`），调高无需确认，调低需 `acknowledged: ["tool_level:<工具>"]`（409 `confirmation_required`，并写审计 `mcp.tool_level`）；服务端声明之后变化时详情提示「服务声明已变化」。列表显示级别来源：服务声明、未声明→写、你的覆盖、旧规则。「允许写工具」（`readOnly: false`）总开关仍需 `acknowledged: ["write"]`；关闭后写与高风险工具都不可见。
- 按级别生效：读直接调用；写与高风险每次调用都由发起人确认（私人任务在钉钉回复「确认 CODE」，高风险的确认文案标明「高风险」及原因，不提供「本次任务内都同意」）；高风险单次群运行最多 2 次。群共享里的写工具需 `group_share_write`，高风险需 `group_share_high`（隐含写与共享，预览列出原因和上限）；每个群每小时上限为 20 次写、5 次高风险（按级别分别计数）。
- 删除仍被 Agent 或群共享使用的服务会列出使用者并返回 `in_use`。

### 群共享

群共享把某个账号（或平台）的能力开放给一个钉钉群的所有成员（含未绑定账号的外部成员）。它由 operator 在会话（installation）上配置，仅钉钉群可用，单聊不行；换群或改绑会清空。三种方式：

- **不共享**（默认）。
- **选定 MCP 能力**：选一个来源（「平台」，或某个账号自己的 MCP 服务范围），再选服务和工具。每个工具标「读」「写」或「高」。读工具直接执行；写和高风险工具要求服务已开启写入（MCP 服务设置里关闭只读），每次调用都会暂停（高风险的确认文案标红），由发起人在群里回复「确认 CODE」后才执行，拒绝或超时即失败。
- **账号能力**：选一个来源账号和它已安装的若干插件。群里提出需要个人能力的请求时，以该账号的身份运行并可使用这些插件（包括写入），结果公开在本群。

规则：

- 范围由所选服务凭据或插件的可读范围决定，共享不会扩大它。这类运行强制关闭联网。
- 确认分级：新增来源或插件需确认 `account_share`；新增服务或读工具需确认 `group_share`；新增写工具或把读工具升级为写需额外确认 `group_share_write`，新增高风险工具需 `group_share_high`（Console 里是第二个勾选「我已了解写操作风险：群内任何成员都可发起，每次需发起人在群里确认」）。只减少或清空无需确认。服务地址、认证方式或密钥请求头名称变化后条目显示「需重新确认」，服务被删除或不可用显示「不可用」，二者都不再生效。
- 额度与审计：每次群内写调用有记录（时间、发起人、服务/工具、结果：待确认、已确认、被拒绝、已过期、成功、上游失败、超额度）；每个群每小时最多执行 20 次已确认的写调用、5 次已确认的高风险调用，单次运行最多 4 次写调用。每次共享设置的变更也有审计，记录是谁改的。
- 来源账号知情与撤回：来源账号在「共享给群」页看到每个使用其能力的群、共享内容、最近变更和使用记录，可随时「撤回」，撤回立即生效，再启用需 operator 重新配置并确认。状态显示为：生效、来源账号已停用、未选择插件、已被来源账号撤回、未共享。
- Console：「会话与渠道 → 会话」详情里的「群共享」，先选共享方式和来源账号并「保存共享方式」；MCP 模式随后选择服务、读取工具并勾选（只读服务的写工具不可选）、阅读预览并确认后「保存群共享工具」；底部显示最近的写调用记录。「共享给群」页（侧栏一级）统一列出你的 MCP / 插件 / Skill 共享：群、内容与级别徽标、最近使用（高风险调用高亮），「撤回」需确认。
- 撤销：Console 改为「不共享」、移除服务或工具，或 `voxloom installation shared-mcp --installation ID --clear --expected-revision N`。撤销后不再发生新的上游调用；已读取的内容和已发出的群消息无法撤回。
- 账号能力模式的运行边界：只可使用选中且来源账号仍已安装的插件；需要 Console 审批的写动作被移除；不挂载 MCP、不读取来源账号的个人知识、没有 machines，也不能修改 Agent、建计划任务或调用其他 Agent。每个成员在来源账号下有独立会话，追问和取消只作用于自己的任务；同一群最多同时 2 个共享任务。任务出现在来源账号的「我的任务」中并标注发起人。原生 CLI 没有逐命令确认，预览会明确提示「包括写入」。
- 账号自有的会话只能以本账号为来源（插件在运行时按已安装核对）；平台会话由 operator 选择任一已启用账号。
- CLI：`voxloom installation group-sharing --installation ID --mode none|mcp|account [--source ACCOUNT_ID] [--plugins a1,dws] --expected-revision N [--ack] [--json]`；`voxloom installation shared-mcp --installation ID (--servers JSON | --clear) --expected-revision N [--ack] [--ack-write] [--json]`，`--servers` 形如 `[{"serverId":"quotes","tools":[{"name":"get_quote","access":"read"}]}]`（纯字符串工具名按读处理）；新增而缺少 `--ack` / `--ack-write` 时只打印预览并以非零状态退出。写调用记录：`voxloom installation shared-mcp-audit --installation ID [--json]`；来源账号查看与撤回：`voxloom my capability-shares list|withdraw --installation ID`。
- 删除仍被共享的 MCP 服务会返回 `in_use` 并列出引用它的会话。

### 统一授予记录（grant）

grant 是统一的授予记录（账号本人在 Console「共享给群」撤回，CLI 为 `voxloom my grants`）：谁（来源账号或平台）把什么（MCP 工具、插件或 skill）授予谁（目前只有钉钉群 installation 的成员），带版本号、审计和 policy。同一对象下，MCP 与插件这两类凭据型授予最多一个；新增或扩大授予需要确认（`--ack`）。

本期只有 skill 族可以通过接口和 CLI 创建与修改，并已在运行时生效（见下一节「Skill 的分层」）；mcp 和 plugin 族暂不可创建（返回 `grant_family_not_enforced`），仍按上面的「群共享」配置。

- operator CLI：`voxloom grant list [--family F] [--audience installation:ID] [--principal account:ID|platform] [--json]`；`grant show --id ID`；`grant create --family skill --principal account:ID|platform --audience installation:ID --items JSON [--policy JSON] [--ack]`；`grant update --id ID [--items JSON] [--policy JSON] --expected-revision N [--ack]`；`grant suspend|resume|revoke --id ID --expected-revision N`。缺少 `--ack` 时只打印预览并以退出码 2 结束。
- HTTP：operator 使用 `/api/admin/v1/grants`（账号 worker 返回 403 `operator_required`）；账号本人使用 `/api/auth/v1/grants` 列出自己授出的记录，`POST /api/auth/v1/grants/:id/withdraw` 撤回；CLI 为 `voxloom my grants list|withdraw --id ID`。

### Skill 的分层、可见性与入口

Skill 有四层。运行时查找顺序是：内置、Agent 自选、所有者账号库、群共享；同名时前面的层先占用，后面的同名 skill 被遮蔽（不报错，Console 里标「被遮蔽」）：

1. 内置产品技能（随二进制，`host-skills/`）。
2. Agent 自选技能（`agents/<Agent ID>/skills/`，运行用 `skill-snapshots/` 的固定快照）。
3. Agent 所有者的账号 Skill 库：账号的数据根下 `users/<账号 ID>/skill-library/`；平台 Agent 用平台库 `<数据根>/skill-library/`。库里的全部 skill 对该所有者的每次运行可见（Console 运行、个人任务、定时任务、其钉钉私聊、执行机器上的运行）。
4. 群共享的 skill：钉钉群 installation 的成员触发的运行（群前台运行，以及成员在该群发起的私有任务）可见来源账号库中被授予的 skill。

每个库目录结构相同：`skills/<名称>/`（当前副本）、`metadata/`、`snapshots/<摘要>/`（运行使用的固定快照）、`.staging/`（上传临时区，随用随删）、`audit.jsonl`（安装与移除的追加日志）。Skill 只是文字和脚本内容，群共享不借用来源账号的凭据；授予的是库里的内容，摘要随安装固定，库里被覆盖或删除后下一次运行起生效，正在运行的任务不受影响。

可见性：账号只能看到和管理自己的库；operator 可以选择平台库或任一账号的库；群成员只在群内运行里看到被授予的 skill，不能浏览来源账号的库；来源账号在「共享给群」页看到所有授予并可随时撤回。

Console 入口：

- 「个人资源 → Skill」：一页统一管理，取代原来的「技能」页和「Skill 库」页（operator 可切换平台库或某个账号库，并有收起的「来源与发现目录」编辑 `skillSourceHosts` 与发现目录）。表格列出 名称 / 层级 / 权限徽标 / 来源 / 可用于（全部 Agent、某 Agent、未启用、被遮蔽、共享给 N 个群），行菜单：查看、启用/停用、更新到最新、调整权限、删除（删除前显示谁在用）；右侧详情含来源、版本、「有更新」、权限（声明 / 检查结果 / 你的覆盖）。顶部「检查更新」「添加」。Agent 编辑页的「知识与技能」改为只读的生效视图（Agent 专属 / 已安装未启用 / 账号库，含 [写][高] 与被遮蔽提示）加「去管理」。
- 添加 Skill（抽屉，链接 \| 上传，三步 填写 → 预览 → 安装）：先「解析并预览」，只解析、下载、校验，不安装，逐个列出找到的 Skill（名称、描述、路径、大小、权限级别、校验结果、同名冲突）；用户勾选要装的，冲突项逐项选择覆盖或跳过，再「安装所选」。预览令牌 5 分钟有效，过期（410，界面提供「重新预览」）或内容变化（409）会被拒绝。目标默认是账号库；「仅此 Agent」暂未开放（界面置灰）。
- 链接形式：（1）GitHub / GitLab / code.alibaba-inc.com 的仓库地址（含 `.git`）整库按集合导入；（2）`/tree/<ref 与子目录>`，用 `git ls-remote` 的分支与标签做最长前缀匹配得到 ref（带 `/` 的分支名可用，也接受 40 位 commit），余下部分是子目录，可以是父目录，其下多个 Skill 按集合导入；（3）`/blob/<ref>/…/SKILL.md`，取其所在目录导入，路径不是 SKILL.md 报 `skill_link_not_skill_md`；（4）`raw.githubusercontent.com/…/SKILL.md`，换成同仓库同目录的 Git 来源，仓库读不到时退回单文件；（5）`.zip`、`.tgz`、`.tar.gz` 压缩包（含 GitHub `/archive/…`，`github.com → codeload.github.com` 是唯一允许的跨主机重定向）；（6）其他白名单主机上以 `/SKILL.md` 结尾的单文件（上限 64 MiB）或普通 Git 地址。只允许 https 与 ssh，不得内嵌用户名密码，主机必须在 `skillSourceHosts` 内，否则 `skill_source_denied`；其他失败码：`skill_link_invalid`、`skill_ref_not_found`、`skill_source_unreachable`（可能是私有仓库，改为上传 ZIP）。本期仅支持公开仓库与上传。
- 集合目录：凡含 `SKILL.md` 的目录就是一个 Skill，支持 `skills/<分类>/<名称>/SKILL.md` 这类多层嵌套；找到后不再深入，跳过 `.git`、`__MACOSX`；上限 64 个 Skill、4096 个目录，超过时请选子目录分批导入。
- 检查更新：对 Git 与压缩包来源重新解析 ref 或下载，比较 commit 或摘要，有更新显示「有更新」徽标，「更新到最新」走同一套预览与确认；新运行用新版本，已固定的 Agent 版本和进行中的任务不变（`POST /api/admin/v1/skill-library/check-updates`、`/:name/update`；`GET …/skill-library/overview` 返回账号库、各 Agent 已装与生效技能及群授予）。
- 上传：压缩包（.zip / .tar.gz / .tgz）、文件夹或单个 SKILL.md，最大 512 MiB。
- 「会话与渠道 → 会话」详情「群共享 → 共享 Skill」（operator，仅平台的钉钉群）：选来源账号，全部或在其库中多选，先预览，勾选「我已了解」后保存；已有授予显示生效或已暂停（来源账号停用、群重新绑定后暂停），可撤销。对应 grant（family skill，成员为该 installation）。
- 「共享给群」页：除 MCP 与插件外，也列出自己库被授予给哪些群，可撤回。

HTTP：`GET /api/admin/v1/skill-library`（可选 `?owner=platform|account:ID`，仅 operator 在 root 上有效，返回 `{entries, audit}`，audit 最近 20 条）；`POST /api/admin/v1/skill-library/upload?owner=…&force=true|false`（multipart，三选一：`archive` 一个压缩包、`skill_md` 一个 SKILL.md、或多个 `files` 配同序的 `paths` 文本字段给出相对路径；唯一的顶层目录名会被去掉，SKILL.md 必须在包根）；`DELETE /api/admin/v1/skill-library/:name`。账号用户经 root 代理到自己的 worker，owner 永远是自己，指定他人返回 403 `owner_forbidden`。错误码：`skill_invalid`、`skill_exists`、`skill_source_denied`、`skill_archive_invalid`、`skill_not_found`、`payload_too_large`、`upload_invalid`。

Skill 读写级别：每个 skill 有「读 / 写 / 高风险」三级。作者可在 SKILL.md frontmatter 写 `voxloom-access: read|write|high`；安装、预览和更新时还会静态检查（`allowed-tools` 里的写类或发送类工具、`scripts/` 或带可执行位的文件、正文与 `references/` 里引用的 MCP 工具 `<server>__<tool>`、发送类工具名），检查发现的证据会自动上调级别，声明只能调高不能调低；既无声明也无证据按「写」。有效级别 = 用户覆盖，否则取声明与检查的较高者。覆盖：`PUT /api/admin/v1/skill-library/:name/access`（Agent 级为 `PUT /api/admin/v1/agents/:id/skills/:name/access`），body `{override: "read"|"write"|"high"|null, acknowledged?}`；调高无需确认，调低到检查结果以下需 `acknowledged: ["skill_level:<name>"]`（否则 409 `confirmation_required`）并写入库审计 `access_override`。Skill 只是内容，真正的写操作仍由运行时的工具级别和确认把关；级别用于展示、群共享确认和运行 trace。群共享：授予含写级 skill 需额外确认 `grant:skill:write`，含高风险需 `grant:skill:high`；授予的策略 `maxLevel` 限定最高共享级别，整库授予之后新加入的、超过 `maxLevel` 的 skill 不会被共享，直到更新授予并确认。

CLI（命令未变，来源链接现在接受上面的全部形式）：operator `voxloom skill-library list|install SOURCE|remove NAME (--account ID | --platform) [--force]`（本地操作）；`voxloom installation shared-skills --installation ID --source ACCOUNT_ID (--all | --skills a,b | --clear) [--ack] [--json]`（创建、更新或撤销该群来自该账号的 skill 授予；新增或扩大需 `--ack`，否则打印预览并以退出码 2 结束）；账号本人 `voxloom my skill-library list|install SOURCE [--force]|remove NAME`，SOURCE 为目录、.zip、.tar.gz/.tgz 或 SKILL.md，上传到正在运行的服务。

对话内安装：所有者在对话里让 Agent 用 `host_skills.install` 安装并启用的是第 2 层（Agent 自选）；来源白名单、SKILL.md 与包摘要由宿主校验，通过就直接写入新的 Agent 版本，从下一条消息起可用，不需要额外批准。账号库和群共享不由 Agent 在对话里管理，需要时让用户去「个人资源 → Skill」等入口。

## Agent 定义

| 字段 | 用途 |
| --- | --- |
| `displayName`、`serviceProfile` | 名称与公开服务简介；简介含 `portrait`、`specialty`、`tagline`、`intro`、`example`。 |
| `instructions` | 角色与任务执行指令；不能取代宿主的公共规则和授权校验。 |
| `modelId`、`thinkingEffort` | 执行模型与思考强度；具体模型支持范围由宿主校验。 |
| `memoryModelId` | 经验整理等记忆操作优先使用的模型；为空时回退 `modelId`。 |
| `workspaceDirectories` | 工作目录；有 `read_write` 目录时运行才能写文件（Agent 不再有能力包与编程执行方式）。 |
| `limits` | 可选的并发任务数、子 Agent 数、任务/子任务时长、工具调用次数上限。`maxTaskRuntimeSeconds` 留空时不设整轮执行时限；显式配置后按该时限执行。单次工具仍遵守各自的超时设置。 |
| `knowloomKbs` | 绑定知识库列表；仍须通过当前账号和运行的资源授权。 |
| `discloseKnowledgeSources`、`discloseCodePaths` | 知识来源和代码路径的披露选项；不能据此披露秘密或机器私有路径。 |
| `dreamTime` | 每天的经验整理时间，格式 `HH:mm` 或空；不是用户的普通定时任务。 |
| `kind` | `local`、`qca`、`a2a`；远程类型不能选择本地技能。 |
| `qcaAgentId`、`qcaEnvironmentId` | QCA 类型的远程标识。 |
| `a2aCardUrl`、`a2aAuth`、`a2aSkills` | A2A 的 Agent Card、认证模式及远程技能说明；不等于本地技能安装。 |
| `a2aPublished` | 是否发布本地 Agent 的 A2A 服务。 |
| `skills` | 用户技能选择，最多 64 项，每项 `{name,digest}`；同名唯一，摘要固定所选内容。 |
| `agentId`、`enabled`、`revision` | 宿主管理的身份、启用状态与版本。 |

`agent_self.update_config` 只允许当前工具 schema 中列出的字段，不是所有 Agent 字段的通用编辑接口。扩大能力的变更可能需要用户本人批准；回执是生效状态的依据。

## 插件市场、配置与连接

回答插件问题时，先区分「管理员全局供包」「当前用户安装」「插件配置」「账号连接」「本轮可执行」；这些状态互不替代。普通问答无需提醒用户安装或登录全部插件，也不要主动展示主机真实路径、凭据、内部摘要或提供方命令路由清单。

- 管理员统一管理包及生效版本；普通用户在「个人资源」的插件市场安装所需插件。首版内置三个工作账号插件，目录可由管理员扩展；普通用户首版不能上传自定义包。
- 市场安装只改变当前用户的使用关系，不修改全局包、不影响其他用户、不改 Agent 自选 Skills，不自动登录、查询或发送消息。共享 Agent 使用任务发起人的安装与账号，不能继承所有者的连接。
- 用户安装后，后续运行按全局说明准入与资源准备结果自动发现插件的简短能力/Skill 索引，无需逐 Agent 勾选。未连接也可按需阅读已准备的用法、解释配置和引导连接；未安装时可解释市场介绍与安装规则，不能据此提供任务命令权限。
- 插件配置只接受清单定义的非秘密字段（文本、布尔或选项）及合法值。凭据、验证码、设备码和一次性回调走认证流程，不作为配置，也不索要或读取凭据文件。
- 需要认证的插件由用户在对应插件的连接/管理入口完成认证，实际身份验证成功才算连接；安装不表示已登录。`auth: null` 的插件无需账号连接，也可声明命令，不应虚构已连接身份或要求无意义的登录；实际调用仍须满足本轮资源与权限检查。
- 用户卸载撤销使用权，已有运行的后续插件调用也会被拒绝；连接仍保留，可检查或断开。重新安装可复用有效且兼容的连接，但不会恢复旧运行授权。全局移除后仍能管理保留的账号；断开清理结果与服务端撤销结果须据实说明。

公共产品 builtin 始终对所有 Agent 提供。插件说明独立于执行授权，正文和 references 只从本轮已确认准备的固定资源按需读取；读到说明不能声称拥有命令、网络或写入权限。只读 Chat 能解释说明，没有命令调用路线。Aerie、QCA、A2A 或远端环境没有确认本轮准备时不能声称插件已就绪，也不能推导父宿主文件路径或用同名 PATH 命令替代。

管理员可仅准入说明，缺 CLI 时仍可讲解用法，但不能执行或开始新认证。当前原生命令桥仍要求可信、已固定当前用户的共享本机执行目标；安装不构成多用户隔离或向远端传递凭据的授权。回答「能做什么」应采用本轮能力索引、状态与回执，分别说明未安装、全局停用、依赖缺失、资源未准备、账号未连接或权限不足，不能一概称为未连接。

全局升级后，新运行采用管理员选择的版本；当前运行和活动认证保持原包、依赖绑定、配置及捕获的账号身份。刷新状态不能给旧运行补发授权或刚完成的连接；用户卸载或断开仍可即时撤销后续调用。个人安装/配置遇到冲突或网络结果未知时先重新读取状态，不盲目重试登录或业务操作。仅凭文件存在、安装成功或配置保存不能回答「现在已可执行」。

## 逻辑目录

| 相对当前数据根的逻辑位置 | 内容与边界 |
| --- | --- |
| `settings.json` | 当前配置作用域的设置。 |
| `registry.sqlite` | Agent、版本及其它业务状态；不能直接写库来绕过宿主操作。 |
| `credentials.json` | 凭证存储；不是可向模型或用户展示的配置文档。 |
| `runtime/`、`runtime-pack/` | 嵌入式 Runtime 数据及部署包。 |
| `workspaces/`、`resource-workspaces/` | 工作区及资源工作区；当前运行只获得明确授权的范围。 |
| `receipts/` | 宿主回执相关数据。 |
| `host-skills/` | 宿主物化的内置产品技能；来自二进制嵌入内容，与用户技能选择分开。 |
| `provider-skills/` | 部署的默认提供方技能包；是否部署以宿主状态为准。 |
| `agents/<Agent ID>/skills/<技能名>/` | 该 Agent 已安装技能的当前副本。 |
| `agents/<Agent ID>/skill-sources/` | 该 Agent 的技能来源数据。 |
| `agents/<Agent ID>/skill-snapshots/<摘要>/<技能名>/` | 运行使用的固定技能快照，按摘要验证。 |
| `agent-homes/<Agent ID>/` | Agent 默认工作目录（自动创建；可配置多个工作目录，各自读写/只读）。 |
| `skill-library/` | 平台 Skill 库（`skills/`、`metadata/`、`snapshots/`、`audit.jsonl`）；账号库在 `users/<账号 ID>/skill-library/`，结构相同。 |
| `users/<账号 ID>/` | 平台下的账号数据根；账号 worker 不能因此访问其它账号。 |

账号根下有自己的 `home/`、`tmp/`、`projects/` 和设置。Agent 的工作区不是整个账号根，宿主的技能目录也不一定在当前执行环境中可达；优先用授权的宿主操作，不自行推导真实路径。

## reload 与生效规则

- 没有通用的 `host_skills.reload`。技能来源扫描、安装、启用、运行时加载是不同步骤。修改来源后应重新导入安装，再选择新的摘要；启用由宿主写入，校验通过即完成，不需要批准。
- 对话内安装技能：所有者让 Agent 用 `host_skills.install`（Git、https 的 zip/tgz 压缩包，或本 Agent 工作目录内的路径）安装并 enable；启用直接写入新的 Agent 版本，从下一条消息起可用，不再需要「确认 CODE」这类批准。账号技能库在 Console「个人资源 → Skill」，群共享 skill 由 operator 配置；对话里的 `host_skills.install` 同样接受上述仓库、tree、blob、raw SKILL.md 与压缩包链接，并受 `skillSourceHosts` 白名单约束。
- 当前运行的配置和技能快照保持冻结。后续新运行解析最新 Agent 版本时使用新选择；指定旧版本的运行仍保持旧内容。
- 内置产品技能随二进制更新；宿主物化时检查嵌入内容摘要并修复磁盘副本。用户编辑副本不是发布或持久更新方式。
- 设置读取本身会读当前文件，但使用者有启动快照和逐次读取两种方式，不能笼统承诺所有配置都立即热加载。
- `isolation.localExecution` 在启动时读取；修改后应按管理入口提示重新启动受影响的 serve、Console 和账号 worker。启动参数、环境变量、编码摘要超时与收尾余量也应在重新启动相关进程后验证。
- `maxConcurrentInbox`、技能来源目录及部分准入判断按使用时读取；新个人任务构建时读取网页访问设置。它们不会改写已经运行中的任务授权和快照。
- `personalRunEventStreaming` 在不同入口有不同生命周期；serve 是否创建事件流泵在启动时确定。渠道准入策略变更也应遵循管理入口给出的重启提示，不能保证整个部署无须重启。
- KnowLoom 搜索入口会重新解析 endpoint；这只涉及连接配置生效，不会启动 KnowLoom，也不保证已有请求或旧授权租约继续有效。

若用户问“现在已生效吗”，优先查询宿主状态或检查新运行回执；不要仅凭文件被改动就回答已生效。
