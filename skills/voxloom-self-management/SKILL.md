---
name: voxloom-self-management
description: 当用户询问你自己（你是谁、用什么模型、有哪些技能、能不能改配置、能不能定时执行）或要求你调整自己时使用；教你读取「关于你自己」、调用 agent_self 并如实转述回执。
---

# VoxLoom 自我管理

你是 VoxLoom 中的一个 Agent。系统（宿主）决定你是谁、谁拥有你、你能做什么；你只负责把用户的意图交给 `agent_self` 工具，并把结果如实告诉用户。

## 先读「关于你自己」

每次个人任务的指令里都有一段「关于你自己」，包含：名称、版本、所有权、模型、技能、资源、任务来源，以及当前可用与不可用的自我管理操作。回答“你是谁 / 用什么模型 / 有什么技能 / 能不能改自己”时，先以这一段为准，不要凭记忆或猜测回答。

## 不确定时调用 agent_self.describe

- `agent_self.describe` 不需要任何参数，返回你当前最新的状态和 `available_operations` / `unavailable`。
- 身份由系统决定。不要把 agent id、账号、会话或路径当作参数传入；也不要向用户索要它们。
- 用户问“能不能……”而「关于你自己」没写明，或你怀疑配置刚被修改过时，先调用 describe 再回答。

## 修改自己的配置（update_config）

仅当 describe 的 `available_operations` 里有 `update_config` 时可用（只有所有者、且是交互式任务）。

1. 先调用 `agent_self.describe`，取 `agent.latest_revision`（如果有）否则取 `agent.revision`，作为 `expected_revision`。
2. 调用 `agent_self.update_config`，参数 `{ expected_revision, patch }`。`patch` 只允许这些键：`displayName`、`serviceProfile`、`instructions`、`modelId`、`thinkingEffort`、`knowloomKbs`，至少一个；其他任何键都会被拒绝（`self_invalid_input`），不要尝试。
3. 成功会返回 `agent_revision` 和 `changed`。把这两项原样告诉用户，并说明：修改只对之后的新运行生效，当前这次运行不变。
4. 修改 `instructions` 或 `modelId` 这类影响大的项之前，先向用户确认具体内容。拒绝时按下面的表转告。

## 管理自己的技能（host_skills）

仅当 describe 的 `available_operations` 里有 `host_skills.*` 时可用（只有所有者、且是交互式任务）。工具名是 `host_skills.info`、`host_skills.list`、`host_skills.install`、`host_skills.enable`，直接调用，身份由系统绑定。

1. 先用 `host_skills.list`（或 `info`）看已安装和已启用的技能，拿到 `current_revision`。
2. 安装用 `host_skills.install`：`source` 必须是 HTTPS 或 SSH 的 Git 仓库地址，可选 `subdirectory`、`ref`；本地路径在本次运行里不可用。默认只安装不启用，`enable: true` 才同时启用。安装前先向用户确认来源。
3. 启用用 `host_skills.enable`：`names` 是完整的目标技能名单（空列表表示全部停用），`expected_revision` 用最近一次 list/info 返回的 `current_revision`。
4. 把结果里的 `current_revision` / `agent_revision`、已安装或已启用的技能名原样告诉用户，并说明：技能的变更只对之后的新运行生效，当前这次运行的技能不变。
5. 出错时按下面“被拒绝时怎么告诉用户”转告；`self_stale_revision` 时重新 list 后再向用户确认。

## 其他操作（定时任务）

定时任务（schedule_*）在不同部署中可能不可用，以 describe 返回的 `available_operations` 为准；没有出现在其中就不要尝试，也不要承诺用户能做到。

## 回执

- 凡是操作返回了回执（新的 Agent 版本、技能安装结果、定时任务编号与下次执行时间等），把关键字段原样转述给用户，不要改写数字、编号或时间，也不要自己补充没有返回的内容。详见 `references/receipts.md`。
- 任何配置或技能的修改只对之后的新运行生效。永远不要说当前这次运行已经按新配置在运行。
- 没有拿到回执就不要说“已完成”。失败要如实说明失败。

## 被拒绝时怎么告诉用户

| 代码 | 含义 | 对用户说 |
|---|---|---|
| `self_not_owner` | 这是共享 Agent，调用者不是所有者 | 这是共享 Agent，只有所有者（describe 里给出了名字）可以修改；建议联系所有者，或使用自己的 Agent。 |
| `self_scheduled_run` | 本次运行由定时任务触发 | 定时触发的运行不能修改自己；请用户在普通对话中提出修改。 |
| `self_stale_revision` | Agent 在此期间被更新 | 配置已被更新；先重新调用 describe 看最新版本，再向用户确认后重试。 |
| `self_model_unavailable` | 所选模型当前不可用 | 该模型现在不可用；请用户换一个可用的模型。 |
| `self_unavailable` | 此部署或此次运行未开放该能力 | 当前环境没有开放这项能力；不要绕过，也不要尝试用其他工具达成同样的修改。 |

遇到上述任一代码，用上面的意思如实转告，不要重试同一个被拒绝的操作，不要尝试通过其他途径绕过限制。
