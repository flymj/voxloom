# 钉钉数字分身实现进度

负责人：Sol；实施：Terra。分支：`codex/personal-dingtalk-twin`。

更新时间：2026-10-30 18:34（中国标准时间）。此页由 Sol 持续维护。

本轮可信个人模式、每群显式授权及可自定义的多个触发名已实现，生产源码冻结于`5b3cb5fb`；`kafe`只是示例。最终安装、typecheck、默认编译、compiled smoke和全功能编译均通过。完整测试snapshot存在已确认基线与旧fixture失败，结果如下如实保留，不宣称整仓全绿。配置默认关闭，未启用真实群、未发送真实钉钉消息，未推送或合并。

| 阶段 | 状态 | 已验证事实 |
|---|---|---|
| 1. 个人配置与选群 | 已通过审查 | 配置、候选、显式选群和迁移已实现；针对性测试与类型检查通过；多候选选择和版本冲突验收已复核 |
| 2. DWS 监听与群上下文 | 已通过整体审查 | 最终提交7ff96acd，无未关闭Important；含受管契约验证、搜索/监听/发送、窗口轮换与仅清理的重启恢复。扩展回归219项通过，最终负责人验证16项164断言通过；未验证真实租户 |
| 3. 个人 Agent 与共享权限 | 已通过整体审查 | 最终798fc405，无未关闭Important；通用插件/真实SkillLibrary/MCP/Bash/同群串行与恢复均已验证，冻结31项203断言与类型检查通过，负责人同组复跑通过 |
| 4. 审批与自动发送 | 已通过审查 | 最终d399b22d，无未关闭Important；冻结60项425断言与类型检查通过，负责人另跑30项143断言通过；真实executor完成并重开服务后仍可审批 |
| 5. 个人 Console 与装配 | 已通过审查 | 最终c4087e6c，无未关闭Important；49项291断言、类型检查及执行器12项通过，负责人另跑32项217断言通过；根进程、个人面板、共享授权、原群notice已接入 |
| 6. 全流程验证 | 完整snapshot及构建检查已完成 | 完整snapshot11229通过/6失败；4项已证基线，2项旧fixture已test-only修订且两个完整目标文件84通过。typecheck/compile/smoke/compile:all退出0，不宣称最终HEAD整套全绿 |
| 7. 可信个人环境授权 | 已实现，阻断审查项清零 | 5b3cb5fb修复v33恢复、原owner pin和real/effective UID共同门槛；focused28项159断言、迁移10文件170项1201断言通过；root/strict/未授权默认拒绝。逐群明确同意共享工作环境，非OS隔离模式 |
| 8. 按群别名触发 | 已完成受控全流程验证 | 普通fake DWS消息`@kafe`经Console配置、执行器到原群approval链路，持久triggerReason为text_alias；完整受控E2E15项297断言通过。长消息匹配已改单遍扫描，96KB约12ms，修复URL片段误触发。无真实钉钉调用 |

最近提交：`28109f05` 配置与存储；`8bc04774` 显式多候选选择测试；`efa2edb5` 持久化群消息接收基础；`fdce6d20` 晚到@与迁移回归修复。

受管监听基础：`49538d01`；清理审查修复：`90825b98`。

完整 DWS 接入：`12efc346`。

第二阶段审查收口：`55e2920e`、`7ff96acd`。

第三阶段：`3e729749`；审查修复：`798fc405`。

第四阶段：`d5605eff`；审查收口：`d399b22d`。

第五阶段：`a2725eed`；审查收口：`c4087e6c`。

第六阶段初版：`e7fa97fd`；首轮完整测试树：`03812d0b`；本轮验证修复：`a3476b90`（已复审通过）。

首轮完整测试精确结果：11162 pass、4 skip、5 todo、28 fail、1 error；11199项测试、725个文件、1619.44秒，退出码1。18项本次迁移/UI/重复授权问题已修复；5项对应失败及额外error在同环境基线重现；其余时序/编译用例已窄复跑并保留对照证据。新增隔离实现后仍须最终`verify`，不能把专项通过当整仓通过。

