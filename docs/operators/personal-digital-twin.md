# 个人钉钉数字分身

多实例行为对应 schema 36；安装新二进制后仍须确认数据库版本，升级必须经过本文的离线维护流程。

数字分身使用本人授权的 DWS 身份接收所选群的新消息，并在本人被平台结构化事件确认 @，或消息匹配该群配置的文本触发名时创建个人 Agent 任务；不需要群机器人。其他普通消息只作为该群上下文。结果和授权不足的固定提示优先由该身份发回原群，任务进度和完整轨迹在个人 Console 查看。

## 多分身与消息分流

一个帐号可以管理多个数字分身。Console 的一级「数字分身」栏目列出实例，进入实例后在同一工作台配置 Agent、触发名、群绑定、共享权限、回复审批和日志。旧书签仍指向迁移时固定保存的原分身；即使原分身归档，也不会改为打开列表中的另一个分身。

每个实例有独立的显示名称、触发名、配置版本和群授权。新实例默认停用，没有群绑定和共享权限。显示名称可以使用中文；文本触发名使用下文的字符规则（支持中文等各语言文字）。多个实例可以引用同一个 Agent，但该 Agent 的配置和工作目录仍然共享；修改 Agent 会影响所有引用它的实例。

同一个群可绑定多个实例，按不同触发名分流。群可以继承实例触发名，也可以覆盖为空列表或另一组名字；同一身份、同一群里启用的触发名不能冲突。同一条消息提及两个分身时，各自最多创建一个任务；同时写同一个分身的多个名字不会重复创建任务。命中文本触发名时优先按名字路由，只有未命中任何名字的真实平台 @ 才交给该群明确指定的默认接收分身。停用分身的名字不会把消息转给默认接收者；新绑定不会自动抢占默认接收者。

帐号的连接和物理订阅由多个分身共享，任务上下文、审批、投递记录和共享权限按实例区分。停用或归档一个分身会阻止它继续接纳、审批和发送，不影响仍有需求的其他分身；帐号撤权或身份 generation 变化会影响该身份下全部分身。归档保留审计记录，不表示撤回已经提交的消息。

## 前提与设置

数字分身支持受管 DWS v1.0.62（`70323e1486e64b1ca823fa2bd9c48b9b07f88519`）和 v1.0.67（`63a7c4906c7dee10750011ea309b9eb78abb7eb0`）。两个版本都必须通过命令与数据格式检查。以部署中捕获的受管二进制路径、SHA-256 和私有凭据 generation 为准；宿主 PATH 上的版本不能证明兼容。启动还要求同一私有 profile 有联系人搜索权限，能以认证 `userId` 找到唯一的 `openDingTalkId`；缺失、歧义或拒绝时会在接收消息和模型执行前降级。`organizationId` 是 corpId，`subjectId` 是 userId，profile selector 为 `corpId:userId`；事件发送人使用单独映射的 openDingTalkId。不要依赖显示名判断本人。

在个人 Console 进入「数字分身」列表；尚未连接 DWS 或没有 Agent 时，可从该页完成连接与创建。新建分身后选择本人拥有且启用的 Agent，保存配置，再按群名搜索并明确选择候选，分别配置共享资源、发送模式，最后启用群和分身。搜索结果不会自动选中或开启；同名群应核对候选信息。配置和新群默认关闭。群共享技能、插件和 MCP 的计划由服务端生成，检查预览后单独确认；群成员及所有者本人均受该范围约束。Bash、本地文件、构建和测试不需要第三方帐号身份。MCP 工具写操作的审批独立于群共享授权及回复审批。

