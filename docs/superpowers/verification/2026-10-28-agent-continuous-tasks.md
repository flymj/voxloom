# Agent 持续任务交付验证

日期：2026-10-28。用户确定采用 Agent 自己持续检查，能力属于 Agent；Workbench 和钉钉提供入口、控制和展示。由主 Agent 与 Terra 分工实现，并由独立 Terra 复审。

## 交付快照

| 仓库 | Alibaba 提交 | Origin 独立历史提交 |
| --- | --- | --- |
| VoxLoom | `55d1765c`、`b1f04ee4` | `42bc0d45`、`6e796d55` |
| Flyclaw Runtime | `edddd2c9`、`33b144c0` | `8f789d86`、`2a3acdb2` |

上述功能提交已经推送两侧默认分支。VoxLoom 两侧内容树一致；Runtime 两对功能提交的 patch-id 分别相同，保留了 Origin 之前已有的慢工具超时修复差异。没有合并两条无共同历史的发布线。本记录的后续文档提交也按双远端流程提交。

本地原工作目录已快进到交付代码；四个原有脏文件逐字节 SHA-256 与开始时的备份一致。未提交的界面审计、测试与图片文件保留。没有安装或重启运行中的服务。

## 最终代码的验证

| 检查 | 结果 |
| --- | --- |
| VoxLoom `bun install --frozen-lockfile` | 通过，本地 Runtime 包已刷新 |
| 持续任务、配置、迁移、身份隔离、HTTP、卡片、真实执行器及插件等 24 个文件 | 448 通过，0 失败，2939 个断言 |
| `bun test tests/account-ui.test.ts` | 42 通过，0 失败，223 个断言 |
| `bun test tests/plugin-marketplace-e2e.test.ts` | 2 通过，0 失败，64 个断言 |
| `bun run typecheck` | server、Console、Workbench IME 均通过 |
| `bun run console:check`、`bun run workbench-ime:check` | 通过 |
| `bun run compile`、`bun run smoke:compiled`、`bun run compile:all` | 在干净的 `b1f04ee4` 与 Runtime `33b144c0` 上全部通过 |
| Runtime Alibaba：宿主屏障、批量调用、真实 assembly、生命周期 golden replay | 77 通过，0 失败，310 个断言 |
| Runtime Origin：宿主屏障、批量调用、真实 assembly、MCP backend | 48 通过，0 失败，231 个断言；类型检查通过 |
| Runtime `bun run verify:contracts` | 16 个 capability、75 个 RPC method 与 Aerie 一致 |

三条持续任务验收都使用真实执行器子进程和实际宿主能力链路：通用 Bash、绑定 A1 假 CLI、绑定 GitLab 插件。A1 和 GitLab 各执行读取 → 等待 → 再次读取未变状态 → 写入 → 读取写入结果 → 完成，并断言原账号凭据、单次写入和跨轮次检查点。GitLab 使用本地 HTTPS 假服务及仅测试用的可信 CA wrapper；没有真实账号或外部系统写入，也没有放宽生产 TLS 规则。

GitLab 首次完整验收发现私有 CLI 桥接脚本被重复声明为公开资源，导致 `plugin_resources_invalid`；已修复清单与私有 TypeScript 依赖打包，保留通用资源冲突检查，并补回归测试。独立复审发现的合成唤醒误答群问题、阻塞状态绕过、睡眠任务取消，以及 MCP 未知写入后的批量继续执行问题，均已修复并复审。

## 完整测试结果与剩余限制

`bun run verify` 的完整测试阶段曾得到 **10990 通过、51 失败、4 跳过、5 todo、1 error**，因此不能宣称完整 `verify` 全绿。这次长测试跨过了部分修复和本地依赖刷新；失败逐项分类如下，最终复验以以上表格为准：

| 失败数量 | 原因与后续验证 |
| --- | --- |
| 3 | Registry / channel ledger 版本断言过时；已更新并通过最终迁移测试 |
| 41 | 旧账号页面 DOM 替身缺少 `ownerDocument` 等标准接口；补齐替身，42 项全通过 |
| 1 | 运行中跟进测试加载了原子唤醒修复前的模块；最终代码复验通过 |
| 1 | 依赖刷新期间子进程未找到 Runtime 包；最终 marketplace 2 项通过 |
| 4 | 与同步前基线同名同表现：知识库旧向导选择器、ZIP 中文列表、两项 Runtime MCP 知识库响应形状断言；相关产品链路未因本功能修改 |
| 1 | 知识库 HTTP 大块拒绝后的请求超时；在独立 `526d17bd` 原始代码 checkout 同样复现，包含同一后续连接错误 |

Runtime 完整测试曾得到 **9538 通过、3 失败、2 跳过**。其中生命周期 reconciliation 失败来自测试运行中才快进纳入的上游 `87f6ae07` 修复，最终完整 golden 文件 48 项通过。两个进程监督测试文件最终复验为 **45 通过、1 失败**：剩余 `process-supervision.test.ts` 的 relocated loader 在应用入口前收到 SIGKILL，没有入口记录或输出。

相同宿主条件也在独立新编译、签名校验通过的最小 C / Bun 程序上复现；日志未证明具体终止来源，没有修改安全策略。VoxLoom 最终编译 smoke 已独立通过，不能据此声称所有 Runtime 编译 fixture 均已通过。

在上述验收后，文档提交 `e9f2f54e` 重新编译的 smoke **复验失败**：三个 bash 子进程累计出现 10 次，触及既有 `sampleCount >= 10` 阈值；功能代码 `b1f04ee4` 的通过运行里，同类子进程为 9 次。此计数来自 doctor 存活期间的采样，不是退出后存活检查；现有输出不足以确定子进程来源，也不能证明或排除泄漏。因此只记录先前功能快照通过、本次复验失败，没有修改测试阈值或宣称当前 smoke 稳定全绿。`b1f04ee4..e9f2f54e` 只有文档变化。

## 执行边界

正常结束的工具调用与已核验的 Runtime 关闭允许进入下一轮。明确未知的写入、崩溃或潜在写入 MCP 超时会阻塞任务，并阻止尚未派发的批量后续调用。MCP 只读超时的例外依据固定的服务端只读声明；它不是对外部系统的独立证明。工具接口无法保证任意外部写入 exactly-once，也无法核验绕过 Runtime supervisor 启动的任意外部进程。

阻塞任务先核对外部状态，再停止旧任务并将核对结果交给 Agent 发起后续任务；不通过暂停/继续绕过不确定状态。操作方式见[持续任务指南](../../operators/agent-continuous-tasks.md)。
