# 全量测试失败根因追踪

日期：2026-10-11。关联：[Zen 实施记录](2026-10-11-zen-request-profile-receipt.md)。

本记录区分可复现的因果证据、历史现场证据和未确定事项。单独重跑通过不等于已经找到根因。

## 已确认

| 失败类别 | 根因与验证 |
| --- | --- |
| VoxLoom 默认全量中的 86 个 Runtime/CLI 连锁失败 | `tests/helpers/dispatch-fixture.ts` 在模块顶层注册 `afterEach`，只属于第一次导入它的测试文件。`memory-codex-fix.test.ts` 后续使用 fixture 却未在自己的 scope 显式清理；D3 留下 `activeHost`，N3/N1 及后续启动失败。`memory-m4-snapshot + memory-codex-fix + runtime-chat-isolation` 稳定复现 21 pass / 4 fail。给 memory 文件增加显式清理后，同组三文件加 connect CLI 为 29 pass / 0 fail。实际工作区已有并行任务加入相同修复，保留并验证该改动。 |
| 越过首次 native 崩溃点后新增 32 个 Runtime 连锁失败 | `memory-m6-group-memory.test.ts` 有同样的 hook 作用域遗漏，首个用例留下 Runtime。相同 10 文件联合复现 31 pass / 32 fail；仅给 M6 注册本地 `afterEach(disposeDispatchFixtures)` 后，63 pass / 0 fail，506 assertions。32 个失败与新全量中的 activeHost 失败逐项一致；其余实际 Runtime 调用文件有自身 finally/close，未批量修改。该测试修复已应用实际仓库。 |
| Runtime 的 4 个 goal-contract golden 失败 | `general-personal-assembly.test.ts` 和 `general-personal-integration.test.ts` 各自把 `FLYCLAW_GOAL_CONTRACT_COMPLETION` 设为 `off`，teardown 没有恢复。生产代码每次读取该环境变量；后续 golden 因此缺少 goal-completion 字段。两个 offender 分别与 golden 组合均可复现；补全保存/恢复后，三文件 53 pass / 0 fail。两文件测试修复已应用实际 Runtime 仓库。 |
| Console 帐号切换用例 | 参与者 UI 已把“模型与运行”放在“创建与配置 Agent”内，测试仍点击不存在的中间“资源”按钮。单用例稳定失败；删掉两个过时导航步骤后整个文件 13 pass / 0 fail，帐号切换拒绝和旧表单不可重放断言均保留。实际工作区的并行修改已加入相同变更，保留。 |
| 7 个 fixed-launch 失败 | 首次验证临时替换了 Runtime 依赖布局，破坏固定启动器要求的包目录和叶子链接结构。恢复 Bun 正常安装布局后对应 10 个启动用例全部通过。此项为验证环境错误，不改启动器的边界检查。 |
| Runtime guardian fixture 的预算起点 | 独立无 FD 操作的最小编译程序首启 4,481ms，随后 30/29ms；原审计 fixture 在进程启动前就计算 6s 期限，冷启动消耗了操作预算。注入 6.1s bootstrap 前延迟，旧 fixture 稳定失败，按 bootstrap PID readiness 开始计时后相同延迟通过。Runtime 自身 5s startup、6s wall 不变；完整 supervision 文件独立 56 pass / 0 fail，补丁已应用实际仓库。但全量仍出现就绪前 SIGKILL，已独立复现 Endpoint Security 拒绝执行，见下文，不能把整类编译进程失败记为解决。 |
| OS 沙箱 worker 启动 | Bun stderr 精确指出 Aerie 的拼音/五笔索引导入被拒绝。原权限仅含 coding pack，不含新 IME 目录。只加 pinyin 时错误推进到 wubi；文件 literal 仍不足以满足 Bun loader 的目录读取；只放行两个字典目录后真实沙箱 worker 文件 2 pass / 0 fail。编译产物分支不增加读权限，源模式补丁已应用。 |
| Workbench 取消后关闭挂起 | 精确卡在 LLM proxy `stop()`。最小 Bun 1.3.14 转发证明直接把 fetch body 装入新 Response，客户端取消后 `pendingRequests` 仍为 1；通用流桥接后为 0，shared/private 回归从各 1s 内失败变为数毫秒通过。最终改为按需读取的公共 reader bridge，同时用于 Console proxy 和 Executor relay，取消会传给上游并释放 reader。 |
| 真实上游流错误被代理变成成功 EOF | 停止上游 HTTP server 产生真实 socket 断开：直接客户端收到 ECONNRESET，经原 proxy 或仅加 TransformStream 的 proxy 却正常 EOF。公共 reader bridge 只在读取抛错时追加固定脱敏 SSE error，正常 EOF 不变；shared/private × 三种协议六组回归原来全失败，修复后通过。Workbench 原 `controller.error()` fixture 实际产生干净 HTTP EOF，现改为真实断流，保留原失败/不提交半截答案断言。全部 11 个 Workbench 和其他代理/helper 回归合计 42 pass / 0 fail；独立审查无发现。 |
| 后段事件投影与验收两项失败 | `projectRunEnvelope` 返回共享阶段模板，`RunEventProducer` 在 1000ms 合并窗口内修改阶段的 `code`，因此一次 tool→model 合并会永久把后续 tool 投影变成 reply 阶段。无 mock 的新回归稳定失败；仅改为返回模板副本后，projection、producer、acceptance 三文件 38 pass / 0 fail，181 assertions。生产修复与回归已应用实际仓库。 |
| 后段三项个人帐号断言 | 当前实现提供 A1/DWS/GitHub 三种 provider、A1/acode 双能力与各自 runtime readiness，未配置 provider 的 revoke 仍是幂等清理；旧断言要求只有两个帐号、A1 不带 runtime、A1 revoke 不可用。各项独立稳定复现；仅更新测试契约并扩展未配置 A1/GitHub 的拒绝、幂等 revoke 与完整能力断言后，两文件 32 pass / 0 fail，185 assertions。授权、CSRF、所有者隔离断言保留，测试修改已应用实际仓库。 |
| Console Back 三项旧路由断言 | 登录时 `app.ts` 会用 `replaceState` 把参与者的 `#agents` 入口正规化为首个 Agent 的编辑路由。history 因果探针确认前一条实际为 `#agents/agent_fake_one/edit`，旧测试却要求回到 `#agents`。改为校验真实前一条历史记录，保留 Stay、焦点、草稿、父页面离开与历史顺序断言；Console 35 pass / 0 fail。实际仓库与 fixed-launch 联合为 45 pass / 0 fail，938 assertions。 |
| 固定源码 worker 静态依赖遗漏 | 真实 child stderr 为 `Cannot find module './executor/native-cli-contract.ts'`，父进程的 IO_CLOSED 只是症状。`main.ts` 新增静态导入，而固定读取清单未包含该文件。只将此文件的 realpath 加入原 code inventory，继续保留逐文件身份/哈希校验；原 10 个 launcher 边界测试通过。完整 source worker 随后仍被 SDK 初始化阻塞，见下文；未宣称完整启动已修复。最终全量 PID 34338 的原始 observation 也明确记录 exit 78 与 xcode-select 配置读取被拒绝。 |
| 最终全量两个后段帐号 fixture | `personal-console-root` 仍期待旧两 provider DTO；`personal-service` 用不存在的 session 验证不支持操作，但当前先做所有者绑定查询，正确返回 NOT_FOUND。独立两文件原样为 6 pass / 2 fail；补齐完整 A1/GitHub DTO、使用真实的本人 session，保留全部八个 UNAVAILABLE/缓存不变断言并新增九个未知/跨用户 session 拒绝断言后为 8 pass / 0 fail，65 assertions。测试修复已应用实际仓库并再次通过同样验证。 |
| 配置导航切换后键盘焦点丢失 | 原焦点 helper 只跟踪 `workspaceNavigation`，而新参与者配置导航不在该变量内；成功切换后焦点仍指向被移除的旧按钮。四个原用例联合为 2 pass / 2 fail；只跟踪 feature 的候选又遗漏 Agent editor，新增真实 Agent↔resources 边界确认同一问题。最终两个 helper 共用原恢复流程、补充查找当前“创建与配置”导航，覆盖 feature/editor/list，不改渲染；原草稿、CAS、一次写入、Back/Forward 与不抢焦点门禁保留，仅把一处初始 history 从旧硬编码迁为真实登录后的栈。实际仓库八用例为 8 pass / 0 fail，131 assertions。生产修复和边界回归已应用。 |
| 原生 CLI 沙箱测试 5s timeout | 原样单用例复现；失败 fixture 的同一 C 二进制，按原 sandbox profile/env/cwd 重放，10.986s 后 SIGKILL；完全移除 Runtime 和 sandbox 直接运行仍在 11.017s 被杀。两个退出原因均为 namespace 27 / code 1、Endpoint Security 拒绝执行，诊断 harness 未超时。正常启动对照在 473ms 内通过原两个不可读断言。无需修改产品、放宽测试期限或目录权限。 |
| VoxLoom 全量 native exit 137 | 四轮分别关闭受保护 fd 476、491、489、492，均为 `EXC_GUARD / GUARD_TYPE_FD`，同 Bun UUID 和 native offsets。官方 profile 二进制 UUID 与安装版本、报告完全一致，profile 与安装版本完整代码段 SHA 也相同；精确符号化为 `bundler.ParseTask.runFromThreadPool +1868`，对应 `ParseTask.runWithSourceCode` 的 `CacheEntry.closeFD` 分支；调用方为线程池入口。不是已有证据支持的 OOM，也不同于 Endpoint Security 拒绝启动。具体描述符所有权及失效起因仍未证实。 |
| isolate 复核中的 15 个权限失败 | 验证 wrapper 为保护日志设置 `umask 077`，错误地让测试子进程继承，755/644 的 fixture 因而变成 700/600。同样六文件、相同源码与环境 pins，仅改 child umask：077 为 160 pass / 15 fail，022 为 175 pass / 0 fail。wrapper 改用 `os.open(..., 0600)` 保护日志，不改变测试 umask；不修改产品安全守卫。 |