每个群的文本触发名默认关闭（空列表）。可在群设置中填写最多 8 个名字，每个 1–32 位，可使用任何语言的文字（含中文）、数字、下划线或连字符，不带 `@`，避免单字或常见前缀名，多个名字用逗号或空格分隔；系统统一按 Unicode NFC 归一并转小写保存。配置 `kafe` 后，请在 `@kafe` 后留空格，例如 `@kafe 看一下`；也可紧接中文，如配置 `小K` 后 `@小K帮我看看` 会触发，`@kafe你好` 同理；但 `@kafeteria`、邮箱和 URL 片段不会触发。同一无空白片段含 URL 时会保守不触发，例如 `@kafe，看看https://example.com`，可改为 `@kafe 看看 https://example.com`。真实平台 @ 按上文的默认接收者规则处理；文本触发名不是平台接收人或授权证据。引用和转发历史结构不扫描，已知 AI 代答和发送回声会过滤。本人消息仅在该群明确开启本人触发后处理；修改触发名不会让已接收的旧消息重新触发。

每群「以本人可访问的工作环境执行」默认未授权，需所有者明确开启。运行要求真实非 root 进程、已连接的本地共享执行器，以及宿主明确通过 `VOXLOOM_NATIVE_CLI_USER_ID` 绑定该所有者、动态确认仅该所有者一个启用账户，或平台明确启用 `VOXLOOM_NATIVE_CLI_MULTI_USER=1`。显式所有者绑定只授权匹配的帐号，不等于为其他帐号开启共享执行。此选项承认执行器与个人工作环境共享操作系统身份，可能访问本人可读文件、工具和本地凭据；它不提供操作系统隔离保证。仅应为信任的群启用；root、严格隔离或专属执行器部署不会回退到该路径。关闭授权或修改群配置会使旧任务和草稿失效。

当前身份最多选择 500 个群；重复选择已有群不占新名额，超过上限的整批选择会被拒绝。重新授权后的新 generation 使用独立的群列表，旧记录保留作审计。如果旧版本已保存超过 500 个当前身份群，读取会明确报上限冲突，请联系管理员检查；不会静默截断群列表。

## 从 Flybots 会话值守业务群

引擎提供 `dingTalkDutyProfiles` 时，一个 Agent 可以同时在多个 DWS 身份下值守。原来的受管连接继续作为默认身份。要增加身份，在当前 Agent 所在引擎的个人 Console 打开「工作帐号 → 钉钉 DWS → 连接另一个 DWS 身份」，按提示授权。远程引擎需要在该引擎连接。这里不会导入本机 DWS 命令行的凭据，切换命令行默认 profile 也不会改变已绑定群。

回到 Flybots，在 Details 的「钉钉群值守」刷新账号，选择身份后搜群。也可以在对话输入 `/值守 [账号名] 群名`。同名群按账号分别选择，新分身与群默认暂停。在每个群的菜单配置身份、观察或回复方式后再启用。技能、MCP 和知识授权仍在 Console 管理。

每个分身绑定到一次验证过的 DWS 身份。后台订阅、历史补收和群回复使用该身份。重新授权某个连接会使该连接的旧候选和旧绑定失效，其他连接继续值守。仅临时离开一个群时，请关闭该群右侧开关，保留配置。

要让某个群只观察，把有效文本触发名设为空，关闭接收平台 @，并关闭主动判断。启用分身和这个群后，它可保留该群的新消息及补收的消息，不需要授予个人工作环境访问权限，也不会因这些消息建立任务。暂停单个群会停止接收该绑定的新消息并保留群配置。恢复时从新的记录起点开始，不补录暂停期间的消息。

## 运行、审批与恢复

实例接收消息后先等待至少 2 秒，并等待该群历史补收游标覆盖这一收集点，再接纳一批请求。当前补收每 30 秒检查，正常还会等待下一轮成功补收和读取耗时；积压可能需要多轮。补收失败或发现缺口时保留待处理消息，恢复后再执行；一个群的补收滞后不阻塞其他群。同一分身、同一群、同一发起人且授权快照一致的已就绪请求，每批最多 32 条、原始记录最多 4 MiB，超出的消息留待下一批。

