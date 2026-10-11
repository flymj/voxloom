---
title: VoxLoom 使用说明
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - README.md
  - src/cli.ts
  - src/connect-cli.ts
  - docs/operators/dingtalk.md
  - docs/operators/console.md
  - skills/voxloom/SKILL.md
---

# VoxLoom 使用说明

## 0. 通用约定

- 所有命令支持全局 `--data-dir PATH`（默认 `~/.voxloom`）与 `--json` 输出。
- 读写操作普遍要求 `--expected-revision N`：先 `show`/`list` 读当前对象，再带该
  revision 做变更（optimistic concurrency）。
- 秘密不进命令行：DingTalk ClientSecret 用 `VOXLOOM_DINGTALK_CLIENT_SECRET` 环境变量
  或掩码交互输入；模型 API key 用 stdin 或 `connect` 的受控输入。CLI 直接拒绝
  `--client-secret`、`--access-token` 参数（src/cli.ts:135-137）。
- 命令不确定时先 `voxloom help`；完整命令面见 10-cli-reference.md。

## 1. 构建与安装

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run compile                    # dist/voxloom（本机）
VOXLOOM_BUILD_TARGET=bun-linux-x64 bun run compile
bun run install:local -- --notes "what changed"   # ~/.local/bin/voxloom + family manifest
bun run smoke:compiled             # 编译产物深度 smoke
```

`--no-publish` 只装本机；`--family-root PATH` / `FLYCLAW_FAMILY_ROOT` /
`VOXLOOM_FAMILY_ROOT` 改发布根。客户端自更新：`voxloom version`、
`voxloom update --check`、`voxloom update --yes`。

## 2. 初始化与模型接入

```bash
voxloom --data-dir /path/to/data init --json
# 创建一个 local execution node 与 managed default Workspace Pool

voxloom connect PROVIDER/MODEL --api-key KEY --base-url URL \
  --format openai|openai-responses|anthropic [--agent ID] --json
# 或分开管理：
voxloom provider list|upsert|delete|discover|import --json
voxloom model list|upsert|delete|test --json
```

## 3. 创建 Agent

```bash
voxloom agent add --name "研发助手" --model MODEL_ID \
  --instructions "完成任务并验证结果。" \
  --capabilities assistant,coding \
  --coding-execution-mode background \
  --knowloom-kb KB1,KB2 --dream-time 03:00 \
  --max-concurrent-tasks unbounded --max-child-agents 8 \
  --max-task-runtime-seconds 1800 --max-child-runtime-seconds 600 \
  --max-tool-calls 500 --json
```

- 省略 `--instructions` 时快照内置行为模板；既有 revision 不被后续模板变化改写。
- `assistant` run 永远拿不到 coding 工具，即使 Agent 同时有 `coding`。
- 更新/启停：`agent update|enable|disable --agent ID --expected-revision N`。
- 工作目录：每个 Agent 有自动创建的默认工作目录（`agent-homes/<Agent ID>/`），可再配置多个目录（读写/只读，其一为默认）。`agent workspace list|add|set|remove --agent ID ...` 管理，`agent show` 的 `workspaceStatus` 显示各目录实际生效的读写权限与沙箱状态；`add` 需 `--ack workspaceDirectories+:路径`，`set` 放宽为读写或设为默认需 `--ack workspaceDirectories~:路径|home`，`remove` 直接生效；缺 ack 时预览 + 退出码 3。读写目录仅在沙箱启用，或已用 `config set --workspace-write-without-sandbox true --ack workspace-write-without-sandbox` 确认无沙箱写入时才真正可写。`routine add|update --workspace-write true --ack workspaceWrite` 允许定时任务写入这些目录（默认关闭）。
- 版本与确认规则：`agent revisions ID [--limit N]`（新到旧：revision、时间、来源、改动 key）、`agent revision ID REV`（该版本定义）、`agent restore ID REV [--expected-revision N] [--ack KEY ...]`（旧版本的可配置字段作为新 revision 写回；kind/qca/a2a 连接/启停不恢复，列为 skipped）。`agent update` 与 `restore` 按服务端 `classifyAgentChange` 分级：扩大能力的"需确认"项（新增知识库/能力包/技能、PZone 放宽、发布 a2a、开启披露、改模型或执行模式、提高 effort 或限额）必须用 `--ack KEY` 逐项放行（可重复，无全部放行）；缺项时不写入，打印条目与应补的 `--ack` 参数并以退出码 3 结束（错误仍为 2）。`--dry-run` 只预览（退出码 0）。直接生效项照常即时写入；`agent update` 写入的审计来源为 `cli`，版本记录显示「CLI」。

## 4. 授权 coding workspace

```bash
voxloom coding-workspace add --name "Product repository" \
  --path /absolute/path/to/repository --json