## 仍在验证

- Runtime 编译进程：修正预算起点后的全量运行中，atomic audit 在写入第一条 JS 就绪标记前收到 SIGKILL（11.49s），另一 compiled fixture 就绪等待超过 10s；因此预算起点并非完整根因。三个独立、无 FFI/guardian 的最小 Bun 编译程序首启均在约 11.5s 被杀且未进入 JS；用 `waitid(WNOWAIT)` 保留退出状态后，`proc_pidinfo` 给出 namespace 27 / code 1 / flags 1，原因明确为 “An Endpoint Security product on the system denied the process from executing.” 自有 35s timeout 未触发。此证据直接确认最小复现的 kill 来源；历史 full audit 子进程已被回收，无法补读其 exit reason，但现场时序一致。未改安全策略，也未放宽 Runtime 预算。
- 固定 personal source worker：补齐静态依赖后，默认 Bun FFI C 编译仍访问 SDK 选择配置，被原沙箱拒绝，出现 xcode-select `/var/select/developer_dir` deny / `tcc: library 'c' not found`。同一最小 C 程序沙箱外通过，沙箱内默认失败；禁用默认库/头文件的最小 return42 对照能通过，但真实 Runtime C 随后缺少 29 个 libc/Mach 外部符号，不能采用该方案。未改 Runtime 生产代码、fork/exec 许可或 SDK 目录权限，完整 worker 保持未 qualified。
- Runtime 对没有结束标记的干净 EOF 仍会调用 `ProviderEventNormalizer.finish()`，产生默认 `model.stop`。这是与已确认传输错误传播相独立的现有兼容行为；本次不通过放宽 Workbench 的失败断言掩盖它。代理能观察到的真实读错误必须保留。
- Bun 原生 FD 崩溃：四种 build/SQLite/import 最小控制各 250 轮均未复现，尚不能认定具体失效起因。把 `personal-entry` 四份构建放到独立 Bun 子进程后，原 10 个运行断言在全量中通过；但该轮继续至 `personal-runtime-worker-entry` 的另一处同进程 `Bun.build` 时，仍发生相同 closeFD 崩溃。因此只隔离第一处构建没有消除故障。现在四处直接测试构建均已隔离，原构建配置、插件和 229 个运行断言的等价性已核对；最终默认全量完整结束，没有 native exit 137。单轮完成支持该隔离措施，不证明 Bun 具体失效起因或根本修复。
- 补充 FFI 控制：真实 Runtime native loader 单次/重复关闭、普通文件 cc、header-free pipe cc、无 cc 对照五种情况，各做 20 次真实入口构建与 live WAL SQLite 查询，共 100 次全部正常退出。pipe 控制中原 FD4 关闭后被 SQLite 复用 20/20 次，仍未触发崩溃；不支持“cc 关闭原 pipe 必然导致失效”的猜测，也不能据此排除更复杂的交互。
- Skill catalog 的原 4 个失败：独立 100 轮为 3,800 pass / 0 fail，新默认与 isolate 全量中的 38 个用例也全部通过。isolate 的五条 `STAT_MISMATCH` 均对应刻意替换目录的正常拒绝用例。历史失败触发条件仍未知，不归类为“负载问题”。
- 原默认全量的 skill CLI、团队 coordinator、settings 失败：固定源码快照组合复核为 63 pass / 0 fail。原运行 00:16:29–00:25:01 与 00:18:26–00:19:40 的另一任务连续提交重叠，存在模块缓存旧源码而后续读取新测试文件的条件；其中旧版本 settings 确实没有新测试要求的 `agentCallLimits`。历史日志没有记录每个模块的源码 hash，不能只凭重跑通过确定全部原因。
- 原 9 文件联合验证中的私有模型失败：保留诊断后的同 9 文件、同正常依赖布局重跑为 205 pass / 0 fail（1,826 assertions）。未再次触发失败诊断；历史单次失败原因仍未知。
- 最终全量的 Console 主文件：原样单独运行精确复现同一组 42 失败（36 pass / 42 fail），无需跨文件污染或新 builder 触发。首个失败面分为 14 个正规化路由/历史、13 个旧 existing-editor 入口、6 个旧列表/详情/过滤、4 个旧 list→editor 历史设置、3 个被 compact 隐藏的分类 tab、2 个已删除的“资源”中间导航。当前源码明确自动打开参与者首个 Agent 编辑页，使用 compact editor 与 switcher；operator 也不复用原参与者列表。其余 40 个 Console 后段失败已逐条核对：37 个旧 UI/路由/布局/库存契约、2 个上述真实焦点回归、1 个 compiled 执行超时。没有批量迁移 79 个过时 UI 断言；在旧入口提前失败的用例，后续 CAS/草稿/守卫行为仍未验证，不能宣称产品全通过。
- 最终 compiled initial-entry：原 PID 34713 的样本只有 `_dyld_start`、112KB footprint，尚无第一条 parent fact，随后测试按原期限主动终止。对同一 SHA 二进制、同参数/env/cwd 直接重放，PID 93143 在 11.124s 后被系统 SIGKILL，回收前精确读到 Endpoint Security namespace 27 / code 1 / flags 1 拒绝执行，自有 35s 诊断上限未触发。原测试 PID 的逐进程退出原因未保存，不能把重放原因当作原 PID 的直接证据。

