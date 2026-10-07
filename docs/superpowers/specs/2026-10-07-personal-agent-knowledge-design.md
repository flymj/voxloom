# 通用个人 Agent 的知识库接入与默认工具说明

状态：设计草案，供实施计划评审；本文不代表产品已实现。
基线：VoxLoom master `ec92609`（2026-10-07）。

## 目标与边界

用户已跑通网页/钉钉 → 通用个人任务 → 独立执行服务 → 结果回传。下一步让同一条链路读取 Agent 已绑定的知识库，检索后读取原文并给出处；随后完整接通 DWS 与 a1；代码平台能力优先统一到 a1。管理员设置的群 Agent、身份和知识库绑定不能被消息发送者修改。DWS/a1/acode 操作仍用发起人本人的绑定账号。

本期不启动 KnowLoom，不复制管理员数据库或源 token 到执行账号，不扩大现有知识库共享范围，不加入知识库写操作，也不把 a1 的真实接入塞进知识库切片。

## 已核实的现状

| 环节 | 事实与证据 |
|---|---|
| Agent 配置 | `src/accounts/personal-tools/agent-run.ts` 将 `definition.knowloomKbs` 和 `definition.skills` 放进运行输入 |
| 知识库断点 | `service.ts` 的 `#runViaExecutor` 移除 KB 绑定，传入空集合，记录 `run.capability_unavailable` |
| 执行器 | `RuntimeHost.#prepareKnowledgeScope` 在绑定非空且无账号 coordinator 时拒绝；不能简单删除上述过滤 |
| 已有知识库治理 | `src/knowledge/*` 有按运行的 MCP scope、多源路由、撤权与有界响应；用户组供给见 `2026-10-06-knowledge-base-groups-visibility.md`。治理与本期执行接线是两层 |
| 个人工具 | `actions.ts` 为 a1/acode/DWS 定义 6 个动作；`runtime-catalog.ts` 默认 policy 包含当前目录动作；`dws-driver.ts` 对非 DWS 动作返回不可用 |
| Skill | 输入使用 Agent 明确选择的 skills；RuntimeHost 在执行账号的数据根解析 skill scope，不自动继承控制台机器上 Codex/DWS 的 skills |
| 可复用边界 | `machine-capability.ts`、`link-protocol.ts`、`link-server.ts` 示范了执行器通过已认证链接调用宿主能力；知识库应复用此边界，不传管理员路径 |

## 方案选择

采用“宿主知识库 broker + Runtime host capability”。执行器向模型提供 `knowledge.list/search/fetch`；宿主固定任务、调用者、Agent 修订、绑定和授权，调用已有受限 KnowLoom MCP。现有对话的 MCP scope 不变。

相比把账号 coordinator 与凭据复制到执行器，这保留隔离边界；相比直接暴露宿主 HTTP MCP 地址，链接已有的认证、取消和运行身份可复用，也避免把上游 token 写到 Runtime 配置。实现可以抽取已有 scope 的纯校验和有界 MCP 调用，但不能新增不受限的直连旁路。

### 授权与源身份

- 父进程捕获任务发起人、Agent 所有者、修订、安装身份（如有）、会话 epoch 和绑定集合；执行器不能自报这些身份。
- 裸 `kbId`/`self` 始终相对 Agent 所有者解释，不可在跨账号任务中误解释成发起人的同名 KB。先归一化为宿主内的真实源身份，再匹配调用者可用的共享供给。
- 本期读取集合 = 捕获的 Agent 绑定 ∩ 发起人当前可用的源/KB 授权 ∩ 当前仍有效的绑定与源版本。执行期间只缩不扩；新增授权/新绑定在新任务生效。
- 群 Agent 的绑定由管理员固定；成员无需自行绑定它，但必须具有相应共享授权。跨账号的 owner-self KB 未共享时明确拒绝，不借用 owner 根 token。若产品需要另一种“群运行委托授权”，需单独设计授权记录，不能隐式推断。
- 每次调用及上游返回前复查停用、撤权、源版本和 epoch；取消/失败/终结/断链时注销运行授权。回复续跑保留相同捕获范围并重新复查。
- 任务结果可能包含知识库敏感内容。宿主在放行读取前标记此会话接触受保护数据，接入现有用户事件流与投递可见范围；默认私发给本人。管理员绑定并不自动授权把全文公开到群。

