---
name: usage
description: Use this plugin through its connected personal account.
---

# 钉钉 DWS

提供方为 `dws`，账号能力为 `dws`，原生命令为 `dws`。当前账号连接和运行入口以宿主快照、实际工具和回执为准。

管理员已导入并准入的 DWS 补充资料可在未登录时阅读；按任务加载插件中对应的 Skill（名称加 `dws:` 前缀）：

| 需求 | Skill |
| --- | --- |
| 人员语义检索、跨源搜索 | `dingtalk-aisearch` |
| AI 表格、多维表 | `dingtalk-aitable` |
| 日程、会议室 | `dingtalk-calendar` |
| 消息、群聊 | `dingtalk-chat` |
| 精确通讯录查询 | `dingtalk-contact` |
| 在线文字文档正文 | `dingtalk-doc` |
| 文件、目录、钉盘 | `dingtalk-drive` |
| 消息与审批事件监听 | `dingtalk-event` |
| 邮件 | `dingtalk-mail` |
| AI 听记 | `dingtalk-minutes` |
| 审批、考勤、电子表格等长尾产品 | `dingtalk-misc` |
| 待办 | `dingtalk-todo` |
| 知识库空间与节点 | `dingtalk-wiki` |
| 跨产品或入口不明确 | `dingtalk-shared` |

技能包未部署时，本轮若有原生桥接和 `run_command`，先用 `dws --help`，再读相关子命令帮助；不要猜测命令参数。账号已连接不表示每个产品或资源都有权限。

若只有旧版 `personal_tools` 入口，以实际目录为准：现有动作可能包含 `dws.doc.search`、`dws.doc.fetch`、`dws.todo.self.create`。读取其输入 schema 和 readiness；写操作遵守本轮宿主确认机制，不以读到了完整 DWS 文档代替授权。

账号未连接或已过期时，引导用户在「我的账号」连接或更新钉钉账号；不在任务中发起登录或传入 `--profile`、`--config`。执行入口不可用时，报告原因，不自行寻找 PATH 中的替代程序。
