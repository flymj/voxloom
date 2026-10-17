# VoxLoom 直连 pzone-chat

VoxLoom 提供人类帐号、Agent 定义、发布目录、Room 和消息服务。
pzone-chat 是客户端；这条路径不需要启动 PZone 服务或打开 PZone 网页。
旧 PZone 模式仍可使用，但帐号与历史不会自动迁移。

## 开始使用

1. 启动现有 VoxLoom 管理入口，在控制台或工作台用用户名和密码注册，再配置帐号自己的模型与 Agent。
2. 在 Agent 表单选择聊天访问范围：`off`（默认，不公开；仅所有者登录或使用自己的
   用户 token 可用）、`registered`（任意已登录的 VoxLoom 帐号或有效用户 token
   可用）、`public`（任何人均可浏览和调用，无需提供用户 token）。提供用户 token
   时，目录返回该帐号自己的 `off` Agent、所有 `registered` Agent 和 `public`
   Agent；不提供 token 时，只返回 `public` Agent。每个帐号可以没有自建 Agent，
   直接使用共享 Agent。平台 root registry 中的 Agent 遵循同一规则：`public` 可匿名
   使用，`registered` 仅登录后可用，`off` 不会发布到聊天目录。
   升级时，旧 `private` 自动映射为 `off`，旧 `public` 映射为 `registered`；
   管理员明确改为新 `public` 后才开放匿名调用。
3. 启动 `voxloom --data-dir /path/to/data serve --workbench-port 8141`。
4. 启动 `pzone-chat --backend voxloom --server http://127.0.0.1:8141`。
5. 终端登录页使用帐号密码登录。控制台和工作台均可直接注册，无需任何邀请。
   Ctrl+T 可以粘贴已签发的用户 token。

无需鉴权的模型服务可将 Provider 的 API Key 留空，个人 Provider 和平台共享
Provider 均支持；CLI 可省略 `--api-key` 或传入 `--api-key ''`。请求上游时不会
发送空的认证头。编辑已有 Provider 时，留空仍表示保留现有密钥。

侧栏显示自己的 Agents、共享 Agents 及作者名称。选择 Agent 后创建独立 direct Room。
`pzone-chat` 仍需登录才能创建 Room；免用户 token 的公开访问供支持匿名连接的客户端使用。
重复打开同一人和同一 Agent 的单聊会回到原 Room；另一位访客得到不同 Room。

## 多人和多个 Agent 的 Room

在侧栏创建群聊，选择 `registered` 或 `public` Agents，也可以按 VoxLoom 用户名邀请其他人。
创建者可改名、邀请或移除成员；新成员可读取该 Room 的已有历史。建群不会复制
任何单聊记录。`off` Agent 如需入群，先由作者在 VoxLoom 中改为 `registered` 或 `public`。

Agent 使用自己的原始名称，例如 `@研究助手`、`@Code Reviewer`，支持中文、空格和标点。
输入 `@` 可补全群内成员；补全会自动加空格分隔名字和正文。重名时才给后加入者加上
账号名区分，例如 `@研究助手 (Alice)`。已有群会自动迁移名称，原聊天记录保留。没有 @ 的人类消息照常保存；@某个 Agent 才唤醒它。
Agent 的正式回复也能 @另一个 Agent 自动接话；代码片段中的 @ 和自我 @ 不触发。

**所有 Agent 使用同一份 Room 历史，@ 仅决定谁接话。** 每次唤醒时，Agent 收到从
Room 开始到触发消息为止的全部已发布消息，包括普通人类对话和其他 Agent 的回答。
上下文按正式发布顺序排列，因此 Agent 回复期间插入的人类发言也会被后续接话者看到。
运行开始后的新消息会在下一次唤醒时进入上下文。当前完整上下文最大为 256 KiB；
超过时会明确报错，请新建 Room 继续，不会悄悄丢弃旧消息。历史记录仍可查看。

一次人类消息引发的自动接话最多执行 12 次，同一 Agent 最多 3 次。任何群成员都
可以停止当前讨论；停止会阻止迟到回复及自动接续，之后的新消息可重新发起讨论。
移除成员立即撤销服务端读取权限；移除 Agent 或发起人也会停止相关运行。

## 用户 token

