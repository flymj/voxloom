# 第一阶段：G2 统一 grant store

设计：`docs/superpowers/specs/2026-10-15-grant-store-and-skill-sharing-design.md` §2。基线：`2c76015`。

约束：

- 运行时行为完全不变：不迁移 MCP 和 plugin，dispatcher、coordinator、service 都不读 grant。
- 每片只在本地 commit，不 push。

验证：

- 新增的测试；
- G0 矩阵 `tests/run-authority-invariants.test.ts`；
- 108 个相关套件逐个运行，与基线对比；
- `tsc`、`console:check`、`compile` 和 `smoke:compiled`。

## G2-1 模型、store、解析器与不变量测试

**新文件**：

- `src/grants/model.ts`：zod 校验的类型 `CapabilityGrant`、`GrantItem`、`GrantPolicy`、`GrantBindings`、`GrantAudience`、`GrantPrincipal`、`GrantActor`，各族允许的 item kind 与默认 policy，以及 `isCredentialFamily(family)`。
- `src/grants/store.ts`：`GrantStore.open(platformRoot)`，数据库为 `control/capability-grants.sqlite`，schema 见设计 §2.2，建表时 `user_version = 1`。方法如下：
  - `create(actor, draft, { acknowledged })`
  - `update(actor, grantId, patch, expectedRevision, { acknowledged })`
  - `suspend`、`resume`、`revoke(actor, grantId, expectedRevision, reason?)`
  - `get`
  - `list(filter)`：按 family、audience、principal、status 过滤
  - `audit(grantId)`
- `src/grants/authorize.ts`：纯函数 `canIssue`、`canChangeStatus`、`canRevoke`，规则见设计 §2.3。
- `src/grants/resolver.ts`：`GrantResolver(store, { accountEnabled })`，提供 `forRun(authority, context, family)` 和 `actorFromAuthority(authority)`。

**写入规则**：

- CAS revision。
- 同一 audience 同一族最多一个未撤销的 grant，由 partial unique index 保证，冲突时报 `grant_conflict`。
- 同一 audience 最多一个未撤销的凭据族（mcp 或 plugin）grant，在事务内检查，冲突时报 `grant_credential_conflict`。
- 扩大（新建、新增 item、policy 放宽）需要 `acknowledged` 包含 `grant:<family>`，否则抛 `GrantConfirmationRequired`，并附带 `preview`。
- 每次写入都记一行 audit，principal 撤销记为 `withdrawn`。
- 错误码固定：`grant_invalid`、`grant_not_found`、`grant_forbidden`、`grant_conflict`、`grant_credential_conflict`、`grant_revision_conflict`、`confirmation_required`。

**解析器规则**：

- 只返回同时满足以下条件的 grant：`status === active`；audience 的 kind、host、ref 与 context 一致；有 epoch 时 epoch 一致；principal 为平台或已启用的账号。
- 返回值按族过滤，不读取运行状态。

**测试**：

`tests/grant-store.test.ts`：

- 三族 round-trip：mcp_tool 带 access，plugin，skill 与 skill_library 互斥；
- 各族 item kind 校验；
- CAS；
- 唯一性与凭据族互斥（mcp 与 plugin 冲突；skill 可与任一族并存）；
- ack 与 preview；
- audit 行；
- schema 版本。

`tests/grant-invariants.test.ts`，即不变量矩阵：

- 一个 grant 只有一个 principal；
- operator、账号签发、principal 撤回、无关账号各自的权限；
- 账号只能以本人为 principal、以本人安装为 audience；
- 撤销后解析器不再返回；
- epoch 变化后不返回；
- principal 停用后不返回；
- 其他 audience 的 grant 不会泄露；
- `actorFromAuthority` 对 host principal 抛错；
- 解析器不改变 RunAuthority。

**验收**：新测试通过，G0 矩阵和基线套件没有新增失败，tsc 干净。

## G2-2 HTTP 与 CLI

**文件**：

- `src/grants/http.ts`：新文件，handler 风格参照 `src/accounts/capability-shares.ts` 与 `src/mcp/servers-http.ts`。
- `src/admin/console-server.ts`：只在 root 进程挂载，并注入 accounts 的启用状态和显示名。
- `src/cli.ts`：`grant` 命令。
- `src/cli/my/commands.ts`：`my grants`。
- 测试：新文件 `tests/grant-http.test.ts`、`tests/grant-cli.test.ts`。
- 产品指南：在 `skills/voxloom-product-guide/references/configuration.md` 加一小节，说明 grant 是统一的授予记录；本期只有 skill 族在第二阶段生效，mcp 和 plugin 仍按「群共享」配置。

**接口**：

| 接口 | 使用方 | 说明 |
|---|---|---|
| `GET /api/admin/v1/grants` | operator | 列表，支持过滤 |
| `POST /api/admin/v1/grants` | operator | 创建 |
| `GET /api/admin/v1/grants/:id` | operator | 返回 grant 和 audit |
| `PUT /api/admin/v1/grants/:id` | operator | items 与 policy，带 `expectedRevision` 和 `acknowledged` |
| `POST /api/admin/v1/grants/:id/suspend` | operator | |
| `POST /api/admin/v1/grants/:id/resume` | operator | |
| `DELETE /api/admin/v1/grants/:id?expectedRevision=N` | operator | revoke |
| `GET /api/auth/v1/grants` | cookie 用户 | 本人作为 principal 的 grant |
| `POST /api/auth/v1/grants/:id/withdraw` | cookie 用户 | 来源方撤回，带 origin 校验 |

- 账号 worker 的 `/api/admin/v1/grants` 返回 403 `operator_required`。
- 本期 HTTP 和 CLI 拒绝创建或更新 mcp、plugin 族，返回 400 `grant_family_not_enforced`。store 层仍完整支持这两族。

**CLI**（按设计 §2.4）：

- 带 `--json`；
- 需要确认时，不带 `--ack` 就打印预览并以退出码 2 结束；
- `--principal account:<id>|platform`；
- `--audience installation:<installationId>`：宿主为平台，epoch 取自该 installation 当前值，并核对它是钉钉群。

**测试**：

- 权限：operator 可以，账号 worker 403，cookie 用户只看到本人的；
- 撤回的 origin 校验；
- 409 预览；
- `grant_family_not_enforced`；
- CLI 的退出码与 JSON 输出。

**收尾**：完整基线对比，在 detached worktree 中跑 `compile`、`smoke:compiled`，然后本地 commit。
