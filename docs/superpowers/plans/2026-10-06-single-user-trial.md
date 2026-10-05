# 单用户真实试用准备 — Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 让一位用户在自己的 macOS 上开始真实试用 VoxLoom 个人任务：安装并验证执行服务 → 启动最新版试用实例（已固定的 DWS 二进制与模型）→ 在「我的账号」连接 DWS → 跑通最小任务并看到结果 → 日常试用（先只读，写操作每次确认）。并提供一个不产生真实操作的「演练模式」。

**Status (user check, 2026-10-06):** 本机尚未安装专用执行账号与执行服务；预览实例未通过隔离边界验证；DWS 只在独立实验目录登录过，未绑定 Vox 用户。DWS 前四步真实输出已捕获并与解析器一致（`/workspace/steers/desensitized-trace-20261005.gz`）；业务命令（doc +search / +fetch / todo +remind）与过期登录尚未捕获。

**Scope decisions:** 单用户；先只读，写操作逐次确认；重启恢复（结果持久化/续接）与多用户隔离不在本计划；macOS 优先（Linux 路径保持可用）。

## Global Constraints

- 不放宽任何隔离、闸门或凭据规则：个人任务仍要求执行服务在线 + 边界报告有效；演练模式不使用任何个人凭据、不调用 DWS、不执行写操作。
- 安装/系统改动只由显式脚本在用户执行时完成；新增的检查命令只读，不修改任何状态（包括不使会话过期）。
- macOS 路径在此 Linux 工作区无法实机运行：脚本必须支持 `--dry-run`，并有在 Linux 上可运行的渲染/逻辑测试；真实验证由用户按手册完成。
- 保留无关脏文件；每片只改列出的文件，越界先报告；提交由监督者评审后进行。

## Tasks

### T1: Real-trace fixtures and LIVE-CAPTURE confirmations
- 将脱敏 trace 的 00–04 转为测试夹具（`tests/fixtures/dws-1.0.62/`，callerUmt/用户码换成合成值），新增回归测试覆盖：带轮询进度行与 Step 3/4 的设备码提示（整段与逐字节）、登录 JSON、profile list（`isCurrent`）、get-self（`result[].orgEmployeeModel`）及不一致、auth status。
- 已证实的 `LIVE-CAPTURE` 标记改为 `LIVE-CONFIRMED 2026-10-05`（保留其他候选格式，待第二份样本再收紧）；更新 `deploy/personal-providers/LIVE-CAPTURE-MAP.md`：已证实项、仍待捕获项（三个业务命令、过期登录、写回执）。
- 记录：DWS 使用内置 OAuth 客户端（profile 含 clientId），无需钉钉应用凭据。

### T2: Side-effect-free recovery dry-run
- `voxloom personal recover --dry-run` 以只读方式打开控制库（不迁移、不使会话过期、不写任何行），仅报告将释放/删除的内容；正式恢复路径不变。测试：dry-run 前后数据库字节不变（含 WAL）。

### T3: Trial preflight command
- 新增只读 `voxloom trial check [--data-dir …] [--json]`（中文清单 + 修复提示，退出码反映是否可试用），逐项检查：
  1. 执行服务：代码副本与 sha、单元/plist 存在、链接目录属主/组/0750、管理员侧密钥文件属主/0600、执行服务会话在线（经 console 的只读状态接口或 socket 握手探测，不发起运行）。
  2. 边界报告：复用 `evaluateBoundaryReport`，给出具体失败原因与过期时间。
  3. DWS：`VOXLOOM_DWS_BINARY`/`SHA256` 配置、哈希与祖先目录检查、`dws version` 输出与 v1.0.62 / 70323e14 一致、运行方式（未沙箱/沙箱）。
  4. 模型：平台已下发至少一个可用模型，执行服务可得到 `model.config`（不输出密钥）。
  5. 个人任务闸门：当前是否会返回 `unavailable` 以及原因。
- 只读：不打开可写存储、不触发迁移或会话过期。测试覆盖每项的通过/失败与提示文本。

### T4: macOS trial wiring
- `deploy/agent-executor/macos/install.sh` 在用户确认下把执行服务配置（`VOXLOOM_EXECUTOR_LINK_DIR/LINK_GROUP/SECRET_FILE`）写入管理员的 console LaunchAgent（`EnvironmentVariables`，以管理员身份写、先备份、可回滚），并提示重载；`deploy/launchd/install.sh` 支持可选的 `VOXLOOM_DWS_BINARY`、`VOXLOOM_DWS_SHA256`、`VOXLOOM_PERSONAL_PROVIDER_SANDBOX` 与执行服务变量写入 console plist（plist 0644 不含秘密：仅路径与哈希）。
- `--dry-run` 渲染测试（Linux 上可运行）；不改变既有默认行为。

### T5: Rehearsal mode (演练模式)
- 显式开关 `VOXLOOM_PERSONAL_REHEARSAL=1`（console 环境）：个人任务照常经执行服务运行与确认流程，但个人操作由**演练驱动**处理——读操作返回明确标注“演练数据”的示例结果，写操作在确认后**不执行**，返回“演练：未执行”回执；不需要连接 DWS、不读取任何凭据。
- 闸门：仍要求执行服务在线（Agent 普通能力在执行服务内运行）；演练模式下不要求边界报告，但所有个人视图、任务详情与首页显示醒目的「演练模式」标识；演练任务的结果与操作记录标记 `rehearsal: true`，不会与真实任务混淆。
- 关闭开关后行为与现状完全一致。测试：读/写/拒绝/取消在演练下的行为，任何路径都不调用 DWS 驱动或触及凭据目录，标识在所有视图出现。

### T6: Single-user trial runbook
- `docs/trial/SINGLE-USER-TRIAL.md`（中文，macOS 优先，附 Linux 差异）：
  1. 构建/安装最新版；
  2. 执行服务安装（dry-run → 安装 → 重新登录 → `verify-agent-boundary.sh`）；
  3. 固定 DWS 二进制（计算 sha、配置）与模型下发确认；
  4. `voxloom trial check` 全绿；
  5. 可选：演练模式走一遍；
  6. 「我的账号」连接 DWS（身份核对）；
  7. 最小只读任务（文档搜索）→ 结果展示；
  8. 一次写操作（建测试待办，逐次确认）；
  9. 日常试用守则（只读优先、写操作逐次确认、重启会丢失结果、不开放多人）；
  10. 出问题时的收集方式（trial check 输出、脱敏 trace、`personal recover --dry-run`）与回报模板。
- 同时补充 DWS-LIVE-CHECK 的剩余捕获项（业务命令与过期登录）指向该手册。

## Not in this plan
结果持久化与跨重启续接；多用户并发个人账号（需沙箱或每租户账号）；a1/acode；Linux 沙箱后端；09「我的对话」。
