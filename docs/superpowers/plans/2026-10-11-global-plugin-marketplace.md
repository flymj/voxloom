# Global Plugin Marketplace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 a1、GitHub、DWS 迁为统一的全局插件包，让用户在个人市场自行启用，Agent 自动发现说明，并按发起人权限执行。

**Architecture:** 全局包注册表提供版本、清单和不可变资产，个人安装关系与账号绑定独立保存。认证、运行和账号清理持有具体包引用；common 与执行器只使用本轮固定资料及命令绑定，逐次核对个人安装授权。三个内置插件和管理员安装的目录包使用相同协议。

**Tech Stack:** TypeScript、Bun、bun:sqlite、Zod、现有原生 DOM Console、Flyclaw Runtime 与现有 executor link；不增加 UI 框架或新的后台服务。

**Spec:** [2026-10-11-global-plugin-marketplace-design.md](../specs/2026-10-11-global-plugin-marketplace-design.md)

## 当前实施进度

| 任务 | 当前状态 |
| --- | --- |
| 1 包清单与不可变资产 | 已完成，独立审阅通过 |
| 2 全局注册与管理员 CLI | 已完成，独立审阅通过 |
| 3 个人安装与账号迁移 | 已完成，独立审阅通过 |
| 12 部署依赖与说明准入 | 已完成，独立审阅通过 |
| 4 统一认证与 a1/GitHub | 已完成，独立审阅通过；488 项测试通过，修复后的 40 项针对性测试通过 |
| 5 DWS 与三个 builtin 包 | 已完成，独立审阅与修复复核通过；88 项相关测试通过 |
| 6 运行快照 | 已完成，独立审阅与 3 处问题的修复复核通过；专项与真实执行器连接测试通过 |
| 13 Runtime 命令路径 | 独立审阅通过；干净依赖 1009 个文件一致，实际宿主端口已验证；完整测试 8514 通过、3 失败，保留该不确定性 |
| 7 执行器资源与命令传输 | 已完成，独立审阅与权限修复复核通过；70 项相关测试通过 |
| 8 common 与执行权限 | 代码与读取修复已审阅通过，专项及类型检查通过；间歇性沙箱启动超时保留到完整验证 |
| 9 市场 API 与兼容 | 已合入并独立审阅通过；9 项真实 HTTP/连接、99 项兼容和 5 项服务测试通过 |
| 10 紧凑市场界面 | 已审阅的页面已合入，42 项测试与构建通过；多行保存、冲突草稿和桌面/窄屏已实测，真实后端安装、配置、授权取消与用户切换已验证 |
| 14 注册用户 Chat 说明 | 真实 Chat→worker→Runtime 与生命周期测试通过；审阅发现模型请求取消未传到底层，正在修复 |
| 11 编译交付与完整验收 | 管理员及隐藏说明、第四插件样例均已审阅；源码完整生命周期验收通过并已提交，编译版测试已就绪；待取消修复合入后执行最终验证 |

逐任务的实现提交和审阅独立记录；表中的“已完成”包含独立审阅通过。尚未发布过渡态。

## Global Constraints

- 插件包只做全局安装，由管理员统一管理版本、升级和停用；不支持用户上传个人插件包。
- 市场中的“安装”只为当前用户启用插件，不修改全局包、不影响其他用户、不自动登录。
- 自定义插件包先不做安装界面；保留独立包的通用安装能力，通过管理员 CLI 验证扩展契约。
- common 层自动汇总能力索引，Skill 正文按需读取；实际操作按当前权限判断。
- 保留已有账号身份、凭据和绑定。首版仍是一位用户对一个插件连接一个账号。
- 配置和认证使用宿主提供的组件；首版不加载插件自带的任意前端脚本。
- 当前原生 CLI 桥仍限制为已固定用户的共享本机执行器。
- 用户安装关系不固定个人插件版本；普通用户统一使用管理员当前生效版本。
- 宿主不维护意图分类器或逐业务命令的动作包装目录。
- 不改运行期限、协作团队等并行功能，不从 VoxLoom 启动 KnowLoom；不以此项目扩展多用户 shell 隔离或远端凭据传递。
- 按 AGENTS.md 验证及双远端提交；只暂存本任务文件或具体变更块，不提交现有无关修改。

## Review Focus

1. 安装响应丢失后重试、另一个标签页先卸载：不能重复授权或覆盖更新的状态；任务 3、9 测试幂等与 revision 冲突。
2. 旧回调、等待回答的任务在卸载再安装后恢复：不能取得新安装授权；任务 4、6、8 测试两个 generation 的独立性。
3. 包启用/删除过程中崩溃或重启，账号仍保留：不能删掉还要用于运行或清理的旧资产；任务 2、6 测试持久引用及原子切换。
4. 旧执行器不认识新字段，或转发器发现宿主拒绝：不得伪装兼容或落到 PATH 中的账号；任务 7、8 测试协商、严格旧 schema 和终止错误。
5. 切换用户、离开面板后旧认证轮询返回，插件名称与用户 Skill 重名：不能串用户、恢复旧界面或静默覆盖资料；任务 7、10 测试取消、命名空间与来源。

---

## 执行前提与文件边界

状态：书面设计已于 2026-10-11 获用户确认；本计划已于 2026-10-11 获用户批准，采用 Subagent-driven 执行，逐任务实现与独立审阅。

本计划是一条连贯迁移链，不拆成可各自上线的三个项目：市场安装状态必须同时约束认证、资料注入和执行入口。任务可以分别提交、审阅、测试；任务 11 完成前不发布中间态。

当前接缝：`control-store.ts` schema 为 v17，账号与认证表含三提供方 CHECK；`accounts()` 合成三行空账号；`service.ts` 在 DWS 开关中创建 a1/GitHub；Runtime 全局合并固定 provider Skills；原生转发器有 PATH fallback。后续任务必须覆盖这些现有入口，不能只新增一套插件 API。

| 位置 | 责任与处理 |
| --- | --- |
| 新建 `src/plugins/model.ts`、`manifest.ts`、`package-store.ts` | 包与标识类型、纯清单校验、不可变文件复制及 digest |
| 新建 `src/plugins/registry-store.ts`、`registry.ts`、`cli.ts`、`references.ts` | 全局目录、原子启用、管理员入口、持久资源引用；不含提供方判断 |
| 新建 `src/plugins/auth-contract.ts`、`account-host.ts`、`command-host.ts` | 适配接口，统一认证/命令生命周期及当前授权核验 |
| 新建 `plugins/a1/`、`plugins/github/`、`plugins/dws/` | 每包 `plugin.json`、认证/命令适配器、用法 Skill 与必要脚本；服务差异只在包内 |
| 新建 `src/plugins/builtin-packages.ts`、`scripts/build-plugin-packages.ts` | 用相同包格式生成、嵌入三个 builtin；普通目录包无需重新编译宿主 |
| 新建 `src/accounts/personal-tools/plugin-installations.ts`、`plugin-snapshots.ts`、`plugin-http-contract.ts`、`plugin-http.ts` | 个人安装、运行快照、市场服务协议与路由 |
| 修改 `control-store.ts`、`model.ts`、`control-validation.ts`、`credential-dirs.ts` | SQLite 迁移和委托入口、开放但仍校验的插件 ID；保留既有进程 claim/intent 机制 |
| 新建 `src/executor/plugin-contract.ts`、`plugin-resources.ts`；修改 link 与原生 CLI 转发文件 | 能力协商、执行器资料确认、受运行约束的通用命令传输 |
| 新建 `src/skills/plugin-skills.ts`；修改 awareness、Runtime、Chat 接入 | 自动且按个人安装供给资料；core builtin 独立保留 |
| 新建 `src/admin/console/client/features/personal-account/plugin-marketplace.ts`、`plugin-auth-panel.ts` | 紧凑目录与声明驱动认证；现有页面负责接入与旧链接迁移 |

沿用现有数据库委托模式（如 `schedule-store.ts`）：插件表位于平台 `control/personal-tools.sqlite`，全局与个人状态共用同一事务边界；不放进用户租户数据库。包资产位于平台 `plugins/packages/<id>/<version>/<digest>/`。新增迁移从执行时真实 schema 版本顺延；若并行工作改变 v17，先重排迁移编号和测试，不覆盖其迁移。

实施前记录当前 Git 差异及基线；按 using-git-worktrees 检查是否需要隔离，优先复用合适工作区。不同任务可并行只读审阅；共同修改 `service.ts`、`control-store.ts`、协议或生成资源时顺序集成。测试使用临时平台目录及模拟账号，不读写真实个人凭据。

依赖顺序：1 → 2 → 3 → 12 → 4 → 5 → 6 → 13 → 7 → 8 →（9 → 10，与 14 并行）→ 11。Task 12、Task 13 与 Task 14 是实施中确认的契约接缝修正，编号保留以免重命名已完成任务的审阅记录。每项的 Files 包含该项创建的测试；后续 Modify 引用前项创建的文件属于正常依赖。测试断言中的样本变量由当前测试临时目录、真实 store 和既有进程 fixture 建立，不做仅返回预设结果的假宿主。

## 实施契约修正（2026-10-11）

实施检查发现：仓库没有三个 CLI 的统一发布二进制/校验值，既有配置是管理员指定的路径与 SHA256。不能把这些本机值写入固定 `0.1.0` manifest，也不能伪造 hash 或要求已有合法配置重新绑定账号。依据设计 §4 的外部内容固定验证规则，增加通用的不可变部署依赖绑定，包 digest 与部署绑定 digest 分离，运行/认证/清理同时保留两者。原有具体 `package` / `managed` 依赖仍严格保留 SHA256；新增 deployment 槽只能通过管理员有界输入绑定。

另将说明准入与执行准入分开：同一个明确 selected package ref 有 documentsAdmitted 与 enabled 两个状态。缺 CLI 时可以明确准入基础说明；管理员 disable/remove 关闭新的说明与执行准入。普通 install/save 不自动准入，完整 enable 仍校验必要依赖。首次 builtin 引入用显式持久标记，不根据 revision、停用状态或任意已保存版本猜测；重启不复活停用/移除的插件。

实际源码还确认三个接缝：认证输入须在消费前同步校验；运行资源释放须关联真实进程消费者并取得关闭证据；资源准备须核对声明、完整回执及限定 Skill 投影。Task4/6/7 已补充相应要求。Task13 为 Runtime 添加唯一必要的 host-only run_command PATH 端口，不扩展独立 PTY、远端凭据或多用户 shell。

以上是执行中为实现已确认行为作出的契约修正，由 Task12 在 Task3 后独立实现和审阅；不是增加新的用户功能范围。它明确扩展 Task1/2 的依赖类型、注册表和引用接口，并优先于这些任务的原始具体类型。Task4/5/6 以下接口已同步调整。代价是增加一组不可变绑定和准入状态，若选择不合适，需要回改后续认证/快照接口；全分支审阅必须覆盖这一决定。

## Task 1: 严格的包清单与不可变资产

**Files:** Create `src/plugins/model.ts`, `src/plugins/manifest.ts`, `src/plugins/package-store.ts`, `tests/helpers/plugin-package.ts`; Test `tests/plugin-manifest.test.ts`, `tests/plugin-package-store.test.ts`.

