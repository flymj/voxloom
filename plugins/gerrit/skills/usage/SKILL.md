---
name: usage
description: Use the connected Gerrit account to query changes, inspect code and perform authorized reviews through REST.
---

# Gerrit

提供方与账号能力为 `gerrit`，原生命令为 `gerrit`。本轮有原生桥接和 `run_command` 时，使用 `gerrit --help` 获取命令说明。账号由宿主按本轮个人或群共享身份提供；群任务结果回原群，超出共享权限时在原群说明，不切换个人账号或私聊。

用户在插件配置中保存 Gerrit HTTPS 地址（支持 `/gerrit/` 等部署路径）和用户名，在「连接账号」的密码输入框提交 HTTP token / HTTP password。不得把 token 放入普通配置、聊天、命令参数或任务产物。修改地址或用户名后须重新连接；已有连接固定到连接时的实例。断开会删除本地凭据，服务端 token 需用户在 Gerrit 设置中自行撤销。

## 命令

`gerrit api <endpoint> [--method GET|POST|PUT|DELETE] [--data JSON]`

endpoint 相对于已连接实例，省略 `/a/`；输出已移除 Gerrit XSSI 前缀的 JSON。默认 GET；写操作必须显式指定方法。请求不会自动重试。路径标识符（如项目名含斜线）须 URL 编码；查询参数同样编码，不接受其他站点地址或凭据覆盖。

```sh
gerrit api 'accounts/self/detail'
gerrit api 'changes/?q=status%3Aopen%20reviewer%3Aself&n=25&o=CURRENT_REVISION'
gerrit api 'changes/42/detail'
gerrit api 'changes/42/revisions/current/files/'
gerrit api 'changes/42/revisions/current/files/src%2Fmain.ts/diff'
gerrit api 'changes/42/comments'
gerrit api 'changes/42/revisions/current/review' --method POST --data '{"message":"Reviewed","labels":{"Code-Review":1}}'
```

数字 42 和标签分值仅为示例，实际目标、revision、标签与允许分值以已核实的实例数据为准。查询结果最后一条含 `_more_changes: true` 时，用 `S` 分页；不要把单页结果当作全部。文件 `/content` 返回的字符串通常是 base64，需要按 API 文档解码。

评审评论、投票、提交、放弃、恢复等操作须符合用户请求和当前授权。插件支持该实例的通用 REST API，不按静态动作列表限制业务操作。HTTP 403 表示权限不足，404 也可能是目标不可见；明确报告错误，不换账号重试。网络中断后先读取当前状态确认写操作结果，再决定后续动作。

没有本轮执行入口时报告不可用，不从 PATH 寻找其他程序或读取本机其他账号。此插件不代理 Git push；本地代码处理遵循宿主现有工具能力。

官方协议说明：https://gerrit-review.googlesource.com/Documentation/rest-api.html
变更接口：https://gerrit-review.googlesource.com/Documentation/rest-api-changes.html
