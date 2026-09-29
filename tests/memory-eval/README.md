# 确定性群记忆回放（M0-c）

```bash
bun test tests/memory-eval.test.ts
bun test tests/memory-control-authority.test.ts
# 列出尚未接入切片的 TODO（M1-e/M2/M5）：
bun test tests/memory-eval.test.ts --todo
# M1-b 与 M1-e 的真实生产边界（后者含嵌入式 Runtime）：
bun test tests/memory-deduplication.test.ts tests/memory-binding-epoch.test.ts
```

十个 JSON fixture 对应计划 M0-c 十个场景。当前提供基线观测测试，以及已兑现的目标契约
MEM-08/M1-b、MEM-06/M3、MEM-07/M3、MEM-01/M4、MEM-04/M4；其余 TODO 列出后续要接入的
生产边界，不用 fake lifecycle 伪造成功。

MEM-04 的会话隔离现在另有 `memory-binding-epoch.test.ts` 使用真实 RuntimeHost、
Registry 和嵌入式 Runtime（仅替换模型网关）验证 A→B→A 的新会话及模型请求隔离。
受理冻结/崩溃重放、旧授权隔离仍未完成，因此 MEM-04/M1-e 整体 TODO 保留。

## 真实边界

- 使用 `makeDispatchFixture`，生产 Dispatcher、DynamicKnowledgeService、DreamService、
  feedback acceptance、Registry 和 WorkspaceStore。只替换模型和外部渠道。
- 日历时间来自 fixture，消息有 actor_kind；含控制指令、反馈、重开持久存储、
  A→B→A rebind、同发送者复用与另一发送者新 scope。
- 模型输出由 fixture 指定。不是通过“模型返回了预定答案”证明 Agent 学会了；断言的是
  **宿主实际组装的输入、真实 SQLite 行和真实调用到渠道端口的输出**。
- `sections` 分别保留 profile、生产知识上下文、recent 以及其他指令。允许原话留在
  recent 不等于记忆仍然有效。未来 G1/G3 测试必须分别检查，不扫描整个 prompt 作结论。
- SQLite 快照读实际 dynamic/dream/knowledge/memory/member 表，含正文和词项。
  新的副本表应补入快照及对应 G3 断言；原始消息单列，不混称“已遗忘”。
- `restart` 关闭并重开 WorkspaceStore，重开 Registry 句柄并新建 dispatcher/runtime fake。
  这验证持久数据重开，**不是进程 kill 或真实 Runtime 崩溃恢复测试**。
- `announcement` 从已成功投递后的持久消息投影开始；不模拟 webhook 成功，也不证明
  真实 robot broker 的确认决策。MEM-07 的当前检查仅证明宿主请求锚点未被记忆改写。
- `prompts` 统计已发送纯文本及最终流式回答中的确认提示，`outbound`/`streams` 保存内容。
  200 条压力场景不自行设定 M0-d 的打扰阈值。

## 基线复现与后续接入

从 `git archive 8a6322a` 导出独立目录，叠加本目录和 `tests/memory-eval.test.ts`，
保持 family 中 `aerie`、`flyclaw-runtime` 相邻布局，并安装/连接明确记录的依赖。
本轮 Linux 快照复用了当前安装的 agent-core 0.1.7，只是宿主确定性回放补充证据；
不能称为所有者 macOS receipt，也不是冻结了模型、Runtime 与采样配置的 M0-d 基线。

后续切片应把自己的 TODO 替换为真实操作与断言，而非删除 TODO 或让它空通过：

- M1-a/e：真实 RuntimeHost 会话受理、分段提交点和故障注入；
- M2：supersede/retire/forget、成员设置、G1/G2/G3、记录模型网关及来源代次；
- M3（已接入）：MEM-06 的发送事件来源校验、MEM-07 的确认人权限和 robot broker 意图锚点已是必须通过的断言，
  fixture 里的 `pending` 说明保持不变（它描述的是 `8a6322a` 基线）。M3 给 05、06、08 的 Dream 输出加了
  宿主句柄 `source_handles`，06 另加两条只引用发送事件的条目；时间线和消息未变，哈希见 M0-d 协议附录 A；
- M4（已接入）：MEM-01 的跨天跨成员群档案、MEM-04 的注入不出 installation 已是必须通过的断言；01 的种子加了 `use: profile`，哈希见 M0-d 协议附录 A。harness 现在按宿主实际提交的指令分段（记忆段在提交时由冻结清单渲染），`MEMORY_RETRIEVAL` 计入检索段；
- M5（已接入）：MEM-09/M5 按 `memoryPrompts` 三种模式各回放一次 200 条消息，断言 immediate 只提示 1 次（重复问答去重为同一条目）、
  digest 与 off 为 0，且三种模式生成的待确认条目数相同；`replay(scenario, { memoryPrompts })` 在绑定时设置模式，fixture 未变。
  打扰次数的上限仍待 M0-d 冻结：协议里「设上限」填入数字前，MEM-09 的 M5 TODO 保留，上限断言跳过（`test.if`）。

fixture 内容变更后必须重跑基线，不能把不同 fixture 的观测值混成改进证据。

## 当前测试与固定基线

当前测试已启用 MEM-08/M1-b 的目标断言，直接叠加到 `8a6322a` 会按预期失败。
复现历史“10 pass / 12 todo”的观测时，应将这个目标断言单独视作预期失败；
不要把历史的 TODO 数量当成当前测试结果。JSON fixture 在这一轮没有改变。
