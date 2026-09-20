---
title: VoxLoom Agent pool 与 pzone-chat 直连
status: implemented-with-v1-boundaries
date: 2026-09-20
scope: 第一版独立注册与单聊；为下一步多人、多 Agent Room 保留模型与协议边界
---

# 目标与已确认范围

VoxLoom 统一管理账户、Agent 定义、发布权限和运行。pzone-chat 直接连接
VoxLoom，提供注册、登录、每账户可见的 Agent 侧栏和流式单聊。
整个流程不需要 PZone 网页或 PZone 服务。

用户已确认上述方向，并要求紧接着能够扩展 Room。第一版以 Room 作为会话
实体，开放 direct Room；多人、多 Agent 的 group Room 操作留到下一步。
Agent 的创建、配置和发布继续在 VoxLoom 管理入口完成。

部署假设：多个账户属于同一个 VoxLoom 平台，每账户使用自己的 tenant worker。
本版不做多台独立 VoxLoom 服务之间的账户联邦或 Agent 发现。

验收主路径：新用户启动 pzone-chat → 在终端注册 → 自动登录 → 左侧看到可用
Agent → 选择并聊天 → 重启客户端后恢复自己的会话。新账户没有自建 Agent 时，
可以使用平台上已有的公开 Agent；没有可用 Agent 时显示明确的空列表状态。

# 实现时确认的 V1 边界

实现审查发现普通账户 Runtime 的原生文件工具可访问账户内部目录，因此直连使用
额外的聊天 worker 沙盒，数据根在平台 `chat-sandboxes` 下，普通作者账户沙盒不可读。
该 worker 只投影已发布 Agent 与模型配置/凭据；不复制作者 workspace、会话或知识。
Room × Agent 的独立 installation/workspace 与发布撤销检查保持不变。

本版直连调用 Runtime 的硬无工具 completion 路径，提供 Agent 指令和模型对话，
暂不开放文件/命令、项目执行、知识库/MCP 或后台任务。回复在模型完成后经 SSE
整条送达，尚非逐 token 流式。消息/stream 身份和顺序协议继续保留以支持后续扩展。
取消拦截晚到结果，但底层模型请求可能继续完成。这些限制替代下文关于复用完整
工具执行与逐 token 生成的设想；操作说明见 `docs/operators/chat.md`。

# 当前实现与复用边界

- `src/accounts/http.ts` 已提供注册、登录、退出和当前用户接口；注册需要邀请码，
  成功后创建 session。`src/channels/workbench/adapter.ts` 的 serve 服务已接入它。
- `src/accounts/tenant-layout.ts`、`worker-manager.ts` 已提供每账户数据根和 worker。
  当前 gateway 只转发到登录者自己的 worker，还不能直接承担共享 Agent 调用。
- `src/channels/workbench/adapter.ts` 已有 Agent 列表、打开会话、消息和 SSE 能力，
  但 `model.ts` 把会话写成 `agent:<agentId>`，身份默认是 local-operator。
  新接口不能把这些假设带入跨账户聊天。
- PZone 的 `tui/src` 已有 Api 抽象、Agent 侧栏、Room/成员/消息类型和流式界面。
  当前 HttpApi 使用 PZone 的 cookie 与 endpoints，登录页没有注册入口。
  复用界面和通用状态逻辑，增加 VoxLoom 协议实现。
- 已有 PZone channel 继续服务 PZone；新的直连能力不绕经 Bot Token、PZone
  channel 或默认 Agent 绑定。PZone 的现有房间与历史不在本版迁移范围。

# 产品行为

## 注册与账户

pzone-chat 登录页提供注册入口，字段为用户名、密码、可选显示名、邀请码。
调用 VoxLoom 现有 `/api/auth/v1/register`，保留邀请码制；注册成功自动登录。
VoxLoom 是唯一账户权威，不创建第二个 PZone 账号。