保留的严格执行边界基础提交：`42dd88d5`、`6a202351`、`0d9212f8`。该路线已停止扩建，未完成装配、未启用、没有认证生产资格；未闭环代码不能当作安全执行路径。Linux多UID、ACL/NSS/systemd正向没有在这台Mac上实测。

本轮最小交付提交：`21a7d63f`、`223d4c7b`、`5b3cb5fb`；最终test-only修订为`19a43821`。旧离线/无执行器准入测试已重构成明确拒绝或先合法接收再模拟崩溃、重连同一task的恢复测试，未跳过原覆盖。生产源码保持5b，frozen-lockfile安装退出0；全部日志保留于本工作树ignored验证目录。

最终完整snapshot结果（生产源码`5b3cb5fb`）：11229 pass、4 skip、5 todo、6 fail、无额外error；11244项测试、729个文件、1249.38秒，`verify`退出1。6项失败为4项已证基线（知识库source-pin、ZIP中文文件名、两项Runtime MCP返回形状）及2项旧fixture。后者仅改测试，两个完整文件84 pass、1358断言、92.41秒，Astra增量审查通过；不重复整套，不宣称最终HEAD整仓全绿。

最后构建检查：frozen-lockfile安装、typecheck三项、默认compile、smoke:compiled、compile:all全部退出0。首个smoke曾被未提交的本任务文档导致的dirty provenance拦住；提交文档后以干净源码重新编译，smoke通过了compiled Runtime深检、持久恢复及Console页面/API验证，forbidden/persistent descendants均为空；未绕过校验或修改无关文件。

独立复审已关闭本轮3项Important与原URL误触发项。保留1项非阻断限制：alias与后续URL挤在同一无空白片段时会保守不触发；请使用 `@kafe 看看 https://example.com`。按用户加快交付要求，此轮不再修改冻结源码。

本次复用已有个人帐号通用工具路径，继续保持群共享权限、实际发起人、确认、撤权和原群交付。owner必须明确同意在本人可访问的工作环境执行：这会共享该OS账号的文件/工作区访问，也可能触及本地工具凭据，不提供OS隔离或凭据绝对保密保证；仅适合可信部署与可信群。root通用CLI仍拒绝，未知资源不可假称已具隔离。

当前生产实现与本轮验证已完成；尚未做真实钉钉租户验收，未推送或合并主线。两远端发布须按仓库要求分别历史cherry-pick及显式refspec进行，本次未执行。

当前接入限制：监听采用有界窗口，旧窗口确认清理后开启新窗口，正常轮换不计入错误重试次数。窗口间缺少连续覆盖证明时显示 `coverage_uncertain`，不承诺无缝收齐全部消息。固定 DWS 版本和真实租户兼容性将在最终报告说明。

可信个人模式要求实际非root、现有live local executor、实时唯一enabled帐号或平台显式multi-user opt-in，以及该群owner授权。未满足时在执行前拒绝并按原群模式说明，不能静默换身份或私聊。配置仍默认关闭；本次没有实际启用真实群或发送消息。

严格OS隔离仍是未启用的可选后续路线，不作为本次可信个人模式的强制Linux/root部署门槛。普通个人/机器人路径不扩大修改。

相关文档：[设计](../specs/2026-10-30-personal-dingtalk-twin-design.md)、[实现计划](../plans/2026-10-30-personal-dingtalk-twin.md)、[当前可信个人模式增补](../specs/2026-10-30-personal-dingtalk-twin-trusted-self-use-addendum.md)、[当前交付计划](../plans/2026-10-30-personal-dingtalk-twin-trusted-self-use.md)。详细执行记录位于本工作树 `.superpowers/sdd/2026-10-30-personal-dingtalk-twin/progress.md`。
