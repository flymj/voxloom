# 渠道私有任务（钉钉 @ → 发起人 → 执行服务）— Implementation Plan

> **For agentic workers:** Fable 5.1 designs and supervises; Sonnet 5.5 implements one slice at a time. The supervisor reviews each slice before the next starts and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Design:** `docs/superpowers/specs/2026-10-06-channel-private-task-design.md`（D1–D9）。实现与设计冲突时停下报告，不自行改设计。

**Goal:** 管理员把一个钉钉安装设为任务模式后，发给 Agent 的请求成为发起人本人的私有通用任务：在执行服务里运行，用发起人自己绑定的工作账号，结果按受众策略回到对话或绑定机器人，全程有轨迹，失败如实回报，同一会话有记忆并可继续。先单人，后多人。

**Progress (2026-10-06, end of day):** C0–C12（含 C11 发布精确文本）与 Stage 2 的 M1–M5 已实现并逐片评审；单人与两人并发的端到端验收（真实执行服务子进程）通过。多人模式默认关闭，开启需要 §6A 的全部闸门；执行服务之间的 OS 级隔离与多人部署尚未在真实主机上验证。实现由 Sonnet 5.5 完成，部分切片并行（文件互不重叠）。

**Status (2026-10-06):** 用户已确认规格 §7 的七项（按默认），并要求接口为多账号保持可扩展、单账号先行。C0、C1 已实现并经监督者评审。C0 证实：Agent 绑定知识库时，执行服务内的运行在提交前抛 `Knowledge scope requires an account coordinator`，任务以 `executor_run_failed` 结束；现已不下发绑定并在轨迹记一条 warn。能力清点见 `docs/verification/2026-10-06-executor-capability-inventory.md`：文件、命令、个人工具、提问可用；联网工具对模型可见但未验证实际可用；知识库、机器人推送、群记忆不可用。

## Global Constraints

- 规格 §5 的不变量全部保持；既有计划（composition、start/confirm/resume、executor、DWS、trial）的 Global Constraints 继续有效。
- 不新建任务引擎、不新建审批路径：渠道任务就是 `personal_requests`，写确认仍只走已认证的 Console。
- 非任务模式安装的行为逐字节不变；每个改到 `dispatcher.ts` 的切片都要有“普通对话不受影响”的回归测试。
- 账本和控制库只在平台根；账号 worker 不打开它们。
- 实现者只改切片列出的文件，需要越界先报告；实现者不提交，由监督者评审后决定提交。
- 测试：先写会因行为缺失而失败的测试（不是导入错误），用真实 SQLite；切片结束跑聚焦测试 + `bun run typecheck:console` + 服务端类型检查（已知基线见下）；改了 Console 前端要 `bun run console:build`。
- 本机基线：`bun test` 全量约 10 分钟，有十余个与环境有关的既有失败（deploy-script、skill-cli、personal-isolation 等）；服务端类型检查有两条 `@aerie/agent-core` 内的既有错误。只对比，不修。

## Stage 0 — 不依赖设计决定

### C0: 执行服务能力清点，修复“配了知识库就失败”
- [x] 用真实执行服务子进程写测试（参照 `tests/personal-executor-routing.test.ts` 夹具）：Agent 定义带非空 `knowloomKbs` 时个人任务当前以失败结束。先确认它红在行为上。
- [x] 修复：经执行服务派发时不下发 `knowloomKbs`（执行服务没有知识库协调器），并在任务轨迹写一条 `warn` 步骤说明“执行服务内暂无知识库，已忽略 N 个知识库绑定”。进程内测试路径不变。
- [x] 能力清点：新增 `docs/verification/` 下的一份记录，逐项给出执行服务内运行实际可用的能力（文件读写、命令、技能、联网、知识库、提问），每项以一次探针任务的轨迹步骤为证；不可用的写明原因和所在代码。只记录事实。
- Files: `src/accounts/personal-tools/service.ts`（仅 `#runViaExecutor` 的 wire 构造与一条轨迹步骤）、`tests/personal-executor-routing.test.ts`、新增验证记录。
- Review focus: 没有改变进程内路径；没有把知识库以别的方式带进执行服务。