**Interfaces:**
- `PluginId = string`、`PluginSkillId = string` 只可经 schema 进入系统。`pluginIdSchema` 为 `^[a-z][a-z0-9-]{0,63}$`；Skill 完整标识为 `${pluginId}:${name}`；core builtin 名称保留。
- `PluginDefinition` 包含 `id, version, hostApiVersion: 1, display, configFields, auth, capabilities, skills, scripts, commands, dependencies, credentialFormat`；`version` 为 SemVer。Zod schema 是 DTO 的唯一类型来源。`display = { name: string; description: string; icon: "package"|"code"|"office" }`，`auth = null | { adapter: string; allowedAuthorizationOrigins: string[]; kinds: ("browser_authorization"|"device_code")[] }`；`capabilities` 为合法标识字符串数组，`credentialFormat` 为固定格式版本字符串。
- `skills` 每项为 `{ name: string; description: string; entry: string; resources: string[] }`，`scripts` 为相对文件路径数组；`commands` 每项含 `{ alias: string; adapter: string; executable: string; platforms: string[] }`，executable 是 dependencies 中的资产 ID。`dependencies` 每项为 `{ id: string; source: "package"|"managed"; path: string; sha256: string; executable: boolean }`，package 路径包内相对，managed 路径仅相对管理员资产根；完整固定其运行所需脚本/解释器等依赖，不解析用户 PATH。manifest 模式本身不携带真实宿主路径；命令 adapter 只可使用列在清单中的 executable/依赖。
- `PluginConfigField` 首版支持 `text | boolean | select`，含 key、label、required、default，select 含选项；仅非秘密的个人配置，默认 `{}`，不接受任意 HTML/JS。全局二进制及依赖由管理员配置。
- `PluginPackageRef = { pluginId: PluginId; version: string; digest: string }`；`StoredPluginPackage = { ref: PluginPackageRef; definition: PluginDefinition; root: string }`，root 仅宿主内部使用。
- `PluginPreparationReceipt = { ref: PluginPackageRef; resourcesDigest: string; documentsReady: boolean; reason: string|null }` 也在 model.ts 定义，任务 6 保存、任务 7 验证产生，不倒置类型依赖。
- `parsePluginDefinition(value: unknown): PluginDefinition`；`stagePluginPackage(sourceDir: string, packagesRoot: string): Promise<StoredPluginPackage>`；`verifyPluginPackage(pkg: StoredPluginPackage): Promise<void>`。
- 测试辅助 `writePluginPackage(root: string, input: { id: string; version?: string; files?: Record<string,string> }): string` 写入完整最小合法包，返回源目录；不替代真实注册表或存储。

- [x] **Step 1 — 写失败测试。** 用真实临时目录验证完整清单、Skills/references/scripts 的 digest；测试名和关键断言：
  ```ts
  // rejects escaped resources / linked resources / reserved builtin names
  expect(() => parsePluginDefinition(escaped)).toThrow();
  await expect(stagePluginPackage(symlinkPackage, packagesRoot)).rejects.toThrow();
  // copying does not execute adapter; input mutation cannot alter stored bytes
  expect(adapterSentinelExists).toBe(false);
  expect(storedSkillAfterSourceEdit).toBe(originalSkill);
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-manifest.test.ts tests/plugin-package-store.test.ts`；应因接口不存在或行为缺失失败，不能因测试环境缺依赖而算红灯。
- [x] **Step 3 — 实现上述接口。** 严格拒绝未知清单字段、绝对路径、`..`、链接越界和保留名；资源索引包含相对路径、模式与内容 SHA-256。`commands` 声明 alias、平台、包内入口或管理员固定资产引用，禁止业务子命令表；外部资产也有 digest。使用临时目录校验后 rename，读取包再次检查完整清单，清单解析不 import 适配器。
- [x] **Step 4 — 验证绿灯。** 重跑 Step 2；补充空包、重复 alias、非普通文件、重复资源及不兼容 `hostApiVersion` 断言全部通过。
- [x] **Step 5 — 提交本任务。** 仅暂存 Files 中实际创建的文件；提交 `feat(plugins): validate and stage immutable plugin packages`。

## Task 2: 全局注册、管理员 CLI 与资源引用

**Files:** Create `src/plugins/registry-store.ts`, `src/plugins/registry.ts`, `src/plugins/references.ts`, `src/plugins/cli.ts`; Modify `src/accounts/personal-tools/control-store.ts`, `src/cli.ts`; Test `tests/plugin-registry.test.ts`, `tests/plugin-cli.test.ts`.

**Interfaces:**
- Consumes Task 1 的包与校验接口。`InstalledPlugin = { ref: PluginPackageRef; enabled: boolean; revision: number; readiness: { ready: boolean; reason: string | null } }`；已保存版本独立于生效指针。
- `PluginRegistry.installDirectory(sourceDir: string): Promise<StoredPluginPackage>`；`list(): InstalledPlugin[]`；`activate(ref: PluginPackageRef, expectedRevision: number): Promise<InstalledPlugin>`；`disable(pluginId: PluginId, expectedRevision: number): InstalledPlugin`；`remove(pluginId: PluginId, expectedRevision: number): void`。
- `PluginRefOwner = { kind: "run" | "auth" | "account_cleanup"; id: string }`；`retainPluginRef(owner: PluginRefOwner, ref: PluginPackageRef): void`；`releasePluginRefs(owner: PluginRefOwner): void`；`collectUnreferencedPluginPackages(): Promise<PluginPackageRef[]>`。引用与相应状态写入使用共享 DB 事务。
- `openPluginAdminStore(platformRoot: string)` 返回仅含注册表、引用及 `close()` 的句柄；复用统一 schema 迁移和平台 root/UID/目录权限校验，不执行个人认证过期/恢复逻辑，不取得用户进程权限。
- `pluginCommand(paths: VoxLoomPaths, args: readonly string[], json: boolean): Promise<CliResult>`，从 `runCli` 的 `plugin` 分支调用。

- [x] **Step 1 — 写失败测试。** 测试 `same version cannot change digest`、`failed activation keeps old version`、`retained package survives remove and reopen`、`admin open does not expire live auth`：
  ```ts
  expect(registry.list()[0]?.ref).toEqual(v1.ref); // v2 dependency/incompatible activation failed
  expect(await collectUnreferencedPluginPackages()).not.toContainEqual(v1.ref); // held ref
  expect(authStatusAfterAdminList).toBe("active");
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-registry.test.ts tests/plugin-cli.test.ts`。
- [x] **Step 3 — 实现注册表和原子生效。** 增加 versions、active、references 表及唯一约束；同 ID/version 内容不可替换；所有已生效包间验证 CLI alias/Skill 完整标识冲突和凭据格式兼容。资产先持久化，再事务更新指针；崩溃最多留下不可见的未引用资产。GC 与获取引用串行核对，保留引用损坏时报缺失，不换新版。
- [x] **Step 4 — 接入管理员入口。** 实现 `plugin install DIR`、`plugin list`、`plugin enable ID --version VERSION --expected-revision N`、`plugin disable ID --expected-revision N`、`plugin remove ID --expected-revision N`，均支持 `--data-dir` / `--json`。install 只保存，不执行安装脚本或隐式启用；必要依赖缺失可展示但不能启用。命令注册表 revision 每次新运行/认证读取，无需服务重启。保留绑定的清理引用兼容性也参与升级检查。
- [x] **Step 5 — 验证绿灯。** 重跑 Step 2；测试并发 activate/retain/GC、保存与启用失败、未知 ID、CLI 列表不执行适配器；`bun run typecheck:server` 通过。
- [x] **Step 6 — 提交本任务。** 仅暂存上述新增文件及已有文件中的本任务变更块；提交 `feat(plugins): add global registry and admin lifecycle`。

## Task 3: 个人安装与现有账号迁移

**Files:** Create `src/accounts/personal-tools/plugin-installations.ts`; Modify `src/accounts/personal-tools/control-store.ts`, `model.ts`, `control-validation.ts`, `credential-dirs.ts`; Test `tests/plugin-installations.test.ts`, `tests/plugin-account-migration.test.ts`, `tests/personal-control-store.test.ts`; Create `tests/fixtures/personal-control-v17.sql`.

**Interfaces:**
- `UserPluginInstallation = { userId: string; pluginId: PluginId; installed: boolean; grantGeneration: number; revision: number; installedAt: number | null; removedAt: number | null; config: Record<string,string|boolean> }`。没有行的读视图 revision/grantGeneration 为 0；写入保留墓碑。
- `PluginInstallationStore.get(userId: string, pluginId: PluginId): UserPluginInstallation`；`listInstalled(userId: string): UserPluginInstallation[]`；`setInstalled(userId: string, pluginId: PluginId, input: { installed: boolean; expectedRevision: number; idempotencyKey: string }): UserPluginInstallation`；`configure(userId: string, pluginId: PluginId, config: Record<string,string|boolean>, expectedRevision: number): UserPluginInstallation`；`assertGrant(userId: string, pluginId: PluginId, grantGeneration: number): void`。
- Consumes Task 1 schema、Task 2 registry。`PersonalProvider` 改为经校验的 `PluginId`，`PersonalCapability.id` 与 validateCapabilities 改为清单声明的合法能力 ID；旧 `PersonalActionId` 仍是兼容业务目录，不为新插件新增 action ID。

