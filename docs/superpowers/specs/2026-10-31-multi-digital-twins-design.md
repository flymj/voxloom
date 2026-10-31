# 多数字分身设计

状态：用户已批准实施；同群可绑定多个分身，按不同触发名分流。不提交或推送。

## 目标与选择

“数字分身”成为与“绑定会话”同级的一级栏目。列表展示名称、默认 Agent、绑定会话数、启用及运行状态；进入实例后使用现有横向工作台，每个实例独立配置 Agent、会话、触发规则、共享权限、执行和回复策略、任务及日志。允许多个实例复用同一个 Agent 定义；实例会话上下文、任务与绑定授权独立，但 Agent 配置和工作目录沿现有 Agent 规则，不能承诺文件系统天然隔离。编辑器明确提示“编辑此 Agent 会影响所有引用它的分身”，不额外引入 sandbox。

用户选择同群多个分身，而非一群只能绑定一个。实现建议采用**共享帐号收件层 + 显式实例路由**：每个 owner/已授权身份只建立一组 stream，原始消息只入库一次；然后建立每实例独立触发记录。复制现有整个单例宿主虽改动表面较少，却会重复订阅、补收、取消共享资源和错误去重，不采用。仅加前端列表无法解决单例数据库与权限绑定，不采用。

本次不引入多个钉钉帐号、不改变已有个人/原群交付边界，不实现分身互相对话或新增模型/遥测服务。新实例默认关闭、无绑定、无共享授权；现有帐号身份仍由服务器的 DWS pin 确定。

## 触发和同群语义

- 分身显示名称和触发名是两个独立字段：显示名称允许中文；每实例必须有默认触发名（沿现 alias 规则，1–32 位 ASCII 字母/数字/下划线/连字符，复用既有大小写及去重规范）。每个群绑定允许可选 override；`null` 表示继承实例默认，显式数组表示本群替换默认，可为空。**这是最小兼容实现选择**：迁移旧群时显式保存原 alias 数组，不改已有触发行为；新绑定默认继承实例默认 alias 集合（显示名称可中文，不用作 alias）。
- 同 owner/identity/conversation 下，所有有效启用的实例绑定的有效 alias 必须归一化唯一。创建、启用、修改默认名、修改 override 全部在事务内校验；冲突指出所属实例，不静默抢占。禁用绑定可保存冲突草稿，但重新启用必须通过校验。一次实例默认名修改若任一继承绑定冲突，整次修改失败。
- 消息中命中多个实例的 alias，允许分别执行并在原群各回复一次；同实例命中多个 alias 只产生一个任务。使用原有边界感知匹配，引用、转发等不可信正文继续遵守现有过滤规则，不做简单子串匹配。
- alias 优先于平台真实 `@本人`：只要匹配任何本会话已配置 alias（包括当前禁用的绑定），不再走真实 @ 的兜底；只将其中可运行的实例列为接收者。这避免 `@已停用分身` 意外交给另一个 Agent。
- 无 alias 且确实平台 `mentioned=true` 时，仅交给该身份/会话的一个显式“默认 @ 接收分身”。旧群沿用原默认实例。新增绑定不自动接管；无默认或默认禁用时不自动改派。默认接收关系可显式切换，事务 CAS 保证最多一个。普通无 alias、无真实 @ 消息不创建任务。
- 本人消息仍要求**该实例绑定**明确开启“处理本人消息”且完成 baseline；关闭即不处理。多人消息不受此选项误伤。
- 首次观察原始消息时持久化路由配置快照（当时绑定集合、alias/default 接收者、启用及本人处理资格、版本）；group raw 与 at-me 事件可任意顺序到达，正文与 mentioned 证据单调合并，不能把缺失证据当否定并永久冻结空集。正文完整后命中 alias 则接收者集合确定；无 alias 的 group 事件先处于待 mention 状态，迟到真实 mention 只能按首次冻结的默认接收者补全一次。先到 mention 缺正文时等待正文以执行 alias 优先，不提前兜底。每次补全与 per-instance trigger 原子提交并去重；等待记录遵循现有留存/超时，不完整时不执行并记录覆盖缺口。迟到 stream、补收、重启重读均不使用新 alias/新实例重新路由旧消息；执行时仍重验当前权限与原版本，已撤销/已变化目标不转交其他实例。

