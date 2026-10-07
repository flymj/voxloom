# 通用 Agent 默认完整 DWS / a1 Skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通用任务 Agent 默认拥有完整 DWS 和 a1 skills，完整业务 CLI 调用使用本人账号；未配置或调用失败时明确解释并给出修复入口。

**Architecture:** 版本固定的完整 skill 包进入执行器 scope，业务调用经已认证 link 到宿主 provider broker，宿主按本人身份运行 CLI。现有六个 personal_tools 动作保留兼容，但不限制新入口的业务范围。a1 优先覆盖代码平台能力，只有一个 a1 账号配置入口。

**Tech Stack:** TypeScript、Bun、Runtime skill scope / host capability、现有 PersonalProcessHost 和个人账号存储、DWS / a1 CLI。

**Spec:** `docs/superpowers/specs/2026-10-07-personal-agent-knowledge-design.md` 的“默认完整 DWS / a1 skills”。知识库装载接线见同日 personal-agent-knowledge 计划 K6，本计划不重复实现。

## Global Constraints

- 完整 skill 默认可见；未配置不隐藏 skill、不降为三个动作。
- Skill、CLI 安装、账号登录、目标系统权限分别检查并分别报错。
- 账号来自任务发起人；不能借管理员/Agent owner 登录态；读写都覆盖，写操作沿用本人确认。
- argv 用结构化数组，由宿主选择固定 executable 与 credential root；不接受模型覆盖账号目录、环境中的认证参数或 shell 片段作为 broker 身份。
- CLI/skill 版本固定且覆盖匹配。新增版本需重跑目录覆盖测试，未知操作明确报“版本/协议不支持”，不能当作登录问题。
- 不在聊天中索取 token、密码或私钥。保留旧动作/已有 Agent 配置。按 AGENTS.md 双端提交。

## Review Focus

1. 全目录而非少数 demo 命令：P1/P5。
2. 同时调用两个用户的工具不串登录态：P2/P5。
3. 缺配置、登录失效、权限不足、协议缺口不能统一吞成 failed：P2/P4。
4. 写命令分类不能仅依命令名猜测，未知效果不能绕过确认：P1/P3。
5. 默认包在独立执行账号中确实可解析：KB 计划 K6/P5。

## P1：完整包、CLI 目录与 a1/acode 等价核验

**Files:** Create `src/accounts/personal-tools/provider-command-manifest.ts`; Test `tests/provider-command-manifest.test.ts`; document `docs/verification/2026-10-07-dws-a1-command-coverage.md`。

**Interfaces:** `ProviderCommandManifest={provider,cliVersion,skillVersion,commands}`，每项包含调用参数 schema、读/写/本地配置效果、认证需求和确认策略。通过固定 CLI 的 schema/help 与完整 skill references 构建，不能只把当前 actions.ts 改个名字。

- [ ] 固定两个完整产品包来源、版本及文件清单；真实 source/package ID 必须读取安装目录或官方 skill registry 的元数据确认，不凭名字猜测，不以删 reference 的方式“简化”。
- [ ] 写失败覆盖测试：全部业务叶子命令有 manifest；遗漏任一 skill 描述命令失败；效果不明的命令不能被判成读。
- [ ] 核验 `a1 repo`（已确认有 branch/file/mr/comment 等）及 CI/build/release 与旧 acode 动作的等价性；记录差异，映射已验证项。缺失项明确报协议未接通，不强迫用户新增 acode 配置。
- [ ] 测试先 FAIL，再实现索引与 schema 校验；PASS 后提交本片。

## P2：完整 DWS/a1 的本人账号运行环境

**Files:** Extend `provider-runtime.ts`, `provider-environment.ts`, `credential-dirs.ts`, `provider-runner.ts`, `process-host.ts`; Create `a1-auth.ts`, `a1-driver.ts`; Test `tests/personal-a1-auth.test.ts`, `tests/personal-provider-isolation.test.ts`。

