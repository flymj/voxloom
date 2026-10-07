# Streaming 默认开启验证记录

验证日期：2026-10-07。本记录只使用合成账号、临时密钥、本地模型与渠道传输夹具；未读取真实私钥，未发送真实钉钉消息。

## 变更与提交

- 机器管理已简化为表格与配置弹窗，私钥支持密码式粘贴和文件导入。GitLab 提交 `568d9e8`，Origin 提交 `f9ef52e`，均已推送。
- Streaming 修复提交：GitLab `29cb61f`，Origin `dfa9abd`。两条历史保持独立；Origin 保留已有账号执行目标、身份绑定、发布功能，账本升级为 v6，GitLab 升级为 v5。
- `personalRunEventStreaming` 缺省为 `true`，已有显式 `false` 保留。钉钉准入仍要求 E0 匹配实际连接与模板，未验证连接及群会话保持 legacy。
- 修复未确认批次丢失、恢复轮次编号冲突、最终正文与终态落盘、中途超时提前回退、回退回执持久化、长正文静默截断、超过 10,000 事件的终结读取、账号子进程读取平台 E0、运行投影代理丢失原对象绑定等问题。
- 私钥文件维持目录 0700、文件 0600；这是文件权限保护，凭据 JSON 并非加密存储。同一系统账号或 root 仍可读取，不能宣称模型隔离或静态加密。

## GitLab 历史验证

- 锁定依赖安装、服务器与 Console 类型检查、控制台产物一致性检查、差异格式检查通过。
- 全部 405 个测试文件逐文件独立运行，最多并发两个进程；复测结果保留每次尝试。结果：6,942 pass、4 fail、3 skip、5 todo；71,265 assertions，403 文件通过。
- 原常规 `bun run verify` 与低内存 `bun --smol test` 两次单进程全量运行均在测试后段退出 137；逐文件方式完成全部清单，无遗漏或进程超时。
- 保留四项既有 Task5 隔离资格门禁失败：`personal-isolation.test.ts` 两项、`personal-runtime-worker-entry.test.ts` 两项。相关测试与隔离实现未删除、跳过或放宽；历史交接已经记录未应用的目录枚举补丁、source 入口失败及 raw compiled 入口资格未确认。
- 完整双账号流程通过：四个真实受系统隔离控制的子进程、账号各自的模型凭据、各自的最终回答与访问边界。Streaming 生产接线、任务生命周期、事件回放、发送失败与重启回退、超长正文等新增回归通过。
- 使用与安装依赖一致的干净 Runtime 源码副本编译，标准 `smoke:compiled` 通过：脱离源码启动、deep doctor、持久运行重启、控制台鉴权与编辑、无禁止或残留子进程。
- 新编译产物的机器页面、静态资源、保存与免密登录检测入口复测通过；合成机器的关闭端口正确报告失败。

详细测试回执：`/private/tmp/voxloom-streaming-isolated-tests/receipt.json`。初始结果、每轮复测及完整失败日志一并保留。

## Origin 历史验证

- 冻结依赖安装、服务器与 Console 类型检查、控制台重新生成与一致性检查通过。
- 独立账本迁移及投递回归：63/63，通过。
- 使用同一干净 Runtime 副本编译，标准 `smoke:compiled` 通过。
- 全部 415 个测试文件（GitLab 的 405 个，加 Origin 独有 10 个）逐文件独立运行；最终 7,027 pass、4 fail、3 skip、5 todo，71,948 assertions。413 文件通过，剩余失败名称与 GitLab 的四个 Task5 门禁一致。
- Origin 独有 10 个功能文件全部通过；路径依赖夹具用其已有 `VOXLOOM_TEST_KNOWLOOM_SOURCE` 配置指定同一相邻源码副本。一次 Anthropic 路由与一次 raw compiled 监督夹具失败在完整文件复测中通过，未修改生产代码或测试断言；初始与复测结果均保留。

详细测试回执：`/private/tmp/voxloom-streaming-origin-isolated-tests/receipt.json`。

## 提交状态

Streaming 已推送：GitLab `568d9e8..29cb61f` 到 `alibaba/master`，Origin `f9ef52e..dfa9abd` 到 `origin/main`；使用不同提交号与显式目标引用，两条历史未合并。

实际外部钉钉 E0 能力验证未在本次本地检测中执行；未生成虚假的正向 E0 证据。已有显式关闭设置未覆盖，未修改真实生产账号配置或部署线上服务。