### 收件合并状态机

`pending_body`（首次事件缺正文）→正文完整后 `routed_alias`，或 `pending_mention`（无 alias、尚无肯定 mention）；肯定 mention+完整正文→`routed_default`；无目标、权限不再符合→`suppressed`；超期→`expired`。同 messageId 的多路事件合并事实，不能在 raw 去重后直接丢掉 at-me。已 routed 不再次分配；pending 只使用首次配置快照，配置变化只能阻止旧目标，不能添加新目标。

pending 的固定截止时间为首次 intake+24小时，沿现 `expirePending` 的86,400,000ms期限，由已有至多60秒 retention sweep处理，重复事件不延长，补齐后创建的trigger也沿该原截止时间而非重开24小时。expired保留最小消息键/去重终态并清理正文与路由私有数据；超过TTL的mention不会复活。owner停用/身份撤销也要清扫，不新增无限pending或每条消息timer。迁移中有可信 intake 时间的旧记录沿原 created_at/终态，不用升级时间延长。旧未触发 raw 表实际没有 created_at，不能从显示时间猜 intake：无可信时间的未终结 raw 标记 legacy_time_unknown，保留最小键并报告覆盖缺口，安全地不复活；已排队/active/outbox的真实时间和状态不受影响。此为现有数据缺失造成的一次性迁移限制，不承诺所有旧未触发 raw 都能补齐。

## 数据与迁移

当前证据：`digital-twin/store.ts` 的 `twin_configs(owner PRIMARY KEY)` 只容一个 Agent；`twin_groups` 唯一约束是 owner+身份+会话；`twin_events/context/triggers` 按 identity+conversation+message 去重；`composition.ts` 的 owners/held/ownerJobs 只按 owner；`TwinDeliveryAuthority` 无实例标识。

建议升级 schema35 后的新版本（实施时按实际最新版本确定），同一事务完成：

| 存储 | 新归属/约束 |
| --- | --- |
| 实例配置 | `twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases,archived_at)`；持久 owner→legacy_default_id 映射 |
| 群绑定 | 保留旧 `twin_groups.id`，增加 `twin_id`、override 语义；唯一改为实例+身份+会话；新增身份+会话聚合 channel 键 |
| 路由约束 | active alias 占位唯一 `(owner,identity,conversation,normalized_alias)`；会话默认 @ 接收者唯一，绑定身份和实例 |
| 原始收件 | 继续身份+会话+message 去重；增加路由 receipt/version 与冻结接收者集合，原始收件与执行触发分离 |
| 触发/上下文/active | trigger 唯一 `(twin_id,identity,conversation,message)`；上下文和 active 锁至少实例+会话隔离；task 捕获稳定实例归属 |
| outbox/notice/任务结果 | 增加稳定实例归属；任务ID、正文、digest、idempotencyKey、receipt 和发送状态不变；notice 去重纳入实例 |
| 本人补收 | 原 groupId 的 baseline epoch/through/baselineIDs 保留；每绑定维持独立启用边界，物理会话读取共享 |

迁移实例的默认触发名取现有首个规范化 alias；无 alias 时使用确定的 `twin-<id前8位>`，由于旧绑定全部显式 override，此默认不会改变旧群行为；自动建议值仍必须经过相同冲突事务，短UUID不被视为绝无碰撞。

每个已有 owner config 迁到一个稳定默认实例，原 Agent、enabled、config revision、group IDs、group revision、scope、aliases 不变。迁移不重新 baseline，不清队列，不重新触发旧 events，不重新发送 accepted/unknown。不能把全部旧 events 一律视为已处理：按 triggered、mentioned、message_json、trigger/history/active 等持久证据区分已终结、已入队和待正文/mention。已终结保持终态，已入队保持原默认实例；只有能证明可信原 intake 时间且未过期的旧 pending 才允许用持久 legacy-default 配置快照补齐一次，绝不 fanout 新实例。无时间证据的旧未触发 raw 按前述 legacy_time_unknown 终态保守处理；不会以升级时间重置TTL。

