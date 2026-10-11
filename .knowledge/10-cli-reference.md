---
title: CLI 参考（voxloom --help 全量）
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - src/cli.ts
  - src/connect-cli.ts
---

# CLI 参考

以下为 `voxloom help` 的全量命令面（src/cli.ts:65-110，含 CONNECT_HELP）。
全局：`--data-dir PATH`（首参）、任意命令追加 `--json`。

```text
voxloom [--data-dir PATH] init [--json]
voxloom [--data-dir PATH] agent add --name NAME --model MODEL [--instructions TEXT] [--capabilities assistant,coding] [--coding-execution-mode background|foreground] [--knowloom-kb KB[,KB...]] [--dream-time HH:mm|none] [--disclose-knowledge-sources true|false] [--disclose-code-paths true|false] [limits] [--json]
voxloom [--data-dir PATH] agent list|show|update|enable|disable [options] [--json]
voxloom [--data-dir PATH] agent update --agent ID --expected-revision N [config options] [--ack KEY ...] [--dry-run] [--json]  # 需确认项缺 --ack：预览 + 退出码 3，不写入
voxloom [--data-dir PATH] agent revisions ID [--limit N] [--json]
voxloom [--data-dir PATH] agent revision ID REV [--json]
voxloom [--data-dir PATH] agent restore ID REV [--expected-revision N] [--ack KEY ...] [--json]
voxloom [--data-dir PATH] agent workspace list --agent ID [--json]
voxloom [--data-dir PATH] agent workspace add --agent ID --path PATH [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]  # 缺 --ack（workspaceDirectories+:PATH）：预览 + 退出码 3
voxloom [--data-dir PATH] agent workspace set --agent ID (--path PATH | --home) [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]  # 放宽为读写或设为默认需 --ack workspaceDirectories~:PATH|home
voxloom [--data-dir PATH] agent workspace remove --agent ID --path PATH --expected-revision N [--json]  # 直接生效
voxloom [--data-dir PATH] agent add|update ... [--workspace-dirs JSON]  # 整体替换；JSON 为 {kind?,path?,access?,isDefault?} 数组
voxloom [--data-dir PATH] coding-workspace add|list|show|enable|disable [options] [--json]
voxloom [--data-dir PATH] node list|show|configure|enable|disable [options] [--json]
voxloom [--data-dir PATH] workspace-pool add|list|show|configure|enable|disable [options] [--json]
voxloom [--data-dir PATH] routine add|list|show|update|enable|disable|run-now [options] [--json]
voxloom [--data-dir PATH] routine add|update ... [--workspace-write true|false] [--ack workspaceWrite]  # 默认 false（只读）；开启后定时任务可修改 Agent 的读写工作目录，必须 --ack workspaceWrite，否则预览 + 退出码 3
voxloom [--data-dir PATH] config set --workspace-write-without-sandbox true|false [--ack workspace-write-without-sandbox]  # 无沙箱时允许写入 Agent 工作目录（命令以当前系统账号权限运行）；开启需 ack，关闭直接生效；config show 显示该开关与 workspaceSandbox
voxloom [--data-dir PATH] job list|show|plan|cancel|retry [options] [--json]
voxloom [--data-dir PATH] lease list [--job ID] [--json]
voxloom [--data-dir PATH] skill-root list|add|sync|refresh [options] [--json]
voxloom [--data-dir PATH] skill list [--json]
voxloom [--data-dir PATH] skill install SOURCE [--root PATH] [--name NAME] [--force] [--json]
voxloom [--data-dir PATH] skill remove NAME [--root PATH] [--json]
voxloom [--data-dir PATH] config show|set [--knowloom-mcp-url URL] [--max-concurrent-inbox N] [--json]
voxloom [--data-dir PATH] provider list|upsert|delete|discover|import [options] [--json]
voxloom [--data-dir PATH] model list|upsert|delete|test [options] [--json]
voxloom [--data-dir PATH] provisions list [--json]
voxloom [--data-dir PATH] provisions add-provider --provider ID --label TEXT --base-url URL --api-key KEY [--format openai|openai-responses|anthropic] [--models ID,ID] [--no-share] [--json]
voxloom [--data-dir PATH] provisions share --provider ID [--models ID,ID] [--json]
voxloom [--data-dir PATH] provisions remove-provider --provider ID [--json]
voxloom [--data-dir PATH] provisions add-channel --key KEY --name NAME --client-id ID --robot-code CODE [--json]
voxloom [--data-dir PATH] provisions remove-channel --key KEY [--json]
voxloom [--data-dir PATH] channel add --name NAME [--provider dingtalk|feishu|workbench|pzone] [--client-id ID] [--robot-code CODE] [--json]
voxloom [--data-dir PATH] channel list|show|enable|disable|status [options] [--json]
voxloom [--data-dir PATH] channel configure --connection ID [--name NAME] [--client-id ID] [--robot-code CODE] [--streaming-card-template-id ID] [--coding-card-template-id ID] [--streaming-card-content-key KEY] [--reaction-emoji EMOJI] --expected-revision N [--json]
voxloom [--data-dir PATH] channel rotate-secret --connection ID --expected-revision N [--json]
voxloom [--data-dir PATH] channel default-agent --connection ID (--agent ID | --clear) --expected-revision N [--json]
voxloom [--data-dir PATH] channel smoke --connection ID (--conversation ID | --user ID) [--json]
voxloom [--data-dir PATH] connect [PROVIDER/MODEL] [--api-key KEY] [--base-url URL] [--format openai|openai-responses|anthropic] [--agent ID] [--json]
voxloom [--data-dir PATH] conversation discovered|list|show [options] [--json]
voxloom [--data-dir PATH] conversation bind --connection ID --conversation ID --agent ID [--revision-policy latest|pinned] [--agent-revision N] [--coding-workspace ID] [--dream-time HH:mm|none|inherit] [--expected-revision N] [--json]
voxloom [--data-dir PATH] conversation unbind --installation ID --expected-revision N [--json]
voxloom [--data-dir PATH] installation pause|resume|rebind|unbind [options] [--json]
voxloom [--data-dir PATH] group ...  # compatibility alias for conversation
voxloom [--data-dir PATH] knowledge import|list|show|disable|search [options] [--json]
voxloom [--data-dir PATH] knowledge candidate list|show|edit|confirm|reject [options] [--json]
voxloom [--data-dir PATH] dream journal --installation ID [--limit N] [--json]
voxloom [--data-dir PATH] workspace status|purge|purge-all [options] [--json]
voxloom [--data-dir PATH] task list [--installation ID] [--state STATE] [--json]
voxloom [--data-dir PATH] task show --task ID [--json]
voxloom [--data-dir PATH] task cancel|retry --task ID --expected-revision N --attempt ID --expected-attempt-revision N [--json]
voxloom [--data-dir PATH] task retry-delivery --task ID --attempt ID --stage acceptance|terminal --expected-delivery-revision N [--json]
voxloom [--data-dir PATH] task repair-summary --task ID --expected-revision N --summary TEXT [--json]
voxloom [--data-dir PATH] announcement targets --agent ID [--json]
voxloom [--data-dir PATH] announcement draft --agent ID --installations ID,ID --prompt TEXT [--command-id ID] [--json]
voxloom [--data-dir PATH] announcement list|show|edit|confirm|retry-target [options] [--json]
voxloom [--data-dir PATH] coding projection verify --installation ID [--json]
voxloom [--data-dir PATH] console [--port N] [--host ADDR] [--public-origin ORIGIN]
voxloom [--data-dir PATH] app [--port N] [--host ADDR] [--public-origin ORIGIN] [--no-open]
voxloom [--data-dir PATH] serve [--workbench-port N] [--workbench-host ADDR] [--public-origin ORIGIN]
voxloom [--data-dir PATH] tick [--until-idle] [--max-jobs N] [--json]
voxloom [--data-dir PATH] doctor [--deep] [--json]
voxloom version [--json]
voxloom update [--check] [--yes] [--url URL] [--family-root PATH] [--set-url URL] [--json]
```