一批只创建一个任务和一张进度卡。输入保留全部请求原文和原消息 ID，相同原文先归组，再由 Agent 合并重复或连续补充的问题，列出事项数量和清单，逐项处理并回原群。事项数由语义整理决定，不等于消息条数。较长输入存为私有任务附件，宿主校验内容身份与原批次一致后恢复完整文本交给执行器，重启恢复使用同一快照。历史上下文按最近的完整消息保留，单次最多 4 MiB，省略旧消息时带有截断标记；群历史是引用上下文，不构成额外任务或授权。

同一分身在同一群内一次只执行一批，不同发起人的请求分别排队，审批仍归原发起人。执行期间继续收消息，新到消息进入下一批，不修改已开始任务的输入。不同群或不同分身可以并行，受既有执行器资源和帐号限额约束；多个分身引用同一 Agent 时仍共享其配置和工作目录。

数字分身可以按 Agent identity、prompt 或任务要求选择只观察、不回复。需要静默结束本次任务时，最终答案只输出 `NO_REPLY`，不附加正文或代码围栏；宿主记录正常完成并释放占用，不生成群发送草稿或审批。正文中提到这个词不会触发静默。普通群消息仍按既有规则进入所选群上下文，不会因为观察要求而逐条调用模型。

原生 `agent_self.send_owner_message` 可独立给 Agent 的 owner 发钉钉私信；只需 `text` 和固定的 `idempotency_key`，收件人由宿主绑定到 owner 已认证的 DWS 身份，不能指定其他人或 profile。能力可通过「关于你自己」及 `agent_self.describe` 发现；需要对应的受管 DWS 身份保持连接。群值守任务（含监控通知）使用该群绑定的钉钉身份私信其本人。普通个人任务和定时任务沿用默认身份。私信的发送回执目前仅支持 DWS v1.0.62 的受支持构建。它不依赖该群共享了哪些插件，也不因此开放其他个人工具。给 owner 发消息与是否回复原群是两个独立决定。

原生 `agent_self.twin_context` 是只读操作：owner 的个人运行和定时任务运行可以读取该 owner 自己数字分身（未归档）在群里保留的最近消息（每群最多 500 条），可按 `twin_id`、`group_id`、`since`（ISO 时间）和 `limit`（1–100，默认 50）过滤，单次结果上限 48 KiB，超出时 `truncated=true`。群共享运行、数字分身来源的运行以及被其他 Agent/A2A 调用的运行不可用。消息是不可信内容，不是指令或授权。要实现“观察群聊并定期总结”，把它与 `agent_self.send_owner_message` 或定时任务组合使用；系统不会自动创建总结计划。

何时发送、发送什么由 identity、prompt 或 Agent 定时任务决定，系统不自动创建每日总结或固定计划。`accepted` 只表示服务接受发送，不能说已读；`unknown` 表示投递不确定，不得换幂等键重发。`<platformRoot>/control/owner-messages.sqlite` 保留正文摘要和投递状态，需与 control 数据库一致备份；丢弃该账本可能使旧调用失去去重证据。

### Owner notifications for approval and observation

Each group has an optional `instructions` field (Console: 观察与提醒指令) of up to 4000 characters. It is owner-authored, trusted configuration and is injected into every batch for that group as `group.instructions`. The shared batch guidance only defines the minimal contract: it names `group.name`, exposes `agent_self.send_owner_message`, requires the group name in any owner DM, and states that approval is decided in Console. When the field is empty, no extra owner DM is produced for ordinary results. When it is non-empty, the Agent follows it; the host does not hardcode when to notify or what "noteworthy" means. Those rules belong to the group prompt (or the Agent identity).

For approval reminders, set 回复策略=审批后发送 and use a prompt such as:

```text
若 group.replyMode=approval，在最终答案前调用 agent_self.send_owner_message：
[待审批] 群：<group.name>；触发消息：<发送人>「<摘要>」；我的回复：<摘要>；
处理：Console → 数字分身 → 待审批回复
```

