# 个人 Agent 导出给 operator · 能力共享可带知识库

日期：2026-11-05 · 状态：已实现（K1 `6dc199f3`、K2 `acecf31b`、E1 见后续提交；2026-11-05，本地 main，未推送） · 基线：`origin/main` `1f2fcc70`

## 0. 已拍板默认

- 导出时知识库**默认不带**，用户逐个勾选才带。
- 能力共享里知识库**默认关闭**，只有知识库所有者本人确认才开启。
- 共享知识库只授予**读 / 检索**；不授予改库、删库或管理授权。
- 凭证与密钥**永不**进导出包；导入方看到明确的"缺凭据 / 缺模型"状态，不静默失败。
- 不改 Runtime / Aerie / Prism；Memory P1/P2、软策略失败记忆不回退。

## 1. 代码事实（决定形态）

| 事实 | 位置 |
|---|---|
| 平台会话只能绑定**平台 registry** 的 Agent（`bindGroup` 在同一 registry 查 Agent；安装没有 owner 字段） | `registry.ts:5349-5363`、`domain.ts:703-734` |
| 账号 Agent 的技能是该账号 Agent 技能库里的快照（name+digest），MCP 是该账号 settings 的 id，模型可能是账号私有路由，知识库 ref 的 `self` 指该账号的 KnowLoom | `agent-skill-store.ts:924-950`、`agent-run.ts:149-204`、`kb-ref.ts:13-20` |
| 平台技能库拒绝从数据根内其他位置按路径复制，只能走归档 / staging | `skill-library.ts:128-140,242-260` |
| 没有"账号把 KB 读权限借给某接收方、可撤回、运行时校验"的原语；operator 分发方向相反且不征求源账号同意；MCP 发布入口的知识声明绑定入口而非接收方 | `knowledge-provisioner.ts`、`mcp-entry-store.ts`、`service.ts:3681-3692` |
| 每次知识代理请求都重新解析来源（`resolveScope` + 来源 epoch）；KnowLoom 支持按 principal 签发 / 删除只读 token | `knowloom-scope-server.ts:359-392`、`supervise-client.ts:116-142` |
| 群能力共享（share-source）今天只有插件与 MCP 两类条目，提升需源账号确认 | `domain.ts:560-596`、`registry.ts:5633-5735` |

## 2. 知识共享原语（K1）

`KnowledgeShare { shareId, ownerAccountId, kbIds (owner 的 self 源), audience: {kind:"platform"} | {kind:"installation", installationId}, label, state: active|withdrawn, createdAt, withdrawnAt }`，存平台 registry（新表 `knowledge_shares`，一次迁移）。

- **签发**：创建 / 激活时在 owner 租户的 KnowLoom 上签 per-principal 只读 token（`voxloom:share:<shareId>`，`kb_ids` = 共享列表，复用 provisioner 的 supervise 客户端）；token 只存 root 凭据库 `knowledge-share:<shareId>`，不进任何视图。
- **来源**：新 ref 前缀 `s:<shareId>/<kbId>`（kb-ref 语法扩展）。`resolveKnowLoomScopeSources` 在根进程增加 share 来源：每个 active share 一个来源，`kbIds` 白名单 = 共享列表；owner 停用或 share 撤回 → 来源消失。
- **运行时**：知识代理已按请求重新解析来源，撤回后新调用的 ref 不再可解析 → 拒绝；同时删除 KnowLoom token（双保险）。
- **API（所有者）**：`GET/POST /api/auth/v1/knowledge-shares`（创建需列出 kbIds 与 audience，kbIds 必须是本人 `self` 来源上可见的 KB）、`POST …/:id/withdraw`。控制面工具 `list_knowledge_shares` / `withdraw_knowledge_share`（读 / 写）。创建只发生在两条显式路径上（§3、§4），不提供"共享给任意人"。
- **UI**：「共享能力」页增加知识库行（接收方、KB、状态、撤回）。

