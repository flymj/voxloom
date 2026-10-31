# 本人 @kafe 消息补收设计（方案B已批准）

2026-10-31；用户已明确批准方案B继续实施，仅希望收本人消息的群启用；尚未提交。目标：本人在已授权群发送 `@kafe` 后稳定触发，共享身份执行、结果回原群，一条指令只执行一次。

## 已知事实与选择

13:58:58、14:41:11两条测试在原群历史中存在，但生产及无过滤诊断 consumer 均 received=0，bus 无原始事件，未进入 VoxLoom。两条都在稳定监听窗口内，不能归因于 echo 过滤或窗口轮换。DWS 的 connected 是 inferred，不能证明云端投递；本机 dingtalk-event 契约明确本人消息会被 self-loop 过滤。此前偶尔送达不构成可靠保证，逐条过滤原因仍不可见。

| 方案 | 能解决什么 | 限制 |
|---|---|---|
| A：仅修 DWS、依赖上游 | 改真实连接状态、心跳、订阅解析及清理回执 | 无法自行改变服务端 self-loop 契约；仍不能保证本人 @kafe，需其他人/机器人触发或等待上游支持 |
| **B：保留 stream + 每30秒本人消息补收（推荐）** | 对已经授权启用 self-trigger 的群读取有界新历史，把遗漏的本人指令送入现有链路 | 新增有限群历史读取和约30秒延迟；不是宣称实时流已修好。限流/积压时可能更慢 |

**原12:24监听退出的准确底层原因仍未知**，与本人消息投递问题单独跟踪；pre-ready 无可靠订阅回执时仍保持 fail closed。

## B 的边界与实现契约

**授权：**仅用户启用、DWS同owner/组织/subject/generation、twin enabled、已选择的exact group且enabled+selfTriggerEnabled+hostExecutionAuthorized时运行。查询前、运行中、入库前重验身份和配置revision；撤权或换身份后的结果不入队。仅接纳`senderId===verifiedSelf`，不用显示名判断。非本人历史不存context、不交模型。执行仍经过现有共享fingerprint、admission与host gate，不启用全局MULTI_USER。

**CLI：**新增host-private `twin_history` claim/purpose/intent，参照`claimTwinSearch`与`PluginCommandHost`的固定argv、captured dependency、ongoing authority及进程清理；不能借普通health或Bash绕过。固定同profile调用只读`chat +chat-messages --group <exact-ID> --start <RFC3339> --end <RFC3339> --order asc --page-all --page-limit 3 --max-items 300 --format json`；新增精确schema probe。禁止任意URL/profile/group、资源下载和递归thread读取。建议单帐号单飞、30秒deadline、1MiB输出上限；claim忙则延后，不抢占任务。

**持久水位：**新增表（预计schema35），按identity+group记录activation epoch、enabledAt、through和revision。首次启用/迁移现有群先显示准备中：只读查询当前秒已有本人message IDs（无正文持久化），完整返回并原子提交baseline才生效；整秒边界读取刚结束的一秒。随后从该秒floor补收，baseline旧ID在stream和history两路均排除，同秒后到新ID可接纳。初始化失败不生效、不推进；普通revision不重建baseline。停用后再启用、身份generation变化均重设now。普通重启保留水位。每轮冻结`[max(enabledAt,through−2分钟),end)`，只在完整校验并完成幂等ingest后，在同一SQLite事务内CAS推进through到end。入队或提交中崩溃可安全重读。重叠处理有限迟到，不保证无限迟到。

**分页：**每窗（包括overlap）最多5分钟、3页/300条；校验`im.message-list.v1`、完整分页、无partial/failures/截断、固定queryRange以及所有message ID/会话/发送者。必须完整读取同秒消息，不能拿最后一条display时间推进游标。达到上限则缩小时间窗；缩窗保留完整2分钟overlap，最小进展为1秒；overlap本身过密或最小窗仍溢出时不推进水位并暂停为catchup_gap。积压超过30分钟显示`catchup_gap`并暂停历史回放，用户关闭后重新开启selfTrigger开关后建立新epoch，不能静默跳过或无界扫描。

**统一去重与echo：**保持原messageId，通过现有`TwinStore.ingest`、alias matcher和consumer，不能伪造platform mention；stream/补收同时发现只执行一次。只处理顶层本人文本，不把quoted/forwarded内容当新指令。固定DWS历史契约提供`quotedMessage.messageId/conversationId`，明确同群才映射replyTo；上线前必须用真实自动回复样本验证投影。真实样本确认messageAiSendFlag=DWS及同群quotedMessage；DWS标记的自动回复始终不触发。引用身份缺失且无法可靠排除自动回复时，引用类消息不触发，不猜关系。沿用已部署echo匹配：verified self+同identity/group+原引用目标+已尝试发送draft+定向正文匹配；仅原始换行可消失，行内空白不可删除，手动不同内容回复仍可触发。

**交付与状态：**补收不重放outbox，不重发unknown结果，不把相似历史当成功回执；任务仍回原群。调度与现有1秒任务tick解耦，单飞，失败后等待下个30秒周期；关闭/撤权取消child。Console区分本地订阅就绪、最近真实事件、补收水位/积压，不把inferred ready称作云端健康。保留现有15分钟进程上限和cleanup fences。

## 验证与确认

测试覆盖：首启不回放、重启水位、停用重启/换身份、查询期间撤权；partial/限流/同秒多页/迟到/崩溃不错误推进；stream与补收并发只执行一次；sending/unknown回执前后与重启后的echo；不同人/群/引用/手动新内容不误吞，`rm /tmp/a b`不能匹配`rm /tmp/ab`；真实本人新消息和回复含`@kafe`各只触发一次，并跨一次正常窗口轮换。运行必要typecheck、测试及binary verify，未解决全库失败单列。

**已确认：采用B，严格绑定selfTriggerEnabled；默认关闭，关闭即停止。不改变共享身份或原群交付规则。**

实现验收：2026-10-31本地部署完成，原群15:10:21的测试仅生成1task，15:11:27准确回帖“@kafe 补收验证成功”；连续多轮补收及15:20:54正常stream轮换后无自回复回环，补收水位继续推进。默认关闭/显式逐群启用边界保留。全库verify已执行但未全绿（9个补收前也出现的失败，见实施计划/本地报告）；原12:24精确退出原因仍未知。用户新增单卡进度/streaming诉求仅核实DWS能力，不在本次实现内。