### C1: 钉钉发送者身份贯通（无行为变化）
- [x] `ChannelEvent` 增加可选的 `senderCorpId`、`senderSubjectKind: "staff" | "open"`；钉钉归一化填入（规则与 `adapter.ts` 绑定观察处一致：有 `senderStaffId` 为 staff，否则 open；corp 取 `senderCorpId`，空串合法）。其他渠道不填。corp 或成为 `senderId` 的那个 ID 不是合法绑定主体时，两个字段都不填（身份不可用），事件其余部分不变。
- [x] 测试：群消息与单聊的归一化结果带齐身份；缺字段、控制字符、超长按现有 `field()` 规则处理；旧的 `event_json`（没有新字段）仍能解析。
- Files: `src/domain.ts`、`src/channels/dingtalk/payload.ts`、相关测试。
- Review focus: schema 仍 strict；既有调度、绑定、记忆测试全绿；没有把身份用于任何授权（这一片只是携带）。

## Stage 1 — 单人完整可用（规格 §7 确认后）

### C2: 安装级任务模式
- [x] `installations.task_mode`（`conversation` 默认 / `private_task`），registry schema +1，迁移对旧行填默认值。`InstallationRecord`、管理服务、CLI、Console 安装编辑器可读写；只有管理员入口能改。
- [x] 测试：迁移、默认值、读写、非法值拒绝、成员侧接口无法修改。
- Review focus: 仅配置，调度器尚不读取它。

### C3: 渠道任务账本
- [x] 新模块 `src/accounts/personal-tools/channel-ledger.ts`：`control/channel-tasks.sqlite`（WAL、0600、目录 0700），表 `intake`（来源键唯一、完整钉钉身份、安装与 Agent@revision、会话类型、原文、状态 queued/admitted/rejected/pending_binding、原因码、request_id）与 `outbox`（intake、序号、种类、受众、正文、状态、尝试次数）。
- [x] 接口只有窄方法：`submitIntake`（幂等）、`claimIntake`/`settleIntake`（准入后清原文）、`enqueueDelivery`、`claimDelivery`/`settleDelivery`（投递后清正文）、只读列表。两个进程并发打开的测试（真实两个连接）。
- Review focus: 正文清除确实发生且可测；没有任何 userId 由调用方随意指定后被信任的路径（userId 只在准入后由协调器写入）。

### C4: serve 入口（根进程）
- [x] `Dispatcher.#processInbox`：安装解析与控制命令之后、对话运行之前，若 `task_mode = private_task` 且事件是人触发并满足 @ 规则：经注入的入口端口 `submitIntake`，把收件箱标记为已处理并发宿主文案“已接收”，**不启动进程内 Runtime 运行**。
- [x] 测试：任务模式安装不调用 `runtime.run`；同一消息重投只产生一条 intake；非任务模式安装路径不变；缺身份字段的消息如实拒绝。
- Files: `src/dispatch/dispatcher.ts`（一处分支 + 端口注入）、`src/app.ts`（接线）、测试。

### C5: Console 协调器与准入
- [x] 新模块 `channel-coordinator.ts`（Console 根进程）：轮询 intake → `DingTalkBindingStore.resolve` → 放行名单（平台设置 `channelTaskUsers`，默认空）→ 安装 Agent 校验（只读所有者库，版本须等于入口记录）→ `PersonalToolsService.createChannelTask`（`source.provider = "dingtalk"`，沿用来源键幂等）。
- [x] 未绑定、未放行、Agent 不可用、执行闸门关闭：各有固定原因码，写 outbox 宿主文案，intake 置 rejected；不建任务。
- [x] 观察任务状态变化，产生出站事件（此片只产生“已开始/失败/完成”的最小集合，受众固定为发起人单聊）。
- [x] 测试：真实控制库 + 假绑定库；解析不到、corp 不同、open/staff 不同都不命中；重复 intake 得到同一任务；轨迹里有入口步骤。
- Review focus: 发起人只来自绑定解析；没有 Agent 所有者或昵称回退；`createTask`（网页）行为不变。

### C6: serve 投递泵与如实失败文案
- [x] 泵读取 outbox，经现有渠道发送（单聊 `oToMessages`、群 `groupMessages`），重试有界，结果回写并记入任务轨迹。
- [x] 失败文案由 `task.finished.reason` 映射（固定解释 + 原因码 + 任务短 ID + “回‘继续’可接着做”），覆盖轨迹里已有的全部原因码；未知原因码有兜底。
- [x] 测试：发送失败重试与放弃；文案映射表逐项；群里不出现模型文本。

### C7: 在钉钉里回复、取消、继续、新会话
- [x] 同一发起人同一会话：任务在等回复时下一条消息即回答（`replyTask`）；“取消”撤销当前任务；任务进行中再来消息回“上一个任务还在进行”；“继续”与普通新消息一样在同一私有会话开新一轮；“新会话”换会话键并清 `tainted`。
- [x] 等连接账号、等写确认：发提示与 Console 入口；不在聊天里接受确认。
- [x] 测试：他人（同群另一成员）的消息不会回答或取消别人的任务。

