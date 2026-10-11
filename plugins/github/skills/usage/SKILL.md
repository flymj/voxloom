---
name: usage
description: Use this plugin through its connected personal account.
---

# GitHub：gh

提供方和账号能力为 `github`，原生命令为 `gh`。本轮原生桥接可用且有 `run_command` 时，通过 `gh --help` 和子命令帮助发现操作；宿主提供本轮发起人绑定的 GitHub 账号。

宿主命令环境不继承当前仓库 checkout。查询仓库、Issue、PR 或工作流时，按实际命令支持的参数明确指定 `-R owner/repo` 或 `--repo owner/repo`；`owner/repo` 必须来自用户要求或已核实的目标，不要猜测。

现有旧版 `personal_tools` 固定动作目录不包含 GitHub。账号已连接但本轮没有 GitHub 执行入口时，说明当前运行不能执行；不要虚构 GitHub 包装工具，也不要改用其他人的环境。

GitHub 登录由用户在「我的账号」管理。任务中不要运行 `gh auth login/logout` 或读取 token；不得请求 `auth status --show-token`。宿主不支持 `gh alias`、`gh extension`、`gh extensions`，也不能借这些入口执行额外主机代码。执行入口不可用时，报告原因，不自行寻找 PATH 中的替代程序。
