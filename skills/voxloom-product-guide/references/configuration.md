# 配置、逻辑目录与生效时间

本文描述配置结构，不提供真实部署位置、账号、密钥或运行时值。占位符不能当作工具参数。产品说明只解释能力，不授予读取或写入这些文件的权限。

## 配置分层与优先级

- 进程数据根：命令行 `--data-dir` 优先于 `VOXLOOM_DATA_DIR`，都未指定时使用该进程用户主目录下的 `.voxloom`。相对路径按启动工作目录解析。
- 进程路径和执行器配置由启动参数及相应环境变量决定；`VOXLOOM_CODING_EXECUTOR` 只接受 `runtime` 或 `aerie`，默认 `runtime`。外部 Aerie 可配置 `VOXLOOM_AERIE_BINARY`、`VOXLOOM_AERIE_DATA_DIR`；QCA endpoint 使用 `VOXLOOM_QCA_ENDPOINT`。这不表示任意环境变量都能覆盖 `settings.json`。
- 每个配置作用域的设置在自己的 `settings.json` 中；缺失字段使用代码默认值，未知字段或非法结构会被拒绝。账号 worker 使用自己的账号数据根，不能把平台设置理解为自动合并到每个账号设置。
- Agent 定义存于该作用域的 Registry，带递增的 `revision`。宿主解析当前运行应使用的版本、模型路由、技能选择及资源授权；模型不能以自行构造的身份绕过解析。
- KnowLoom endpoint：非空 `settings.knowloomMcpUrl` 优先；为空时读取该作用域的 `knowloom/endpoint.json`。后者是宿主管理的账号 endpoint 文件，可包含认证信息，不要读取或展示其原始内容。额外的 `knowledgeSources` 与 Agent 知识库绑定、资源授权仍需分别配置。

## 主要设置项（settings.json）

| 字段 | 含义与默认值 |
| --- | --- |
| `schemaVersion` | 设置结构版本，当前为 `1`。 |
| `knowloomMcpUrl` | 默认 KnowLoom MCP endpoint；普通数据根默认是本机回环服务地址，新账号初始化为空以使用账号 endpoint。设置地址不会启动服务。 |
| `knowledgeSources` | 额外知识源，默认空，最多 32 项；每项 `sourceId`、`label`、`url`，ID 唯一。URL 不含凭证、查询或片段，路径以 `/mcp` 结尾；仅回环地址允许 HTTP，其余要求 HTTPS。 |
| `skillRoots` | 技能来源目录，默认空，最多 16 项；每项 `id`、`label`、`path`，ID 与路径分别唯一。目录用于发现、导入，不会自动安装或启用技能。 |
| `webAccessEnabled` | 网页访问开关，默认 `false`；实际工具仍受当前运行授权约束。 |
| `maxConcurrentInbox` | 入口并发数，默认 `4`，允许 `1–32`。 |
| `codingBriefTimeoutMs` | 编码任务摘要超时，默认 `30000`，允许 `1000–300000` 毫秒。 |
| `codingBriefSettlementMarginMs` | 编码摘要收尾余量，默认 `5000`，允许 `0–60000` 毫秒。 |
| `personalRunEventStreaming` | 个人运行事件流开关，默认 `true`。 |
| `channelTaskAccess` | 渠道私有任务准入策略：默认 `allowlist`，另有 `bound_users`；账号绑定、启用状态及其它准入条件仍须满足。 |
| `channelTaskUsers` | `allowlist` 策略允许发起任务的账号名单，默认空，最多 100 项；空名单关闭该策略下的准入。 |
| `localExecution` | 管理员系统账号下的本地执行策略：`allowed` 或 `disabled`，默认 `allowed`。禁用时不能以模型控制的写入或命令绕过限制。 |
| `agentCallLimits` | Agent 调用的全局限制：`maxChildrenPerTask` 默认 `6`、范围 `1–12`；`maxDepth` 默认 `2`、范围 `1–4`。团队策略只能收紧限制。 |

技能来源目录还受作用域约束：平台来源必须在平台数据根之外；账号来源仅允许在本账号 `projects/` 下，路径需通过验证。不要通过符号链接或手改设置绕过校验。

## Agent 定义

| 字段 | 用途 |
| --- | --- |
| `displayName`、`serviceProfile` | 名称与公开服务简介；简介含 `portrait`、`specialty`、`tagline`、`intro`、`example`。 |
| `instructions` | 角色与任务执行指令；不能取代宿主的公共规则和授权校验。 |
| `modelId`、`thinkingEffort` | 执行模型与思考强度；具体模型支持范围由宿主校验。 |
| `memoryModelId` | 经验整理等记忆操作优先使用的模型；为空时回退 `modelId`。 |
| `capabilityPacks` | `assistant`、`coding`、`exec` 的非空组合；定义有某个包不代表当前运行获得所有工具。 |
| `codingExecutionMode` | `background` 或 `foreground`；默认后台。 |
| `limits` | 可选的并发任务数、子 Agent 数、任务/子任务时长、工具调用次数上限；实际执行还受宿主和各工具的限制。 |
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
| `users/<账号 ID>/` | 平台下的账号数据根；账号 worker 不能因此访问其它账号。 |

账号根下有自己的 `home/`、`tmp/`、`projects/` 和设置。Agent 的工作区不是整个账号根，宿主的技能目录也不一定在当前执行环境中可达；优先用授权的宿主操作，不自行推导真实路径。

## reload 与生效规则

- 没有通用的 `host_skills.reload`。技能来源扫描、安装、启用、运行时加载是不同步骤。修改来源后应重新导入安装，再选择新的摘要；若需批准，批准后才完成启用。
- 当前运行的配置和技能快照保持冻结。后续新运行解析最新 Agent 版本时使用新选择；指定旧版本的运行仍保持旧内容。
- 内置产品技能随二进制更新；宿主物化时检查嵌入内容摘要并修复磁盘副本。用户编辑副本不是发布或持久更新方式。
- 设置读取本身会读当前文件，但使用者有启动快照和逐次读取两种方式，不能笼统承诺所有配置都立即热加载。
- `localExecution` 在启动时读取；修改后应按管理入口提示重新启动受影响的 serve、Console 和账号 worker。启动参数、环境变量、编码摘要超时与收尾余量也应在重新启动相关进程后验证。
- `maxConcurrentInbox`、技能来源目录及部分准入判断按使用时读取；新个人任务构建时读取网页访问设置。它们不会改写已经运行中的任务授权和快照。
- `personalRunEventStreaming` 在不同入口有不同生命周期；serve 是否创建事件流泵在启动时确定。渠道准入策略变更也应遵循管理入口给出的重启提示，不能保证整个部署无须重启。
- KnowLoom 搜索入口会重新解析 endpoint；这只涉及连接配置生效，不会启动 KnowLoom，也不保证已有请求或旧授权租约继续有效。

若用户问“现在已生效吗”，优先查询宿主状态或检查新运行回执；不要仅凭文件被改动就回答已生效。