统一的是人类的稳定 accountId 和认证来源。人类账户是独立参与者，可以拥有
零个或多个 Agent；不创建 Agent 也能聊天、加入 Room。Agent 有自己的 Actor
身份与所有者引用，不借用所有者身份发言，也不需要注册一套人类登录凭据。

需要区分目标与现状：当前 VoxLoom 的 app_users/account_sessions 和旧 PZone 的
actor/account/session 是两套独立数据。第一版新建的 VoxLoom 直连模式只使用
前者；保留的旧 PZone 兼容模式仍连接旧身份体系，不会因这次直连改造自动合并。
客户端必须显示当前连接的服务及模式，不能把两套 legacy 账号误当成同一身份。

若后续继续提供 PZone 网页，目标是让它接入同一个 VoxLoom 账户权威，用户在
不同入口仍对应同一个 accountId。PZone 可以保留本地展示用 Actor 投影，但
不得再独立管理同一批人的密码、注册或账户启停。不同客户端或服务可以持有
各自的登录会话；统一身份不要求复制 cookie 或跨站共享原始 session token。
PZone 站点管理员、VoxLoom 平台管理员与 Room 角色分别授权，不因身份映射
自动提升权限。

PZone 不再需要独立注册服务；若保留注册按钮，它只进入 VoxLoom 的注册流程。
PZone 的登录入口也使用 VoxLoom 认证，成功后解析为同一个人类 accountId。

旧 PZone 账号接入统一体系时，单独执行经过身份验证的账号绑定/迁移，验证
旧账号与目标账号的控制权，以 `(PZone 实例, 旧 actorId)` 保存到 accountId 的
映射；不能仅按相同用户名或显示名合并，也不自动增加 Room 成员权限。
旧消息保留原作者归属，历史迁移与账号绑定分开处理。本版不迁移旧账号和历史。

复用现有本地 session 保存机制，按 backend 类型与规范化服务地址区分凭据。
退出、session 失效或账号切换时，终止旧 SSE、清空旧 Agent/Room/消息缓存，并
丢弃旧请求的迟到响应。第一版每个客户端只需一个活动登录账号，不增加同一
客户端同时登录多个账号的功能；这不限制多个用户分别登录并加入同一个 Room。

## 用户 Token 登录

pzone-chat 第一版提供两种登录入口：VoxLoom 用户名/密码，以及粘贴已有的
VoxLoom 用户访问 Token。两种入口最终获得同一个 accountId，加载同样的
可见 Agent 和所属 Room。Token 是人的登录凭据，不代表另一个 Bot 或临时身份。

账号密码注册/登录可以继续使用现有 cookie session。已登录用户可通过终端
签发和撤销自己的用户访问 Token，从而不必借助网页才能取得 Token。
Token 原文只在创建时返回，服务端保存摘要。第一版使用固定的聊天权限范围，
不增加完整 Token 管理页面、可配置权限编辑器或设备授权流程。

用户访问 Token 至少绑定 tokenId、accountId、目标服务/受众、权限范围、
创建时间、过期时间和撤销状态。第一版默认权限仅为读取本人身份、可见 Agent
及授权的 Room 读写/事件订阅，默认有效期沿用当前账户 session 的 14 天。
使用 `Authorization: Bearer <user-access-token>` 请求新 Chat API。
服务端根据 Token 确定账号，不接受客户端另传身份来切换其所属账号。
Token 不绕过 Agent 发布权限、Room 成员权限或账号启停检查，也不默认授予
Agent 管理、平台管理或签发更多 Token 的权限。

新增的用户 Token 凭据类型与现有平台管理/Workbench root bearer、worker
内部 token、PZone Bot Token 分开验证。现有代码的普通用户认证只读取
`voxloom_session` cookie，而 Workbench 的特定 root bearer 会选择平台根
Registry；不能把该 root token 当作普通用户登录的替代品。

退出清理客户端保存的当前凭据和连接，不等于撤销其他地方持有的 Token 副本；
显式撤销、密码重置、账户停用使相关 Token
失效，并停止对应事件订阅与后续调用。保存的凭据按目标服务隔离，不跨服务
自动发送；使用受限权限的本地凭据文件，不保存密码，不把 Token 放入 URL。
PZone 网页未来可使用同一认证来源建立适合自身入口的会话；本版不改造旧
PZone 网页，也不让它直接复制或信任任意 VoxLoom session token。