### 工具契约

- `knowledge.list`：只列该任务实际获准的 KB；无绑定返回空列表和明确原因，不列全平台源。
- `knowledge.search({kbRef?,query,limit})`：query 1–4096 字符，limit 1–20（默认 10）；省略 kbRef 只搜索本次授权集合。
- `knowledge.fetch({kbRef,documentId,sectionId?,maxChars?})`：必须有 kbRef，maxChars 1–100000（默认 16000）；documentId 是上游不透明标识，不接收本地路径。
- 返回每条结果的 `kbRef/documentId/title/sourceUrl?/citationId`、有界摘要/正文和 `truncated`。引用来自真实返回的来源元数据，不让模型编造来源 URL；没有 URL 时用可定位的文档标识。
- 每个结果 JSON 至多 256 KiB；单调用超时 30 秒且不超过任务剩余时限；单任务最多 2 个在途读取。重用现有更严格的上游限制。
- 错误为固定码：`knowledge_unavailable/not_bound/denied/revoked/source_changed/timed_out/invalid_input/result_too_large`。详细故障只做受保护、脱敏诊断；Trace 和用户事件不写凭据、源 token 或原文正文。
- 自动重试仅限读取：最多一次瞬时传输失败重试；401/403、撤权和输入错误不自动重试。用户可发起新任务重试；不能声称把停止的执行原地恢复。

### 默认完整 DWS / a1 skills（用户明确要求，2026-10-07）

通用任务 Agent 默认拥有完整的 DWS skill 集合与 a1 skill，不要求逐 Agent 手动勾选，不根据账号是否登录而裁剪说明。DWS 多产品子 skill、reference 与共享执行说明一同提供，按需加载正文，而不是只给三个动作的简短提示。a1 提供完整业务 skill；现有六个动作是历史实现基线，不能成为目标能力上限。

- 默认 scope = 版本固定的完整产品 skill 包 + Agent 显式选择的自定义 skills；去重规则以产品包标识及版本为准，不用用户同名文件覆盖默认产品说明。不改写既有 AgentDefinition.skills，不要求重发 Agent 才能获得默认能力。
- Skill 可见与调用 readiness 分开。账号未配置、登录过期、CLI 未安装、命令尚未接通、无权限分别返回可诊断错误及修复入口；不能通过隐藏 skill 让模型以为没有这项能力，也不能反复索要与本次操作无关的账号。
- 模型依完整 skill 选择命令；真正调用仍使用发起人本人的账号。宿主隔离保存其凭据，经受监督的 provider 执行链路调用完整 CLI 能力；不借管理员/Agent owner 登录态。
- 完整能力包括读与写；写操作沿用现有本人确认政策。保留完整 skill 不自动授予额外权限，也不允许用任意 shell 拼接突破本人账号边界。
- 提供 `providers.invoke({provider:'dws'|'a1',argv:string[]})` 的结构化调用入口，受版本匹配的 CLI 命令/效果描述约束；现有 personal_tools 固定动作保留兼容。以完整 CLI/skill 业务目录作为覆盖验收，不用继续手写少量 action 代替完整能力。
- 知识库能力说明仍随该 broker 注册；它不替代完整 DWS/a1 skill。上述默认包必须真实部署进执行器可解析的 scope，不能只在宿主或 Codex 上安装。

**a1 与 acode：** 本机只读核验 `a1 --help` / `a1 repo --help` 已列出仓库、分支、文件、MR、评论、CI、构建、发布等能力。目标用户配置只有一个 a1 账号入口；对现有 `acode.project.get` 逐项验证等价 a1 命令后映射，未确认前不删除兼容动作、不声称完全等价。若存在未覆盖能力，明确记录差异，不额外要求用户配置 acode 作为默认方案。

## 验收与下一阶段

网页与钉钉任务都能检索、读取绑定 KB、回答并引用；能看见阶段与可诊断失败。无权限 KB、同名跨源 KB、撤权、跨用户并发、取消与群私有结果均有回归测试。空绑定不影响普通通用任务。

完整 provider 接入另见 `docs/superpowers/plans/2026-10-07-default-dws-a1-skills.md`：完整包部署、完整命令路由、本人账号登录/生命周期、受监督执行、写确认、错误与取消。默认完整 skill 与真实调用都需要验收；只有文档或六个旧 action 不算完成。
