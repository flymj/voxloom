# 知识库可见性与用户组授权 — Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Why:** 今天一个 KnowLoom 知识库（KB）只存在于**一个账号**的 KnowLoom 租户进程里，唯一的使用方式是把 `kbId` 写进该账号自己的 `AgentDefinition.knowloomKbs`。KnowLoom MCP 的鉴权是**进程级单 token**（`knowloom/mcp/http_auth.py` `wrap_asgi_with_bearer`，工具层对凭证无感知）：拿到 token 就能看到该租户全部 KB。没有用户组、没有 KB 级授权、没有跨账号读路径。console-v2 原型（`docs/superpowers/prototypes/console-v2/10-admin.html`）画了“用户组 + KB 开放范围”，代码里没有。

**Direction (user, 2026-10-06):**

1. 管理员在所有账号范围内管理 KB 可见性，把 KB 授权给指定用户组。
2. **给现有 MCP 加鉴权**，不另起读网关：KnowLoom MCP 本身按 token 决定能看哪些 KB。
3. **供给是管理员 → 用户账号的单向下发**：与共享模型供给（`distributeProvisions`）同一方向、同一机制；账号侧不能回写、不能自行扩大。
4. **用户可以自己添加 KnowLoom KB MCP**：个人的 KB 源（自己的租户、或自备的 KnowLoom MCP 地址 + token）由用户自己管理。

**Goal:** (1) KnowLoom MCP 支持多把 token，每把 token 绑定一个 KB 允许集，撤销即 401；(2) 管理员建用户组、维护成员；(3) 管理员把某个源上的 KB 授权给用户组，平台为每个成员账号签发一把**只含该集合**的 token，并随共享供给下发到账号根目录；(4) 账号的作用域代理同时接多个上游（自己的租户、下发的、用户自加的），Agent 按 `<源>/<kbId>` 绑定；(5) 撤销授权 → 重新下发 + 源上撤销 token，账号下一次读即失败。

**Spec:** `docs/superpowers/specs/2026-09-28-console-v2-design.md` §5.3 / §10.1；`docs/superpowers/specs/2026-09-18-per-account-knowloom-client-design.md`（一账号一租户不变）。

## 现状与设计结论

| 事实 | 位置 | 结论 |
|---|---|---|
| MCP 鉴权 = 单 bearer，`--token-file` 一把；工具层不知道调用者 | `knowloom/mcp/http_auth.py`，`knowloom/cli/mcp.py:164-247` | 改成 token 表：token 摘要 → `{principal, kb_ids \| "*"}`；传输层解析主体，工具层按允许集过滤 |
| 租户 token 由 supervisor 生成并写 `endpoint.token`；supervisor 控制面只有 `/v1/tenants/{id}/ensure\|stop` | `knowloom/core/supervise/layout.py:112-135`，`supervise/http.py` | supervisor 增加 token 签发/撤销接口，VoxLoom 根进程调用 |
| 共享模型供给：根 `provisions.json` → 每账号 `shared-provisions.json`，worker 不拿上游密钥 | `src/config/provisions.ts:326-343`，`src/accounts/provision-applier.ts` | 增加 `knowledge` 供给段；**这里下发的是每账号专属的受限 token**，账号只能用它、不能扩权 |
| 账号 worker 只有自己的 Registry；账号表在平台 Registry | `src/accounts/worker-entry.ts`，`src/accounts/store.ts` | 用户组、授权表放平台 Registry；worker 只消费下发结果 |
| 作用域代理只有一个上游 `connection()`；运行期 KB 集合每次读都重算 | `src/knowledge/knowloom-scope-server.ts:28`，`run-knowledge-scope.ts:159-209` | 代理改多上游按源路由；Agent 级三方交集不变 |
| `settings.knowloomMcpUrl` 只允许 loopback，且无 token 字段 | `src/config/settings.ts:24`，`:98-99` | 升级为用户自管的 `knowledgeSources[]`（url + token，token 进 credential store） |
| 原型：“群绑定决定消息交给谁；用户组授权决定能不能用” | `10-admin.html:75,81` | 用户组是平台级授权实体，与钉钉群、`chat_rooms`、workbench team 无关 |