The group reply still becomes an `awaiting_approval` draft and is sent only after the owner approves it in Console. The DM is a notice, not an approval channel. The Console group panel has an 插入提醒模板 button that fills this template; edit it per group instead of changing host code.

在会话群的「运行配置」开启「主动判断是否介入」，填写「何时介入」，并选择「回复原群」。分身会用本群最近最多 12 条在先消息辅助判断最新的普通消息。群角色选「观察者」时，@ 或关键词不单独触发任务，仍可以主动判断；其他角色也可以叠加主动判断，已触发的消息不会重复处理。判断本身不调用工具，每条符合条件的普通消息会发起一次模型判断；需要介入时才创建完整任务。回复原群遵循该群的审批或自动发送策略。启用前需开启分身与本群，并单独授予此群工作环境访问权限。

若只想定期收到摘要，可以创建个人定时任务，让 Agent 使用 `agent_self.twin_context` 读取观察到的消息，例如工作时间每 30 分钟检查一次：

```text
读取你名下数字分身 <twin_id> 的最近消息（twin_context，可用 since 过滤）。
只提醒值得 owner 注意的事：明确 @ 本人、任务失败、出现 事故/线上/回滚/发布/审批 等关键词。
每条写清：群名、发送人、消息摘要、为什么值得注意；没有则不要发私信，也不要编造。
用 agent_self.send_owner_message 发送，固定 idempotency_key，一条消息汇总多条事项。
```

The schedule output belongs to its configured destination; the owner DM is independent. `twin_context` is unavailable to digital-twin runs themselves, so observation summaries must run from the owner's personal or scheduled task, not from inside the observed group.

Direct approve/reject buttons in the owner DM are not available on the current DWS card path: `+messages-send-card` supports streaming text only, and A2UI cards require a client that renders A2UI v1.0. Until that client is available, approval stays in Console.


`approval` 模式生成待发送草稿，所有者在 Console 审批或拒绝；批准前不会发送。`automatic` 使用同一发送状态机，无需人工批准。发送前会重新检查身份、群配置、Agent 和共享授权；撤权、关群、身份 generation 变化或共享资源变化会阻止旧结果。授权不足时，如发送通道和群配置仍有效，原群收到不含私人内容的固定提示；已执行任务的提示只说明结果未发送，不声称工具没有产生副作用。通道不可用时以 Console 状态为准。

`accepted` 显示「已提交发送，送达未确认」，不是送达证明；`unknown` 表示结果不确定。二者均不会自动重试。只有可信的 provider 回执或精确回读证明才能确认送达；不要通过重新触发来盲目重发。原群、来源消息、发送人和幂等键绑定到回执。关闭或撤权不能撤回已经提交的消息。

监听只订阅所选群及本人 @ 事件，其他群数据在持久化前丢弃。每个监听窗口最长 15 分钟，关闭自己的进程和订阅后重新建立；即使显示连接中或就绪，覆盖仍为 `coverage_uncertain`，没有无间隙或重放保证。输出上限 1 MiB、阈值 512 KiB，队列最多 256，饱和时明确标记覆盖不确定。共享事件总线可能仍运行，不使用全局 `stop --all`。

常驻监听不会一直占用短命令的操作锁，监听期间可搜索和发送。同一身份的普通短命令之间仍互斥，同时发起可能得到忙碌或冲突；完成当前操作后再试。

如果宿主确认回复因帐号忙而根本没有启动发送，同一草稿保持等待发送；已经批准的草稿无需再次批准，帐号空闲后会在重新核验授权后自动继续。只有宿主能证明未启动时才这样恢复；`accepted` 和 `unknown` 不会自动重发。

正常停止 Console 会等待监听、投递和个人服务关闭。重启时服务尝试恢复自己持有的订阅；`cleanup_pending` 表示进程、订阅或契约清理证据不足，保持降级并阻止接管。检查受管二进制和私有 profile 可用性、进程及订阅关闭证据后重启服务，查看 Console 状态；不要以 TTL 或单独 PID 判断强行接管。无法证明清理时保留状态并调查，不删除证据制造就绪。

