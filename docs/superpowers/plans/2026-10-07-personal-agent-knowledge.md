# 通用个人 Agent 知识库接入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 不自动委派；需要委派时按用户授权执行。

**Goal:** 让网页和钉钉发起的通用个人任务通过独立执行服务读取已授权、已绑定的 KnowLoom KB，返回有来源的答案及可诊断错误。

**Architecture:** 宿主固定任务的 KB 范围与本人授权，执行器以 host capability 经已认证 link 请求宿主的有界、只读 MCP broker。沿用现有多源与共享供给、用户事件流和私有投递规则；不把账号 coordinator 或上游 token 搬到执行账号。

**Tech Stack:** TypeScript、Bun、Zod、现有 Flyclaw Runtime host capability、KnowLoom HTTP MCP、VoxLoom executor link。

**Spec:** `docs/superpowers/specs/2026-10-07-personal-agent-knowledge-design.md`。

## Global Constraints

- 首片只有 list/search/fetch；不启动 KnowLoom，不增加知识库写操作。
- 绑定来自捕获的 Agent 修订；调用者来自宿主已验证任务身份；不采信 executor/model 指定的账号。
- 集合按 Spec 三方交集判定，只缩不扩；跨 owner 的 self 必须经明确共享供给，不回退 owner token。
- query 1–4096；limit 1–20 默认 10；maxChars 1–100000 默认 16000；响应 JSON ≤256 KiB；超时 ≤30 秒且不超任务时限；每任务并发 ≤2。
- 读取放行前标记受保护数据，私有投递规则与用户事件流适用；事件/Trace 不输出 token 或原文。
- 不新增开关要求普通用户手动为每个 Agent 配个人账号；内置说明不等于凭据或授权。
- 不改 Runtime 私有 API，不复制 Python 实现。代码依赖 Runtime 公共 host capability。
- 保留无关脏文件。每片独立验证/提交；落地提交必须按 AGENTS.md 在不同历史上 cherry-pick 并推送 GitLab master、Origin main。

## Review Focus

1. 同名 self/下发/用户自建 KB 不串源：K1/K2。
2. Agent owner 与任务 caller 不同，不能借管理员 token：K1/K5。
3. 读取排队或上游执行期间撤权，返回前拒绝：K2/K4。
4. 长期会话后续任务不能复用前一任务授权，提问续跑不能扩权：K3/K4。
5. 完整 skills 始终可见，未配置时调用明确报错且不借用宿主登录态：K6。

## 文件与责任

| 文件 | 责任 |
|---|---|
| 新 `src/accounts/personal-tools/knowledge-protocol.ts` | 严格参数、结果、固定错误码与宿主调用端口 |
| 新 `src/knowledge/task-knowledge-authority.ts` | 捕获任务绑定、源身份归一化、交集与撤权复查 |
| 新 `src/knowledge/task-knowledge-port.ts` | 有界只读 MCP 调用、取消、引用元数据、重试 |
| 现有 `knowledge/knowloom-scope-server.ts`、`scope-mcp-transport.ts` | 抽取复用的白名单校验/有界传输，不削弱既有 installation scope |
| 新 `src/executor/knowledge-capability.ts` | Runtime host 工具定义、已认证 link 调用 |
| 现有 `executor/link-protocol.ts`、`link-server.ts`、`executor-main.ts` | 能力协商、运行绑定、知识库调用传输与注销 |
| 现有 `personal-tools/service.ts`、`agent-run.ts`、`admin/console-server.ts` | 宿主 port 注入、授权捕获、去掉忽略分支、生命周期与可见范围 |
| 新 `skills/default-provider-skills.ts` | 默认完整 DWS/a1 包的版本化 scope 与知识库指引 |

所有新增名称为本计划拟定接口，不宣称代码已存在。开始前核对同一文件是否由其它计划新增；重用同职责实现，避免平行模块。

## K1：任务知识库授权与协议

**Files:** Create `knowledge-protocol.ts`, `task-knowledge-authority.ts`; Test `tests/personal-knowledge-authority.test.ts`。

**Interfaces:** `KnowledgeOperation = 'list'|'search'|'fetch'`；`TaskKnowledgeIdentity={userId,requestId,agentOwnerId,agentId,agentRevision,installationId?,epoch}`；`TaskKnowledgeAuthority.capture(identity,bindings): TaskKnowledgeGrant`；`grant.check(kbRefs): void`、`grant.revoke(): void`。Grant 内保存真实源身份与捕获版本，不写入 executor 输入。`KnowledgeExecutionPort.invoke(operation,args,{signal}): Promise<KnowledgeResult>`、`close(): void`（幂等 revoke、取消在途读取）。