已有 queue/active/draft/notice/task 在事务内回填到该默认实例。**不要重写既有 authority JSON、摘要、签名或任务输入**。用持久兼容归属/侧表关联旧 authority 到旧默认实例，不能根据以后变动的群归属猜测。新 authority 显式携带 twinId，旧 authority 仅凭迁移标识解析且保留原 revision/Agent/scope 校验。旧任务的 capture 继续驱动原任务结果，不能拿当前实例默认 Agent 重新解释。 兼容不仅是 JSON 字节不改：现有 `snapshotHash(config/group)` 的输入形状也必须保持。按 authority 版本选择明确的 legacy config/group canonical projection，排除新增 twinId/override 等字段，并保持旧缺省值、字段排序与序列化契约；或持久保留原物化快照用于旧验证。旧 projection 仍读取相关当前权限字段及原 revision，真实撤权必须失效，不能为保持 hash 而永久信任旧权限快照。新 authority 使用新版本投影，禁止无版本地对新对象整体 hash 后校验旧 capture。

实例上下文不因共享物理群自动共享授权：原始已合法接收的数据只作为 transport 数据。每实例只读该绑定已启用边界内、符合自身接收策略的上下文；新实例不回放旧实例上下文。对上下文、retention、触发超时和单群并发锁统一增加实例范围。

## 运行、权限和成本

- owner/identity transport 协调器拥有 stream/probe/remote-subscription 与清理闸门；汇总各实例启用会话。某实例关闭只撤销其任务/接收，不取消其他实例共享订阅。最后一个订阅需求消失才关闭相应 transport。cleanup_pending/terminal hold 不被新实例绕过。
- 每实例拥有 consumer、任务归属、delivery/审批、资源状态、配置 CAS。权限 authority 必须包含 owner+twinId+groupId+identity generation+config/group/Agent revision+scope；后续发工具、发回复均重验。帐号撤权、身份换代 fanout 停全部实例，单实例改 Agent/关开仅作用本实例。
- 群搜索 candidate、share-plan token、catalog 选择确认绑定 owner+twinId+身份+版本，不能跨实例复用。帐号共享工具能力保持通用工具授权，不增加静态动作清单，也不自动继承兄弟实例权限。
- 本人补收沿现30秒帐号级单飞/轮转，无启用本人消息绑定即无补收定时任务、probe、claim、history进程。相同物理会话每轮只读一次可共享的有界时间段，结果按绑定自己的 epoch/watermark/baseline 和实例权限分发；相同数据不为每实例重复读。不同落后水位合并为共同最早的有界窗口并公平推进，完整性/分页失败不得跨越未读取数据；最小窗溢出继续明确暂停，不能悄悄丢数据。
- 新绑定初始化先 baseline 后 active；共享读取不允许兄弟实例已有 active 水位让新绑定跳过 baseline。查询期间撤权/配置换代令该绑定结果失效；兄弟绑定不被永久阻塞，但不承诺它能强行复用每一次已失权的在途读取。
- 现有history claim只绑定单group/epoch/cursor，必须新增受管 batch read scope，绑定 owner+identity+物理会话+固定range+成员授权快照；不放宽为任意历史读取。ongoing authority验证仍有合法成员覆盖请求range；若该range失去最后合法授权则abort并确认cleanup，未完成数据不提交，兄弟下一轮按自身range重新组batch。完成结果按每成员仍合法的时间交集和原epoch/cursor/revision CAS提交，through只推进连续已完整覆盖范围，不能退回领先成员水位、不能让落后成员跳过空洞、不能将共同to无条件写给所有成员。首次baseline成员同样单独提交自己的边界。
- AI 自回复过滤必须在实例分发前、跨**该身份所有实例**运行：可信 DWS AI 标记继续拒绝，已发送/sending outbox 的 replyTo+安全全文匹配/已知messageId全局排除。unknown receipt 不重发；无 messageId 的已发送正文仍按现有持久 ledger 去重，不允许A回复含B alias触发B。未经发送的pending/人工不同内容不能被吞。
- 每实例日志区只列该实例任务/回复/资源问题；共享 transport 状态明确注明帐号级，不伪装为每实例独立收到的云端事件。帐号 owner 仍可从全局任务页查看自己的全部任务，不能查看他人。

## 页面、API与兼容

