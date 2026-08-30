# Agent 主动广播设计

## 目标

让操作者从 VoxLoom CLI 或 Web Console 选择一个 Agent，向该 Agent 当前绑定的一个或多个活跃单聊/群聊主动发布消息。Agent 根据操作者的发布意图生成一份可编辑草稿；只有操作者明确确认后才产生外部发送效果。

## 用户流程

1. 选择 Agent。
2. 从该 Agent 的活跃会话实例中多选目标；默认不选择任何目标。
3. 输入发布意图，例如版本号、主要变化、更新方式和希望采用的语气。
4. Agent 在不读取任何会话私有历史、也不读取代码仓库的隔离草稿会话中生成一份 Markdown 草稿。
5. 操作者预览并可编辑正文，明确确认后进入后台投递。
6. 每个目标独立显示等待、投递中、已送达、待重试或投递失败状态，并保留平台消息回执。

## 安全边界

- 创建草稿不产生外部效果；确认是独立的写操作和权限门。
- 只允许选择同一 Agent 当前活跃且启用的 installation；草稿创建时冻结 Agent 修订和目标集合。
- 默认不全选，不提供隐式“发送到所有群”。CLI 必须显式传入目标并使用确认参数。
- 草稿生成不读取任一目标的会话历史，避免多群之间的信息串漏。
- 确认和发送都不继承 Coding Task 的仓库、shell、提交、部署或其他权限。
- 错误、回执和 API 输出不得包含凭据、绝对路径或内部 Runtime 工具信息。

## 架构

### 事件与投影

Registry 新增不可变 `agent_announcement_events` 作为事实源。事件至少覆盖：草稿创建、正文编辑、确认、目标领取、目标重试、目标送达、主 Agent 记忆留存和目标永久失败。`agent_announcements` 与 `agent_announcement_delivery_schedule` 是可由事件完整重建的读模型/调度投影。

每个命令携带稳定的 command id；重复提交同一命令必须返回同一结果而不能重复排队。投递 worker 使用租约领取目标，临时错误按退避策略重试，永久错误进入 dead-letter，操作者可显式重新排队。

### 草稿生成

AdminService 依赖窄接口 `AnnouncementDraftPort`。生产实现复用本进程 RuntimeHost，但使用独立 session scope、只读能力和无 repository root 的专用提示词。输出必须是非空、长度不超过 64,000 字符的 Markdown 正文。

Console 的模型配置与草稿生成共享同一个惰性 RuntimeHost。CLI 只有在执行草稿命令时才启动 RuntimeHost；列表、查看、确认和重试只访问 Registry。

### 后台投递

`AnnouncementScheduler` 只运行在 `serve` 进程中，并复用已连接的 ChannelRouter。它从最近一条可信入站事件恢复 provider 所需的 conversation kind 和 direct recipient，发送冻结正文，然后写入平台回执与事件。

平台投递先以事件持久化成功回执，再由 WorkspaceStore 用稳定 retention key 写入一条 `announcement` 类型的 assistant 消息，actor 是草稿冻结的 Agent，最后追加记忆留存事件。若进程在平台送达后崩溃，后续 tick 只重试幂等的记忆投影，不会再次向平台发送。此消息会进入主 Agent 后续对话上下文。

### CLI 与 Web Console

CLI 提供：

- `announcement targets --agent ID`
- `announcement draft --agent ID --installations ID,ID --prompt TEXT`
- `announcement list|show`
- `announcement edit --announcement ID --body TEXT --expected-revision N`
- `announcement confirm --announcement ID --expected-revision N --yes`
- `announcement retry-target --announcement ID --target ID --yes`

Web Console 增加“主动广播”页，复用同一 AdminService 与 HTTP API。页面负责 Agent/目标选择、意图输入、草稿预览编辑、确认弹窗和逐目标状态展示；不直接调用任何通道 API。

## 错误与恢复

- 模型未完成或返回空正文：草稿创建失败，不留下可确认的记录。
- Agent/installation 不存在、不活跃或绑定关系不匹配：命令失败且不写事件。
- 确认时 installation 已失活：对应目标不进入队列，确认整体失败，操作者重新选择目标。
- 临时通道错误：同一目标重试，其他目标不受影响。
- 永久通道错误：目标进入 dead-letter；已成功目标保持成功。
- 服务重启：过期租约可重新领取；投影可从事件重建并接受一致性检查。

## 验收标准

- CLI 和 Web Console 能用同一协议创建、编辑、确认和查看广播。
- 钉钉与飞书的单聊/群聊都通过现有主动发送适配器投递。
- 未确认草稿绝不发送；重复确认不重复排队。
- 多目标中的单个失败不回滚其他目标。
- 成功内容只进入对应 installation 的 Agent 记忆一次。
- 投影删除后可从事件重建成相同状态。
- 完整测试、类型检查、编译、编译产物 smoke 和远端部署 doctor 全部通过。