- [x] **Step 1 — 写失败测试。** 两个用户、真实旧 DB、只有合成空展示行的用户分别验证；同 idempotencyKey 且同请求的重试返回原结果，同 key 不同请求或新的过期 revision 写入拒绝：
  ```ts
  expect(installB.installed).toBe(false);
  expect(reinstalled.grantGeneration).toBeGreaterThan(first.grantGeneration);
  expect(() => installations.assertGrant(userA, "github", first.grantGeneration)).toThrow();
  expect(afterSecondMigration.installed).toBe(false); // user uninstalled after initial migration
  expect(migratedAccount).toEqual(originalAccount); // identity, credential generation and path unchanged
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-installations.test.ts tests/plugin-account-migration.test.ts`。
- [x] **Step 3 — 实现原子安装变更。** 首次安装产生 grantGeneration 1；卸载立即使其不可用，重装增加代次，安装/卸载命令按用户、插件、idempotencyKey 保存请求摘要和原结果，重复请求不增加代次；旧结果返回不代表当前状态，客户端随后刷新。配置更新只改 revision，运行/认证捕获配置值，不读取随后改变的配置。CAS 不得让旧卸载覆盖新安装。卸载事务同时封闭对应旧代次的 active auth 状态，进程取消由任务 4 的宿主执行。
- [x] **Step 4 — 实现迁移与通用 ID。** 重建受 CHECK 限制的账号/认证表，保留索引、外键、counter、revision、generation、候选与清理记录。仅真实存储中 identity、正数 generation/counter/candidate 或未完成认证/待清理证据补建安装；不用 `accounts()` 三行投影，也不把 admitRequest 创建的零代次占位行当成安装。先迁移证据，再执行启动时 active auth 过期处理；冻结 v17 SQL fixture 并运行 foreign_key_check。迁移一次性标记且幂等。目录 ID 校验仍拒绝路径注入；未知但被保留的已移除包绑定允许读取和清理，不允许新认证/执行。
- [x] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/personal-control-store.test.ts tests/personal-control-operations.test.ts`；迁移中断回滚、重复打开、空账号、revoking、第四个 ID 与跨用户访问均通过。
- [x] **Step 6 — 提交本任务。** 仅暂存 Files 中实际变更；提交 `feat(plugins): persist personal installs and migrate account bindings`。

## Task 12: 固定部署依赖与说明准入（在 Task 3 后、Task 4 前执行）

这是执行中发现的前置契约修正；不重做已经审阅的任务，扩展它们的明确接口。依据设计 §4 的“外部内容固定并在使用前验证”规则，以及缺 CLI 时已安装用户仍可读取基础说明的要求。详见本计划的实施澄清；新的依赖顺序为 1 → 2 → 3 → 12 → 4 → 5 → 6 → 13 → 7 → 8 → 9 → 10 → 11。

**Files:** Create `src/plugins/dependencies.ts`, `tests/plugin-dependencies.test.ts`; Modify `src/plugins/model.ts`, `package-store.ts`, `registry-store.ts`, `registry.ts`, `references.ts`, `cli.ts`, `src/accounts/personal-tools/control-store.ts`; 修改与新 schema 版本相关的测试；若抽取现有固定二进制验证器，保留兼容 re-export 与原安全检查。

**Interfaces and invariants:**
- 既有 `source: package|managed` 的 path/SHA256 契约保持；新增严格的 `{ id, source: "deployment", executable, verification: "sha256" }` 依赖槽，禁止它带入 path/hash 或任意额外字段。命令仍必须引用已声明的可执行依赖。内置包的内容不依赖本机环境。
- `PluginDependencyBindingRef` 是内容寻址的不可变绑定集合标识；记录绑定到确切 PluginPackageRef，保存声明槽 ID 到具体资产的映射（规范绝对外部路径或受管理位置、期望 SHA256、executable、platform/arch；已知必要支持资产也必须显式绑定）。路径仅宿主私有。固定期望值由管理员提供，不把观察到的 hash 充作期望值。变更路径/内容/目标产生新绑定，不修改旧记录。
- `PluginResourceSelection = { ref: PluginPackageRef; dependencyBindingRef: PluginDependencyBindingRef | null }`；null 表示本次没有捕获部署绑定，绝不表示使用时再查当前绑定。静态包/managed 依赖仍由清单固定。
- 绑定记录、按包 ref 的当前选择与 CAS revision、owner(kind/id) 的绑定引用在同一控制 DB；与包引用在同一事务保留/释放。保留 ID/digest 历史，未知/跨包/未声明槽/不完整目标不能取得执行权限。调用方可保存候选绑定，但选择/激活必须按规定完整验证。
- 复用/抽取当前固定 binary 验证的规范路径、owner、权限、祖先、无链接、文件稳定性和 hash 检查。外部资产使用前再次验证确切旧绑定，变更时失败，不查 PATH、不借用新选择；不声称已消除现有同 UID 的路径执行竞态。保留外部路径避免盲目复制破坏启动器的相对依赖。GC 永远不删除管理员原始外部文件。
- 在现有全局 selected package ref 上增加显式 documentsAdmitted，和 executable enabled 分离，不增加第二套版本选择。提供只准入文档的通用选择操作；它校验包完整性、host兼容、Skill/别名冲突及凭据格式，不执行适配器；缺 CLI 不阻止文档。完整 activate 仍需所有依赖就绪，失败不改变旧指针/准入。
- disable 同时关闭新文档和执行准入；remove 清除新选择并保留旧引用。普通全局维护不使已捕获的个人 grant 失效。docs-only 运行不得随后补发命令。
- 提供显式持久 bootstrap 标记/事务接口供 Task5 首次引入使用；管理员任何已有生命周期历史都抑制默认引入，不靠 revision==0、enabled=false 或任意已保存版本推断。已有 save/upsert 不能在启动时复活移除的包。首次初始化的状态、准入与保留引用可原子提交，失败可恢复；本任务不组装三个内置包。
- 显式提供无效 bindings 时整个 bootstrap 回滚；缺失映射允许 docs-only。同步 backfill 必须在调用前拒绝可识别的 async/proxy 回调。提供 trusted `store.saveForRetention(pkg)`：验证完整包与历史 identity，登记/恢复确切版本的 available，新版本 hidden；保持现有 visibility、选择、准入、revision 和管理员历史不变。Task5 将受历史抑制的 bootstrap 标记、精确旧清理版本登记和引用保留放在一个外层共享事务，失败全部回滚；不能因保留旧账号而复活市场目录。
- 管理员 CLI 增加 `plugin enable ID --version VERSION --expected-revision N --documents-only` 和有界的通用部署绑定入口（例如 `plugin bind ID --version VERSION --bindings FILE --expected-revision N`，严格校验管理员 JSON 中声明槽/路径/期望 hash/target；当前绑定修订号与全局包修订号分开表达）。不添加个人配置路径字段。第四插件使用同一接口，宿主没有提供方分支。

- [x] **Step 1 — RED。** 同一稳定包在不同绑定/无绑定时 digest 不变；错误 hash、路径、跨包绑定和未知槽拒绝；旧选择在失败 CAS/激活后保留；固定外部文件改变后旧资源验证失败。
- [x] **Step 2 — 实现严格模型与持久引用。** 从 Task3 完成后的实际 schema 顺延迁移；引用/选择与账号状态保持共享事务。只补足所需通用契约，不实现后续认证/运行业务。
- [x] **Step 3 — 实现文档准入与管理员绑定。** 文档可用和命令就绪分别表达；显式全局停用后禁止新 capture；已有 null 资源选择不能解析当前新绑定。bootstrap 历史标记不覆盖停用/移除/指定版本。
- [x] **Step 4 — GREEN。** `bun test tests/plugin-dependencies.test.ts tests/plugin-registry.test.ts tests/plugin-cli.test.ts tests/plugin-manifest.test.ts tests/plugin-package-store.test.ts`；加跑实际修改的 schema/验证器测试和 `bun run typecheck:server`。覆盖跨连接引用/选择/GC与回滚、旧 ref 重启、文件变更、缺依赖的说明准入、普通包 install 不隐式准入、外部文件不被 GC、第四 ID、CLI 与管理员无认证过期。不要重复全量测试。
- [x] **Step 5 — 提交。** 只提交本任务修改，`feat(plugins): pin deployment dependencies and admit plugin documents`；记录 Task4/5/6 消费接口，接受独立任务审阅。

## Task 4: 统一认证宿主，迁移 a1 与 GitHub

**Files:** Create `src/plugins/auth-contract.ts`, `src/plugins/account-host.ts`, `plugins/a1/plugin.json`, `plugins/a1/auth/adapter.ts`, `plugins/github/plugin.json`, `plugins/github/auth/adapter.ts`; Modify `src/accounts/personal-tools/native-account-auth.ts`, `native-account-runtime.ts`, `auth-protocol.ts`, `control-store.ts`; Test `tests/plugin-auth-host.test.ts`, `tests/personal-native-accounts.test.ts`, `tests/personal-auth-protocol.test.ts`.

**Interfaces:**
- Consumes Task12 的 `PluginResourceSelection`。认证及账号清理同时固定包 ref 与 dependencyBindingRef；null 是明确缺失，禁止随后查询当前绑定补齐。宿主对捕获资源验证后提供固定 launch port，不把路径交给模型。
- `PluginAuthStep` 为 `browser_authorization { authorizationUrl; acceptsCallback: boolean }` 或 `device_code { verificationUrl; userCode; verificationUriComplete?: string }`，URL/code 字段均为 string，两者均有 `id: string, revision: number, expiresAt: number`。
- `PluginAuthSessionView = { sessionId: string; pluginId: PluginId; status: "starting"|"awaiting_user"|"verifying"|"connected"|"failed"|"cancelled"|"expired"; expiresAt: number; errorCode: string|null; step: PluginAuthStep|null }`。
- `PluginAuthAdapter` 的 `login(ctx: PluginAuthContext): Promise<PersonalExternalIdentity>`、`check(ctx: PluginAuthContext): Promise<PersonalHealthResult>`、`disconnect(ctx: PluginAuthContext): Promise<{ providerRevoked: boolean }>`；能力描述来自 manifest。`PluginAuthContext` 提供本会话的 `signal: AbortSignal, deadline: number, config: Record<string,string|boolean>, credentialGeneration: number`、`run(argv: readonly string[], onOutput?: (stream: "stdout"|"stderr", chunk: string) => void): Promise<PersonalProcessOutcome>`、`publishStep(prompt: PluginAuthPrompt): PluginAuthStep`、`consumeInput(stepId: string, revision: number, validate?: PluginAuthInputValidator): Promise<string>`；不暴露全库或任意用户选择。`PluginAuthPrompt` 为上述两类步骤去除 id/revision 的联合类型；宿主分配 id/revision。认证适配器通过仅限本 generation 的 credentials 句柄读写自己的相对文件，credentials 句柄提供 `readText(relativePath: string): Promise<string|null>`、`writeText(relativePath: string, text: string): Promise<void>`、`mkdir(relativePath: string): Promise<void>`；宿主验证路径范围。环境/目录准备由任务 5 的 command adapter 处理，不接受模型传入路径；现有 a1/GitHub runtime 是迁移期间同一适配入口的实现。
- `PluginAuthInputValidator = (value: string) => void` 是插件私有、纯且有界的同步校验；只返回 undefined，抛错以固定 INVALID_INPUT 拒绝本次提交，并保留相同待输入步骤。调用前拒绝可识别的 async/proxy 函数，处理非 undefined/Promise 返回而不产生未处理拒绝；不把受信任进程内代码契约声称为 JS 沙箱。宿主先检查所有者、会话、安装代次、步骤和期限，设置防重入标记，在校验后重采时间并再次检查同一 slot/权限；无 await 地提交消费、清空步骤并 resolve 一次。无权限/过期/旧步骤不调用校验器，取消/替换/卸载须结算等待者；异常细节、原始输入不进入 DTO 或日志。
- `PluginAccountHost.authorize(userId, pluginId): Promise<PluginAuthSessionView>`；`session(userId, sessionId): PluginAuthSessionView`；`submitInput(userId, sessionId, stepId, expectedRevision, value): Promise<PluginAuthSessionView>`；`cancel(userId, sessionId): Promise<void>`；`check(userId, pluginId): Promise<PersonalAccountView>`；`revoke(userId, pluginId): Promise<PersonalAccountView>`；以上 ID 均为 string / PluginId，revision 为 number，value 为 string。
- 断开在任何 await/import/适配器调用前执行 beginRevoke，先封闭本地权限，再取消并等待相关进程取得正面关闭证据。v1 disconnect 上下文只允许旧 generation 的限定凭据、配置、signal/deadline；run/publishStep/consumeInput 固定拒绝，不产生新的可执行清理授权。三个 builtin 均如实返回 providerRevoked:false；损坏适配器或缺 CLI 不阻止已确认关闭后的本地删除。测试须覆盖延迟/失败适配器不能延迟撤销生效。

- [x] **Step 1 — 写失败测试。** 使用受监督的模拟进程与真实 store，验证 `uninstall then reinstall cannot activate old callback`、`stale step revision rejected`、`auth holds old package during upgrade`：
  ```ts
  expect(oldSessionAfterUninstall.status).toBe("cancelled");
  expect(accountAfterLateDeviceSuccess.generation).toBe(previousAccount.generation);
  expect(callbackRelayCountAfterReplay).toBe(1);
  expect(authPackageUsed).toEqual(v1.ref);
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-auth-host.test.ts tests/personal-native-accounts.test.ts`。
- [x] **Step 3 — 实现宿主认证生命周期。** reserveAuthSession 同一事务保存 PluginResourceSelection、配置、安装代次和 auth 包/依赖绑定引用；在 `#sessionFence`、`#authority` / `readClaimAuthority`、arm/输入/最终 activateCandidate 持续验证代次，不能只检查开始与结束。绑定激活同一事务保留相同固定资源及所需配置的 `account_cleanup` 引用。复用 claim、intent、process host、900,000 ms 会话上限和确认关闭后清理；进程未确认结束时保留占用和引用。卸载提交后取消该代次正在登录/检查/执行的工作，但保留原有账号凭据。
- [x] **Step 4 — 移出提供方差异。** a1 的登录参数、challenge/state/精确 loopback 回调和一次消费校验、GitHub 的 device prompt/身份校验迁到各自适配器。保留当前允许地址；清单只可收紧，不能扩大 a1 回调目标。输入中的 callback URL 只用于当前步骤，不写入配置。a1 在同步输出 observer 内 publish 并立即登记 consumeInput，异步回调转交另行处理与 join，不能让 observer 返回 Promise 或等待 CLI 结束才处理输入；保留错 state 重试、一次转交、精确保存的 redirectUri、5 秒转交期限及取消。新 submitInput 表示输入已接受；旧 callback 门面如依赖等待转交完成，用私有 completion join 保持其返回时序，不等待整个登录。适配器仅通过宿主的固定凭据环境执行，原类保留薄兼容门面。
- [x] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/personal-auth-protocol.test.ts`；覆盖异用户 session、超时、回调重放、旧步骤、错输入后同一步骤重试、并发重复输入、同步校验跨过期限/重入、取消等待者、卸载竞争、CLI 成功但身份失败、GitHub 无 a1/DWS 的独立启动。认证输出和 challenge 不进入 trace/awareness。
- [x] **Step 6 — 提交本任务。** 暂存本任务文件与变更块；提交 `refactor(plugins): host native account auth behind adapters`。

## Task 5: DWS、通用命令适配与 builtin 包组装

**Files:** Create `plugins/dws/plugin.json`, `plugins/dws/auth/adapter.ts`, `plugins/{a1,github,dws}/commands/adapter.ts`, `plugins/{a1,github,dws}/skills/usage/SKILL.md`, `src/plugins/command-host.ts`, `src/plugins/builtin-packages.ts`, `scripts/build-plugin-packages.ts`; Modify `src/accounts/personal-tools/dws-auth.ts`, `provider-runtime.ts`, `native-cli-host.ts`, `service.ts`, `recover.ts`, `src/admin/console-server.ts`; Test `tests/plugin-adapters.test.ts`, `tests/personal-dws-account.test.ts`, `tests/personal-recover.test.ts`, `tests/plugin-builtin-packages.test.ts`.

**Interfaces:**
- Consumes Task12 的 deployment 槽、不可变绑定、说明准入和 bootstrap 接口。三个内嵌包使用稳定槽声明；既有管理员 path/expected-SHA 配置只在首次引入时转换为通用绑定，后续漂移提示管理员显式选择，不改变包内容或旧资源。先验证既有 pins；不可用时不传 bindings 并记录简短原因，显式无效绑定输入仍原子失败。没有 binary 时仍保存包、准入基础说明并保留清理引用，命令/认证维持不可用。
- `PluginCommandAdapter.prepare(ctx: PluginCommandContext, argv: readonly string[]): Promise<PluginCommandLaunch>`；`PluginCommandLaunch` 包含现有 ProcessHost 的 `prepared`、`deadlineAt`、清理句柄和已知凭据脱敏值。`PluginCommandContext` 仅含当前绑定身份、凭据 generation、固定二进制资产、配置、signal、deadline；不含可查询其他人的 store。
- `PluginCommandContext.launchScope` 是宿主创建的只读作用域：`purpose: "auth"|"health"|"disconnect"|"command"`、`isolation: "unsandboxed"|"seatbelt"`、当前 generation 的 `credentialRoot`、本次宿主私有分配的 `temporaryRoot:string|null`，以及 `prepare({dependencyId,argv,environment,cwd}):PreparedPersonalIsolation`。不提供 spawn、任意可执行路径、其他用户、任意根目录或 Seatbelt 文本。适配器返回同一作用域发出的原始计划；宿主核对对象归属和不可变快照，执行宿主保存值，拒绝复制/修改/外来计划。
- 插件负责参数、环境与凭据解析；宿主负责固定依赖验证、路径范围/所有权、按已捕获策略生成限制与选择原有 guarded/plain ProcessHost，不能根据命令字符串猜测策略。不支持 required 隔离时拒绝，不降级。普通 command 禁止登录/退出，auth purpose 来自可信宿主。临时目录在 arm 前失败可清理，arm 后须正面关闭证据才删除；未知关闭状态保留目录、claim、intent 和资源引用。这是受信任进程内适配器的范围契约，不是 JavaScript 沙箱。Task4 的公开认证上下文保持不变，disconnect 仍为 v1 本地清理。
- `PluginCommandHost.execute` 在任务 8 接入运行授权；本任务提供共用的受监督进程执行内部方法，禁止成为新的公开直接执行 API。包内认证模块导出 `createAuthAdapter(): PluginAuthAdapter`，命令模块导出 `createCommandAdapter(): PluginCommandAdapter`，由 registry 按 manifest 路径加载；不允许提供方分支或依赖仓库私有 imports。`buildPluginPackages(sourceRoot: string, outputRoot: string): Promise<PluginPackageRef[]>` 在 scripts/build-plugin-packages.ts 编译包内 TS 为独立 JS、生成确定性资产索引，source 与 compiled 使用同一产物格式；任务 11 接入整机编译验收。
- 同步 `PersonalToolsService` 组装前，通过共享不可变资产验证与注册事务同步物化构建时生成的 builtin 字节；保留下述异步公共包装器。启动时不构建、不导入适配器、不悬空启动异步 bootstrap；先完成旧账号清理引用回填，再允许生命周期与 GC。
- Task5 提供不可变 builtin Skills 和补充包导入；已有 ambient provider Skill-root 注入的移除与 snapshot 索引接线由 Task8 完成。Task5 不新增可变注入，并在交付报告列出剩余调用点。
- `materializeBuiltinPlugins(platformRoot: string): Promise<PluginPackageRef[]>` 只物化内嵌的三个包，随后调用同一 registry；首次引入用持久标记选择确切包并准入说明，依赖满足才启用执行，后续启动不覆盖管理员的停用、移除或指定版本。新 builtin 包初始版本 `0.1.0`，凭据格式标记分别为 `a1-v1`、`github-v1`、`dws-v1`，准确对应现有目录格式，不改变凭据内容。

- [x] **Step 1 — 写失败测试。** 复用 DWS 1.0.62 录制 fixture 与 native tests；新增 `a1 and github work without dws configuration`、`dws cleanup retains unclosed claims`、`builtin adapter is loaded through manifest`：
  ```ts
  expect(availablePluginIdsWithoutDwsConfig).toContain("github");
  expect(dwsIdentity.organizationId).toBe(recordedOrganization);
  expect(cleanupPending).toBe(true);
  expect(referenceReleasedBeforePositiveClosure).toBe(false);
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-adapters.test.ts tests/plugin-builtin-packages.test.ts`。
- [x] **Step 3 — 迁移 DWS 及 CLI 差异。** DWS 的 profile/组织/用户验证、sandbox/unsandboxed launch、在途取消及协议解析留在 DWS 包；命令参数限制、GitHub alias/extension 限制、各 CLI 环境和凭据读取也移到包。宿主保留通用 argv/输出上限、进程监督和字段/已知值脱敏，业务输出不按字符串长度遮蔽。将 inflight 管理扩为当前用户+插件+安装代次，不只覆盖 DWS。
- [x] **Step 4 — 接入与清理。** 先物化/注册三个内置包，再为迁移保留的账号/历史 generation 补建对应兼容包及确切依赖绑定（或显式缺失）的 account_cleanup 引用；补建完成前不允许 GC，旧身份与目录不变，不能因依赖缺失跳过清理引用。首次引入的注册、说明准入、绑定选择、清理补建与初始化标记在共享事务完成；先异步物化资产，失败不留下半套授权，既有管理员历史抑制默认引入，但不得跳过历史账号清理资源补建；必要时在同一外层事务调用 saveForRetention 登记隐藏的精确兼容版本，不改变管理员选择或目录可见性。按 registry 工厂组装 service，解除 `options.dws` 对其他插件的启动依赖。断开先封闭本地授权，再走清理；全局包移除仍能用保留的清理版本。适配器损坏时 `recover.ts` 的通用本地清理路径仍要求原有进程消失证据，明确区分本地删除与提供方撤销；不凭数据库行伪造进程已结束。
- [x] **Step 5 — 组装三个包。** 将现有 connected-accounts 的服务用法搬到各包 `usage` Skill；core guide 只保留市场/安装/权限规则。现有 a1 0.64.0、DWS v1.0.58 的已部署 Skill bundle 经校验、复制后作为相应包的不可变补充资料，不再全局引用可变目录；缺部署时基础内嵌用法仍可读，缺失的补充 Skill 不宣称已就绪。补充资料导入生成新的明确包版本和 manifest 文件集合，经管理员启用；绝不在同 ID/version 下按本机目录存在与否改变 digest。只在管理员导入/重新打包时获取新资料，不在普通启动或 build 中联网/运行安装脚本。包版本独立于外部 CLI 和 Skill 版本，均记录真实来源/digest。
- [x] **Step 6 — 验证绿灯。** `bun test tests/plugin-adapters.test.ts tests/plugin-builtin-packages.test.ts tests/personal-dws-account.test.ts tests/personal-recover.test.ts`，确认测试不需要真实登录。
- [x] **Step 7 — 提交本任务。** 只暂存本任务新增文件与变更块；提交 `refactor(plugins): package builtins and unify account runtimes`。

## Task 6: 持久运行快照与版本保留

**Files:** Create `src/accounts/personal-tools/plugin-snapshots.ts`; Modify `src/plugins/references.ts`, `src/accounts/personal-tools/control-store.ts`, `service.ts`, `native-cli-host.ts`, `src/automation/scheduler.ts`; Test `tests/plugin-snapshots.test.ts`, `tests/plugin-retention.test.ts`, `tests/personal-schedule-store.test.ts`, `tests/personal-schedule-host.test.ts`.

**Interfaces:**
- `RunPluginSnapshot = { runId: string; initiatorUserId: string; entries: RunPluginEntry[] }`；entry 含 `ref: PluginPackageRef, dependencyBindingRef: PluginDependencyBindingRef|null, installationGrantGeneration: number, config, accountGeneration: number|null, skillIds: PluginSkillId[], commandBindings, preparation`，不得保存凭据内容。`commandBindings` 为 `{ id: string; alias: string }[]`；id 是首次 capture 时由宿主为每个 alias 生成并持久保存的 UUID，不是清单字段；同 run 幂等保持、新 run 重新生成，仅在已认证运行快照内解析，不能独立授予权限；preparation 为任务 1 的 `PluginPreparationReceipt|null`，任务 7 准备前为空；config 使用任务 3 的配置类型。
- `PluginSnapshotStore.capture(runId: string, initiatorUserId: string): RunPluginSnapshot`；`get(runId: string): RunPluginSnapshot|null`；`assertGrant(runId: string, pluginId: PluginId): RunPluginEntry`；`release(runId: string): void`。capture 在一个事务里选择当前明确准入说明的包版本、依赖绑定（或显式 null）、个人安装代次、配置及账号 generation，保存快照和 run 包/绑定引用；只有当前执行已启用且固定依赖验证通过时才生成可用 commandBindings。缺 CLI 的说明快照不会在之后补发命令/当前绑定；同 runId 幂等但不同用户拒绝。
- runId 使用稳定 personal requestId；新 admission 留明确可捕获来源，旧无 snapshot 行不能在恢复时获得授权。snapshot 保留 released tombstone，防止 release 后以同 runId 重建授权；accountGeneration（包括 null）、命令集合和资料选择不随 resume/status 改写。
- 当前 native exec 也必须持久关联消费者：provider claim 增加 consumer_request_id 与精确 runtime ticket，intent 增加不可变 consumer_request_id；不复用 operation 专属复合外键。host-only run scope 由 service 的真实 tracked runtime claim/connection 提供，claim/armExec/armOperation/start/readAuthority 在同库事务核验同一 run、捕获账号/安装代次及固定资源。模型、wire、runTag 不能选择 requestId 或资源。Task6 先接通已有 native 路径；Task8 通用路由复用它。
- 终态在任何 await 前提交现有 runtime fence，并取消关联消费者；等待回复/审批不 fence。release 只有在原 owner 的真实关闭或 never-started 证明、runtime 已 closed、没有未关闭 intent/未 release claim（含尚未 arm 窗口）、没有该用户未知旧 exec 消费者时，才原子释放 refs 并写 tombstone。未知断连/重启/取消接受不当作关闭证据；保留原清理 handle 与引用，不新增 supervisor 或旧 owner adoption。
- `recoverPluginReferences(): { missing: PluginResourceSelection[]; retained: number }` 只恢复事实和核验资产，不创建新的进程授权。只有现有 runtime 支持恢复的运行才能恢复执行；否则保留或明确终止，绝不冒认旧父进程 claim。

- [x] **Step 1 — 写失败测试。** `waiting run stays on v1 while new run uses v2`、`uninstall fences captured grant`、`restart preserves cleanup reference`：
  ```ts
  expect(reopened.get(waitingRunId)?.entries[0]?.ref).toEqual(v1.ref);
  expect(freshSnapshot.entries[0]?.ref).toEqual(v2.ref);
  expect(() => reopened.assertGrant(oldRunId, "github")).toThrow();
  expect(await collectUnreferencedPluginPackages()).not.toContainEqual(bindingCleanupRef);
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/plugin-snapshots.test.ts tests/plugin-retention.test.ts`。
- [x] **Step 3 — 保存与释放快照。** dispatch 前持久捕获；`waitingForInput`、暂停回复与可恢复状态不释放；终态且资源关闭确认后才释放。活跃 auth 与账号清理引用按任务 4 的事务维护。全局 disable/remove 只阻止新 capture/auth；旧 run 用原 ref 和 dependencyBindingRef，个人 uninstall/revoke 仍即时拒绝。升级不能删除旧 CLI、脚本或受管理依赖；外部资产每次使用确认捕获的确切路径/期望内容，变化则失败；GC 不删除管理员原始外部文件。
- [x] **Step 4 — 接入任务来源。** 共享 Agent 用发起人；legacy operator/conversation automation 没有可信个人发起人时沿用群固定资源，不猜个人身份；子任务和每次定时触发建立新 snapshot，不继承父运行授权；定时计划原有 Agent 修订语义保持。旧持久任务若从未捕获安装代次，不在恢复时追授，只保留原有可证明兼容能力或给明确插件不可用原因；群固定资源不改走个人关系。
- [x] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/personal-schedule-store.test.ts tests/personal-schedule-host.test.ts`；覆盖全局移除+账号保留、损坏旧包、账号换代不切身份、状态刷新不增加绑定、定时/子任务在卸载后重新触发；实际覆盖 claim-before-arm、arm-before-spawn、spawn 后断连/cleanup_pending、intent 已关闭但 claim 未 release 四个窗口，旧未知消费者阻断释放，以及 waiting/reply 不 recapture。
- [x] **Step 6 — 提交本任务。** 暂存相应文件/变更块；提交 `feat(plugins): freeze run packages and retain lifecycle references`。