## 本轮验证

| 检查 | 结果 |
| --- | --- |
| Runtime 完整顺序测试 | **8,479 pass / 2 fail**，90,718 assertions，474 文件，874.71s，exit 1。原四个 goal golden 全部通过。剩余为 compiled atomic pre-readiness SIGKILL、compiled parent readiness 10s timeout。19 个变更 TS 文件与实际仓库逐字一致。 |
| 两仓类型检查 | Runtime `agent-core`、VoxLoom 当前实际工作区均通过。 |
| 较早版本编译与 compiled smoke | 新建干净临时验证 commit，编译 exit 0；原样 smoke 第二轮 exit 0，包含 provenance、重启恢复、Console、skills、repository bindings；57 次深度检查进程采样没有禁止或常驻后代。当时 11 个任务生产源与实际仓库哈希一致，尚不包含后来两项生产修复。首轮 smoke 的 init 空 stderr 非零退出仍未归因，不将重跑成功当作根因证据，也不将该结果算作最终产物验证。 |
| 焦点修复前 13 项生产源编译与 compiled smoke | 干净临时验证 commit `2b6e393`，13/13 任务生产源与实际仓库检查前后哈希一致；512 个 Runtime 非测试源零差异。编译 exit 0，签名验证通过。smoke 在第一次 init 约 11.47s 后 exit 1，空 stderr，未进入 doctor/provenance/restart/Console 阶段。对同一 SHA 的未修改二进制直接 init，PID 8558 在 11.148s 后 SIGKILL；回收前系统退出原因明确为 namespace 27 / code 1 / flags 1、Endpoint Security 拒绝执行，自有 35s timeout 未触发。smoke 自身 child 已被回收，其逐 PID 原因无法补取；直接重放证据独立保留。 |
| 当前 HEAD 加最终 14 项生产源编译与 compiled smoke | 基于当前 `4ee780e` / 0.1.4，新建干净临时验证 commit `fd54749`；原 13 项加 `app.ts` 焦点修复，14/14 源码在检查前后与实际仓库哈希一致，Runtime 512 个生产源零差异。初次编译被 HEAD 的过期 IME 生成资源门禁拒绝；仅在验证副本按原源码重建资源后编译 exit 0，签名验证通过。单次 smoke 在 init 11.670s 后 exit 1；同一 SHA 未修改二进制的单次直接 probe，PID 76261 在 11.262s 后 SIGKILL，系统明确返回 Endpoint Security namespace 27 / code 1 / flags 1 拒绝执行，自有 35s 诊断上限未触发。最终 compiled smoke 未通过，后续阶段没有到达；未改变安全策略、移动二进制或反复重试。其它并行未提交 teams/styles/generated 改动不在该 scoped 编译验证范围内，实际生成文件未被本次验证覆盖。焦点补丁独立复审无发现。 |
| 新快照部署 fixture | 原 fixture 假设 ignored `.qoder` 已存在，四个用例 ENOENT；加上自建父目录后，16 pass / 0 fail。只修测试，无部署动作。 |
| 离线知识库 fixture 环境预检 | 临时副本没有相邻 KnowLoom 源码；Bun 默认选中的 Homebrew Python 缺少依赖。明确 pin 本地 KnowLoom `126dc5553bc85da107815ab66c75b39769994217` 和已有 `/Users/flymj/py312/bin/python3` 后，2 pass / 0 fail，547 assertions。只启动隔离外部测试 fixture，VoxLoom 不启动生产 KnowLoom。 |
| VoxLoom 完整顺序测试 | **3,328 pass / 2 fail 后 native exit 137**，435.399s，非 runner timeout。两项失败分别为临时副本未 pin KnowLoom、上述 native CLI 被 Endpoint Security 拦截。新 macOS report 精确对应 PID 16237，`EXC_GUARD / CLOSE fd 491 / 0x08fd4dbfade2dead`，Bun Pool 8 的 native close 调用点与历史崩溃一致。最后进入 personal-entry/build，但尚不能把最后文件认定为根因；全量未完成，不记为通过。 |
| VoxLoom isolate 全量复核 | **3,314 pass / 16 fail 后 native exit 137**，457.15s，非 runner timeout。15 项为上述 wrapper umask 错误，已因果对照排除；另一项为 native CLI 5s timeout。PID 56625 的 report 为 `EXC_GUARD / CLOSE fd 489 / Bun Pool 11`，与前两轮同 native 调用点。catalog 38 pass / 0 fail；进程崩溃使全量仍未完成。 |
| 仅隔离 personal-entry 构建后的默认全量 | **5,459 pass / 39 fail 后 native exit 137**，586.944s，PID 44766，非 runner timeout。入口 10 项全部通过；后续同进程 compiled build 仍触发 `EXC_GUARD / CLOSE fd 492 / Bun Pool 8`，offsets 与前三轮一致。39 项已逐项分类：32 项 M6 Runtime 泄漏、2 项共享投影模板污染、3 项旧帐号契约、1 项源码 worker 依赖缺失后 SDK 受限、1 项 native CLI timeout；前两组均有联合红绿因果证据。本轮明确 pin KnowLoom/Python，没有修改 umask。全量未完成。 |
| 四处直接构建全部隔离后的默认全量 | **8,193 pass / 88 fail / 1 error**，3 skip，5 todo，78,499 assertions，497 文件，692.254s，PID 87220，正常 exit 1、非 timeout，未发生 native exit 137。M6 连锁失败、投影回归、已迁移帐号测试与 contextual-shell 35 项均通过。88 项分布：81 个 Console UI 用例、2 个后段帐号 fixture、5 个 worker/native/compiled 命令门禁。两个帐号 fixture 已在全量之后精确修复并独立验证，未将此前 88 fail 结果重写为修复后全量结果。 |

