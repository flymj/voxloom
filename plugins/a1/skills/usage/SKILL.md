---
name: usage
description: Use this plugin through its connected personal account.
---

# Aone / Code：a1

提供方为 `a1`，可包含 `a1` 与 `acode` 账号能力；原生桥接命令为 `a1`。宿主使用本轮发起人绑定的账号，不能把 Agent 所有者的账号当作来源。

管理员已导入并准入补充资料时，加载 `a1:a1` Skill 及其相关参考，了解 Aone 工作项、CI 和 Code 仓库用法。若该包缺失，本轮确有原生桥接和 `run_command` 时，用 `a1 --help` 和相关子命令帮助发现当前版本支持的操作，不猜测参数或业务子命令。

原生桥接可用时，a1/acode 业务通过原生 `a1` CLI 执行，不调用被它替代的旧包装。原生桥接不可用时，若本轮实际暴露旧版 `personal_tools`，可按目录、输入 schema 和 readiness 使用 `a1.workitem.get`、`a1.ci.run.get` 或 `acode.project.get`。没有暴露的动作不能凭名称调用。

读取操作不要因为 Skill 的存在而另外要求 Console 审批；宿主如返回待确认、拒绝或未连接，按真实回执处理。登录、更新、断开均在「我的账号」管理，任务中不要 `auth login/logout` 或索要凭据。不得绕过宿主的身份、命令或确认检查；执行入口不可用时，报告原因，不自行寻找 PATH 中的替代程序。