**KB 源（source）与引用格式：**

- 源 id：`self`（本账号租户）、`p:<knowledgeId>`（管理员下发）、`u:<sourceId>`（用户自加）。
- Agent `knowloomKbs` 项：`self` 的 KB 仍用裸 `kbId`（兼容现有数据）；其它写 `<sourceId>/<kbId>`。`isScopeKbId` 与 `knowloomKbIdSchema` 放宽为这两种形态。

**授权主体 = 账号。** 用户组成员是账号；钉钉群内按消息发送者细化记为后续项。

## Global Constraints

- 一账号一 KnowLoom 租户不变；不在账号目录里复制别人的 KB 文件。
- 跨账号读只走“源 MCP + 该账号专属受限 token”；账号 worker 永远拿不到源租户的 `endpoint.token` 或他人 token。
- 供给单向：账号侧的 `shared-provisions.json` `knowledge` 段只由根进程写入；worker 的任何接口都不能修改它。
- 撤销授权后：源上 token 撤销（401）+ 账号侧条目移除；两者任一生效即读不到，不需要重启或重发布 Agent。
- 平台管理接口只接受 bearer；cookie 用户一律 `403 operator_required`（`gateway.ts:91` 与 `console-server.ts:883-888` 两处）。
- 新接口严格 zod `.strict()`；错误响应不带路径、token、上游细节；普通用户看不到其它账号 UUID 以外的信息。
- 每片更新受影响测试；`bun test`、`bun run typecheck` 必过；改 console 的片要 `bun run console:build`。KnowLoom 侧改动在 knowloom 仓库按其 AGENTS.md 验证。
- 保留无关脏文件；提交由监督者评审后进行；按 AGENTS.md 双远端提交。

## Task K1: KnowLoom MCP 多 token 鉴权（knowloom 仓库）

> 已完成：knowloom `7874264`。多 token 模式要求 stateless HTTP（调用者身份经 contextvar 随请求任务传递）。

- `knowloom/mcp/http_auth.py`：新增 `McpCredentials`（从 `endpoint.tokens.json` 加载，每项 `{token_digest(sha256), principal, kb_ids: [...] | "*", issued_at}`），`wrap_asgi_with_bearer` 改为 `wrap_asgi_with_credentials`：命中根 token（现有 `endpoint.token`）→ `kb_ids="*"`；命中表项 → 把 `{principal, kb_ids}` 放进 ASGI scope/contextvar；未命中 → 401。文件变更用 mtime 热加载，不重启子进程。
- `knowloom/mcp/tools.py`：`list_kbs`/`kb_info`/`search`/`query`/`list_documents`/`get_document` 读取当前调用者允许集；不在集合内的 KB 当作不存在（404 文案与现有“unknown kb”一致，不泄露存在性）；`list_kbs` 只列允许集；无 `kb` 参数的 `search`/`query` 只在允许集内检索。
- `knowloom/core/supervise/http.py` + `runtime.py`：新增 `POST /v1/tenants/{id}/tokens {principal, kb_ids}` → 返回明文 token 一次；`DELETE /v1/tenants/{id}/tokens/{principal}`；`GET /v1/tenants/{id}/tokens` 只返回 principal 与 kb_ids。写入该租户的 `endpoint.tokens.json`（0600，原子写）。
- [x] 测试：根 token 全量、受限 token 过滤矩阵（list/search/query/get_document）、撤销后 401、热加载、符号链接拒绝。

## Task K2: 平台用户组（存储 + 管理 API）

> 已完成：voxloom `9f5789b`。

- `src/accounts/store.ts`：`ACCOUNT_SCHEMA` 增加 `account_groups(group_id, name UNIQUE, description, created_at)`、`account_group_members(group_id, user_id, added_at)`（外键级联）；`AccountStore` 增加 `listGroups`、`createGroup`、`updateGroup`、`deleteGroup`、`setGroupMembers`、`groupsOf(userId)`。
- `src/accounts/admin-api.ts`：路径正则扩到 `(users|invitations|groups)`；`GET/POST /api/admin/v1/groups`，`PATCH/DELETE /api/admin/v1/groups/:id`，`PUT /api/admin/v1/groups/:id/members {userIds}`。
- `gateway.ts:91` 与 `console-server.ts:883-888` 把 `groups` 加进 operator-only 拒绝。
- [x] 测试：CRUD、重名拒绝、删账号级联、cookie 403 / bearer 200（新增 `tests/account-groups.test.ts`）。