## 解析与安全规则

- `--client-secret`、`--access-token` 作为参数直接报错（src/cli.ts:135-137）；
  DingTalk secret 经 `VOXLOOM_DINGTALK_CLIENT_SECRET`（Feishu/pzone 同类环境变量）或
  掩码交互输入。
- 未知选项、重复选项、缺值、非正整数均报错；`--expected-revision` 等必须为正整数。
- agent limits 选项：`--max-concurrent-tasks`（可 `unbounded`）、`--max-child-agents`、
  `--max-task-runtime-seconds`、`--max-child-runtime-seconds`、`--max-tool-calls`。
- `--knowloom-kb` 逗号分隔多选；update 时 `none` 清空绑定。
- routine update 的 `--workspace-pool` 与 `--auto-workspace` 互斥。
- `skill install` 把含 SKILL.md 的 SOURCE 目录复制进 skill root；未登记的 `--root`
  会自动登记并在 payload 以 `root_registered` 报告；`--force` 只覆盖已安装的同名
  skill 目录（必须含 SKILL.md），SOURCE 与目标同目录时拒绝；`skill list` 以
  `missing_roots` 报告不存在的 root；同名存在于多个 root 时 `skill remove` 需 `--root`。
- `provisions` 仅在平台根（非 account worker）管理；平台级 provider / DingTalk channel
  经分发写入各账号租户，worker 启动时幂等应用（provider upsert/delete、channel
  create/rotate/disable）。`add-provider` 默认把 `--models` 同批模型授权分享给账户租户，
  `--no-share` 只登记不分享；`provisions share` 调整授权子集，省略 `--models` 即全部收回，未授权
  的 provider 不会分发。`provisions add-channel` 的 secret 同样经
  重复 `add-provider` 同一 ID 时保留既有授权与新 `--models` 的交集（不会重置为全量），
  被移出授权的模型以 stderr note 提示；控制台或
  `POST /api/admin/v1/provisions/providers` 省略 `sharedModels` 时默认授权当次全量
  `models`，传 `sharedModels: []` 只登记不分享。`provisions add-channel` 的 secret 同样经
  `VOXLOOM_DINGTALK_CLIENT_SECRET` 或掩码交互输入；list 输出只含 `*Configured`
  布尔，不回显秘密。
- 错误输出经 `redact()` 红化已知秘密；UpdateError exit 1，其他错误 exit 2，
  doctor 失败 exit 1。

## 脚本入口（package.json）

`start`、`test`、`typecheck`、`build|compile`、`install:local`、`publish:family`、
`smoke:compiled`、`coding:projection:verify|repair`、`gate:coding:live`、
`gate:qca:live`、`gate:dingtalk:legacy`、`gate:live`、`verify`。
