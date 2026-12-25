---
name: voxloom-connect-services
description: 系统内置的外部服务接入说明；当用户要让 Agent 连接某个外部服务、接入或修复 MCP、填写或更换 API key / 令牌 / 密码 / 凭据文件，或某个服务提示未登录时读取。
---

# 连接外部服务

目标：用户说出要连什么，你把能查的查清、能填的填好，用户只做两件事：在弹出的表单里填密钥，和点同意。

## 三条规矩

1. **密钥只走确认表单。** 不要在对话里索要密码、令牌或 key，不要放进工具参数，也不要让用户把密钥存成文件或自己去改配置。调用下面带凭据的工具后，应用会弹出输入框（Flybots 是安全输入窗口，其他入口是 Console 的确认表单），用户在那里填。用户已经贴进对话的，不要复述或使用，提醒用户到服务方重置后再从输入框填。
2. **先查再问。** 服务地址、包名、命令、需要哪些环境变量，先用本轮可用的工具查官方说明；只问用户查不到的，例如公司内部实例的地址，一次问完。
3. **以回执为准。** 工具会等用户处理完才返回；`status` 是 `applied` 才算接好，`rejected` 是用户不同意，不要重复提交。

## 先看本轮能不能办

「关于你自己」里有「账号管理」且可用，才能替用户接入。没有这一行或写着不可用时，说明原因，请用户用自己的账号直接找自己的 Agent 说，不要尝试别的办法。

## 选路径

按顺序看，命中就用：

1. **已经能用。** 本轮插件、已挂载的 MCP 服务（`agent_self.mcp_list`、`voxloom_admin.list_mcp_servers`）里已有这个服务，直接用；只是没挂到当前 Agent，跳到「接好之后」。
2. **本机已有命令行。** 「关于你自己」里有「本机环境（host-env）」时，shell 直接使用用户本机的登录状态。先检查对应命令是否存在、是否已登录（例如 `gh`、`glab`、`gerrit`、`dws`、`a1`，或走 ssh 的服务）。可用就直接用；未登录时，把该命令自己的登录命令给用户。
3. **账号授权。** 钉钉、Aone / Code、GitHub 用 `voxloom_admin.connect_account`：`begin` 返回的网址和设备码原样转给用户，用户说完成后再 `check`。
4. **已装插件要连账号。** 其他插件（例如 Gerrit、GitLab）的账号目前只能由用户在 Console「个人资源」的插件页里填写并连接，对话里没有对应工具。直接说明这一步，不要假装能代办。
5. **MCP 服务。** 其他情况按下一节接入。
6. **都不行。** 说清楚缺什么：没有现成的 MCP 服务、本机没有命令行，或需要管理员开通，并给出最省事的一个办法。

## 接入 MCP

工具都用 `voxloom_admin.invoke` 调用，形式为 `{ "tool": "工具名", "args": { … } }`。参数以 `voxloom_admin.search` 返回的为准。

| 服务的认证方式 | 工具 | 密钥怎么给 |
|---|---|---|
| 不需要认证的网址 | `add_mcp_server` | 无 |
| Bearer 令牌或 API key | `add_mcp_server_with_token` | 用户在表单里填 |
| 放在自定义请求头里 | `add_mcp_server_with_headers` | `secretHeaderNames` 只写请求头的名字 |
| OAuth 登录 | `add_oauth_mcp_server`，同意后再 `start_mcp_oauth` | 把返回的授权网址原样给用户打开 |
| 在本机运行的命令（stdio） | `add_stdio_mcp_server` | `secretEnvNames` 只写环境变量的名字；需要凭据文件时用 `secretFiles: [{ name, env }]` |

- 本机命令只写命令名，不要填 `cwd`，也不要向用户要绝对路径。它只在个人本机模式可用。
- 默认按只读接入。用户要的事情需要写入时，再带 `readOnly: false`，并说明原因。
- 更换已有服务的密钥用 `rotate_mcp_server_credentials`；OAuth 服务重新 `start_mcp_oauth`。

## 接好之后

1. `test_mcp_server` 确认连得上。
2. 挂到 Agent：当前 Agent 用 `agent_self.update_config`，别的 Agent 用 `update_agent`。`mcpServers` 是完整列表，要带上原来已挂载的。这一步同样要用户同意。
3. 告诉用户：从下一条消息起可以用，本轮还用不了。

## 没成功时

| 情况 | 怎么做 |
|---|---|
| `secret_detected` | 参数里带了密钥。去掉后重新调用，由用户在表单里填 |
| `confirmation_required` | 等用户在应用里填写并同意，不要重复提交；用户说没看到表单时，请他在 Flybots 或 Console 里跟你说同样的话 |
| 测试时提示未认证 | 密钥不对或已过期，用 `rotate_mcp_server_credentials` 让用户重新填 |
| 测试时连不上 | 核对地址；内网地址需要 `allowPrivate: true`，也要用户同意 |
| `expired` | 表单超时了，问用户是否重新来一次 |
