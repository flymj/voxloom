# Installation Experience：W0 实施记录

本记录独立于权威计划和排期，二者不作修改。

- 路径：一人串行；本轮 W0 → M0-c，后续 M1-d。
- 产品基线固定为 `8a6322a`。开始实施时主线为
  `00daf0e`（群记忆计划 2.10.2）。
- `git diff 8a6322a HEAD` 不仅包含文档，还包含自动化功能的产品改动。
  评测的 B0 不得用当前 tip 冒充。
- 当前 Registry schema 已为 v44（自动化占用），Workspace schema 为 v18。
  M1 的 Registry 迁移需在实施时使用下一空闲版本，不能修改已经发布的 v44；
  此处登记冲突，不改计划、不提前进行迁移。
- 保留两份原有未跟踪文件：robot notify plan、group-memory-1 plan。
- 用户要求主线实施、不 commit/push，因此原地工作，不创建实施分支、不委派。
- 测试、实施、自查使用同一实施者。本文不代替独立发布审阅。

## 外部门禁

所有者 macOS 的 `8a6322a` 基线 receipt 尚未提供；模板见
[memory-baseline-receipt.template.md](memory-baseline-receipt.template.md)。
本机 Linux 结果仅为补充证据。允许实施与测试继续，所有发布门禁保持
`PENDING_OWNER_BASELINE_RECEIPT`；无任何隐含豁免。

## 预检查

- Bun 1.4.2，Linux。
- `bun install --frozen-lockfile`：成功。
- `bun test tests/dream-service.test.ts tests/dynamic-knowledge.test.ts tests/dispatcher-conversation-context.test.ts`：22 pass，0 fail，124 assertions。

后续执行结果在本记录追加；不勾改权威计划。

## 已落地的阶段结果

### M0-c 首版

- `tests/memory-eval/harness.ts`：fixture 校验、生产调度/知识/Dream/反馈入口、可控时间、
  SQLite 内容快照、指令分段、渠道输出、存储重开和 rebind。
- `tests/memory-eval/fixtures/01.json` 到 `10.json`：对应计划十个场景的基线输入。
- `tests/memory-eval.test.ts`：10 个真实基线观测测试，12 个未来验收 TODO。
  其中祈使句 MEMORY_PROFILE 和 rejected 内容 Dream 复活已有可执行反例；在
  `8a6322a` 上用 `--todo` 执行，分别观察到 profile 为空、active 数量为 1。
- 独立 `8a6322a` archive 叠加新测试后：10 pass、12 todo、0 fail，44 assertions。
  fixture 与最终主线测试使用同一份内容。保留相邻 family 路径与当前 node_modules；
  Runtime 为 `c2c3a6bc2c8e0cedc72adc55e8f8f7f6e4f483b7`、agent-core 0.1.7。
- 明确未完成：TODO 里的真实 lifecycle 操作、分段提交故障注入、RuntimeHost 受理与
  模型网关、robot broker 确认决策，需要随各切片接入；不能把 10 个基线观测测试称为
  10 项目标功能已通过。`restart` 只是持久存储重开，不是 OS 崩溃测试。
- 复现说明及逐项限制：`tests/memory-eval/README.md`。

### M1-d 实施与红绿证据

按排期串行接续最小 M1 修复（M1 本身不依赖 M0 的外部发布证据）：

- Dispatcher 的动态控制指令与非 @ observer 入口都使用既有 `humanTriggeredEvent`。
- 新增 `tests/memory-control-authority.test.ts`：PZone bot/unknown 的确认、拒绝、显式
  沉淀无副作用且不回复；强信号/周期观察与 fallback 不触发；人类对照继续生效。
- 修改产品代码前：4 pass、10 fail；10 个失败分别复现不该发生的状态变更、回复或
  observer 调用。修改后这 14 项全部通过。
- 完整套件发现 `tests/account-data-isolation.test.ts` 的 Workbench 观察者夹具使用了
  `user:account`，不符合现有 `isWorkbenchOperator` 身份契约。仅观察者用例改用
  `WORKBENCH_SENDER_ID`；保留其他 account-prefixed 路由测试的原发送者。
- 修正后的相关三文件验证：30 pass、12 todo、0 fail、206 assertions。
- 之前较广定向回归（dispatcher/pzone/dream/dynamic/feedback/observer 等 8 文件）：
  172 pass、12 todo、0 fail。最终完整测试结果见下方。

## 自查与边界

本轮按所有者“一人实施”要求做作者自查，没有委派 reviewer。自查中将跨群 fixture
改为同一 Agent 定义绑定两群，避免不同 Agent 偶然隔离造成假阳性；新增未脚本化 Dream
调用的显式失败，避免生产 Dream 的 catch 隐藏夹具错误。

未修改计划、排期、Runtime、schema、版本号和 lockfile，没有 commit/push。
Registry v44 的占用已登记，M1-e 尚未开始。M1 不能因 M1-d 通过就整体标为完成或发布。

## 最终验证（Linux 补充证据）

| 项目 | 结果 |
|---|---|
| frozen install | 退出 0，lockfile 无变更 |
| 最终相关三文件测试 | 30 pass / 12 todo / 0 fail |
| 最终完整 `bun test`（经授权在沙箱外运行） | 2063 pass / 12 todo / 1 fail；2076 tests，176 files |
| `bun run typecheck` | 退出 0 |
| `bun run compile` | 退出 0，生成 dist/voxloom |
| `bun run smoke:compiled` | 退出 1：`compiled provenance is dirty`，在 provenance 检查停止 |
| `git diff --check` | 通过 |

最终完整测试唯一失败 ID：

`tests/skill-cli.test.ts :: skill CLI > install, list and remove round-trip a skill through a registered root`

原因：`missing_roots` 返回 `/home/box/.aerie/skills`、
`/home/box/.config/opencode/skills`、`/home/box/.qoder/skills`，用例预期空数组。
在独立 `8a6322a` 快照上单独运行同一用例，得到同样的失败；未创建这些目录来掩盖问题，
未授予豁免。

首轮沙箱完整测试的 213 个失败（含端口 `EPERM`）、首轮沙箱外 2 个失败以及最后 1 个
失败的用例 ID、日志路径和 SHA-256 记录在
[2026-09-27-memory-w0-evidence.json](2026-09-27-memory-w0-evidence.json)。
原始日志在本机 `/tmp/voxloom-memory-*.log`，应在清理临时目录前由所有者归档。

**结论：阶段改动可审阅，但发布门禁未通过。** 等待所有者 macOS 基线 receipt、
适当的失败处理/签认，以及所有者提交后的干净产物 verify。未伪造 verify 通过。
下一项串行工作为补齐 M0-c 的后续真实契约接入，并继续 M1-b；M1-e 的 schema 分配须
使用空闲版本。M1 与 M1R 仍分开发版，M2 的开工门禁和遗忘后只前进的规则不变。

## 后续实施记录

本文件前文是 W0 当时的快照，不代表当前状态。M1-b/M1-c 已实施，并继续进入 M1-e；
Workspace/Registry 迁移草稿已分别推进到 v19/v45。最新红绿证据、剩余工作和门禁见
[后续实施记录](2026-09-27-memory-m1-bc-implementation.md) 与
[验证证据](2026-09-27-memory-m1-evidence.json)。
