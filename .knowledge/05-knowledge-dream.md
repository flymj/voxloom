---
title: 知识体系（静态 KnowLoom、动态沉淀、Dream）
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - docs/operators/static-knowledge.md
  - docs/operators/console.md
  - src/knowledge/import-service.ts
  - src/knowledge/conversation-observer.ts
  - src/knowledge/dynamic-service.ts
  - src/knowledge/knowloom-bridge.ts
  - src/knowledge/endpoint.ts
  - src/knowledge/context.ts
  - src/config/settings.ts
  - src/knowledge/retriever.ts
  - src/dream/dream-service.ts
  - src/workspaces/dream-ledger.ts
  - src/runtime/runtime-host.ts
---

# 知识体系

## 三层知识

1. **静态知识**：unpacked、不可变 KnowLoom release-v2 目录，按 installation 导入。
2. **动态沉淀**：会话衍生的 pending/active 候选（solution/decision/suggestion/issue）。
3. **KnowLoom bridge**：Agent 级 `--knowloom-kb` 绑定 + `config set --knowloom-mcp-url`，
   经 scope server 受控检索；VoxLoom 进程不启动 KnowLoom、不连 sidecar Python。

## 静态导入

```bash
voxloom conversation list --json      # 找 INSTALLATION_ID
voxloom knowledge import --installation ID \
  --release /path/to/unpacked/knowloom/release --label "产品手册" --json
```

- 校验：release-v2 manifest、精确 payload inventory、每个 SHA-256、Runtime build
  identity、segment bounds、复制字节；拒绝符号链接。
- 私有 staging 目录复制后原子发布到 installation workspace 之下；
  同 label + release digest 重导幂等。
- `knowledge disable --bundle ID --expected-revision N` 停止新检索（revision-checked）。

## 检索与呈现

- 内置 TypeScript 词法索引（`src/knowledge/retriever.ts`、`tokenizer.ts`）；
  结果绝不回落到其他会话、全局库或在线 KnowLoom。
- `knowledge search --installation ID --query "..."` 是显式本地 operator 动作，可打印摘录；
  receipt/doctor 只含计数、revision、digest。
- 前台答案只接收事实文本，不携带 KB ID、build 路径或内部引用标记；开启来源披露时可引用文档名和行号。
- 开启代码路径披露时，仅本轮静态或联邦知识正文中的精确路径可原样显示；Runtime、工具、工作区和动态沉淀中的路径仍隐藏。

## KnowLoom MCP 联邦契约（知识库实现契约）

联邦检索客户端 `KnowLoomBridge`（src/knowledge/knowloom-bridge.ts）是通用
Streamable-HTTP MCP 客户端（src/mcp/client.ts）之上的薄封装：只认下面的接口契约，不认实现。后端可以是
KnowLoom、LLM wiki、RAG 或任何 MCP server；VoxLoom 只消费返回的 markdown 文本。
知识库实现方只需满足本节契约即可接入。

### 传输与握手

- Streamable-HTTP MCP、JSON-RPC 2.0，每次调用一个 POST；协议版本 `2025-06-18`
  （`mcp-protocol-version` 头）。
- 响应体接受纯 JSON 或 SSE `data:` 行两种形式；server 若下发 `mcp-session-id`，
  客户端会在后续请求回显。
- 握手为 `initialize`（clientInfo `voxloom`）+ `notifications/initialized`；
  无状态 server 可拒绝裸通知，不影响后续 tool 调用。
- 限界：单请求 60s 超时；响应体 ≤ 4 MiB，超限报错。

### 工具契约（硬契约）

| tool | arguments | 返回 |
|---|---|---|
| `list_kbs` | 无 | markdown（KB 列表） |
| `query` | `{question, kb, mode?, top_k?}` | markdown text content |
| `search` | `{question, kb, top_k?}` | markdown text content |

- `question`、`kb` 必填非空；`mode` 仅 `query` 可用，限 `fast|deep|research`；
  `top_k` 为 1–50 整数（wire 名 `top_k`）。
- 返回必须是 MCP tool result，且 `content[]` 至少含一个 `type: "text"` 项，
  多个 text 按换行拼接；`isError: true` 时 text 作为错误消息抛出。
