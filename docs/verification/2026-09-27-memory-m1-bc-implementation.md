# 群记忆：M1-b / M1-c 与 M1-e 首段实施记录

权威仍为 tip 上 2.10.2 计划；不修改计划正文与排期。一人串行实施，无 commit/push。
继承 W0 基线 SHA `8a6322a`，本轮工作树 HEAD 仍为 `00daf0e`。
macOS receipt 是发布门禁 `PENDING_OWNER_BASELINE_RECEIPT`，从来不是本轮实施阻塞。

## 已完成的子项

### M1-b：自动来源精确去重

- `workspace-store.ts` 提供事务内的自动提议写入口；规范化采用 NFKC + trim。
  比较正文，标题不参与；pending/active/rejected 都阻止自动来源重复创建。
  历史正文在比较时规范化，不重写历史证据。
- `dynamic-service.ts` 区分自动与人工提议；人工“沉淀一下”仍允许再次提议相同正文。
- Dream、observer（含 fallback）、每五轮提议和两个 👍 反馈分支都接入自动写入口。
  Dispatcher 只在真的创建候选时输出提示，Dream 的计数只包含实际新增条目。
- 自动来源的同 source run 重放也返回 null，避免再次提示已存在的候选。
- `tests/memory-deduplication.test.ts`：先 2 pass / 6 fail，接入后 8 项通过。
  `tests/app-feedback.test.ts` 另覆盖 coding 结果被拒绝后，其他人点赞仍不复活。

### M1-c：持久短码

- Workspace schema v18 → v19；ALTER 添加 short_code，installation 私有数据库内唯一索引。
- 6 位随机 RFC4648 base32，最多 16 次分配尝试。事务覆盖查询、分配与插入；
  迁移为所有状态回填，失败会回滚 schema version、列和回填。
- 确认/拒绝可带短码；旧短码只选自己的 pending 条目。非法、已处理或不存在的短码
  都返回“该条目已处理或不存在”，绝不退回最新候选。
- 无短码时：一条 pending 保持旧行为，多条列出短码和标题，不变更任何条目。
  人工整理、observer 和自动附加提示都包含可直接回复的短码。
- `tests/memory-short-code.test.ts`：7 fail → 7 pass；覆盖旧提示、重启、安装间独立、
  碰撞重试上限、可恢复碰撞、历史行回填和迁移失败回滚。

## 已继续进入 M1-e，但不能标为完成

- Registry v44 已占用，本轮使用下一空闲 v45。增加 binding_epoch、bound_epoch、invalidated_at。
- `rebindInstallation` 和 `bindGroup` 的既有绑定更新路径，在同一个事务内推进代次并
  作废该 installation 的前台 scope；A→B→A 不回退代次。指令修订不推进代次。
- 迁移时按旧 session 的 created_at 与 installation.rebind 审计确定归属；不留给首次运行猜测。
- RuntimeHost 对已作废/代次不匹配的会话调用 replaceRuntimeSession；UPDATE 写新代次、
  清空 invalidated_at，保留 generation CAS。预检查不再查询旧会话的追问。
- `tests/memory-binding-epoch.test.ts`：Registry 4 fail → 4 pass；随后新增 RuntimeHost
  反例 4 pass / 1 fail → 5 pass；再补嵌入式 Runtime 后 6 pass。
- 最后一项使用当前安装的真实 agent-core（未修改）与脚本模型网关：A→B→A 三个不同
  Runtime session，模型请求不带之前会话的标记。这比 FakeRuntime scope 字符串断言更强，
  但不证明以下尚未实现的崩溃协议。

仍须顺序实现：

1. inbox_run_admissions 受理冻结、冻结身份与参数恢复，以及 lookup_submission 两条重放分支。
2. Runtime 已受理/尚未受理两个崩溃窗口跨 rebind 的故障注入，确保恰好一次提交。
3. 与冻结代次配套的旧授权隔离；当前测试没有证明 A→B→A 的旧授权不可用。
4. M1-a 的 Dream 分段账本、attempt、原子提交与重建日志。

没有 Runtime/agent-core 代码改动，不提前进入 M1R。M1 与 M1R 仍分别发布。
v19/v45 在本工作树中是**尚未完成 M1 的迁移草稿**；不应把当前部分结果单独上线。
后续补齐同一未发布迁移时，要重跑 v18/v44 的升级测试。

## M0-c 的真实契约接入

- MEM-08/M1-b 已从 TODO 转为真实通过断言：白天 rejected，夜间 Dream 相同正文不激活。
- 现有十份 JSON 不变。当前回放为 10 个基线观测 + 1 个目标契约 + 11 个未来 TODO。
- MEM-04 的会话隔离真实边界测试见 memory-binding-epoch；受理冻结尚未完成，整体 TODO 保留。
- MEM-01/M4 仍有真实失败反例；其余 lifecycle、机器人权限、遗忘与冻结注入不能以假实现代替。

## 实施裁决与自查

- 碰撞上限解释为每次分配最多调用生成器 16 次；测试同时断言调用次数与数据库不变。
- 审计时间只有毫秒精度，迁移将与 session.created_at 相同毫秒的 rebind 也视为不安全。
  代价是极少量历史会话多换一次，避免同毫秒换 Agent 的会话被沿用。
- 只匹配 `<installation>:foreground` 与 `<installation>:foreground:` 后代，避免 LIKE
  通配符和 foreground-extra 误伤其他 scope。
- RuntimeSessionRecord 的重放比较改为逐字段比较。原 sameRecord 依赖 JSON 属性插入顺序，
  新字段导致现有幂等测试暴露误报；修复后保留差异冲突测试。
- 一人自查，没有委派、没有独立审核结论。原有无关未跟踪计划保留。

## 验证

具体命令、退出码、日志摘要与哈希另存 `2026-09-27-memory-m1-evidence.json`。

| 验证 | 本轮结果 |
|---|---|
| frozen install | 通过，lockfile 未改变 |
| 最终记忆相关 6 文件 | 50 pass / 11 todo / 0 fail，242 assertions |
| 完整 verify 的测试阶段 | 2085 pass / 11 todo / 1 fail，2097 tests，179 files |
| 单独 typecheck | 通过 |
| 单独 compile | 通过 |
| 单独 smoke:compiled | `compiled provenance is dirty`，未越过门禁 |
| diff --check | 通过 |

完整测试唯一失败仍为 `tests/skill-cli.test.ts` 的 install/list/remove round-trip：
本机缺少默认 skill roots，用例预期空 missing_roots；W0 已在固定基线复现。
不是本轮记忆功能回归；也没有豁免成“全绿”。verify 因此停在测试阶段，后续编译与
类型检查是独立执行的结果。未提交约束下的 dirty provenance 同样不是通过证据。

权威计划与排期 SHA256 与 W0 一致：

- 计划：`750197a08d0b1f16c0eaeaa93b4ddb3c0b8987c6a80b2d713beea2a498a78141`
- 排期：`12e9ad6563bf86cb32470f046e84d03e92c3718e9ce83e2f934fd2c9bf22cfd1`

没有新的外部代码/依赖硬阻塞。接续位置明确为 M1-e 受理冻结与崩溃重放，不能跳到
M1R 或以已完成的会话隔离代替受理协议。后续仍单人串行，不需要等待 receipt 或再次授权。