- 一级 `#digital-twins` 列表；`#digital-twins/<uuid>` 详情复用横向工作台。当前已部署旧 `#personal/digital-twin` 必须映射持久默认实例详情；`#digital-twin` 如保留只能是额外兼容别名；如果默认实例归档，显示其状态/回列表，不随机跳第一个实例。
- 新 `/api/auth/v1/personal-digital-twins` GET/POST；`/:twinId` 的 config/groups/search/catalog/share-plan/share-confirm/status/drafts/decision 等全部 server-side owner 校验。创建/归档和默认@接收者写操作有 CAS；旧单例 API 明确代理legacy_default_id，保留返回形状，不任意选择实例。
- participant 管理自己的实例；operator 不因角色获得他人实例/任务数据。原任务 `#tasks/<uuid>/telemetry` 及 owner trace 权限保持不变。
- 列表新增/重命名/归档，详情顶部显示实例身份与 Agent；绑定群支持继承/覆盖触发名和“无关键词 @ 默认接收者”。切实例的 scope/AbortSignal/dirty guard 与 Agent/DWS editor 生命周期一起校验，迟到响应不得覆盖另一个实例。
- 创建仅配置记录，不默认启用；启用时校验Agent、身份、alias冲突和已确认授权。归档停新接收并走现有 drain/revoke 流程，不删除未结清、unknown、待审批、审计记录。群绑定不跨实例直接改归属；需要新建新绑定+明确撤销旧绑定，旧任务/outbox仍归旧实例。

## 升级、回滚与验证

默认采取静默窗口升级：先 fence 新 admission，等待现有实际运行任务与在途 send 安全结束，再停收件、正常清理已持有 transport，SQLite online backup+旧binary成对备份，事务迁移必须可重入。不强制取消正在执行任务，不凭数据库 active 行被保留就宣称运行可跨版本续接。孤儿 active 先 reconcile，不重跑可能有副作用的任务；若需要 live 迁移 active runtime，须另行验证旧 run/result/worker 重连协议后才能启用。队列/outbox/authority 仍按上述规则完整保留，unknown 不重发。升级收件间隙继续明确 coverage uncertain，不承诺他人 stream 零漏，也不扩大仅本人消息的历史补收授权。新schema不允许旧binary直接打开。回滚只允许恢复匹配快照且先核对升级后是否已对外发送；不能恢复旧outbox导致对已发消息重发。已产生新任务/发送时，优先前向修复；需要回滚则先停止写入并显式处理快照后记录，不能自动覆盖。

最低验收：

1. schema35真实库迁移/崩溃回滚：所有旧IDs/revisions/epochs/queue/active/authority/digest/outbox/unknown保持；直接比较真实迁移前后 legacy configHash/groupHash，确认原 in-flight task/draft 在未撤权时仍 current、撤权后失效；重复raw不产生新实例触发；有可信时间的旧group→迁移→mention及反顺序只补原默认一次，无时间证据的旧raw不复活并显示覆盖缺口。
2. 同群A/B alias唯一事务、默认名继承冲突、禁用再启用冲突；单别名只A，多别名各一次，同实例多别名一次，真实@无alias仅默认、alias优先不双触发；group→mention、mention→group、重复、配置变化、TTL临界及迟到mention只用首次冻结配置；停用别名不误交默认。
3. owner越权、跨实例group/candidate/share-token/decision、旧revision、撤权中history结果、迟到UI响应全部拒绝；帐号撤权全停、A关闭不影响B。
4. 收件一次/触发分别去重，stream/history/重启重复不fanout新实例；A、B并发任务/上下文/授权/取消/结果隔离；任意AI回帖含另一alias不循环。
5. 同群多实例history只一次共享读取、不同epoch独立baseline/watermark、领先水位不回退/落后水位不跳洞、分页不完整不推进、最后range授权撤销abort/cleanup后兄弟以自身range重组恢复；全关零定时/probe/history。
6. 实例化任务 trace 可读，旧任务35步可读；真实旧 `#personal/digital-twin` 书签/账号入口及单例API固定default、列表/详情所有真实配置与审批保持；本地构建、完整verify及真实原群按受控消息验收。

用户已批准此设计，实施按对应计划进行。
