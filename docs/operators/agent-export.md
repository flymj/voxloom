# 个人 Agent 导出给 operator

账号可以把自己的一个本地 Agent 做成**快照**交给平台 operator；operator 导入后得到一个独立的平台 Agent（平台会话只能绑定平台 Agent，所以导出 = 复制，不是共享）。导出包不含任何凭证；缺什么在导入时是明确的状态，而不是静默失败。

## 用户怎么导出

- **Console**：打开自己的 Agent（已保存）→ 工具栏「导出给 operator」。弹窗逐项列出将导出的内容：指令、服务简介、模型及其解析状态、思考强度、额度、技能（逐个）、MCP 服务（只导配置，标注「凭证不随导出」，需要凭据的标「缺凭据」）、知识库（**全部默认不勾选**）和给 operator 的说明。点「导出给 operator」提交；勾选了知识库时会再确认一次。提交后在「我的账号 → 我的导出」查看状态，operator 导入前可「撤回」。
- **对话**：`export_agent_to_operator {agentId, knowledgeKbIds?, note?}`（`voxloom_admin`）。不带知识库直接提交；带 `knowledgeKbIds` 时服务端返回确认提案，必须由所有者在对话里确认。`list_agent_exports` 查看，`withdraw_agent_export {exportId}` 撤回。返回里的 `missing` 列出 operator 导入时还要补的东西。
- **CLI**：`voxloom my agent export AGENT_ID [--kb KB[,KB...]] [--note TEXT]`、`voxloom my agent exports`、`voxloom my agent export-withdraw --export ID`。终端里显式写出 `--kb` 即所有者本人的意愿（与 Console 弹窗同等）。

## 包里有什么、没有什么

| 内容 | 进包 | 说明 |
|---|---|---|
| 指令、服务简介、思考强度、额度 | 是 | 原样 |
| 模型 | 原 id + 解析结果 | `platform:default` → `platform-default`；平台共享目录里的 id（含租户托管别名翻译回的平台 id）→ `catalog`；账号私有路由 → `model_missing`（私有路由与密钥永不离开账号） |
| 技能 | 是（归档） | 从该 Agent 的技能快照打成 `skills/<name>.zip`，记录 digest；导入时重新计算并校验 |
| MCP 服务 | 仅非密钥配置 | url、label、认证类型、只读标记、工具级别、超时、密钥请求头的**名字**。Bearer / OAuth / 密钥请求头 / 普通请求头的值一律不进包，这类服务标 `credential_missing` |
| 知识库 | 默认不带 | 只带用户逐个勾选的 KB：为所选集合创建**一个** audience = 平台的 KnowledgeShare（只读检索），包里记 `s:<shareId>/<kbId>` |
| 记忆、会话、工作目录、令牌 | 否 | |

快照记录在平台 registry 表 `agent_exports`，包目录是 `<数据根>/agent-exports/<exportId>/`（`snapshot.json` + `skills/`，权限 0700/0600，不跟随符号链接）。

## operator 怎么导入

- **Console**：「用户与授权 → Agent 导入」列出所有导出，带缺项徽章（`缺模型`、`缺凭据 <服务>`、`缺技能包`）。点「导入」：模型是 `model_missing` 时必须选一个平台模型；确认名称后导入。完成后显示「打开平台 Agent」，并对每个缺凭据的 MCP 服务提示「缺凭据，请到 MCP 页认证」。
- **对话 / CLI**：`list_submitted_agent_exports {state?}`、`import_agent_export {exportId, modelId?, displayName?}`（先返回确认提案，operator 在对话里确认后才执行）、`reject_agent_export {exportId, reason?}`；CLI 为 `voxloom my operator agent-exports list|import|reject`。

导入步骤（任一步失败都会撤销已创建的 Agent 与 MCP 服务，导出保持 `submitted`）：

1. 选定模型：`model_missing` 必须传平台模型 id（`platform:default` 或平台目录里的 id）；其余沿用导出时的解析结果，也可覆盖。
2. 创建平台 Agent（只读标记不再导入：「仅问答」是会话的任务模式）。
3. 技能：从归档解压，装进**这个 Agent 自己的技能库**并启用，digest 不符即拒绝。不会写入平台共享技能库，因此不影响别的平台 Agent。
4. MCP：平台已有同 id 且同 url 的服务就直接挂载；同 id 不同 url 时换一个新 id 创建，不会误挂别的服务；没有就按配置创建（保留认证类型但**没有凭据**）。运行时凭据缺失的服务本就拒绝调用（fail-closed），operator 到「供给 → MCP 服务」认证后才可用。
5. 知识库：Agent 的 `knowloomKbs` 设为包里的 `s:` 引用。
6. 记录平台 Agent id，导出转为 `imported`。

## 缺项与处理

| 状态 | 含义 | 处理 |
|---|---|---|
| `model_missing` | 源模型是账号私有路由 | 导入时选平台模型 |
| `credential_missing` | MCP 服务需要凭据（bearer / 密钥头 / OAuth / 普通头） | 导入后到 MCP 页认证；认证前该服务不可用 |
| `skill_missing` | 导出时源 Agent 的某个技能快照不可用 | 让所有者修复后重新导出（该导出无法导入） |

## 快照语义与撤回

- 导出是**快照**：之后对源 Agent 的修改不会同步，需要再次导出；导入后的平台 Agent 由 operator 管理，与源 Agent 独立。
- 状态：`submitted` → `imported` / `withdrawn`（所有者撤回）/ `rejected`（operator 拒绝，原因对所有者可见）。
- 所有者在 `submitted` 时撤回、或 operator 拒绝，都会同时撤回包里的 KnowledgeShare。已 `imported` 的导出不能再撤回，但所有者仍可在「共享给群」撤回那个知识库共享：之后平台 Agent 检索这些 KB 立即被拒，其余能力不变。
- 知识库授权永远只读：不能修改、再分享或管理；账号私有模型凭据与 MCP 密钥不转移。