## Task K3: 知识供给（provisions `knowledge` 段）与单向下发

> 已完成：voxloom `ad03fe1`。只实现 `source: {accountId}` 形式；外部 URL 源延后。根侧状态文件 `knowledge-provisions-state.json` 只存摘要。

- `src/config/provisions.ts`：根 `provisions.json` 增加 `knowledge: [{knowledgeId, label, source: {accountId} | {url}, kbIds[], groupIds[]}]`（`accountId` = 托管这些 KB 的租户，通常是管理员自己的账号；`url` = 平台外的 KnowLoom MCP，需在根侧保存其管理 token）。共享视图 `SharedVoxLoomProvisions.knowledge: [{knowledgeId, label, url, token, kbIds}]`，**按目标账号计算**：`distributeProvisions(sourceRoot, targetRoot, {accountId})` 只写该账号所属用户组命中的条目。
- 根进程新增 `src/knowledge/knowledge-provisioner.ts`：对每个 (账号, knowledgeId) 调 supervisor `POST /v1/tenants/{source}/tokens {principal: "voxloom:<accountId>:<knowledgeId>", kb_ids}`，把明文 token 写进该账号的 `shared-provisions.json`；条目消失（组变更、KB 变更、条目删除、账号禁用）→ `DELETE` 该 principal 并从账号文件移除。token 摘要记在根侧 `provisions-state`，重复下发不重签。
- 触发点：provisions 变更、用户组成员变更、账号启用/禁用，全部复用现有 provisions 分发循环（`provision-applier.ts` 的 apply 路径只读 `knowledge` 段，不做任何回写）。
- 管理 API（bearer，与 `provisions/providers` 并列）：`GET/PUT /api/admin/v1/provisions/knowledge`，`DELETE /api/admin/v1/provisions/knowledge/:knowledgeId`；`GET /api/admin/v1/knowledge/catalog?accountId=` 用根 token 列该租户 KB 供勾选。
- [x] 测试：按账号裁剪、签发/撤销幂等、组变更触发、账号禁用撤销、worker 修改 `knowledge` 段无效（根进程下次分发覆盖并记 warning）。

## Task K4: 用户自加 KB 源

> 已完成：voxloom `9043878`。路由在 `src/knowledge/knowledge-sources.ts`，仅账号 worker 挂载。

- `src/config/settings.ts`：`knowloomMcpUrl` 保留为 `self` 覆盖；新增 `knowledgeSources: [{sourceId, label, url}]`（`url` 允许 http(s)，非 loopback 必须 https），token 存 credential store 键 `knowledge-source:<sourceId>`。
- 账号 worker API：`GET/POST /api/admin/v1/knowledge/sources`，`DELETE .../sources/:id`，`POST .../sources/:id/test`（`list_kbs` 探活，返回 KB 列表）。CLI：`voxloom knowledge source add|remove|list`。
- [x] 测试：schema、https 限制、token 不出现在 GET 响应、探活失败文案。

## Task K5: 作用域代理多上游 + Agent 绑定校验

> 已完成：voxloom `5ceba39`。