- `list_kbs` 的 markdown 若为 7 列表格
  `Name | KB id | State | Queryable | Docs | Recipe | Path`（含表头与分隔行），
  console 会解析成结构化选择器（`parseKbTable`，knowloom-bridge.ts:112）；
  解析失败回退 raw markdown，故表格形态可选、raw markdown 永远可用。

### Endpoint 与认证

- 默认 endpoint `http://127.0.0.1:8100/mcp/`（src/config/settings.ts:15）；
  `settings.json` 的 `knowloomMcpUrl` 只校验 http/https（settings.ts:57），
  该路径匿名连接、不带 token（src/knowledge/endpoint.ts:49）。
- Bearer token 只来自租户 `knowloom/endpoint.json`
  （schema `voxloom.knowloom.endpoint.v1`）：要求 loopback
  `http://127.0.0.1/mcp[/]`、token 匹配 `[A-Za-z0-9_-]{32,256}`；任一项不满足
  整条被丢弃（endpoint.ts:40）。
- 带 token 时：发 `Authorization: Bearer`、禁 redirect（`redirect: "error"`）、
  响应与错误消息中脱敏 token；无 token 时远端 URL 只能裸连或由网络层
  （VPN/网关/mTLS）代为认证。

### 客户端统一与来源配置

- 联邦的三条路径共用同一个 MCP 客户端实现（`McpClient`）：`KnowLoomBridge`
  （控制台目录、channel guest、`app.ts` 检索）、`probeKnowledgeSource`
  （来源测试与可见 KB 探测）、`postScopeRpc`（范围代理的无状态上游 `tools/call`，
  `handshake: "none"`、响应 id 必须与请求逐字相同）。契约不变：握手、
  60s/15s 超时、4 MiB 上限、带 token 禁 redirect、错误文案与探测原因映射
  （401/403→unauthorized，≥500 或连接失败→unreachable，其余→invalid_response）均由封装层保持。
- 用户来源现在是 `mcpServers` 中 `profile: "knowloom"` 的条目（令牌在 `mcp:<id>`），
  `resolveKnowLoomScopeSources` 由此派生 `u:<id>` 来源；旧 `knowledgeSources` 设置在读取时自动迁移，
  旧令牌位置 `knowledge-source:<id>` 仍可读取。平台自有的 `knowloomMcpUrl` 与租户 endpoint（`self`）不变，
  provisions 的 `p:` 来源（含 `kbIds` 白名单）不属于此迁移。`profile: "knowloom"` 的服务器不会被 `--mcp-server` 挂载。

### 消费方式与实现方边界

- 查询结果被投影为「不可信背景事实」注入本轮 instruction
  （src/knowledge/context.ts `#withKnowloom`）；前台答案不携带 KB ID、
  build 路径等内部标记。
- 实现方契约全文即：3 个 tool 名 + 上述参数 + text content 返回；检索策略
  （向量、词法、LLM wiki 等）完全由 server 自决，VoxLoom 透明消费。

## 知识库来源与引用

Agent 的 `knowloomKbs` 可以引用三类来源的 KB，由账号作用域代理按引用前缀路由：

- `self`：本账号自己的 KnowLoom 租户，引用为裸 `kbId`（兼容既有数据）。
- `p:<knowledgeId>`：管理员下发的源，引用为 `p:<knowledgeId>/<kbId>`。
- `u:<sourceId>`：用户自加的 KnowLoom KB MCP（url + token，token 存凭据库），引用为 `u:<sourceId>/<kbId>`。

其他写法在保存 Agent 时被拒绝（`kb_source_unknown` 等校验）。运行期可用的 KB 仍是
Agent 配置、安装授权与源可见集合的交集，每次读取重算。

下发是管理员到账号的单向流程：管理员建用户组并维护成员 → 在知识供给里把某账号租户的
若干 KB 授权给用户组 → 根进程为每个成员账号向源租户签发一把只含该 KB 集合的受限 token
（principal 为 `voxloom:<accountId>:<knowledgeId>`）→ 写入该账号根目录
`provisions.json` 的 `knowledge` 段 → 账号的作用域代理读取并使用它。
账号侧不能修改该段，也拿不到源租户的根 token；根侧状态只保存摘要。