## Agent 发布与侧栏

Agent 新增发布范围 `pzoneAccess: off | private | public`，默认 off：

| 范围 | pzone-chat 可见与可调用者 |
| --- | --- |
| off | 无；不影响该 Agent 已有的其他渠道 |
| private | 所属账户本人 |
| public | 当前平台所有已登录且启用的账户，包含所属账户 |

界面可以显示“开放聊天入口”和“分享给所有人”两个开关，持久化为上述三态。
所有者由账户上下文确定，用户不能通过请求体指定其他所有者。
第一版发布当前可独立承接会话的 Agent，沿用 `canFrontConversation` 的约束。

左侧显示“我的 Agents”和“共享 Agents”，共享项附所有者显示名，避免重名混淆。
选择 Agent 调用 open-direct，获得或恢复当前用户自己的 direct Room。
列表由服务端按权限筛选；客户端不能通过自行拼 Agent ID 绕过调用权限。

关闭发布或 public 改为 private 时，立即撤销不再符合条件的发现和调用权；
后续消息及尚未启动的推理再次检查发布状态。运行保存开始时的访问授权版本；
撤权使该版本失效，对已开始的运行发出取消信号，后续结果不得写入可读的
Room 历史、快照或事件流。重新开放发布也不能恢复旧运行的写入权。
已授权保存的历史保留供原人类成员
读取，并显示 Agent 不可用；撤回发布不删除聊天历史，也不撤销过去已交付内容。
取消信号不承诺回滚已经发生的工具操作。

## 共享语义

共享授予调用 Agent 的权利，不授予修改 Agent、访问账户管理接口或其他 Room 的权利。
Agent 执行使用所属账户配置的模型与能力，消耗归属该账户。发布界面明确展示
该 Agent 已绑定的能力和知识库；这些配置构成对外服务范围，不能把“会话隔离”
误解为会自动屏蔽 Agent 本来就获准检索的知识。账号其他资源不因发布而新增授权。
API 不返回模型密钥、内部指令、文件路径或 worker 凭据。

# Room 扩展所需的第一版模型

这些是第一版的真实数据模型，不仅是未来预留字段。

| 对象 | 身份与职责 |
| --- | --- |
| AgentRef | 稳定的 `(ownerAccountId, agentId)`；目录和执行路由使用它，不使用显示名 |
| Actor | 有稳定 actorId；kind 为 human 或 agent；分别引用唯一账户或 AgentRef；两类都是可寻址、可发言的参与者 |
| Room | 独立、不可猜测的 roomId；kind 为 direct 或 group；承载成员与历史 |
| RoomMember | `(roomId, actorId)`；定义房间访问权，独立于 Agent 发布范围 |
| Message | 独立 messageId、roomId、authorActorId、body、state、时间与房间内顺序 |
| RoomAgentBinding | `(roomId, AgentRef)` 到运行 worker、installation、workspace 的内部映射 |

第一版只创建 direct Room：恰好一个人类和一个 Agent。
数据库约束确保 `(humanAccountId, AgentRef)` 对应一个默认 direct Room，
并发重复打开返回同一个 Room。roomId 不从 agentId 派生。

下一步 group Room 复用这些对象，开放成员增删、标题和多个 Agent。
group Room 可以同时包含多个人类账户以及来自不同所有者的多个 Agent，
不要求一个 Room 只属于一个账户，也不要求每个人类携带自己的 Agent。
例如同一产品讨论 Room 可以有张三、李四、王五，加张三的编程 Agent、
李四的产品 Agent 和一个公开共享的文档 Agent。邀请成员与 Agent 使用权
仍需分别校验；人类发言直接成为 Room 消息，不必经由某个 Agent 代发。
从单聊发起群聊时新建 group Room；不直接把已有私聊变成群聊，也不自动复制
私聊历史，避免新成员获得之前没有被分享的内容。