密码登录后，在侧栏按 `t` 管理 token。用户 token 有效期 14 天，只授权 Chat API，
绑定签发服务的 origin。它不能用于管理接口，也不能签发其他 token。
签发原文只显示一次；服务端只保存摘要。撤销、帐号停用和密码重置均使其失效。
Root、worker 和 PZone Bot token 不能作为人类用户登录直连聊天。

匿名客户端无需手工提供用户 token；首次请求 Chat session 时，服务端签发只供该访客
使用的短期 guest token。VoxLoom 插件会自动领取并在后续请求中使用它，以访问自己创建的公开 Agent 单聊和消息，
不能访问 `off` / `registered` Agent、群聊、其他用户的 Room 或管理接口。

浏览器 cookie 与用户 token 是不同的登录会话；带两种凭据的混合请求会被拒绝。
客户端按 backend 和服务 URL 绑定保存凭据，退出或切换帐号时清理聊天缓存和旧连接。

## 运行隔离与本版能力

平台保存 Room 成员、消息与事件。专用聊天 worker 位于
`<data>/chat-sandboxes/users/<ownerAccountId>`，与作者管理帐号的
`<data>/users/<ownerAccountId>` 分开。平台 root Agent 也使用独立的虚拟 owner
身份和聊天 worker，从平台 registry 投影已发布的 Agent。只有可在聊天中使用的
Agent 定义和所需模型配置/凭据
被投影到聊天 worker；作者私聊、安装、workspace、知识、Runtime 历史均不会复制。

每个 Room × Agent 有独立运行 workspace。直连运行使用 Runtime 的无工具模型
completion 接口，不创建可调用文件、命令或 MCP 工具的会话。当前使用 Agent 的
名称、指令和模型；项目执行、后台任务、知识库/MCP 与自省任务尚不开放给直连用户。
这样公开 Agent 不会将作者帐号的文件或工具权限隐式授予访客。

本版保留消息、运行、流身份和有序事件协议，模型完成后以整条回复发出。
**当前不是逐 token 流式生成。** 撤回发布、变更 revision、停用 Agent/帐号会阻止
旧运行继续写入平台历史和事件；重新发布不能恢复旧运行。已经送达的内容保留。
取消会丢弃晚到结果；底层无工具 completion 请求可能仍完成并产生模型用量。

帐号和 Chat worker 的 OS 沙盒可选，默认关闭；不设置环境变量或设置
`VOXLOOM_ACCOUNT_SANDBOX=0` 即可使用完整聊天功能，无需安装系统沙盒工具。
显式设置 `VOXLOOM_ACCOUNT_SANDBOX=1` 才启用沙盒：macOS 使用 `sandbox-exec`，
Linux 使用 Bubblewrap 及 user/mount/PID namespaces。明确开启后若工具不可用，
worker 启动会报错，不会自动退回关闭模式。

两种模式都保留帐号/Room 权限检查、独立 worker 数据目录和无工具 Chat 执行。
关闭模式不提供 OS 级文件和进程访问隔离；开启后，作者帐号的文件工具不能访问
独立聊天数据目录。帐号管理界面也不列出或读取
聊天安装；作者只有成为 Room 成员后才能通过 Chat API 查看那间 Room 的历史。

发布的 Agent 沿用作者选择的模型供应商。本次消息及相关 Room 上下文会发送给该
供应商完成回复；成员/API 隔离并不隐藏模型执行所需的输入，也不限制供应商的日志。
使用共享 Agent 仍意味着信任其服务配置。平台操作者控制服务主机和数据，不属于
成员 API 的隔离对象。

## 服务地址

终端使用 `serve` 的 HTTP 监听地址。远程部署应通过 HTTPS 反向代理，并把
`--public-origin` 配成客户端使用的 origin；token 不能跨 origin 复用。
不要把启动时管理入口 URL 中的 root token 当成用户 token 分享。

直连 API 位于 `/api/chat/v1`，注册/登录位于 `/api/auth/v1`。
匿名 `GET /api/chat/v1/agents` 只返回 `public` Agent。访问 `off` / `registered`
Agent 和创建群聊仍需用户登录；访客可以用短期 guest token 创建公开 Agent 的
独立单聊并发送消息。显式无效的认证凭据不会降级为匿名访问。
`/internal/chat/*` 仅接受平台到聊天 worker 的内部凭据，公网入口不会转发这组路径。
