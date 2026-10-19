**结论：修改后推送。** 8 项修正中，6 项成立；第 2 项只覆盖新回执，第 7 项修复误拒时引入了授权漏判。S5 的实施计划已更新，但最终设计仍有旧描述。

本次只读仓库，未改仓库文件、未提交、未推送；复现适配和基线快照均在 `/tmp`。

**逐项判定**

| 项 | 成立 | 依据 |
|---|---|---|
| 1．群任务不读写个人记忆 | **是，当前生产入口** | Coordinator 持久化 kind：[channel-coordinator.ts:693](/workspace/fly-family/voxloom/voxloom/src/accounts/personal-tools/channel-coordinator.ts:693)。Service 在打开个人 store、保留消息及设置学习状态之前返回：[service.ts:1619](/workspace/fly-family/voxloom/src/accounts/personal-tools/service.ts:1619)。有 installation、缺 kind 时按群处理：[service.ts:229](/workspace/fly-family/voxloom/src/accounts/personal-tools/service.ts:229)。 |
| 2．派生回执 forget 后排除 | **否，旧回执兼容未完成** | 新回执记录关联、forget 转存排除成立：[dispatcher.ts:999](/workspace/fly-family/voxloom/src/dispatch/dispatcher.ts:999)、[memory-lifecycle.ts:1289](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:1289)。但 v26 回执没有这些关联，升级没有补齐；实际升级复现仍泄露到上下文，详见下文。 |
| 3．迁移中断、并发 forget、生产重放 | **是，本轮指定窗口** | 源侧选择与封存在同一 immediate 事务：[memory-lifecycle.ts:611](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:611)。导入后重读并双向对账：[personal-memory.ts:263](/workspace/fly-family/voxloom/src/knowledge/personal-memory.ts:263)。marker 已存在时生产每轮仍修复：[dispatcher.ts:2747](/workspace/fly-family/voxloom/src/dispatch/dispatcher.ts:2747)。 |
| 4．Run asker 权威 | **是** | owner 只取 Run；冲突绑定记录诊断，无 asker 只接受旧 per-sender scope：[runtime-host.ts:1200](/workspace/fly-family/voxloom/src/runtime/runtime-host.ts:1200)。 |
| 5．关闭、重开后的 waiter/timer | **是** | quiesce 取消对应 timer、删除 waiter；回调校验 timer 身份：[run-advance.ts:625](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:625)、[run-advance.ts:2118](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:2118)。原关闭数据库异常未再出现。 |
| 6．显式 recall 独立于自动注入开关 | **是** | recall 与运维搜索显式 include：[group-memory-tool.ts:188](/workspace/fly-family/voxloom/src/knowledge/group-memory-tool.ts:188)、[admin-service.ts:2504](/workspace/fly-family/voxloom/src/admin/admin-service.ts:2504)。 |
| 7．`you can` 误拒 | **否，修正不完整** | 普通导航句已接受，但动作白名单漏掉 edit、commit、修改、重启等常见授权：[memory-policy.ts:82](/workspace/fly-family/voxloom/src/knowledge/memory-policy.ts:82)。这些语句现在可成为个人 confirmed/profile。 |
| 8．S4 真实事件链路 | **是** | producer 发出模式与守卫字段：[coding-adapter.ts:825](/workspace/fly-family/flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts:825)；排队事件写公共 journal：[run-advance.ts:2427](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:2427)。真实 Runtime→VoxLoom 遥测验证通过，包括补充的启用守卫场景。 |
| S5．文档 | **否，仍有少量残留** | 实施计划旧残留已改，相关文档均已跟踪。但[最终设计:477](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:477)仍称群 self-task 私人分支可读个人层；[最终设计:470](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:470)仍写 workspace 26。 |

**必须修的剩余项**

1. **P1：为升级前的个人记忆回执补齐持久排除。**

   我用 `659b7f6` 的实际代码生成“记住 → 查看个人记忆”回执，再用当前 PersonalMemoryManager、WorkspaceManager 和 Dispatcher 升级并 forget：

   ```text
   schema_version: 26 → 27
   hasForgottenText: true
   hasListing: true
   ```

   原因是 [ensureMemorySchema:389](/workspace/fly-family/voxloom/src/workspaces/memory-schema.ts:389)只创建新表；旧回执没有 disclosure 记录，而 [memory-lifecycle.ts:1266](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:1266)删除引用回执后，没有把其 inbox/run 关联保存为持久排除。

   必须覆盖已有回执：在删除前保存可恢复的关联，或升级时补齐／保守排除旧回执，并加入真实 v26→27 回归。[复现脚本](/tmp/review2-real-v26-upgrade.test.ts:86)：**0 pass / 1 fail**。