必须区分三种权限：能发现 Agent、能邀请/调用 Agent、能读写某个 Room。
Agent 属于某账户，不意味着该账户自动成为所有包含它的 Room 的人类成员。
其他用户也不能因为 Agent 是 public 而读取其历史会话。
第一版 Room API 和聊天历史入口统一使用成员校验；账户管理接口不得旁路
这些规则导出其他调用者的聊天内容。

# 服务边界与执行路由

VoxLoom 平台层负责登录态、已发布 Agent 目录、Room 成员、消息历史与事件投递。
每账户 worker 继续持有完整 Agent 定义和 Runtime。目录只保存发布所需元数据，
不复制完整 Agent 配置到每个消费者账户。

```text
pzone-chat
  → VoxLoom Chat API：认证、发布权限、Room 成员校验、消息持久化
  → 按 RoomAgentBinding 路由到 Agent 所属账户 worker
  → 该 Room × Agent 的独立 installation / workspace / Runtime 上下文
  → 授权的 Room 消息与流式事件回到 pzone-chat
```

直连入口使用专用 `chat` channel adapter，托管于现有 VoxLoom serve 生命周期；
用户不用手工创建 Channel 或配置默认 Agent。复用 Dispatcher、inbox/outbox、
workspace 和 Runtime 执行机制，不把新 API 直接重定向到作者的管理或 Workbench API。
原有 Workbench、DingTalk、Feishu、PZone 行为保持兼容。

每个 worker 使用一个系统管理的 chat connection。平台为每个 RoomAgentBinding
显式建立 installation；内部 conversation key 包含 roomId 与目标 agentId。
这是内部运行身份，外部 API 始终使用 roomId。
同一账号的两个 Agent 在同一个 group Room 中也必须拥有不同 installation/workspace；
不能受现有 `(provider, connectionId, conversationId)` 唯一约束影响而互相覆盖。

共享 Agent 不复用作者私聊或其他调用者的上下文。Direct Room 按人类账户隔离；
将来 group Room 按房间和目标 Agent 隔离。消息的真实作者身份由平台从认证及
执行绑定得出，客户端不得伪造 humanId、ownerAccountId 或 agent author。
worker 只接受平台内部、绑定到已授权 Room/Agent/消息的调用；消费者拿不到
作者 worker 的通用访问 token。

# 客户端协议

账户操作复用并扩展现有 `/api/auth/v1/*`，新增当前用户 Token 的签发与撤销。
新的 `/api/chat/v1/*` 返回统一的 Agent、
Room、成员和消息对象，避免暴露 Runtime 的 installation/workspace 标识。

第一版协议能力：

- capabilities：明确支持 registration、userTokenLogin、agentDirectory、directRooms、streaming；
  groupRooms 为 false。客户端隐藏创建群、邀请、移除成员等未支持操作。
- 列出当前用户可用 Agents，以及当前用户所属的 Rooms。
- open-direct：输入稳定 AgentRef，返回 Room；操作幂等。
- 获取 Room 与成员、分页历史、发送消息、订阅当前账户有权访问的 Room 事件。
- 注册、密码/用户 Token 登录、退出、恢复会话；不依赖 PZone cookie、账号或 Bot Token。

消息和流式事件从第一版就携带 roomId、messageId、authorActorId、事件顺序；
流式更新另含 runId、streamId 和 streamSeq，使重试运行与旧流能够区分。
不能只用 user/assistant direction 推断作者。UI 按 Room 分配缓存，按 messageId
更新流式内容，因此未来多个 Agent 的并发流不会互相覆盖。

发送附客户端幂等键，服务端按账户和 Room 去重。消息保存和待投递记录保持
一致，worker 重试沿用稳定消息身份。允许至少一次传输，消费端按消息和运行
身份去重，用户可见回复按稳定 messageId 更新，不承诺网络投递恰好一次。
重连通过已保存历史/消息状态补齐，并
用事件顺序去重；事件订阅不得仅依赖客户端提交的 roomId 判断授权。
账户失效或未来成员移除时，重新检查权限并停止该账户的后续事件投递。