## Task 13: Runtime 提供可信的逐运行命令路径（在 Task 6 后、Task 7 前执行）

这是 Task7 的最小依赖前置：已固定的 Runtime 没有 host-only per-run PATH 接口，而且 argv 提前按全局 PATH 解析，不能用模型 environment 或临时改全进程环境实现隔离。本任务只改干净隔离副本的 canonical TypeScript Runtime；VoxLoom 消费与 aliases 物化归 Task7。原有 Runtime 工作目录和并行改动保持不动。

**Files (Flyclaw Runtime):** Create `agent-core/src/in-process/host-process-path.ts` 及针对性 TypeScript tests；Modify `agent-core/src/in-process/index.ts`, `rpc-server/handlers.ts`, `run-submission.ts`, `run-advance.ts`, `capabilities.ts`, `agent-run/governed-assembly.ts`, `tool-execution/live-backends.ts`, `process-backend.ts`、`agent-run/process-control.ts` 及相应测试；必要的 contracts 文档。禁止改 frozen Python 实现。

**Interfaces:**
- `HostProcessPathContext = { readonly runId: string; readonly clientRequestId: string; readonly sessionId: string }` 来自可信 CodingRunRecord；`HostProcessPathBinding = { readonly prependPath: readonly [string]; readonly bindingDigest: string }`，digest 为 `sha256:` 加 64 位小写 hex。
- `HostProcessPathPort.forRun(context: HostProcessPathContext): HostProcessPathBinding|null`；仅通过 optional trusted `InProcessRuntimeOptions.hostProcessPath` 安装，不加入模型/dispatch/RPC 输入。同步回调只读已准备状态；已知插件运行失去权限必须固定错误拒绝，不能 null 降为普通运行。
- Runtime 校验一个已存在规范绝对无链接目录、4096 UTF8 字节以内、无 NUL/CR/LF/PATH delimiter，复制有效值且不泄露回调异常。host 另外核对目录归属/范围、shim manifest 和真实 link/run。配置的 host port 才在实际 capabilities 提供 `runtime.host-process-path.v1`。
- 仅对 `run_command`：先校验模型 env，按 PATH 属性是否存在（包括空字符串）取得 base，再把固定 prefix 置首，并在任何 argv/shell/builtin lookup 之前冻结为 prepared.environment.PATH。所有同步、异步和后台 spawn 共用此路径；process.env 不变。无 port/null 的原行为、skill.run_script 和个人 bootstrap 保持既有语义。
- Runtime 自有的同步启动包装器（perl/setsid）先用宿主环境解析并固定绝对路径，不通过插件或模型的 child PATH 查找。保留原平台选择与 personal bootstrap 语义；覆盖空模型 PATH 和同名包装器 shadow 回归。
- PreparedProcessIntent 的私有记录保存可信 context/prefix/digest 并纳入 fingerprint，反序列化严格保留；每次实际 spawn 前以同一可信 context 重新核对当前 host port 和冻结绑定，失效/变化直接拒绝，不重写 prepared PATH。旧 bound checkpoint 没有当前 host authority 不能降级；reopen 借用当前 context 的 port，丢弃旧 host 的缓存 callback。
- 初版只承诺 run_command 与继承环境的子/后台进程；独立 session-only PTY 不增添运行授权协议。`flyclaw.coding.v3` 与现有 strict submit/tool/PTY DTO 不扩大。

