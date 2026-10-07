# 原生 DWS/a1 与本人执行环境 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 通用任务 Agent 默认拥有完整 DWS/a1 skills，并通过原有进程工具使用本人账号运行原生 CLI。

**Architecture:** LLM 在 agent-loop 中用 skill/help 和执行结果自主 steer。外围只接好可信调用者、本人认证环境、进程生命周期和输出；不做逐命令 manifest、业务动作映射或效果分类。

**Tech Stack:** TypeScript、Bun、Runtime 公共进程执行能力、DWS/a1 CLI、现有 executor link 与执行隔离。

**Spec:** `docs/superpowers/specs/2026-10-07-personal-agent-knowledge-design.md`。

## Global Constraints

- 完整默认 skills；无配置在调用处报错，不隐藏产品能力。
- 发起人账号不能变成 Agent owner/管理员账号；共享执行账号不能集中持有多人的认证文件。
- 通用 exec 的现有授权继续有效；不新增业务命令分类器。
- 保留原生 stdout/stderr/exitCode，脱敏凭据；取消、超时、父进程退出清理复用现有能力。
- 不依赖当前 Codex 进程的 HOME 或临时安装目录。保持跨部署可配置。
- 逐片验证、保留无关文件；落地提交按 AGENTS.md 双端发布。

## Review Focus

本人认证目录的实际可达性；A/B 并发隔离；原生输出中的凭据脱敏；子进程取消；默认包在执行账号中可读。以下三片覆盖这些回归。

## C1：原生进程入口与本人认证环境

**Inspect:** `executor-main.ts`、Runtime 公共进程后端、`provider-environment.ts`、`credential-dirs.ts`、`provider-runner.ts`、`process-host.ts`。

- [ ] 只读验证当前通用 exec 实际在哪里运行，DWS/a1 如何定位认证配置；明确本人环境在哪一侧可达。选择直接隔离执行或透明进程传输并记录证据；不以业务命令映射解决进程边界。
- [ ] 针对选定路径先写 `tests/personal-native-cli.test.ts`：真实子进程获得本人目录、A/B 不串账号、其它用户目录不可读；stdout/stderr/退出码保留；缺 CLI/缺认证可解释；取消清理子进程。运行确认 FAIL。
- [ ] 最小接线：若既有 Runtime 后端足够，直接供给正确环境；否则增加 `src/executor/native-cli-process.ts`，只提供透明 spawn(argv)/output/wait/cancel 传输。路径及认证 root 来自宿主绑定，不来自模型身份声明。通用 shell 可访问范围由隔离边界负责。
- [ ] 重跑本片及现有进程/边界测试，PASS 后提交。不复制管理员登录态，不放宽管理员 home 权限。

## C2：完整默认 skills

**Files:** `src/skills/default-provider-skills.ts`（新增或复用等价模块）、`runtime-host.ts` 的 skill scope 合并、执行器部署配置；Test `tests/personal-default-provider-skills.test.ts`。

- [ ] 核验完整 DWS 多产品 skill 包和 a1 skill 的实际来源/版本/文件清单；不猜包 ID。
- [ ] 写失败测试：skills=[] 的新/旧通用 Agent 都能读完整目录与 references；没有登录也可读；自定义 skills 保留；缺文件明确报告部署问题。运行确认 FAIL。
- [ ] 固定版本供给到执行器可读目录，合并默认 scope，按需读正文；保持原生 CLI 使用方式，不改写成一套自定义业务工具。
- [ ] 默认包可发现功能，CLI help 可补充细节；a1 的 repo/CI 路径可发现。认证指引指向本人配置入口。
- [ ] 本片与既有 skill scope 回归 PASS 后提交。

## C3：真实验收与删除旧包装

**Files:** `tests/personal-native-cli-e2e.test.ts`；现有 `actions.ts`、`dws-driver.ts`、`runtime-catalog.ts` 等只在替代路径通过后做清理；更新试用手册。

- [ ] 先写端到端测试：真实 executor 子进程通过通用 exec 调用原生假 CLI，至少一个不在旧固定动作表里的命令成功；网页/钉钉都回传原生结果；缺认证、无权限、非零退出码有具体原因。运行确认 FAIL。
- [ ] 接通阶段与结果回传，复用已有 streaming。CLI 调用视为访问本人受保护环境，由可信边界设置会话可见范围，不能靠模型自报“没有私人内容”。
- [ ] 在用户授权的真实 DWS 多产品、a1 repo/CI 场景验收；真实写操作依现有确认约定。未实测项明确记录，不伪造覆盖结论。
- [ ] 新入口正常后删除重复的固定动作业务实现；仍需兼容的旧 API 只做薄转发，历史任务可查看。结束旧目录对能力范围的限制。
- [ ] `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`、`bun run verify`；双端提交。失败如实记录。

**完成定义：** LLM 能使用原生 CLI 的任意已授权功能，外围正确提供本人环境与进程结果；完整 skills 默认可读。无需每增加一个 CLI 子命令都修改 VoxLoom。