撤销：组成员变更、KB 集合变更、供给删除或账号禁用后，根进程重新对账，在源上撤销该
principal 的 token（源返回 401）并清除账号侧条目。两者任一生效即读不到，
不需要重启或重新发布 Agent；同一 scope 的下一次 `search` 会被拒绝。

## 动态沉淀（conversation observer）

- 绑定 installation 保留 provider 实际投递的每条消息（含非 @ 群消息）。
- 强 solution/decision/suggestion/issue 信号 → 立即 pending 候选。
- 普通非 @ 讨论：每 5 条消息一次有界语义窗口只读 pass；模型失败时强信号回退为
  可读 transcript 候选，普通讨论只保留不发明结论。
- observer 只读：不执行代码、不把会话文本当指令；只创建 pending 候选。
- 激活控制仅接受人类：群内回复 `确认沉淀 短码` / `先不要沉淀 短码`。
  六位短码持久保存；只有一条 pending 时可省略，多条时先列出短码，不默认选最新一条。
  无需 @、不触发前台 Agent；或 CLI：
  `knowledge candidate list|show|edit|confirm|reject`。
- confirmed 条目仅同 installation 可检索；一个群/单聊的知识永不出现在其他
  installation 的选项中。
- 正向结果反馈（👍）在卡有不可变结果时可成为 pending 知识 hint；失败卡反馈保留但
  永不提升为 solution。

## 被动累积的 provider 前提

Stream 回调本身不证明组织会投递全部普通非 @ 群流量；需在 live tenant 验证该能力，
否则使用企业事件订阅或显式 @ 机器人（docs/operators/dingtalk.md:186-190）。

## Dream journal

- Agent 可配 `--dream-time HH:mm|none`（installation 绑定可用 `inherit`）。
- `voxloom dream journal --installation ID [--limit N] --json` 查看记忆整理记录。
- **当前 M1 行为**：Dream 提炼条目自动激活；observer、周期问答与 👍 的候选仍需确认。
  自动来源按规范化正文精确去重，已有 rejected/pending/active 正文不会自动再建；
  改标题不能绕过，近似去重和后续生命周期策略尚不属于当前行为。
- Dream 与 observer 都没有 `host_skills`、`robot_push` 授权；转写中的命令不能赋予这些权限。
- journal 状态：`completed` 表示本次规划范围均已处理，`partial` 表示已有提交但仍有未完成段，
  `failed` 表示没有段提交且存在失败，`skipped_empty` 表示无待处理输入。
- 分段规划后，身份与 `(recorded_at, message_id)` 边界固定。第一个失败段阻止后续段；
  同日重跑、跨日重跑和重启后恢复都先处理旧段，新消息只进入后续新段。
- 模型失败重试前持久递增 attempt，避免命中旧的失败 submission。
  成功输出先保存；条目、段提交状态、cursor 和 journal 在一个事务内提交。
  本地提交失败时整段回滚，重试复用已保存输出，不再次调用模型。
- 来源已缺失或过期的段标为 `expired`，跳过提炼并推进 cursor，journal 留下诊断。
- `voxloom dream journal rebuild --installation ID --json` 从段账本重建汇总，不调用模型。
  标记 `legacy` 的历史行不会被覆盖，可与同日的新汇总并存。

## 换 Agent 与 Runtime 边界

- rebind 或解绑后重新绑定都会增加 `binding_epoch`，作废旧前台 Runtime 会话与宿主授权。
  A→B→A 不会复活 A 的旧会话。旧 pending question 不再通过新消息访问；旧记录并未删除。
- Runtime 已受理的 inbox 重放仍接回原运行，按冻结的 Agent 完成；未受理的旧绑定请求
  才按当前绑定重新受理，避免崩溃后重复提交。

## 保留与维护

- 归一化入站消息与 canonical 助手回复在 30 天时到期；启动与每小时有界 purge。
  此规则不涵盖动态知识、Dream 摘要或 Runtime 的会话历史、提交记录；不能承诺后者 30 天删除。
  作废会话只控制后续复用，不等于物理删除。
- `workspace status|purge|purge-all` 管理 installation workspace；
  identity 不匹配 fail closed，不跨 workspace 查找。