- [x] **Step 1 — RED。** 两个真实临时 executable 目录使用同名 alias；交叉 argv/shell、sync/async/background，观察输出与环境；验证模型 PATH（含空）、prepare 后 ambient 改动、run/client/session 错配、host binding 变更/撤销、审批后失效、恢复和无 port 兼容。拒绝场景观测零 spawn/零 ambient 执行。
- [x] **Step 2 — 实现端口。** 公开 API 经 runtime context、advance 和 governed assembly 传到同一个 prepare/prelaunch 校验链，避免各 spawn 分支重复造规则。不得通过 node_modules 私改、private monkeypatch 或模型参数代替端口。
- [x] **Step 3 — GREEN。** 运行覆盖新增路径与恢复的 TypeScript tests、`bun run typecheck`；按 Runtime AGENTS.md 运行 frozen install、完整 bun test 和有 Aerie 时的 `bun run verify:contracts`，现有失败独立留证。无源码目录仍可运行的最终闭环由 Task11 复核。
- [ ] **Step 4 — 提交并独立审阅。** 在独立 `codex/` 分支提交 Runtime 改动并记录准确 base/head；审阅后刷新/核对 VoxLoom 已安装 Runtime 内容与干净源码完全一致。既有 file 依赖不固定 gitSHA，不能仅凭版本号宣称支持；Task7 校验实际 handle 的 capability。最终两仓库分别按各自 AGENTS.md 双远端提交，保留不同历史，不提前发布过渡态。

## Task 7: 执行器协商、资源准备与通用传输

**Files:** Create `src/executor/plugin-contract.ts`, `src/executor/plugin-resources.ts`; Modify `src/executor/link-server.ts`, `link-protocol.ts`, `link-channel.ts`, `executor-main.ts`, `native-cli-contract.ts`, `native-cli-forwarder.ts`, `native-cli-process.ts`, `native-cli-pump.ts`, `src/runtime/runtime-host.ts`；新增必要的插件 Skill 投影 helper；Modify `src/accounts/personal-tools/service.ts`、`control-store.ts`、`plugin-snapshots.ts`、`native-cli-host.ts` 以接入捕获的快照、独立回执记录和同一命令执行链路；Test `tests/executor-plugins.test.ts`, `tests/executor-link-server.test.ts`, `tests/executor-process.test.ts`, `tests/personal-native-cli-e2e.test.ts`.