voxloom coding-workspace list|show|enable|disable --json
```

聊天成员无法自行提供路径；任务准入时快照根目录与 revision，之后改配置不会扩大
在途任务权限。

## 5. 接入 Channel（以 DingTalk 为例）

```bash
export VOXLOOM_DINGTALK_CLIENT_SECRET='...'
voxloom channel add --name "Company DingTalk" \
  --client-id CLIENT_ID --robot-code ROBOT_CODE --json
voxloom channel configure --connection CONNECTION_ID \
  --streaming-card-template-id ANSWER_CARD_TEMPLATE_ID \
  --coding-card-template-id CODE_REVIEW_CARD_TEMPLATE_ID \
  --streaming-card-content-key content --reaction-emoji '👀' \
  --expected-revision N --json
voxloom channel default-agent --connection CONNECTION_ID --agent AGENT_ID \
  --expected-revision N --json
```

卡片模板导入步骤见 docs/operators/dingtalk-streaming-card.md（资产：
`assets/dingtalk/voxloom-ai-card-template.json`、
`assets/dingtalk/voxloom-code-review-card-template.json`）。
其他：`channel list|show|enable|disable|status`、`channel rotate-secret`、
`channel smoke --connection ID (--conversation ID | --user ID)`。

## 6. 启动与绑定会话

```bash
voxloom serve                      # 常驻；或 voxloom tick --until-idle（cron/systemd）
voxloom conversation discovered --json
voxloom conversation bind --connection CONNECTION_ID \
  --conversation CONVERSATION_ID --agent AGENT_ID \
  --revision-policy latest --coding-workspace CODING_WORKSPACE_ID --json
```

群内 @ 一次机器人即可被发现。`installation pause|resume|rebind|unbind` 控制生命周期。

## 7. 控制台 / Workbench

```bash
./dist/voxloom --data-dir /path/to/data console [--port N] [--host ADDR] [--public-origin ORIGIN]
./dist/voxloom --data-dir /path/to/data app [--no-open]
```

打开启动时打印的完整 URL（含 `#token=...`，勿外传）；token 存于数据目录并跨重启复用，
浏览器 local storage 记忆后免二次粘贴；401 时自动清 token 回登录屏。console 可与
serve 同数据目录并行。

## 8. 任务与知识日常操作

```bash
voxloom task list [--installation ID] [--state STATE] --json
voxloom task show --task TASK_ID --json
voxloom task cancel|retry --task ID --expected-revision N \
  [--attempt ID --expected-attempt-revision N] --json
voxloom task retry-delivery --task ID --attempt ID \
  --stage acceptance|terminal --expected-delivery-revision N --json

voxloom knowledge import --installation ID --release /path/to/release --label "产品手册" --json
voxloom knowledge list|show|search|disable --installation ID ... --json
voxloom knowledge candidate list|show|edit|confirm|reject --json
voxloom dream journal --installation ID [--limit N] --json
```

群内亦可用自然语言控制沉淀：`确认沉淀` / `先不要沉淀`（无需 @）。

## 9. 自动化与广播

```bash
voxloom node list|show|configure|enable|disable --json
voxloom workspace-pool add|list|show|configure|enable|disable --json
voxloom routine add --name NAME --agent AGENT_ID --message TEXT \
  --every-seconds N [--workspace-pool ID] [--first-run-at MS] --json
voxloom routine run-now --routine ID --json
voxloom job list|show|plan|cancel|retry --json
voxloom lease list [--job ID] --json

voxloom announcement targets --agent AGENT_ID --json
voxloom announcement draft --agent AGENT_ID --installations ID,ID --prompt TEXT --json
voxloom announcement confirm ... --json     # 只有 confirm 才排队发送
voxloom announcement retry-target ... --json  # 仅 dead_letter target
```

## 10. 标准 operator 流程（README）

1. 创建可复用 Agent 定义（coding Agent 选择 background/foreground）。
2. 注册预授权 coding workspace。
3. 添加 Channel 连接并配置卡片/reaction。
4. 启动 VoxLoom 发现会话。
5. 绑定群到 Agent 定义、revision policy、可选 coding workspace。
6. 按 revision 检查、取消、重试 durable coding tasks。

## 11. 健康检查

```bash
voxloom doctor --json          # 快速 readiness
voxloom doctor --deep --json   # 深度垂直回路（不接触真实 provider）
```

字段含义与排障路径见 09-troubleshooting.md。
