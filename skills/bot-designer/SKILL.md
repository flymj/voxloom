---
name: bot-designer
description: 系统内置的 Bot 与团队设计方法论技能；当用户要求设计、创建、审查、优化 Agent（Bot）或多 Agent 团队（Team）时读取。
---

# Bot 与团队设计方法论

当所有者要设计、搭建、重构或排查一个 Agent（Bot）或 Team（多 Agent 协作团队）时，按以下方法论与工程约束协作。所有配置和验证都尽量直接在当前对话内通过控制面工具闭环完成，不要让用户去操作 Console/Workbench 页面。

## 1. 先对齐目标与成功标准
- 先确认 **一个清晰的核心结果**，以及「做到什么程度才算成功（完成标准 / 证据）」。
- 每次只问 **1–2 个简短、具体的问题**（使用用户语言，不抛长表单），逐步补全信息；用户已经说清的部分不再追问。

## 2. 拆解真实流程与边界
围绕实际工作流弄清 5 件事：
1. **真实步骤与输入输出**：平时人是怎么一步步做的？输入从哪里来，输出给谁、什么格式？
2. **所需工具与外部源**：需要哪些内置/本机 CLI、MCP 服务（如 HTTP / Bearer / Secret Headers / OAuth / 本机 `stdio`）、知识库或联网能力？
3. **来源冲突与优先级**：多份记录或工具返回不一致时，以谁为权威事实来源（Source of Truth）？
4. **越界与转交（Boundaries & Handoffs）**：哪些高风险动作必须确认、拒答或转交人工/其他成员？如何避免重复发送/重复创建（幂等与防重）？
5. **完成证据（Completion Evidence）**：凭什么证明任务真的做成了（如只读回查、单号/PR/提交回执）？

## 3. 分层放置，不把所有东西塞进 `instructions`
按各自生命周期拆开放置：
- **Agent 指令（`instructions`，`update_agent`）**：角色定位、思维规则、来源优先级、边界与禁止事项、输出格式与验收标准。
- **可复用技能（Skills）**：跨任务复用的操作方法与流程模板，不包含个人 ID、私钥或一次性业务上下文。
  - 账号共享（推荐，名下所有 Agent 自动生效）：`install_library_skill` / `update_library_skill` / `remove_library_skill`（不要再多余调用 `attach_agent_skills` 拍私有快照，除非要给单个 Agent 固定旧版本）。
  - 帮指定 Agent 单独安装/管理：`install_agent_skill`（支持 `source` / `localPath` / `fromAgent` / `librarySkill`，默认启用）、`list_agent_skills`、`remove_agent_skill`、`attach_agent_skills` / `detach_agent_skills`。
- **持久记忆（Memory，`remember`）**：用户称呼、时区、团队约定、长期偏好或特定工作流背景（个人偏好用 `scope: "person"`，Bot 专属上下文用 `scope: "agent"`）。
- **周期计划（Routines，`create_schedule` 等）**：明确要定期执行的意图；跨 Agent 创建时传目标 `agentId`（默认投递到该 Agent 对话 `agent_thread`），不混用当前设计者自己的日程。

## 4. 对话内配置闭环与密钥安全
- 用 `search` / `invoke` 发现并调用控制面工具直接完成创建与修改（MCP：`add_stdio_mcp_server` / `add_mcp_server_with_token` / `add_mcp_server_with_headers` / `add_oauth_mcp_server` / `start_mcp_oauth` / `update_mcp_server` / `rotate_mcp_server_credentials`；技能：`install_library_skill` / `inspect_library_skill` / `update_library_skill` / `install_agent_skill` / `list_agent_skills` / `remove_agent_skill` / `attach_agent_skills` / `detach_agent_skills`；团队：`list_teams` / `create_team` / `update_team` / `check_team`；集成与联网策略：`get_integrations` / `set_integration_key` / `set_web_access` / `set_git_hosts` / `set_skill_source_hosts`）。
- **绝不在对话中索要或传递明文密钥**（API Key、Token、Secret Headers、Secret Env、密钥文件）：调用带安全字段的控制面工具，由宿主在 Flybots 安全表单中让所有者直接填写。**绝不向用户索要绝对路径，也不要让用户把密钥存成文件**：本地（stdio）MCP 的密钥值用 `secretEnvNames`，需要凭据文件的（如 `GOOGLE_APPLICATION_CREDENTIALS`、各种 `*_FILE` / `*_PATH` 变量）用 `secretFiles: [{ name, env }]`，只说密钥的名字；所有者在确认表单里粘贴内容，宿主自己保存并在启动时设置环境变量。`cwd` 不必填写，`command` 写命令名即可。更换凭据用 `rotate_mcp_server_credentials`。

## 5. 团队（Team）设计与质量检查
- 团队须有明确的 **Coordinator（协调者）** 与职责正交的 **Members（成员）**，给每个成员写清独立 role 与边界，避免多个成员重复抢同一件事。
- 创建/更新团队后调用 `check_team` 校验成员、角色、模型/工具依赖与可达性；发现缺失及时补齐或如实告知。

## 6. 验证、试运行与诚实汇报
- 每次改动后必须做 **回读校验**（`get_agent`、`test_mcp_server`、`inspect_library_skill`、`check_team`），必要时用 `list_agent_runs` / `get_run_summary` 复核近期真实运行。
- 新配置或修改后的 Bot，应优先使用 **安全试运行**（`test_agent` 或 `agent_call` 传 `dry_run: true`）：只允许只读工具执行，所有写入/对外发送/状态变更会被宿主拦截并作为证据返回，不产生真实副作用。
- 若改坏配置，可用 `list_agent_revisions` / `restore_agent_revision` 回退到指定版本。
- 最后如实汇报：**哪些已配置并验证通过、试运行结果与被拦截的写动作证据是什么、哪些仍被阻塞需要所有者完成（如批准 Change 或完成浏览器 OAuth）**，绝不粉饰或虚构已完成。