**Interfaces:**
- `plugins.support({}) -> { resourceProtocol: 1; commandProtocol: 1 }`；`plugins.prepare({ preparationId, packages }) -> PluginPreparationReceipt[]`；使用现有 RPC 方向约定，父宿主请求执行器准备，命令从执行器请求父宿主。
- `PluginResourceTransfer = { ref: PluginPackageRef; resourcesDigest: string; declaration: { skills: { id: PluginSkillId; description: string; entry: string; resources: string[] }[]; scripts: string[] }; files: { path: string; sha256: string; contentBase64: string }[]; skillIds: PluginSkillId[] }`，均严格校验。父宿主从已验证包构建声明，仅传可分发的 Skills/references/scripts，排除适配器、可执行依赖、凭据与私有路径，拒绝双重声明私有资产为资料来绕过限制。每次请求最多 64 包、总解码资料 16 MiB、单文件 1 MiB；超限明确失败，不部分宣称成功。
- Consumes 任务 1 的 `PluginPreparationReceipt`；资料 digest 使用固定字段 JSON 的 SHA256，绑定按 ID 排序的声明（含 description、排序 resources/scripts）和按 path 排序的 path/sha256 文件清单。接收端由声明推导精确去重文件集合，并校验 skillIds 集合、归属、每文件内容与总 digest；父端只接受与可信预计算值匹配的完整无重复回执集合，并关联当前认证连接和 preparationId。包 digest 仍覆盖全部资产，不能混用，回执不授予命令权限。
- 仅实现插件协议的双方 LinkChannel 实例显式设置 `maxQueuedWriteBytes: MAX_FRAME_BYTES + 4`；发送前核验真实编码后的请求帧不超过原 32 MiB body 上限。保留 64 包、总解码 16 MiB、单文件 1 MiB，严格 Base64，先完整验证再发布，不增加分块协议或扩大旧 schema。
- 旧 strict dispatch 完全保持原状；新 strict plugin dispatch 同时带 `pluginPreparationId` 与有界 `pluginSnapshot` 公共投影（固定 refs/Skill IDs/binding IDs/aliases/receipts，不发送配置、账号数据或本机路径）。准备 ID 只在同一已认证连接解析，并复核确切预期资源；旧协议彻底省略两字段。回执另表按 request/plugin/固定选择与当前连接准备事实保存，不更新 immutable snapshot_json，不把历史回执当重连后的可用性。
- 真实发送前大小校验可使用 `CallOptions.oversizeErrorCode` 的最小内部 opt-in：私有 request ID 分配后解析/编码实际 envelope，仅大小超限在发送前以 `plugin_preparation_too_large` 本地结束，不断开连接；非法 envelope、默认编码与所有原调用语义不变。
- 当前 Runtime 可用独立 wrapper 投影：宿主生成 `SKILL.md` 的 id/name 为 `pluginId:skillName`，保留包声明 description 及原文校验所得触发元数据；原始 entry/references/scripts 按原路径原字节复制到 wrapper 的 `references/package/` 下，wrapper 指引按标准资源读取原正文。一个运行 discovery root 收纳全部投影，核对真实发现的限定 ID 与数量；用户/其他来源重名明确失败。Runtime 的投影冻结摘要和原包 resourcesDigest 分开，不改原插件正文来伪造摘要。
- 消费 Task13 的 `hostProcessPath` 与实际 `runtime.host-process-path.v1` 能力，别名仅供 `run_command` 及其子进程/后台命令；session-only PTY 不宣称支持。路径端口从已验证 run/client/session 取得已物化且不可变的专用 shim 目录，运行等待/回复沿用，新运行不继承；final/取消/断链立即拒绝，文件保留到子进程关闭，避免删除后落入环境中的同名命令。不从模型 env/cwd 或临时修改 process.env 取得授权。
- `PluginCommandRequest = { runRef: string; bindingId: string; argv: string[] }`；`plugins.execute` 返回现有 `NativeCliWireResult`。不允许 request 携带 userId、pluginId、路径、二进制或版本。argv 和输出沿用现有上限。
- 任务 6 entry 的 `preparation` 固定为 `PluginPreparationReceipt|null`；命令就绪由父宿主综合 bridge、依赖、账户与此 receipt 判定，不由执行器的文件存在直接授权。

- [x] **Step 1 — 写失败测试。** `only unknown method selects legacy protocol`、`digest mismatch never advertises docs`、`plugin refusal never falls through`、`namespace collision is explicit`：
  ```ts
  expect(preparation.documentsReady).toBe(false);
  expect(ambientCliSpawnCount).toBe(0);
  expect(legacyDispatch).not.toHaveProperty("pluginSnapshot");
  expect(preparedSkillIds).toContain("github:usage");
  ```
- [x] **Step 2 — 验证红灯。** `bun test tests/executor-plugins.test.ts`。
- [x] **Step 3 — 实现资料准备。** 复用现有 link 的方法注册/错误约定；只 `link_method_unknown` 视为旧版本，不将 timeout、拒绝、缺文件视为兼容。验证传输大小、每文件 digest、精确文件集合与相对路径，写入执行器自己的内容地址目录后返回 receipt；父宿主保存 receipt 后才投影资料。运行分发只发送协商过的字段；新旧 schema 分开解析。
- [x] **Step 4 — 实现命令转发。** 为该运行声明的 aliases 建独立 shim，不占用所有运行共用的三个固定入口；alias 在可信 run snapshot 中解析到 bindingId。继承 cwd/runRef 与真实 link 归属核验。新插件拒绝、卸载、资源缺失、未知绑定均是终止错误；不复用会触发 ambient PATH 的 `personal_binding_invalid` 语义。严格旧 builtin 路由保留，但仍经过任务 8 的安装授权检查。
- [x] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/executor-link-server.test.ts tests/executor-process.test.ts tests/personal-native-cli-e2e.test.ts`；覆盖旧 schema 拒绝额外字段、断链不重放、脚本/正文缺失、越界资源、用户 Skill 重名和各运行 alias 隔离。
- [x] **Step 6 — 提交本任务。** 暂存本任务文件和变更块；提交 `feat(executor): negotiate plugin resources and bound commands`。

## Task 8: common 自动发现与每条执行路径的授权

**生产链路边界：** 本任务实现可信 prepared 资料的 common/Runtime 接收接口与个人任务授权。实际注册用户 Chat 的捕获、认证传递和 worker 接线由任务 14 完成；reader 单测不能算实际 Chat 已可用，完整交付必须包含任务 14。

**Files:** Create `src/skills/plugin-skills.ts`; Modify `src/skills/host-skills.ts`, `connected-account-skills.ts`, `default-provider-skills.ts`, `src/runtime/agent-awareness.ts`, `runtime-host.ts`, `builtin-chat.ts`, `src/accounts/personal-tools/agent-run.ts`, `self-context.ts`（以及必要的 self 协议 DTO）, `src/accounts/personal-tools/channel-guest.ts`, `src/accounts/personal-tools/account-awareness.ts`, `service.ts`, `parent-port.ts`, `native-cli-host.ts`, `src/plugins/command-host.ts`, `src/executor/skills-forward.ts`, `src/aerie/aerie-coding-runtime.ts`, `skills/voxloom-connected-accounts/SKILL.md`; Test `tests/plugin-runtime-awareness.test.ts`, `tests/connected-account-awareness.test.ts`, `tests/agent-awareness.test.ts`, `tests/runtime-builtin-chat-protocol.test.ts`, `tests/personal-native-cli.test.ts`.

**Interfaces:**
- `pluginSkillIndex(snapshot: RunPluginSnapshot): readonly { name: PluginSkillId; description: string }[]`；`readRunPluginResource(snapshot: RunPluginSnapshot, skillId: PluginSkillId, relativePath: string): Promise<string|null>`，只读取经 preparation 确认的本轮资源。
- 无认证命令插件：明确支持固定包声明 `auth: null`，与需要认证但捕获账号为空的插件区分。依据本轮不可变包决定认证方式；无认证 entry 的 accountGeneration 始终为 null。沿用同一安装授权、命令准入、准备回执、共享本机门槛、运行 consumer、claim/intent 与进程清理链路，不创建已连接账号，不用安装代次代替凭据代次，不因后续登录补全旧快照。必要的未连接 bookkeeping 行只满足既有 fence 关系，不是账号授权。
- 在既有 exec intent 内增加明确无认证分支（null generation/accountHash）；旧 intent 缺少判别值仍按需要账号处理。command context/request 的凭据代次和 credentialRoot 可在该分支为 null，使用宿主创建的私有 invocation 工作目录，保留固定可执行文件、环境范围、隔离和正面关闭证明。认证/health/旧业务 operation 不放宽。为此本任务明确包括 `plugin-snapshots.ts`、`control-store.ts`、`native-cli-host.ts` 与 `src/plugins/command-host.ts` 的最小对应调整；无需新 manifest 字段、认证流程或执行器。
- `pluginAwareness(snapshot: RunPluginSnapshot): PluginAwareness`；`PluginAwareness` 为安全 DTO：pluginId、安装/连接状态、documentsReady、命令 alias 或不可用原因，不含 root/digest/配置秘密。
- `PluginCommandHost.execute(runRef: string, bindingId: string, argv: readonly string[], context: { signal: AbortSignal; deadlineAt: number|null }): Promise<NativeCliWireResult>`；可信服务先核对 runRef 的当前连接/原始父宿主归属，单独知道 runRef 或持久 snapshot 不构成能力。

- [ ] **Step 1 — 写失败测试。** 覆盖已安装未连接、未安装、只读 Chat、共享 Agent 两个发起人及新旧命令协议：
  ```ts
  expect(installedButDisconnectedIndex.map(s => s.name)).toContain("github:usage");
  expect(uninstalledIndex.map(s => s.name)).not.toContain("github:usage");
  expect(readonlyChatCommandBindings).toEqual([]);
  expect(oldRunAfterReinstall.reason).toBe("plugin_installation_revoked");
  expect(providerSpawnCountAfterLegacyRefusal).toBe(0);
  ```
- [ ] **Step 2 — 验证红灯。** `bun test tests/plugin-runtime-awareness.test.ts`。
- [ ] **Step 3 — 替换资料供给。** Runtime coding 的全量 `#defaultProviderSkillRoots()` 注入改为本轮安装范围；Chat 的 `completeBuiltinChat` 同时提供 core builtin 和受限插件读取；现有 Agent 自选 Skills 列表不写入插件。保留 `pluginId:skillName` 的来源映射，不能用未限定名称静默替换。匿名普通对话无个人插件状态，Aerie/远端未确认资料时明确不可读/不可执行，不声称本机目录已部署。
- Chat 的插件正文读取采用有界异步 reader 并传递取消；每篇正文最多 256 KiB、当前对话累计 512 KiB，超限显示不可用而非截断；保留既有四篇、两轮及请求边界。可信 prepared 资料映射通过 host-only 上下文供 reader 使用，不新增 wire 路径或当前注册表回退。agent-run/self-context 的状态来自本轮快照，不再根据全局目录存在推断。guest 路径保留 core builtin 且无个人插件状态。固定群资源与发起人个人授权分开。除 nativeCli 外，旧 voxloom.personal-actions 的授权、执行、pre/post/replay、进程内和 HTTP 路径均在 hold/operation/driver 前验证同一捕获权限；不新增另一套业务动作目录。
- [ ] **Step 4 — 接通调用并封闭兼容入口。** 父宿主解析 bindingId，核对 snapshot 的安装代次、账号 generation/身份、固定资产、当前权限和 `#nativeBridgeRefusal` 后才 claim/arm/spawn。`personal.nativeCli`、`personal.authorize`、`personal.execute` 及旧 HTTP 入口全部通过同一核验；旧运行无可证明安装授权则拒绝，不临时捕获新授权。状态刷新只更新状态，不补发命令。授权失败不走 PATH；已启动命令取消返回真实的 cancelled/cleanup_pending。
- 依据设计 §13，旧执行器只保留已证明兼容的原有 builtin 路由；无需其无法提供的新通用准备回执，但仍核验捕获的安装代次、账号、固定资产、bridge、consumer 和原操作授权。通用插件路径始终要求协商和当前准备，不允许调用方选择兼容分支或回退任意插件。HTTP 验证覆盖现有任务 resume/reply/approval 的下游共同权限门槛，不创建不存在的 business execute HTTP 端点。
- 无认证验收使用一个真实 registry/install/snapshot 和固定本机执行路径的 `auth: null` 命令包：无已连接账号且捕获代次保持 null 时监督执行成功；arm 前卸载零 spawn，重装不能恢复旧授权，确认关闭后清理 workspace/claim/引用。对照验证需要认证但原先捕获 null 的包在后来登录后仍拒绝，证明不是绕过账号检查。
- [ ] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/connected-account-awareness.test.ts tests/agent-awareness.test.ts tests/runtime-builtin-chat-protocol.test.ts tests/personal-native-cli.test.ts tests/personal-default-provider-skills.test.ts tests/host-skills-bundle.test.ts`；分别验证卸载、重装、断开、账户换代、全局升级、共享所有者不同、core builtin 仍可用。
- [ ] **Step 6 — 提交本任务。** 暂存本任务文件/变更块；提交 `feat(plugins): supply common skills and enforce run grants`。

## Task 9: 市场 API、通用认证协议与旧接口兼容

**并行实施边界：** 独立工作区先完成 DTO、复用 PersonalHttp 防护的路由与独立 PersonalPluginService；通过私有 AccountHostFor / ExecutionSupport 端口使用已有账号宿主和真实执行支持。Task8 后接入生产 service 与旧委托，并验证实际协议支持。不得由 isLive、旧 builtin 就绪或依赖就绪推定通用插件可执行；全部 Task9 完成仍以真实集成验收为准。

**固定公开契约：** [plugin-marketplace-http-contract.md](2026-10-11-plugin-marketplace-http-contract.md)。Task9 服务端与并行 Task10 客户端使用同一字段、响应及边界；客户端不运行导入服务端模块。

**Files:** Create `src/accounts/personal-tools/plugin-http-contract.ts`, `src/accounts/personal-tools/plugin-http.ts`, `src/accounts/personal-tools/plugin-service.ts`; Modify `src/accounts/personal-tools/http.ts`, `http-contract.ts`, `service.ts`, `src/admin/console/client/core/api.ts`; Test `tests/plugin-http.test.ts`, `tests/console-client/personal-tools-http.test.ts`.

**Interfaces:**
- `PluginCatalogItem = { id: PluginId; display; availability; installation; account: PersonalAccountView|null; activeAuthSessionId: string|null; authKinds: ("browser_authorization"|"device_code")[]; configFields }`；display/configFields 来自任务 1，installation 是任务 3 去 userId 的公共投影（保留 revision，不暴露 grantGeneration）；availability 分开表达全局状态、依赖与执行支持。
- `PersonalPluginService.catalog(userId: string): Promise<PluginCatalogItem[]>`；`setInstalled(userId, pluginId, { installed, expectedRevision, idempotencyKey }): Promise<PluginCatalogItem>`；`configure(userId, pluginId, { config, expectedRevision }): Promise<PluginCatalogItem>`，复用任务 3 的类型；认证调用委托任务 4。
- `activeAuthSessionId` 只从已认证所有者的 `liveAuthSession(userId,pluginId)` 投影，不包含验证码、challenge、链接或回调输入。管理面板重开时 GET 同一会话；失效 ID 只重读状态，不能自动发起新认证。测试关闭/重开仅一次 authorize、另一用户不可见、过期/取消不重启。
- 路由：`GET /api/auth/v1/plugins`；`PUT /api/auth/v1/plugins/:id/installation`；`PUT /api/auth/v1/plugins/:id/config`；`POST /api/auth/v1/plugins/:id/auth`；`POST /api/auth/v1/plugins/:id/check`；`DELETE /api/auth/v1/plugins/:id/account`；`GET/DELETE /api/auth/v1/plugin-auth-sessions/:sessionId`；`POST /api/auth/v1/plugin-auth-sessions/:sessionId/input`，输入 `{ stepId, expectedRevision, value }`。

- [ ] **Step 1 — 写失败测试。** 测试第四 ID、伪造 owner、安装不登录、丢失响应重试、保留授权的已移除包：
  ```ts
  expect(authStartCountAfterInstall).toBe(0);
  expect(catalogForOtherUser[0]?.installation.installed).toBe(false);
  expect(staleMutationResponse.status).toBe(409);
  expect(retainedRemovedItem.account?.state).toBe("connected");
  expect(JSON.stringify(catalog)).not.toContain(platformRoot);
  ```
- [ ] **Step 2 — 验证红灯。** `bun test tests/plugin-http.test.ts`。
- [ ] **Step 3 — 实现会话归属与 DTO。** 从 cookie 认证会话取 userId，拒绝 Authorization header 及多余 owner 字段；变更保留 Origin 与 x-voxloom-account-id 校验。先鉴权再读 body，异步操作后复核会话，响应 no-store；在 PersonalHttp.handle 的前缀分发中注册新路径，避免落入租户代理。目录合并当前全局包与该用户保留绑定，移除包仍能管理授权。安装支持 revision 和 idempotencyKey，配置支持 revision；409/未知结果先重读；认证不盲重放。新 DTO 不沿用 max(3)/提供方枚举/提供方固定认证步骤，所有字段仍有界。客户端在自身目录使用纯 DTO 解析，不运行导入服务端模块；配置/认证元数据不执行脚本。
- [ ] **Step 4 — 迁移旧接口。** 现有 `/api/auth/v1/personal-accounts`、`/api/auth/v1/personal-auth-sessions` 账号/认证请求委托同一服务；旧账号列表在旧 max(3) DTO 校验前明确筛选/投影 a1、github、dws；通用目录保留第四个及更多 ID，不能再维护另一套状态。旧开始认证也要求个人已安装，旧 callback 保留所有校验并映射到当前步骤；不自动安装。check/revoke 对已卸载或全局移除但保留绑定仍可用。
- [ ] **Step 5 — 验证绿灯。** 重跑 Step 2，加跑 `bun test tests/console-client/personal-tools-http.test.ts`；检查角色权限、跨用户 session、step revision、重复安装、配置字段 schema、已卸载清理、清单脚本/私有字段不进响应。
- [ ] **Step 6 — 提交本任务。** 暂存本任务文件/变更块；提交 `feat(plugins): expose personal marketplace and generic auth APIs`。

## Task 10: 紧凑市场与通用账号管理面板

**并行实施：** 按[固定公开契约](2026-10-11-plugin-marketplace-http-contract.md)在独立工作区实现 client 代码、页面测试与布局；不改服务端、包、Runtime 或 Task9 的真实 HTTP 测试。生产代码从第一天使用真实 URL，不加入假数据回退。Task9 完成后合入并执行真实后端验收，届时才标记 Task10 全部完成。生成资源只由该工作区构建产生，主工作区合入时统一重建。

**Files:** Create `src/admin/console/client/features/personal-account/plugin-marketplace.ts`, `plugin-auth-panel.ts`; Modify `src/admin/console/client/features/personal-account/resources.ts`, `working-accounts.ts`, `metadata.ts`, `src/admin/console/client/core/routes.ts`, `src/admin/console/client/app.ts`, `src/admin/console/client/features/personal-tasks/collaboration.ts`, `src/admin/console/client/styles/layout.css`, `src/admin/console/generated.ts`; Test `tests/console-client/plugin-marketplace.test.ts`, `tests/console-client/plugin-auth-panel.test.ts`, `tests/console-client/personal-native-accounts.test.ts`, `tests/console-client/personal-account-layout.test.ts`, `tests/console-client/route-migration.test.ts`.

**Interfaces:**
- `createPluginMarketplace(ctx: FeatureContext): FeaturePage`；`createPluginAuthPanel(ctx: FeatureContext, plugin: PluginCatalogItem): FeaturePage`，沿用现有 feature 的挂载、刷新和 dispose 约定，不创建另一套全局状态。
- “个人资源”中两个轻量视图“已安装 / 插件市场”；路由为 `#personal/accounts`（已安装）、`#personal/accounts/marketplace`（市场）、`#personal/accounts/plugins/:pluginId`（管理）。扩展 parseRoute/routeHash 和 app 的页面参数、replaceSubviewHash；`#workAccounts` 继续跳到已安装。只修改工作账号指引链接，保留 `#account` 的个人登录设置含义。