pzone-chat 的 Api 接口增加 VoxLoom 实现及 capabilities；现有 PZone 实现仍可用。
Room、成员、历史和流式展示继续复用现有客户端对象和交互。
客户端不得把尚未存在的 group API 映射成伪单聊。

# 第一版与下一步边界

第一版完成：统一账户注册、密码/用户 Token 登录；Agent 发布范围与当前账户目录；Agent 侧栏；
direct Room、成员和消息持久化；共享 Agent 的授权执行；按 Room × Agent
隔离上下文；带作者与消息身份的流式事件；必要的退出与断线恢复。

下一步 group Room 增加：建群、命名、邀请/移除人类及 Agent、成员角色和权限，
多 Agent 消息扇出、@提及与响应调度、Bot 互相回复的循环预算。
当前先把投递目标表示为 RoomAgentBinding 集合（direct 的集合大小为一），
不实现群聊扇出和自动多 Agent 对话。群聊默认触发规则在该阶段单独定稿。

Agent 发布可用性与 Room 加入许可分别校验；未来能把 Agent 邀请进群的人，
也必须满足向该房间全体成员提供 Agent 服务的授权规则。
本版不启用 group 创建，因此不会产生未定义权限的群聊入口。

# 验收与验证

1. 仅运行 VoxLoom 与 pzone-chat，即可在终端完成邀请码注册、自动登录、发现
   Agent、单聊和重启恢复；没有 PZone HTTP 请求或 PZone 启动依赖。
2. A 的 off/private Agent 对 B 不可见且无法通过猜测 ID 调用；public 可以调用。
   发布撤回后旧列表、旧 Room 和排队请求也不能继续获得新回复。
3. B、C 分别调用 A 的同一个 public Agent，得到不同 Room 和运行上下文，历史
   不串用；A 自己已有的私聊上下文不进入这两条会话。
4. 未加入房间的账户不能读取历史、发消息或订阅事件；Agent 所有者的账户管理
   接口也不能绕过房间成员权限获取其他人的聊天内容。
5. 并发重复 open-direct、重复发消息、断线重连、worker 重启不会重复创建
   默认 Room、产生重复的用户可见消息，或将流式片段写入其他 Room。
   重试可以重复传输，但同一输入不能因重复消费而创建并行的重复运行。
6. Room/消息契约可表达多个人类和 Agent；内部绑定测试覆盖同一个 worker 的
   两个 Agent 共处一个 Room 时不发生 installation/workspace 身份冲突。
   本版 group API 仍明确不可用。
7. 账号切换与 session 失效清除旧状态，并拒绝旧请求/SSE 的迟到更新。
8. 在 pzone-chat 注册和 VoxLoom 管理入口登录对应同一个 accountId；新用户
   无需创建 PZone 账号。无自建 Agent 的人类账户仍能使用公开 Agent。
   Room 契约测试覆盖多个人类、不同所有者的多个 Agent，以及属主未加入 Room
   的情况；不以“一个客户端只登录一个账号”为由限制 Room 的成员构成。
9. 用户 Token 与密码登录解析为同一人类身份，获得相同的 Room/Agent 授权，
   Token 自身权限范围仍限制可调用接口。错误受众、过期、撤销或已停用账户
   的 Token 被拒绝；平台 root、内部 worker 和 Bot 凭据不能变成聊天用户。
   Token 不能用于横向切换账号、提升为平台管理员或默认签发其他 Token。
10. VoxLoom 变更执行仓库默认验证；影响发布二进制时执行 `bun run verify`。
   pzone-chat 执行 TUI 测试、类型检查、编译及注册→目录→单聊的集成验证。

# 状态

这是用户已确认产品方向后的设计草案，尚待书面设计评审。
本次仅记录设计，不代表 Agent pool、VoxLoomApi 或 Room 服务已实现。