- `src/knowledge/endpoint.ts`：`resolveKnowLoomScopeConnection` 改为 `resolveKnowLoomSources(paths)` → `{self, provisioned[], user[]}`，version 戳加入 `shared-provisions.json` 与 `settings.json`。
- `src/knowledge/knowloom-scope-server.ts`：`connection()` → `connections()`；按 ref 前缀路由；`list_kbs` 合并各源并标 `source`、`label`；下发源在代理侧再做一次 `kbIds` 过滤（双保险，源 MCP 仍是最终裁决）。
- `scope-grants.ts` `isScopeKbId`、`domain.ts` `knowloomKbIdSchema` 接受 `<sourceId>/<kbId>`；`run-knowledge-scope.ts` `readAuthority` 不变。
- `admin-service.ts` 与 `src/cli.ts --knowloom-kb`：绑定时 ref 的源必须存在；账号 worker 新增 `GET /api/admin/v1/knowledge/visible` 返回三类源的 KB `{ref, name, source, label, docs, queryable}`。
- [x] 测试：`knowloom-scope-server.test.ts` 混合路由；下发 token 被源撤销后同一 scope 的 `search` 失败；源消失后 Agent 配置保留但 visible 标 `unavailable`。

## Task K6: Console

> 管理员侧已完成：voxloom `4dfa28b`（用户组页、知识供给区块）。普通用户侧已完成：voxloom `39eccac`（KB 选择器、我的 KB 来源、平台共享给我的）；「我的账号」所属用户组展示（`GET /api/auth/v1/groups/mine`）推迟，见 “Not in this plan”。

- 管理员（`routes.ts` `platform` 根，`operatorOnly`）：`user-groups` 页（key `groups`，按 10-admin.html `accessPage()` 搬运结构与 token）；`shared-resources` 页增加「知识库」区块：条目列表、新建（选源租户 → 勾 KB → 勾用户组）、删除、每条显示已下发账号数。
- 普通用户：「资源 / 知识库」页增加「我的 KB 源」（自加源的增删与探活）与「平台共享给我的」（只读列表）；Agent 编辑器 KB 文本框（`features/agents/view.ts:302`）改为来自 `/knowledge/visible` 的勾选列表（保留手输裸 `kbId`）；安装编辑器同样。「我的账号」显示所属用户组名（`GET /api/auth/v1/groups/mine`）。
- [ ] 测试：两类账号的导航断言、页面渲染与提交、非运维看不到平台页。

## Task K7: 文档与验收

- 更新 console-v2 spec §10.1（KB Authority：源 token 允许集 + 管理员用户组下发）与 §5.3（移除“scope-proxy 未接线”）；`.knowledge/05-knowledge-dream.md` 增加源/引用格式；`CHANGELOG.md`。
- 端到端：管理员账号 A 建 KB → 建组 G 含账号 B → 供给条目 {A 的 KB} → G → B 的 `shared-provisions.json` 出现受限 token → B 的 Agent 绑定 `p:<id>/<kb>` → B 运行 `search` 命中 → 用该 token 直连 A 的 MCP 看不到 A 的其它 KB → 管理员把 B 移出 G → 源上 token 401、B 文件条目消失、同一运行下一次 `search` 失败。
- [x] 端到端验收测试：`tests/knowledge-sharing-e2e.test.ts`（离线，假 supervisor + 假源 MCP）。
- [x] `bun run verify` 的各步逐项通过：`typecheck`（仅剩 `@aerie/agent-core` 上游缺失 fixture 的 2 个既有错误）、`compile`、`smoke:compiled`（需先 `bun install --frozen-lockfile` 同步 agent-core；工作树须干净）；`bun test` 全量仅剩本环境既有失败（Python fixture 缺失、inode/mtime 时序、Aerie/DWS 子进程探测）。knowloom 仓库 `pytest -k "mcp or supervise or control"` 285 通过，1 个既有 SDK 版本相关失败。监督者已逐片评审并提交。
- 合入后发现并修复：KB id schema 过严导致遗留名称/路径型 id 的 Agent 无法加载（`7507328`）。

## Not in this plan

- 「我的账号」页显示所属用户组名（`GET /api/auth/v1/groups/mine`），自 K6 推迟。
- 钉钉群内按消息发送者的绑定账号细化授权（当前主体是账号）。
- 用户组用于 Agent 使用授权（原型 `agents[]` on group）。
- KB 写入委托（他人向我的 KB 导入文档）。
- 聊天沙箱（`src/chat/worker-pool.ts:126` 硬编码 `knowloomMcpUrl: ""`）接入知识库。
- 管理员角色用户化（把 bearer 换成带 admin 角色的 `app_users`）。