- [ ] **Step 1 — 写失败测试。** 验证三行卡片目录、第四项自动渲染、安装不发 auth、重新安装复用绑定、移除包清理、旧轮询隔离：
  ```ts
  expect(primaryActionAfterFreshInstall).toBe("连接账号");
  expect(primaryActionAfterReinstallWithValidAccount).toBe("管理");
  expect(authRequestsAfterInstall).toHaveLength(0);
  expect(pageAfterUserSwitch.textContent).not.toContain(previousUserCode);
  expect(renderedProviderBranchesRequiredForFixture).toBe(0);
  ```
- [ ] **Step 2 — 验证红灯。** `bun test tests/console-client/plugin-marketplace.test.ts tests/console-client/plugin-auth-panel.test.ts`。
- [ ] **Step 3 — 实现紧凑目录。** 每行图标、名称、一句用途、状态和一个主操作；沿用当前 content 宽度、padding、字号、按钮，不再出现顶格表单或高大空卡片。按 DTO 渲染配置字段和两类认证步骤；保持真实的不可用原因。卸载说明保留授权，另列断开；全局移除/个人卸载后保留“管理授权”入口。
- [ ] **Step 4 — 接入请求生命周期。** 每次切换用户、路由、插件或销毁面板中止轮询并变更请求代次；调用 scrub 清空即将脱离 DOM 的输入值，不能只 replaceChildren。过期响应不得写回；比较 step id/revision/链接变化，不仅比较 userCode。关闭面板只停止本地轮询，不自动取消服务器认证；显式取消按钮才调用 cancel，重新打开从 owner-only catalog 的 activeAuthSessionId 读取原 session，不从遗留 DOM 或全局缓存恢复验证码。设备码/回调只保存在活动面板内，链接验证后显示；输入防止重复提交；409 或网络结果未知重读，不自动再次登录。普通界面不显示内部目录、digest、generation 或协议错误堆栈；测试空目录、0 个已安装项和第 4 个以上插件，去掉旧 parser 的最少 2 行/最多 3 行限制。
- [ ] **Step 5 — 验证绿灯与实际布局。** 重跑 Step 2，加跑本任务列出的三个现有测试；`bun run console:build`、`bun run console:check`、`bun run typecheck:console`。使用本地 Console，在 1280×800 和窄屏实际检查列表/授权面板、键盘操作、无横向溢出及与其他页的对齐；保存验证截图，生成文件只能由构建产生。
- [ ] **Step 6 — 提交本任务。** 暂存组件、测试、具体样式及生成结果；提交 `feat(console): add compact personal plugin marketplace`。

## Task 14: 注册用户 Chat 的只读插件说明传递

这是 Task8 实施时确认的实际生产接缝：普通 Chat 使用独立 Chat worker，既没有 personal_requests 快照，也没有执行器插件准备通道。仅实现 Runtime reader 不能让实际 Chat 收到说明。本任务补齐已确认的所有 Agent/common 说明能力；不增加命令执行、认证、反向业务 RPC 或个人任务伪造。详见 task-8-chat-producer-preflight.md。

**Files:** Create `src/chat/plugin-documents.ts`；Modify `src/chat/store.ts`、`coordinator.ts`、`worker-client.ts`，必要时 `model.ts`；Modify `src/channels/chat/adapter.ts`、`run-context.ts`、`src/channels/workbench/adapter.ts`、`src/dispatch/dispatcher.ts`、必要的 `src/app.ts` 依赖注入；`control-store.ts` 仅在窄只读组合接口确有需要时调整，保持 personal snapshot 语义；Create/Modify 对应 Chat plugin 集成测试。消费 Task8 最终 prepared scope/reader 接口，不重写资源协议或 common。