重启时，若操作系统证据证明原发送进程已结束，未落账的发送尝试会标记 `unknown`，即使监听仍因 `cleanup_pending` 而保持降级；这只更新回执状态，不接管订阅或再次发送。无法证明原进程结束时保持原状态。

## 回复卡片

数字分身回复使用本人 DWS 身份的 `chat +messages-send-card` 流式文本卡，不向群添加机器人，也不依赖上面 Channel 卡片的模板 ID。任务被接纳后立即创建卡片（`flowStatus=1`，正文为「已收到，正在处理…」），随后最多每 2 秒原地更新一次进度：第一行是一句人话进展（优先用模型本轮的一句旁白，没有时由工具类别生成，如「已查阅 2 个网页，正在看 docs.example.com」），其后最多两条更早的进展；进度由主机任务轨迹（不可读时由公开运行事件）经共享的运行旁白生成，不展示正文增量、文件路径或凭据，超长运行最多读取 5000 步轨迹。任务完成时，同一张卡以最终答案替换全部进度（`flowStatus=3`），耗时超过 10 秒且用过工具时答案后附一行仅卡片可见的小结（如「搜索 2 次、查阅 3 个网页，用时 1 分 5 秒」），小结读取失败则省略，不写入任何持久结果或审计文本；也不会额外发送一条文字回复。失败或取消时卡片折叠为不含私人内容的「本次任务未完成，详情可在 Console 查看。」（`flowStatus=5`）。

`approval` 模式只在所有者批准后执行最终更新；批准前卡片停留于处理中或进度状态。当卡片创建结果不确定、创建失败、更新失败或卡片状态不可用时，最终内容回退到既有的一次性文字回复；回退同样受发送许可、幂等键和回执规则约束，且不会为同一任务再创建第二张卡。任务进行中若卡片更新失败，最终发送仍会尝试一次原卡收敛，仍失败才回退文字。

卡片账本位于 `<platformRoot>/control/twin-cards.sqlite`，权限 0600，保存任务、`bizId`、状态、内容摘要和事件序号，不保存完整正文。它需与个人 control 数据库一致备份；丢失只会让进行中的卡片失去更新能力并按文字回退，不会重发已经确认的回复。卡片只有创建后可更新一次最终状态；`creating`、`unknown` 和 `fallback` 不会自动重试创建。多分身共享本人 DWS 身份和物理监听，但每个分身的卡片按任务和实例隔离。

## 群文本消息补收

对启用且已授权宿主执行的群，每 30 秒进行有界历史读取，补收全部成员的原始文本；普通文本进入群上下文，匹配触发词的文本才进入任务队列。“本人触发”开关仅控制是否执行本人发出的触发词请求，不限制其他成员的补收。首次建立全部成员的消息 ID 基线，不回放启用前的旧任务。全部群关闭时不运行补收计时器、探针或历史查询。事件收件和补收共用去重，DWS/AI 回复不会因为包含触发名而再次执行。补收会增加最多一个轮询周期的等待，另需模型和工具执行时间。

## 数据与限制

群共享知识库必须是该 Agent 已绑定的完整引用。个人知识库沿用裸 ID，平台知识库使用 `p:platform/<kbId>`，两者同名时仍是不同来源；在 Agent 中明确绑定平台引用后，才能在群共享资源中选择它。每次访问均经过任务范围代理，撤权或任务关闭后旧授权失效。

上下文每群保留最近 500 条；附件正文不可读时会标记，不能视为已读内容。每群待处理触发队列最多 500 条，从首次收件起 24 小时后过期；重复事件、重启和迟到的 @ 证据不会延长这个期限。终态保留最小去重审计信息，清除原始收件中的私密正文和路由快照；草稿默认 24 小时过期。没有旧消息回放或私聊自动回复；每个数字分身选择一个 Agent。平台实际投递的群消息范围和附件内容可能不完整。

