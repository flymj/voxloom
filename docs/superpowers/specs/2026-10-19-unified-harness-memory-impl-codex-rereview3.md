**结论：修改后推送。** P1 与 S5 的指定修正成立；M7 原四个反例已修复，但中文导航例外仍会漏判动作授权，尚未完全 fail-closed。

本次仅评审 `5df7c22..2218ec2`；未改仓库、未提交、未推送，补充复现文件均在 `/tmp`。

| 项目 | 判定 | 依据 |
|---|---|---|
| P1：升级前回执 | **成立** | [memory-lifecycle.ts:1264](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:1264) 在删除关联回执之前持久保存 inbox/run 排除，覆盖 memory ref、`prompt:` 及旧文本匹配路径；[memory-lifecycle.ts:426](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:426) 随后读取持久排除。真实 v26→27 复现通过，`hasForgottenText=false`、`hasListing=false`。 |
| close 注销 hook | **成立** | [personal-memory.ts:139](/workspace/fly-family/voxloom/src/knowledge/personal-memory.ts:139) 在关闭 store 前注销；[personal-memory.ts:303](/workspace/fly-family/voxloom/src/knowledge/personal-memory.ts:303) 删除目标 hook 并清理空映射。正式测试通过。 |
| P2：M7 fail-closed | **部分成立，仍须修正** | [memory-policy.ts:86](/workspace/fly-family/voxloom/src/knowledge/memory-policy.ts:86) 的中文 `在.{0,12}?` 可以吞掉动作及句界，详见下文。原四个授权反例已全部拒绝，导航正例通过。 |
| S5：文档同步 | **指定同步成立** | [设计:470](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:470) 已更新版本及先封存迁移；[设计:477](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:477) 已明确群来源任务不读写个人记忆；[计划:101](/workspace/fly-family/voxloom/docs/superpowers/plans/2026-10-18-unified-harness-memory-implementation.md:101) 已补记处理。 |

**必须修项：P2 中文导航例外仍放行动作授权。**

以下两句在 HEAD 均得到个人 `active/confirmed/profile`，群自动沉淀也均为 `eligible=true / ok`：

```text
你可以在生产环境重启服务后查看日志。
你可以在主干修改文件。查看结果用网页。
```

原因是白名单只要求后续 12 字内出现“查看”等词，没有限制其前面只能是位置描述。第二句甚至跨句匹配。[补充复现](/tmp/review3-policy-boundaries.test.ts:5) 得到 **22 pass / 4 fail**，四个失败分别覆盖两句的个人激活与群自动沉淀。

必须收紧该例外：不能让后面的导航动词豁免前面的动作授权；无法确定为导航时按授权处理，并保留现有导航正例。修正完成前，计划中“M7 已处理”的状态也应保留待关闭。

**回归风险判断：**上述漏判在 `5df7c22` 同样存在，属于本次修复未闭合；当前证据证明的是记忆治理漏判，尚未证明工具层真实越权。本轮检查未发现新增 P1。白名单另有保守误拒代价，例如超过 12 字的位置描述会被拒绝。

本次验证：

- 指定的两个原复现：**5 pass / 0 fail**。
- DM、M7、personal store/wiring 四个正式测试文件：**127 pass / 0 fail**。
- 补充白名单边界测试：**22 pass / 4 fail**。
- 三项 typecheck：**全部通过**。
- 未重跑全量测试，未独立复核所述 21 个失败的基线归因；本次阻断依据是上述独立复现的 P2。