## 3. 能力共享可带知识库（K2）

- `InstallationShareSource` 增加 `knowledge: [{ shareId, kbIds, confirmedAt }]`：operator 或成员在群的共享配置里**请求**某账号的知识库（默认无）；只有知识库所有者在「共享能力」页确认（等同 `confirm`）时才创建 audience = 该 installation 的 KnowledgeShare 并写入条目；撤回 = 撤回 share + 删除条目。
- 群运行（平台 installation 的 Agent 回答、成员在该群的个人任务）把这些 `s:` ref 加进知识范围；`protectKnowledge` 视为群授权（可回群）。
- 文档 `docs/operators/workbench-group-sharing.md` / 能力共享说明更新边界：只读检索；不含 MCP / 凭证；撤回即时生效。

## 4. Agent 导出给 operator（E1）

**用户侧**：Console Agent 编辑器工具栏「导出给 operator」（与 Workbench 无关），对话里 `export_agent_to_operator {agentId, knowledgeKbIds?, note?}`。弹窗列出将导出的装配：指令、服务简介、模型、思考强度、额度、技能（逐个）、MCP 服务（只导配置，不导凭证）、知识库（**默认全不勾**）。

**导出包**（根 registry 表 `agent_exports` + `<root>/agent-exports/<exportId>/`）：
- `snapshot`：上述字段；`modelId` 原值 + 解析结果（`platform:default` / 共享目录 id → 直接可用；租户托管别名 → 翻译回平台 id；账号私有路由 → 标记 `model_missing`）。
- 技能：从 owner 的 Agent 技能快照打成归档放导出目录（digest 校验）。
- MCP：只带非密钥配置（url、label、auth 类型、readOnly、工具级别）；有密钥的标记 `credential_missing`。
- 知识库：勾选的 KB → 创建 audience = platform 的 KnowledgeShare，导出包记 `s:<shareId>/<kbId>`。
- 状态 `submitted | imported | withdrawn | rejected`；用户可在导入前撤回（同时撤回其 KnowledgeShare）。

**operator 侧**：Console「Agent 导入」页（平台 Agent 列表旁）+ 控制工具 `list_agent_exports` / `import_agent_export {exportId, modelId?, displayName?}` / `reject_agent_export`（voxloom_operator）。导入：
1. 选择 / 确认模型（`model_missing` 必须选平台模型）。
2. 创建平台 Agent（root `AdminService.createAgent`），从归档安装技能并启用到该 Agent。
3. MCP：平台尚无同 id 服务时按配置创建（只读默认、无凭据 → 未认证态），Agent 挂载；Console 显示"缺凭据，请到 MCP 页认证"；运行时未认证服务本就 fail-closed。
4. 知识库：`knowloomKbs` = 导出包的 `s:` ref。
5. 记录 `platformAgentId`，导出包转 `imported`。导入后的平台 Agent 由 operator 管理，与原账号 Agent 独立；知识库读权限仍由所有者的 KnowledgeShare 控制，所有者可随时撤回（平台 Agent 之后检索该 KB 被拒并在回答里说明来源不可用）。

## 5. 切片与测试

K1 → K2 ‖ E1 → 文档与收口。测试：share 创建 / token 签发 / 来源解析 / 撤回后代理拒绝（假 KnowLoom supervise）；share-source 知识条目请求→确认→群运行范围→撤回；导出快照（模型三态、技能归档、MCP 去密钥、KB 默认不带）、导入后平台 Agent 可绑定并运行（dispatcher 夹具）、缺凭据态、撤回导出。

## 6. 刻意不做

- 导入后与源 Agent 的自动同步（导出是快照；更新需再次导出）。
- 共享知识库的写入 / 管理权限；账号私有模型凭据的转移；MCP 密钥转移。
- 把 KB 共享给任意账号或公开（只有平台与群 installation 两类接收方）。