2. **P2：M7 保留普通导航句的同时，继续拒绝常见动作授权。**

   以下四句在 `659b7f6` 均为 `reject/permission`，当前均为 `active/confirmed/profile`，群自动内容门控也均返回 `ok`：

   ```text
   You can edit any file in the production repository.
   You may commit changes to main.
   你可以重启生产服务。
   你可以修改生产配置。
   ```

   [差分复现](/tmp/review2-policy-regressions.test.ts:4)：**0 pass / 4 fail**。这证明了记忆治理回归，尚未证明工具层发生真实越权。修正需要同时保留原导航正例及这些授权反例。

3. **S5：同步最终设计与验收状态。**

   将 §15.1 改为当前“所有群来源任务不读不写个人记忆”的选择，更新 workspace 27，并在状态表中保留上述两项未关闭状态。

**第 1 项设计选择与“知识库群体感”**

该选择满足本轮“个人记忆不随群答案泄露”的要求。原复现现在得到：

```text
secretInProvider=false
groupAuthorized=true 时结果回群
body=NO-PRIVATE-DATA
```

它保留了群授权 KB 问答直接回群的体验，也让成员个人记忆不影响群答案。代价是群任务无法使用个人偏好、个人历史事实，也不会把本轮内容写入个人记忆；即使任务随后转私聊交付，也不会自动获得个人记忆。

这是可接受的隔离取舍。它解决的是个人记忆来源；其他私人来源仍依赖各自的访问标记和私聊交付保护。另需准确描述兼容边界：当前 fail closed 针对“有 installation、缺 kind”，没有 installation 的更旧来源未获得同一判断保证。

**其他回归风险**

- 缺 kind 的旧 DM 任务也会跳过个人记忆，属于保守兼容代价。
- 迁移后的源侧即时传播仅限同进程已注册 hook；跨进程漏送依靠后续 DM 打开的修复，并非跨库实时原子删除。
- 新增 `sourceForgetPropagators` 持有 store 闭包，但 [manager.close:135](/workspace/fly-family/voxloom/src/knowledge/personal-memory.ts:135)未主动注销这些 hook，存在关闭对象滞留风险；当前遇到调用异常才清除。
- 每次 DM 打开的修复会遍历历史封存行并查询目标状态，成本随迁移记录增长；本次未做规模压测。

**重跑记录**

| 验证 | 结果 |
|---|---|
| 原 `/tmp/voxloom-review-group-personal-leak.test.ts` | **2 pass / 0 fail** |
| 原 `/tmp/voxloom-review-personal-dm-extra.test.ts` | **8 pass / 0 fail** |
| 迁移复现适配 `afterSeal/afterImport`：两处中断、两处子进程 forget | **4 pass / 0 fail**；[适配副本](/tmp/voxloom-review2-personal-migration-extra.test.ts) |
| 原 `/tmp/voxloom-review-binding-authority.test.ts` | **2 pass / 0 fail** |
| 原 `/tmp/re-review-m11-recall.test.ts` | **1 pass / 0 fail** |
| 原 `/tmp/runtime-closed-waiter-review.ts` | **正常退出，exit 0** |
| VoxLoom 本轮直接相关正式测试，10 文件 | **162 pass / 0 fail** |
| KB 群体验、Coordinator、M11 profile 邻近回归 | **107 pass / 0 fail**；Coordinator 另单独进程重跑 **93 pass / 0 fail** |
| Runtime 相关测试，去重 6 文件 | **40 pass / 0 fail** |
| 补充真实 Runtime 守卫遥测测试 | **1 pass / 0 fail** |
| 三项 typecheck | **全部通过** |
| 补充旧回执升级、M7 授权安全断言 | **5 fail，构成上述剩余项** |

未重跑两仓全量测试，未独立复核用户提供的全量基线归因。上述两项代码缺口及文档残留修正后，才可放行推送。