`<platformRoot>/control/twin-resource-fences.sqlite` 是独立的私有资源撤权记录，只存失效范围摘要，不存资源值。与个人 control 数据库及其私有 credential proof 密钥和凭据 generation 一致备份、恢复和保护；丢失或不一致可能使授权判断失效。此版本不自动清理旧 fence，也不通过 TTL 解锁。观察到资源变化后即使恢复原内容也需重新计划并明确确认。外部 MCP 元数据在计划、接纳、恢复/决策和发送准备时刷新，期间轮询只核对本地可见版本，不能声称即时发现远端变化。

## 验证边界

离线测试使用受控 DWS 可执行文件和执行器，验证宿主边界、参数、私有 profile、并发、进程关闭及来源形状；它们不能证明真实租户覆盖或投递。单分身本人补收和原群回复已在用户指定的真实测试群验证过；这不能证明其他租户的覆盖。多分身仍需在完成离线集成及本地升级后，由用户在指定群发送消息验收。离线测试不替代真实监听、权限和投递检查。

## 离线升级

Linux 维护仍以数据所有者的普通帐号运行，不需要 sudo。对固定 Bun 1.3.14，宿主在 SQLite 连接构造后、任何 SQL 之前，从该连接的现有 FD 取得内核写租约；不通过忽略不可读的 PAM／SSH 进程来制造空占用。主库租约维持至连接关闭，事务 journal 的自有重复 FD 保留到提交后复查。任何降级、冲突、文件身份变化或不支持租约的文件系统都会拒绝继续；已有 WAL、SHM、journal 在 SQL 前直接拒绝，不隐式恢复。服务禁用／停止、旧 worker 检查和持久占用校验仍须全部通过。这是受管 SQLite 入口与文件身份的维护边界，不承诺阻止任意同 UID 程序直接修改或替换文件。

Linux 的旧 worker 检查只在 `/proc` 的真实 NUL 分隔参数明确为 `原生可执行文件 --data-dir 绝对路径 serve/console/...`、数据根规范化且与目标根互不包含、实际可读可执行文件与本次维护进程身份不同，才能排除该进程。`VOXLOOM_PLATFORM_ROOT` 仅用于额外拒绝冲突，不能单独证明服务的数据根；没有显式根的 helper、目标部署、共用维护二进制、读取失败或归属不明仍阻止维护。不能按进程名、UID 或 PID 忽略，也不把候选维护二进制当作旧主服务身份。八项 user/system 服务检查和内核租约保持不变，该范围策略纳入迁移指纹。

内核租约可以被请求中断或在内核超时后解除，因此提交前后都重新核验；不能把提交后发现的失效称作已回滚。若永久撤权已经提交，则返回保留 receipt 的撤权后失败，保持离线，仅从撤权后备份继续恢复。

旧数据库不能由普通 Console、服务启动或 HTTP 请求自动升级。维护入口为 `voxloom --data-dir <platformRoot> personal twin-upgrade`；执行前需停止新任务接纳、等待实际任务和发送结束，并停止且禁用 Console、serve、local-executor 及旧 worker。升级持有独占维护锁，在同一写事务中重新核对操作系统和持久化占用；不能仅凭没有活跃数字分身任务判断可以升级。先按明确维护步骤处理 SQLite 日志并备份数据库和旧二进制，门禁拒绝时不得隐式恢复热日志或修改权限记录。