全部四处直接测试构建已移入独立 builder，保留构建参数、插件及真实运行门禁；产品 Console 的虚拟源码 bundler 仍在原处，未声称 suite 中没有任何 Bun.build。最终默认全量的 Runtime 源码依赖冻结到逐字核对的临时副本，正常包目录/叶子链接结构复核 10 pass；明确 pin KnowLoom/Python、日志 mode 0600、不修改 umask。独立代码审查无发现。

额外的 `1 error` 来自 `personal-native-cli.test.ts:241`：5s 用例已超时，晚到的异步 continuation 仍断言空 stdout 包含 `PROBE=denied`，被 Bun 记为测试间未处理错误。它属于同一 native CLI 启动超时链，不是第 89 个不同根因。`command.test.ts` 的 compiled string 用例另有 10s `spawnSync ETIMEDOUT`，原进程 PID/系统退出原因未保存，仍按未确认的 compiled 启动失败保留，不能仅凭相近时序认定 Endpoint Security。

全量结束后两个帐号 fixture 与两个真实焦点失败已精确修复；实际仓库对应 8 + 8 用例通过，焦点修改后 contextual-shell 35 项、三阶段 typecheck 也再次通过。没有再跑一轮完整全量，因此不得从 88 中直接减去修复数后声称新的全量结果。其余 Console 过时用例仍需按当前产品交互迁移，再执行原行为断言。

