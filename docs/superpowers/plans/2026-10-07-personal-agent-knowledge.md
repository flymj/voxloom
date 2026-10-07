# 通用个人 Agent 原生知识库 MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 网页/钉钉个人任务的独立执行服务能使用 Agent 已绑定、本人获准的知识库原生 MCP。

**Architecture:** 只做 visibility 与运行接线。复用现有 KnowLoom 多源、作用域代理和 Runtime MCP 目录；父进程建立可信运行授权，执行器使用受限端点。LLM 自主选择原生 MCP 检索/读取工具，不增加 knowledge.list/search/fetch 包装。

**Tech Stack:** TypeScript、Bun、Runtime MCP scope、KnowLoom HTTP MCP、现有 executor link。

**Spec:** `docs/superpowers/specs/2026-10-07-personal-agent-knowledge-design.md`。

**2026-10-08 实施状态：** M1/M2 接线与 M3 输出保护已完成专项验证；真实用户知识库验收、完整发布验证尚未完成。用户级 token 长期保存在本人帐号下，每个任务自动取得临时执行凭证，后续任务无需重新登录。详见 [执行与验证记录](2026-10-08-personal-knowledge-execution.md)。

## Global Constraints

- 不启动 KnowLoom；不复制账号源 token/数据库到执行器。
- 绑定取捕获的 Agent 修订；调用者来自可信入站身份；跨 owner 的源身份不误解析成 caller-self。
- 复用现有源/KB 授权和撤权，不引入另一套共享权限系统。群 Agent 的绑定与身份由管理员固定。
- 不逐个包装 MCP 工具、不新增检索业务协议；沿用原生工具目录、参数和结果。
- 运行 endpoint、授权清理、取消和输出可见范围由宿主控制。
- 每片验证、保留无关文件、按 AGENTS.md 双端发布。

## Review Focus

跨账号同名 KB；撤权发生在上游请求中；长期会话混用运行授权；空绑定普通任务；知识库内容进入群输出。三片均需回归。

## M1：复用 scope，提供可信任务授权

**Files:** `knowledge/run-knowledge-scope.ts`、`knowloom-scope-server.ts`、`scope-grants.ts`、知识库源/供给解析；Test `tests/personal-knowledge-scope.test.ts`。

- [x] 阅读现有代理，核对哪些校验绑定 installation、哪些可直接用于个人任务；选择最小任务身份扩展，不伪造 installation。
- [x] 写失败测试：只见绑定且获准 KB；owner-self 与 caller-self 同名不串源；无共享不能借 owner token；中途撤权/源变化拒绝；新增授权不扩旧任务。运行确认 FAIL。
- [x] 扩展现有 scope 的可信任务授权入口，结果仍为原生 MCP scope 与受限 endpoint；使用现有多源路由、有界请求、撤权检查。端点无效时返回明确失败。
- [x] 本片及原知识库 scope/federation 测试 PASS 后提交。

## M2：独立执行器 MCP scope 接线

**Files:** `executor/link-protocol.ts`、`link-server.ts`、`executor-main.ts`、`runtime/runtime-host.ts`、`personal-tools/service.ts`；Test `tests/personal-knowledge-executor.test.ts`。

- [x] 写失败测试：真实 executor 能通过 Runtime 原生 MCP 目录发现工具、调用受限知识库；伪造 scope、访问其它任务 endpoint 拒绝；取消/结束/断链失效；提问续跑保持原授权。运行确认 FAIL。
- [x] 父进程准备受限 endpoint，经可信 dispatch 供给运行；执行器仅配置本运行 MCP。宿主上游 token 不出界。使用 Runtime 公共 scope 协议核验实际返回的 Run，不修改私有 Runtime 数据结构。
- [x] 替换 `service.ts` 当前“忽略 KB”分支：有绑定则接线或明确失败；无绑定仍正常运行。旧版本缺支持时解释不兼容，不静默略过。
- [x] 生命周期复用 existing task/scope 清理；同一会话的新任务自动按本人现有权限取得新凭证，不复用旧任务已作废的凭证。测试与 executor/link 回归 PASS 后提交。

## M3：输出、引用与真实验收

**Files:** `tests/personal-knowledge-e2e.test.ts`、现有用户事件流的可见范围接线、单用户试用手册。

- [x] 写失败端到端测试：网页/钉钉同一路径；模型自行检索/读文档并引用 fixture 来源；无绑定普通任务不变；跨用户授权不串源。真实用户内容验收另列如下。
- [x] MCP 接触受保护知识库前由宿主标记会话和任务；群里固定状态可见，私人内容遵守既有投递权限，不新增主动单聊权限。工具失败保留具体脱敏原因，流式阶段复用既有投影。
- [ ] 用户指定已授权测试文档做真实验收；确认答案引用可追溯、撤权有效、Trace 无 token。未取得真人测试时记录待验收。
- [ ] `bun install --frozen-lockfile`、`bun test`、`bun run typecheck`、`bun run verify`；双端提交。无须逐个业务工具单独包装或验收其重实现。

**完整 DWS/a1:** 另见 `2026-10-07-default-dws-a1-skills.md`。原生 CLI/MCP 共用 agent-loop；外围不参与业务规划。