- [ ] 写失败测试：`self KB resolves relative to owner`，owner/caller 同名 KB 返回不同规范源；`caller cannot inherit owner credential` 无共享时 denied；`new grants do not expand captured scope` 新增供给不扩大旧任务；空绑定 list 空、search not_bound。
- [ ] 运行 `bun test tests/personal-knowledge-authority.test.ts`，确认缺失实现导致 FAIL。
- [ ] 实现 strict Zod 的参数/结果及 Spec 上限；用已有 Agent 绑定、源目录和共享供给计算三方交集；不从 telemetry 或自由文本推断身份。与已有知识库用户组方案发生权限语义冲突时，明确报 denied，不加入隐式 owner 委托。
- [ ] 同一命令 PASS；复用 `tests/knowledge-federation.test.ts`、`tests/knowledge-visible.test.ts` 证明旧源规则未回归。
- [ ] 仅提交本片文件：`feat(knowledge): capture personal task knowledge authority`。

## K2：宿主受限 MCP broker

**Files:** Create `task-knowledge-port.ts`; Modify `knowloom-scope-server.ts` / `scope-mcp-transport.ts`（只抽取必要公共 helper）；Test `tests/personal-knowledge-port.test.ts`。

**Interfaces:** `createTaskKnowledgePort({grant,sources,markProtectedRead,deadlineAt}): KnowledgeExecutionPort`。只支持上游 list_kbs/search/get_document 所需的只读调用；来源解析复用现有源机制，凭据只在宿主。

- [ ] 写受控 MCP 失败测试：search 返回真实引用、fetch 只读取指定 KB；未授权 documentId 不进入上游；同名源分开；上游响应中含 token 字段被剔除；超长结果按协议处理；临时网络失败重试一次，401 不重试。
- [ ] `bun test tests/personal-knowledge-port.test.ts` 先 FAIL。
- [ ] 实现有界调用、每任务 2 并发、30 秒/剩余任务时限、signal 取消；上游返回前再次 `grant.check`。只列授权 KB、只路由授权源，禁止全量租户 token 兜底。结果引用来自上游元数据。
- [ ] 增加 `revoked while awaiting upstream` 和 `source generation changes during fetch`：即使已有响应也不释放正文；等待队列取消不启动 MCP。`markProtectedRead` 必须先于实际读取。
- [ ] 运行本片测试及 `bun test tests/knowledge-federation.test.ts tests/run-knowledge-scope.test.ts`，PASS 后提交 `feat(knowledge): add bounded personal task MCP broker`。

## K3：执行 link 与 Runtime host capability

**Files:** Create `knowledge-capability.ts`; Modify `link-protocol.ts`, `link-server.ts`, `executor-main.ts`; Test `tests/executor-knowledge-capability.test.ts`。

**Interfaces:** link dispatch 的宿主选项新增 `knowledge?: KnowledgeExecutionPort`，通过已有 runRef 绑定，不传 port/凭据到 wire。能力协商新增版本化知识库支持项；工具暴露 `knowledge.list/search/fetch`，模型只传本协议参数；运行身份由宿主闭包查表。

- [ ] 写失败测试：伪造 runRef/caller 被拒；没有知识库 port 的运行不注册可调用工具；相同执行会话内两个任务授权不串；取消/断链/结束后 invoke 拒绝。
- [ ] `bun test tests/executor-knowledge-capability.test.ts` 先 FAIL。
- [ ] 仿照 `machine-capability.ts` 使用公共 host capability 注册并复用 link 请求/取消机制；同一 run 的机器与知识库 provider binding 必须合并，不能覆盖。修改 sanitize 的可信派发路径，不让输入自带 hostCapabilityBinding 扩权。
- [ ] 新旧版本兼容：无 KB 的旧 executor 任务正常；有 KB 但 executor 不支持时明确 knowledge_unavailable，不能忽略绑定继续给“无资料”答案。旧 Console 不注册知识库 port，新 executor 不自动直连。
- [ ] 测试 PASS，并运行机器 capability/link 回归；提交 `feat(executor): expose run-bound knowledge tools`。

## K4：个人任务接线、续跑与失败说明

**Files:** Modify `service.ts`, `agent-run.ts`, `console-server.ts`; Test `tests/personal-knowledge-service.test.ts`。

**Interfaces:** PersonalToolsService options 新增 `knowledge?: (identity:TaskKnowledgeIdentity,bindings:readonly string[])=>KnowledgeExecutionPort`（内部封装 capture）；在任务捕获修订后创建，完成/取消/断链时调用 port.close()，由 port revoke grant。由 executor capability 提供工具，不依赖执行器账号的 MCP coordinator；传入 Runtime 的 knowloomKbs 仍不得变成非空未受支持 coordinator 请求。