## 证据

证据目录：`/private/tmp/voxloom-zen-profile.DZNMcf/root-causes/`。

- `singleton-real-pair-red.log`、`singleton-green.log`
- `console-red.log`、`console-green.log`
- `exit137-evidence.json`
- `cancel-alone-baseline.log`、`chat-sandbox-baseline.log`
- `remaining-controls.log`、`voxloom-product-fixes-focused.log`
- `reader-bridge-all-focused-green.log`、`proxy-stream-error-red.log`、`relay-stream-error-red.log`、`cancel-worker-findings.txt`
- `runtime-full-after-fixes.log`、`runtime-full-after-fixes.summary.json`、`runtime-tested-source-comparison.json`
- `voxloom-final-build-results.json`、`voxloom-final-compile.log`、`voxloom-final-smoke.log`、`voxloom-final-smoke-rerun.log`、`voxloom-final-source-equivalence.json`
- `deploy-fixture-parent-green.log`、`managed-knowledge-explicit-python-preflight.log`
- `native-cli-root-cause-receipt.json`、`native-cli-exit-probes.jsonl`、`native-cli-exit-probe.py`
- `endpoint-exec-denial/receipt.json`、`voxloom-full-after-fixes.log`、`voxloom-full-after-fixes.summary.json`、`exit137-default-after-fixes-evidence.json`
- `private-nine-faithful-diagnostic.log`、`catalog-exit-private-findings.json`
- `voxloom-isolate-after-fixes.log`、`voxloom-isolate-after-fixes.crash-evidence.json`、`voxloom-isolate-after-fixes.reproduction-summary.json`
- `voxloom-isolate-guards-umask-causal-summary.json`、`personal-entry-build-child-results.json`、`personal-entry-build-child-focused.log`
- `native-guard-symbolization-receipt.json`、`native-guard-close-disassembly.txt`、`bun-profile-static`、`bun-profile.linker-map`、`guard-minimal/runs.jsonl`
- `voxloom-final-full.log`、`voxloom-final-full.summary.json`、`direct-runtime-host-teardown-audit.json`
- `dispatch-cleanup-causal-summary.json`、`dispatch-cleanup-cascade-red.log`、`dispatch-cleanup-cascade-green.log`、`dispatch-cleanup-consumer-audit.json`、`dispatch-cleanup-full-failure-audit.json`
- `final-projection-template-red.log`、`final-projection-template-green.log`、`run-event-projection-owned-template.patch`
- `final-account-contract-green.log`、`personal-account-current-contract-tests.patch`、`guard-cc-sqlite-build/receipt.json`
- `final-nonactive-failure-classification-results.json`、`final-source-worker-red.log`、`final-source-worker-green.log`、`final-source-contract-fixed-launch-green.log`、`native-cc-policy-probe/results.json`、`native-cc-policy-probe/real-native-flags-direct.log`
- `builder-isolation-final-receipt.json`、`builder-isolation-equivalence.json`、`contextual-shell-history-causal.log`、`contextual-shell-previous-entry-green.log`
- `complete-boundaries-source-preflight.json`、`voxloom-complete-boundaries-full.log`
- `voxloom-complete-boundaries-full.summary.json`、`voxloom-complete-boundaries-failure-index.json`、`complete-boundaries-task5-source-entry-observation.json`、`complete-boundaries-task5-compiled-initial-gate.json`、`complete-boundaries-task5-direct-exit-probe.json`、`probe-complete-boundaries-task5-exit.py`
- `personal-tail-owned-session-fixtures.patch`、`personal-tail-owned-session-results.json`、`boundary-tail-unmodified-red.log`、`boundary-tail-fixture-green.log`、`boundary-tail-service-operation-observations.json`
- `console-app-drift-receipt.json`、`console-app-drift-baseline.log`、`console-app-drift-classification.json`、`console-app-login-normalization-tests.patch`
- `console-later-classification-receipt.json`、`console-later-failure-evidence.json`、`console-native-cli-late-error.log`、`console-config-focus.patch`、`console-config-focus-red.log`、`console-config-focus-eight-final.log`
- `voxloom-complete-boundaries-build-results.json`、`voxloom-complete-boundaries-compile.log`、`voxloom-complete-boundaries-smoke.log`、`voxloom-complete-boundaries-source-equivalence.json`、`voxloom-complete-boundaries-runtime-source-equivalence.json`、`voxloom-complete-boundaries-init-probe.json`、`probe-complete-boundaries-init.py`
- `voxloom-current-head-focus-build-results.json`、`voxloom-current-head-focus-verification-receipt.md`、`voxloom-current-head-focus-source-equivalence.json`、`voxloom-current-head-focus-runtime-source-equivalence.json`、`voxloom-current-head-focus-compile.log`、`voxloom-current-head-focus-compile-after-ime.log`、`voxloom-current-head-focus-ime-build.log`、`voxloom-current-head-focus-smoke.log`、`voxloom-current-head-focus-init-probe.json`

原生崩溃报告：`/Users/flymj/Library/Logs/DiagnosticReports/bun-2026-10-11-003433.ips`。

截至上述验证完成，尚未在实际仓库提交、推送或部署；临时验证 commit 仅用于产物 provenance 检查，不用于发布。后续用户授权的提交与发布以 Git 记录为准。
