# Executor 内个人任务运行的能力清单（2026-10-06）

范围：个人任务经 `agent-executor` 子进程运行（`PersonalToolsService.#runViaExecutor`），读写边界已验证（派发 `requestedCapabilities = ["read","write"]`）。
依据：`tests/personal-executor-routing.test.ts` 中 "capability inventory" 测试（真实 executor 子进程，假上游 LLM 记录每次请求的 `tools`），以及下列代码位置。
仅陈述事实；只读运行（b）未观测：fixture 中边界未验证时任务不会派发，无法低成本产生。

| 能力 | 状态 | 证据 |
|---|---|---|
| 文件读取 | 可用 | 观测到工具 `read_file`、`glob`、`grep` |
| 文件写入 | 可用 | 观测到工具 `write_file`、`apply_patch`、`notebook_edit` |
| 命令执行 | 可用 | 观测到工具 `bash`（测试 E7 中实际执行并读回结果） |
| 个人工具 | 可用 | 观测到 `personal_tools_catalog_*`、`personal_tools_preview_*`、`personal_tools_execute_*`、`personal_tools_readiness_*`（`personal_tools_execute_*` 在测试中被实际调用一次） |
| 向用户提问 | 可用 | 观测到 `ask_user_question`；回复路径为 `replyTask` / `resumeRun`（既有测试 MARK-6） |
| 联网 | 不可用（绑定缺失） | 观测到工具名 `web_search`、`web_fetch`，但 `src/executor/executor-main.ts:483-485` 调用 `RuntimeHost.start` 时未传 `webAccess`，`runtime-host.ts:2511-2514`、`2516-2520` 因此取得的绑定恒为 null，web-access MCP 不会被登记。工具调用本身未在本次测试中执行，其结果未验证 |
| 知识库 | 不可用 | `runtime-host.ts:2411-2413`：无 coordinator 且 `knowloomKbs` 非空即抛 "Knowledge scope requires an account coordinator"；coordinator 仅在 `sessionStore instanceof Registry` 时有 fallback（`runtime-host.ts:791`），而 executor 使用 `MemorySessionStore`（`executor-main.ts:165`、`484`）。修复前此情形使任务失败（trace：`executor.run.rejected`，`RuntimeHostError: Knowledge scope requires an account coordinator`）；现由 `#runViaExecutor` 不下发绑定，并记一条 `run.capability_unavailable`（warn，`{capability:"knowledge", ignored:N}`） |
| 技能 | 部分 | 观测到 `skill_activate_*`、`skill_load_*`、`skill_list_resources_*`、`skill_read_resource_*`、`skill_run_script_*`、`skill_search_*`。管理类 `host_skills`（安装/启用）不可用：`runtime-host.ts:736-743` 仅在 `sessionStore instanceof Registry` 时创建 `AgentSkillManagerService`，`runtime-host.ts:2171` 在其为 null 时不提供绑定。Agent 绑定技能的作用域取自 executor 自己的根目录（`runtime-host.ts:1954`，`new AgentSkillStore(this.#paths.root)`）；该目录中是否存在对应已安装技能未验证 |
| 机器人推送 | 不可用 | 未观测到 `robot_push` 工具。`runtime-host.ts:2036`：需要 `hostGrant` 且 `sessionStore instanceof Registry`；`executor-main.ts:207` 的 `FORBIDDEN_INPUT` 含 `hostGrant`；`hostCapabilities`（含推送 provider）仅在 Registry 时登记（`runtime-host.ts:746` 起） |
| 群记忆 | 不可用 | 未观测到 `group_memory` 工具。`runtime-host.ts:2094`：需要 `hostGrant` 且 `sessionStore instanceof Registry`；provider 同样在 `runtime-host.ts:746-` 仅 Registry 时登记 |

## 观测到的完整工具名列表（read+write 运行，去重排序）

```
agent_task_cancel_8af46e15e799
agent_task_create_216ab3da2dd1
agent_task_get_2f605845ff32
agent_task_inspect_23f69515f82a
agent_task_list_3590f6a50626
agent_task_list_board_a13a97a665dd
agent_task_spawn_56f86152a653
agent_task_steer_189132ad4cf6
agent_task_update_481a1e590252
agent_task_wait_267b98dc3fc0
apply_patch
ask_user_question
bash
catalog_search_093b13dd2428
control_update_plan_item_5dc85fc15053
glob
grep
image_generate_80a2ef3fef44
list_recipes
lsp
lsp_definition_0a89b003ea5f
lsp_diagnostics_0d9014f7254b
lsp_references_12244fb83b33
lsp_symbols_76fed6d8bd0e
monitor_start_d6c214bb4a32
notebook_edit
personal_tools_catalog_ff76a46c4136
personal_tools_execute_72c9ececc6cc
personal_tools_preview_99431cc8b1a4
personal_tools_readiness_2b58aabb8b84
process_status
process_terminate_717ffe9aa143
process_wait_fbdba4a5c9af
read_artifact
read_file
resource_list_92dbd5e799f8
resource_read_e5426f98774e
skill_activate_22938979b31e
skill_list_resources_19017c6a183c
skill_load_a2f77fa98ca9
skill_read_resource_e310bffbb985
skill_run_script_340170f22fae
skill_search_2b2ad4c61cfa
transcript_recall_c33c57b6f901
web_fetch
web_search
write_file
```

带十二位十六进制后缀的名称由 Runtime 生成，后缀在测试中不作断言。