**Interfaces:** `ProviderRuntime.readiness(userId)`、`ProviderRuntime.invoke(userId,command,signal)`；用户 ID 来自宿主运行绑定。返回固定错误码与受控诊断。

- [ ] 先写失败测试：没装 CLI、没配账号、登录过期、远端权限不足分别报错；A/B 并发只读各自凭据；撤销/取消后子进程终止；不可读其它账号 root。
- [ ] 对 a1 核实真实 auth/config 接口和 CLI 子进程需求，仿照 DWS 受监督进程生命周期实现；配置入口统一 a1，不复制操作者现有登录态到用户账号。
- [ ] DWS 扩展沿用本人隔离目录与 binary 验证；a1 同样固定 binary/版本、截止时间、输出上限、父进程退出清理。无法支持的平台明确报告环境不支持。
- [ ] 测试 PASS 后提交本片；真实登录由用户在配置入口完成，未登录不影响 skill 可读。

## P3：结构化全业务调用与写确认

**Files:** Create `provider-invoke-protocol.ts`, `provider-invoke-port.ts`, `src/executor/provider-capability.ts`; Modify link 协议及执行器 provider 注册；Test `tests/personal-provider-invoke.test.ts`。

**Interfaces:** `providers.invoke({provider:'dws'|'a1',argv:string[]})`；宿主捕获 run/user，依据 P1 manifest 解析动作、认证及效果；返回有界结果或固定错误。保留旧 personal_tools action 映射。

- [ ] 先写失败测试：覆盖目录中的读命令、写命令和多级命令；伪造账号/config/env/运行身份拒绝；写命令等待本人确认；读命令不因完整包而要求无关授权。
- [ ] 实现 link 的受监督调用，复用取消、期限和账号绑定。需要登录或改变本地认证状态的命令引导既有账号管理流程，不让任务改写其它人的登录态。
- [ ] 不把 shell 任意执行当作 provider broker；完整业务目录通过 manifest 对应真实 CLI，未接通操作显式报告 unsupported，并保留 skill 说明。
- [ ] 通过覆盖矩阵和确认回归测试后提交本片。

## P4：默认说明适配、错误与 streaming

**Files:** Modify 默认产品包执行适配层、run-events 阶段投影和 personal 任务错误映射；Test `tests/personal-provider-diagnostics.test.ts`。

- [ ] 先写失败测试：完整 skill 可发现业务功能并选择 provider 入口；readiness 不可用时输出配置入口；401/403/超时/协议缺口分别可辨认；错误不含凭据。
- [ ] skill 的完整功能说明保留，只把执行方式适配到本人 provider 入口，不能剪掉产品能力。按需加载 references，不一次注入全部正文。
- [ ] stage 使用固定执行阶段；Trace 记录 provider/命令类别/结果码，默认不写私人结果和认证材料；可恢复读错误按受控策略重试，写操作不能盲目重跑。
- [ ] PASS 后提交本片。

## P5：覆盖与真人验收

**Files:** Create `tests/personal-default-providers-e2e.test.ts`; Update 覆盖矩阵与单用户试用手册。

- [ ] 使用真实执行服务子进程与假 CLI 覆盖全部业务 manifest 的路由/效果，不能用三个成功 demo 宣称完整。
- [ ] 网页/钉钉通用 Agent 的默认完整 skill 均可读；无配置明确报错；DWS 与 a1 账号独立；代码操作只有 a1 配置；已有 acode action 映射不回归。
- [ ] 真人验收选择用户授权的 DWS 业务和 a1 仓库/CI 操作，写操作独立确认；未跑的业务标记未实测，不把 mock 当作远端验证。
- [ ] `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`、`bun run verify`；双端提交，记录任何检查失败。

**完成定义：** 完整 skill 默认部署、完整业务目录有可调用路由、本人认证正确、写确认正确、失败可诊断且关键真人链路通过；单纯加说明或仅暴露旧六个 action 不算完成。