**Contracts:**
- 真实 ChatStore 从认证用户创建的 run/initiatorUserId 是唯一发起人来源；guest、匿名和历史上缺少明确 capture 的 run 不获得个人插件。Agent owner、正文、前端请求和转发作者不能选择个人身份。每个新消息和新的 relay 独立捕获，重试不补捕获。
- 在 Chat 自身生命周期中持久化明确的 docs snapshot（包括空快照）以及不可逆的 released/unavailable 状态；固定精确 ref/安装代次/Skill 来源，命令绑定始终为空。不得创建假的 personal_requests/runtime slots，也不打开 worker 可见的父宿主个人库。
- 复用现有 PluginRunSnapshot 安全投影、PluginResourceTransfer、preparePluginResources。通过现有认证的 `/internal/chat/runs` 传递严格的 `{run, pluginDocuments}` envelope；维持旧 ChatRun payload 的受限兼容。envelope 仅含固定包说明及稳定 capture identity，不含宿主路径、配置、凭据或操作授权。拒绝伪造 binding、selection/identity 错配和未知字段，不因准备失败换当前版本或降级放权。
- 保留每文件1MiB、最多64包、解码资源总量16MiB、序列化 envelope32MiB 的有限边界。内部路由扩大请求体上限时，其他公开/普通路由仍保留原边界；检查实际编码 envelope，不能只估计正文。太大或缺失时明确不可用，不截断资料冒充完整内容。
- worker 在自身隔离目录完成校验/准备后，按真实已接收 inbox/correlation 绑定 host-only 资料，dispatcher 注入 Task8 Runtime hook。模型正文、ChannelEvent 和用户输入不能构造此上下文。只允许受限 Skill entry/references 读取；包内脚本保持惰性字节，不能执行或变成读取任意文件的通道。Chat 本文仍遵守256KiB/篇、512KiB/对话及原四篇/两轮边界。
- 静态说明完全传递后属于本轮已有上下文，卸载不能擦除已交付字节；该轮可以继续读取其旧说明。下一轮不再注入。排队尚未首次交付时必须重新验证捕获的安装代次，卸载/重装不能恢复旧绑定；交付结果不明时保守拒绝，不能猜测已收到。所有认证、真实数据访问和命令仍按当前授权即时核验；本任务不提供这些入口。
- 父宿主资料访问不能调用会恢复/过期认证会话的 `PersonalControlStore.open` 创建第二个账号生命周期。复用 `openControlDatabase(..., false)` 的既有 admin 模式，提供最窄的 registry/reference/安装关系读取 facade，或借用实际拥有者已存在的句柄；worker 不得取得它。新增验证：打开/关闭 Chat 资料组件不会使正在进行的认证过期。
- 父宿主用已有 `{kind:'run',id:'chat:'+runId}` 引用固定包，不要求 CLI 或虚构 dependency binding 才能读说明。retain 在 Chat admission 提交前完成；跨库崩溃只可多保留，不能发布无引用快照。恢复/孤立引用回收必须与新 admission 排他协调，不能把尚未提交的活跃 capture 当孤儿删除。持久 release intent/tombstone 后幂等释放；只清理该 Chat owner。
- 接收方复制、准备、读取和取消都有明确生命周期。取消 ack/超时不等于读取关闭；实际取消要传递到 bounded reader/model completion 并停止后续输出。只有对应使用者正面关闭后回收仍在使用的资料，未知状态保留。不得全局删除其他 run 使用的 content-addressed cache。

- [ ] **Step 1 — RED。** 从真实 ChatHttp/ChatStore admission 到认证 worker 和 dispatcher 验证已安装但未连接资料可读、同 Agent 两个注册发起人隔离、guest core-only；不能只手工构造 Runtime input。缺少生产资料交付应产生有意义红灯。
- [ ] **Step 2 — 实现持久捕获与单向交付。** 保留重试/升级后的原 selection，恢复不扫描当前版本补权限。父宿主资源引用与 Chat-owned 状态保守一致；接收方真实准备回执与固定资源匹配。未准备时如实不可用。
- [ ] **Step 3 — 连接 common 并验证边界。** 真实接收 inbox 使用 Task8 hook；commandBindings 与 provider spawn 始终为零。覆盖已交付后的卸载静态上下文规则、未交付卸载/重装拒绝、重启/replay、缺资料/超限、取消中读取及引用清理/孤儿恢复。引用既有资源/reader 单测覆盖，不复制全部矩阵。
- [ ] **Step 4 — GREEN 与独立审阅。** 运行本任务 Chat/worker/coordinator/dispatcher 相关专项、server types 和必要的 existing Chat regression；不重复全套仓库测试。仅提交本任务文件。审阅通过后进入 Task11 完整源码/编译验收；两个真实链路都必须可用，不能将 reader 单测称为生产 Chat 支持。

## Task 11: 第四插件闭环、编译交付与完整验收

**Files:** Create `tests/fixtures/plugins/echo-work/plugin.json`, `auth/adapter.ts`, `commands/adapter.ts`, `skills/usage/SKILL.md`, `cli/echo-work.ts`（均位于该 fixture 包下）, `tests/plugin-marketplace-e2e.test.ts`, `tests/plugin-compiled.test.ts`, `docs/plugins/README.md`; Modify `scripts/build-plugin-packages.ts`, `scripts/build.ts`, `scripts/smoke-compiled.ts`, `skills/voxloom-product-guide/references/configuration.md`、`skills/voxloom-product-guide/SKILL.md`（纠正旧固定三插件摘要）; Test 全套仓库测试。

**Interfaces:** 复用任务 1–10、12–14 的包、CLI、HTTP、认证、resource preparation、实际 Chat 文档交付与 command binding；测试包使用 ID `echo-work`、alias `echo-work`、Skill `echo-work:usage`。模拟认证不访问外网、不读真实账号；初版命令 `whoami` / `echo`，第二版本增加 `summarize`，宿主源码不随新子命令变化。

- [ ] **Step 1 — 写失败闭环测试。** 以管理员 CLI 安装并启用 fixture，用户 A 安装、配置非秘密字段、完成模拟认证、加载 Skill、调用 CLI；B 使用同一 Agent 仍不可用：
  ```ts
  expect(skillNames).toContain("echo-work:usage");
  expect(commandResult.stdout).toContain("user-a");
  expect(userBSpawnCount).toBe(0);
  expect(newSubcommandOutput).toBe("summary: fixture");
  // 公共 broker 先拒绝旧绑定；内部安装代次错误由 Task6/8 验证。
  expect(oldRunAfterReinstall.reason).toBe("plugin_command_refused");
  expect(oldRunAfterReinstall.exitCode).toBe(5);
  expect(oldRunProviderSpawnCount).toBe(0);
  ```
- [ ] **Step 2 — 验证红灯。** `bun test tests/plugin-marketplace-e2e.test.ts tests/plugin-compiled.test.ts`，缺失闭环接线/compiled assets 时明确失败。
- [ ] **Step 3 — 完成单二进制打包。** 内置适配器 TS 编译成无宿主源码路径依赖的 JS 模块，清单统一引用 `auth/adapter.js` / `commands/adapter.js`；静态嵌入 manifest、适配器、基础 Skills、脚本与资源索引，启动后以同一 package-store 物化。管理员目录包必须自带可加载 JS 和声明资产；不要求本机有源码 checkout，不从包自动安装依赖。新增保留进程角色仍遵守 `main.ts` 不加载 CLI/config/plugin 的现有边界。
- [ ] **Step 4 — 完成端到端矩阵。** 从源码与编译二进制分别跑第四插件；删除源目录后仍可加载内置包与已安装包。覆盖 v1 等待/活动认证→启用 v2→新运行、卸载重装旧运行/旧回调拒绝、全局移除后的账号清理、旧执行器拒绝新插件、资料缺失及 alias 冲突。记录三个真实 provider 的既有测试/录制证据；不把模拟通过称为真实服务登录验证。
- [ ] **Step 5 — 更新文档与核对覆盖。** 管理员文档写 install/enable/disable/remove、目录包格式、依赖、不可变版本、清理与兼容限制；隐藏产品 builtin 增补个人市场安装与实际权限规则，不向普通用户输出真实路径。逐项核对下表，不扩大模型/知识库/机器/任意前端范围，不在本任务自动 bump 产品版本。
- [ ] **Step 6 — 完整验证。** 先提交/快照本任务已完成代码，在不含其他未提交改动的隔离校验目录中执行 `bun install --frozen-lockfile`，再运行 `bun run verify`（包含 bun test、typecheck、compile、compiled smoke），另运行 `bun run console:check`。新失败必须修复；既有失败需复现、记录证据及本次影响，不能用局部通过声称 verify 成功。同时核对依赖 Runtime 工作树干净以及 node_modules 与其源文件一致；若外部工作树不满足条件，记录为编译验证阻碍，不清理他人的工作。干净构建与 Runtime 源码/安装包一致性检查照常执行，不关闭 provenance 检查来通过。
- [ ] **Step 7 — 整体审阅及提交。** 新审阅者从规范、身份边界、迁移、旧协议、包资源生命周期和 UI 实测复核；修复后仅重跑受影响检查。提交 `test(plugins): verify marketplace and compiled extension lifecycle`。准备合入时所有任务提交按 AGENTS.md 分别进入 GitLab 历史及 Origin 快照历史，使用明确 refspec，验证两端都有改动；不合并两条历史、不跳过冲突、不包含并行脏文件。

## 规范覆盖与完成证据

| 设计要求 | 实施任务 | 验证证据 |
| --- | --- | --- |
| 全局包与个人安装分离；三个 builtin 市场 | 1–3、5、9–10 | 包/个人数据测试、目录 UI 与安装无认证请求 |
| 现有身份、凭据、绑定和旧链接保留 | 3–5、9–10 | 旧 DB fixture、generation 比对、路由迁移 |
| 声明认证、回调校验、DWS 组织与进程清理 | 4–5 | 原有 provider 测试、迟到认证/撤销竞争 |
| 发起人归属、卸载即时拒绝、重装不复活 | 3–4、6、8 | 双用户共享 Agent、新旧协议拒绝与零 spawn |
| 固定版本、等待/认证/清理持久引用 | 2、4、6 | 重启/并发 GC、旧包损坏与原子切换 |
| common 索引、按需资料、能力边界 | 5、7–8、14 | 真实 Chat/coding/Aerie、断开可读、未安装不注入；已交付静态说明的生命周期 |
| 执行器准备、旧协议兼容、无 PATH 越权 | 7–8 | digest/缺文件/unknown-method/legacy e2e |
| 真实状态、错误诊断与界面清理 | 5、9–10 | DTO 脱敏、并发请求、用户切换与布局截图 |
| 第四个插件与新 CLI 子命令不改宿主 | 11 | 安装→认证→Skill→CLI 的源码/二进制闭环 |
| 发布验证与双远端 | 11 | verify 原始结果、审阅记录、两端提交记录 |

## 计划自检与执行交接

- 范围自检：设计 1–10 节均映射到上表；自定义包安装 UI、远端凭据传递、业务动作包装、个人版本管理均不进入任务。
- 接口自检：任务 1 定义包类型，任务 3 定义安装代次，任务 4 定义认证步骤，任务 6 定义运行快照，任务 7 产生并验证任务 1 定义的准备结果；账号 generation 与安装 grantGeneration 独立，后续任务不得混用。
- 评审焦点自检：五类失败分别落到任务 3/9、4/6/8、2/6、7/8、7/10，均有可观察断言；不以测试状态对象代替实际零 spawn/无副作用证明。
- 本计划验证只检查文档、路径与规范覆盖；所有产品测试与命令属于后续实施步骤，尚未运行。

建议采用 **Subagent-driven**：原 11 个任务及三项明确接缝修正跨账号授权、进程和旧协议，逐任务实现与独立审阅更容易及时发现边界遗漏。也可选择 **Native**，由当前会话依次实现，最后统一独立审阅。用户已确认采用此方式，进入产品代码实现。