- [ ] 写失败测试：配置 KB 的任务获得 broker 工具，已验证调用返回文档；不再有“忽略 N 个 KB”成功路径；无绑定不改变原通用运行；两次提问续跑范围相同，每次仍复查权限。
- [ ] `bun test tests/personal-knowledge-service.test.ts` 先 FAIL。
- [ ] 去掉现有忽略警告的处理方式，区分“工具已接入”和“requested KB unavailable”。依 Spec 明确错误：配置 KB 但缺源/授权/版本支持时终止并解释，不让模型把系统断路说成用户未登录。
- [ ] 记录脱敏 `knowledge.ready/call.started/call.completed/call.failed`；用户 stage 为固定检索/读取文案，不写 query 或正文；read 放行更新可信会话保护位，复用现有 streaming 受众规则。
- [ ] 取消、完成、失败、账号停用和撤权清理端口；恢复运行的语义沿用既有行为，不添加自动重放读取已结束任务的功能。
- [ ] 测试 PASS，提交 `feat(personal): connect bound knowledge to general agent runs`。

## K5：网页/钉钉真实执行链路验收

**Files:** Create `tests/personal-knowledge-e2e.test.ts`; Modify `docs/trial/SINGLE-USER-TRIAL.md`。

- [ ] 先写执行服务子进程 + 受控模型/MCP 的失败测试：网页和钉钉同一语义，搜索 → fetch → 返回真实 citation；绑定二者之一则另一 KB 不可读；发起人与 Agent owner 不同仍正确授权。
- [ ] `bun test tests/personal-knowledge-e2e.test.ts` 先 FAIL。
- [ ] 补齐必要接线；群回归：受保护 KB 内容不在群 stream/结果，固定状态可见，私发本人；访问其它 user/run、KB ID 猜测、取消与中途撤权均拒绝。未共享 owner-self KB 给出可诊断失败。
- [ ] 运行 K1–K5 测试、知识库既有测试、个人任务/streaming 回归，类型检查；更新手册的管理员绑定、本人授权和排障步骤。
- [ ] 可选真实验收仅用用户指定的已授权测试文档：提出内容问题、确认引用可追溯，确认 Trace 没有正文/凭据；未取得真人文档时记录“待真实验收”，不宣称已验证。
- [ ] 提交 `test(knowledge): verify private agent knowledge end to end`。

## K6：默认完整 DWS/a1 skill 装载

**Files:** Create `src/skills/default-provider-skills.ts`; Modify `agent-run.ts`, `executor-main.ts`, `runtime-host.ts` 的 skill scope 组装；Test `tests/personal-default-provider-skills.test.ts`。

**Interfaces:** `defaultProviderSkillScope({packageVersions}): SkillScope`；`mergeProviderSkillScope(defaults,selected): SkillScope`。版本固定的 DWS 全产品包与 a1 完整包由部署供给，不从操作者的 Codex 私有目录临时读取；协议不得接受模型指定的宿主路径。完整真实 provider 调用见下一独立计划，不混入 KB broker 实现。

- [ ] 写失败测试：新建及已有通用 Agent 在 skills=[] 时都可发现 DWS 全产品目录与 a1 完整目录；账号没配置也仍可读这些 skill；自定义 skills 保留；缺包显式报部署问题，不能悄悄变成三动作提示。
- [ ] `bun test tests/personal-default-provider-skills.test.ts` 先 FAIL。
- [ ] 部署固定版本、完整 references/子 skills 并合并 scope；按需读取，不把所有正文一次塞进 prompt。不修改 Agent 修订，也不要求每个 Agent 手选开关。
- [ ] 注入本人账号执行入口及 readiness/报错说明；未配置时工具返回明确错误，不能隐藏产品能力。业务 CLI 操作通过 provider broker；写操作沿用本人确认。
- [ ] 明确验证执行账号确实读得到包文件，且读不到账号凭据；运行 K6 与原 AgentSkillStore 回归，PASS 后提交 `feat(agent): load complete default DWS and A1 skills`。

## 完成检查与 a1 后续

- [ ] `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`；涉及 binary 的本计划还运行 `bun run verify`。记录真实失败，不把 focused pass 等同全量通过。
- [ ] 逐条核对 Review Focus 和 spec 验收；双端提交，确认双方各自分支包含本片；必要时编译重启用户服务，不自动改系统级安装。
- [ ] 知识库实现后执行 `docs/superpowers/plans/2026-10-07-default-dws-a1-skills.md`，接通完整 DWS/a1 provider；代码能力归入 a1，保留旧 acode action 兼容。只有 skill 可见、只有六个固定动作或只有账号配置均不是完整接通。

**交付判断：** 知识库“配置有了”不算完成；两个入口的真实 executor 链路读到授权内容、引用正确、失败可解释、撤权与受众测试通过才算实现完成。当前本文是计划，所有实施框保持未勾选。