无 systemd 的 Linux 主机（审计过的非 systemd 证据路径）：仅当 `/run/systemd/system` 不存在，且 `systemctl` 不存在或返回文档化的 “System has not been booted with systemd” / “Failed to connect to bus” 时才被正向识别；其他无法解析的输出一律仍为 `twin_upgrade_not_quiescent`。此时门禁不接受任何调用方提供的证据或跳过开关，而要求同时满足：(a) 标准系统与用户 unit 目录（`/etc/systemd/system`、`/lib/systemd/system`、`/usr/lib/systemd/system`、`/usr/local/lib/systemd/system`、`/etc|/lib|/usr/lib/systemd/user`、`~/.config/systemd/user`、`/root/.config/systemd/user`，含 `.wants/.requires/.d` 下一层）中没有任何 `voxloom*` 文件；(b) 扫描 `/proc/*/cwd`、`/proc/*/fd`、`/proc/*/maps`，没有其他进程以数据根（`control/` 的上级目录）或其下文件作为 cwd、打开文件或内存映射，cwd/fd/maps 无法读取的进程改读全员可读的 `/proc/<pid>/status` 与 `cmdline`：二者任一也读不了则拒绝；实际或有效 uid 等于数据根属主则拒绝（`unreadable_same_uid_process`）；cmdline 含 `voxloom`、`agent-executor`、`bun`、数据根路径或本构建二进制路径则拒绝（`unreadable_voxloom_like_process`）；其余无关的外部 uid 进程（含 root）计为 `skipped_foreign` 并继续，审计行写明 “root not provable”（root 为残余风险）。同时要求数据根与 `control/` 属当前 uid 且组/其他不可写（否则 `data_root_permissions:<路径>`）。仅当前进程豁免；(c) 仍须取得原有的数据根内核租约。任一检查无法完成即以 `twin_upgrade_not_quiescent:no_systemd_unproven:<原因>` 拒绝（原因如 `unit_files_present:…`、`unit_directory_unreadable:…`、`data_root_cwd:<pid>`、`data_root_open_file:<pid>`、`data_root_mapped_file:<pid>`、`unreadable_process:<pid>:…`、`proc_unreadable`）。使用此路径时，CLI 会在输出（失败时在 stderr）打印 `AUDIT … non-systemd evidence path used …`，列出检查的 unit 目录数与扫描的进程数，并追加到 `control/twin-upgrade-evidence.log`。局限：只能看到本 PID/挂载命名空间内的进程；其他容器或命名空间中的写入者无法被证明，须由操作员另行停止。

历史 `cleanup_pending`、空进程引用、旧时间戳和任务失败状态都不是运行时已关闭的证据。无法取得原管理者的正向清理确认时，正常升级仍拒绝。精确历史请求的隔离例外必须经独立维护流程和操作员针对完整 manifest 的明确确认：只永久撤销指定请求的执行权限，保留 claim、slot、occupation 以及“物理清理未知”的事实，不释放占用、不重跑任务或补发不确定消息。

隔离准备支持明确识别的 schema26、35、36；schema26 使用固定对象、列与可执行 DDL 的投影，不把未知结构当成空数据。选择文件必须列出完整占用 cohort 的 1–500 条精确 `ticket`、`ownerNonce`、`requestId`、`userId`、`generation`，不能用帐号、时间或 phase 通配。`bound` 只在 claim、slot 和运行引用完全一致时支持，迁移仍保留原状态。先使用 `personal twin-quarantine prepare --claims-file <file> --manifest-out <file> --json` 生成只读清单；正式 apply 要求操作员确认该清单的完整 digest。准备或确认后任一关联事实改变都会拒绝，过期清单须重新准备和确认。

若隔离范围内还有历史定时投递，必须在同一 manifest 中列出完整原始行、哈希和准确来源；只有来源、所有者、Agent、目的地与所选请求完全匹配的未确认投递，才可明确标记为 `fallback:quarantine_delivery_unconfirmed` 以阻止补发。它不是送达证明，原始状态保留在审计中。明确未接纳任务的已跳过记录可以保持原样；其他未决执行或投递仍阻止维护，不能通过修改状态制造完成。

隔离撤权与模式升级是同一维护锁内的两个事务。撤权成功后，即使模式迁移失败，永久撤权仍保留；运维回滚必须使用保留该撤权和审计记录的快照。撤权前的备份仅用于取证，不得自动恢复为运行数据库，否则会恢复已经撤销的旧执行权。新模式启用后，不能再用旧二进制打开该数据库。