### C8: 发起人私有的持久会话
- 进度：执行服务与链路一侧（C8a：`session.key`、稳定目录与会话域、落盘会话表、同键单运行）已完成；父进程生成并下发会话键（C8b）与 C9 的受众规则合并在下一片。
- [x] 链路 `run.dispatch` 增加由父进程生成的会话键（不透明、定长）；执行服务以它为会话域和工作目录，会话表落盘；同键同时只允许一个运行。旧父进程/旧执行服务互相兼容（缺字段即旧行为）。
- [x] 测试（真实执行服务子进程）：两轮任务后一轮看得到前一轮的上下文与文件；重启执行服务后仍可续；不同用户或不同会话键互不可见；执行服务无法自选键。
- Review focus: 键只由父进程生成并与 `(userId, Agent, 连接, 会话)` 绑定；网页任务行为不变。

### C9: 受众策略
- [x] 每个私有会话的 `tainted`：任一个人操作放行并返回即置位（父端口处，宿主事实）。投递前由宿主按规格 D7 的表决定目标；群内安全状态为固定文案。
- [x] 机器人推送按发起人原话里的意图决定（沿用机器人推送既有的意图锚点：点名机器人，或只有一个绑定机器人时的推送动词），不是安装级配置；仅未接触个人数据的结果经公告通道推送（复用 `automation/effects.ts` 的机器人目标与公开内容清洗），发送前再核对一次标记。
- [x] 测试：表中每一格；置位后同会话后续“纯通用”结果仍按私有处理；群消息里没有结果正文。

### C10: 账号 worker 持有的连接
- [x] 扩展 worker ↔ serve 根进程的 IPC：入口事实上行（根进程校验连接归属与 clientId 后写账本）、投递下行。worker 不打开账本。
- [x] 测试参照 `dingtalk-binding-channel` 的归属校验用例。

### C11: 发布精确文本
- [ ] Console 任务页：对已接触个人数据的结果，发起人查看精确文本并“发布到群/机器人”；请求带文本摘要，宿主原样发送并记轨迹。接口沿用个人任务路由的会话与 Origin 校验。

### C12: 验收与文档
- [x] 端到端测试：假钉钉适配器 + 真实执行服务子进程，单聊与群各一条完整路径（含提问回复、失败回报、继续）。
- [x] `voxloom trial check` 增加任务模式相关检查项；试用手册增加“用钉钉测试通用 Agent”一节；只读 CLI 列出 intake 与原因码。

## Stage 2 — 多人（单人验收后另行细化）

- [x] M1 未绑定发送者的待认领入口：入口记录 `pending_binding` 保留原文 15 分钟，同一精确身份绑定后由协调器继续，到期清除原文并以 `binding_expired` 拒绝。
- [x] M2 入口证据独立于模型执行：`localExecution` 设置（`disabled` 时管理员账号下拒绝写权限运行和编码任务），serve 把本进程启动时的标记盖在每条入口记录上（`ingress_isolated`，账本 schema 4）。
- [x] M3 执行服务内用户间隔离：`control/executor-pool.json` 每用户一个专属执行服务，边界报告逐项评估（`evaluatePoolIsolation`），派发按用户选链路。
- [x] M4 两人并发验收（修订稿 §7.3、§7.4）：`tests/channel-private-task-multiuser-e2e.test.ts`（两个真实专属执行服务子进程；并发启动、回答/确认/取消/发布互不串、逐项闸门失败关闭、未绑定同事认领、`allowlist` 回退）。注意：测试里各执行服务共用同一个操作系统 uid，只证明路由和逻辑隔离；执行服务之间的操作系统级隔离在此未被验证，仍需在真实主机上结合边界报告验证。
- [x] M5 放开 `channelTaskUsers` 名单限制：`channelTaskAccess=bound_users` 与纯函数 `decideChannelAdmission`（各硬条件独立原因码）、任务模式批准（`task-mode-approvals.json`，钉住 Agent 版本）、CLI（`channel-access`、`local-execution`、`task-mode`）、`doctor --deep` 拒绝、`trial check` 条目、文档 10.2；仅经测试验证，尚未在真实多用户主机上验证。

## Not in this plan

a1/acode 适配器；运行中途跨重启续跑；同一会话内问答与任务混合的入口分类；知识库、联网、技能进入执行服务（待 C0 清点结果另排）；Agent-to-Agent 的个人权限转交。
