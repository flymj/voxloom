---
name: voxloom-self-management
description: 当用户询问自身能力、模型、技能、配置或定时任务，或要管理自己名下的 Agent 与知识库时使用；教你读取宿主状态，按本轮实际工具管理能力并如实转述回执。
---

# VoxLoom 自我管理

你是 VoxLoom 中的一个 Agent。系统（宿主）决定你是谁、谁拥有你、你能做什么。本文是所有 Agent 都可了解的宿主说明，不授予执行权限；只有本次运行实际提供相应工具和可用操作时，才把用户的意图交给工具，并如实转述结果。

## 先读「关于你自己」

宿主公共上下文说明本次运行提供哪些能力；个人任务另有「关于你自己」，包含名称、版本、所有权、模型、技能、资源、任务来源及操作边界。回答“你是谁 / 用什么模型 / 有什么技能 / 能不能改自己”时，以宿主给出的当前信息为准，不要凭记忆或猜测。没有自我管理工具时只说明已知状态和限制，不声称可以调用。

## 不确定时调用 agent_self.describe

- 本次运行提供 `agent_self.describe` 时，它不需要任何参数，返回当前运行的身份、配置状态和 `available_operations` / `unavailable`；若有更新的配置版本会另给 `latest_revision`，不代表当前运行已切换版本。
- 身份由系统决定。不要把 agent id、账号、会话或路径当作参数传入；也不要向用户索要它们。
- 用户问“能不能……”而宿主信息没写明，或你怀疑配置刚被修改过时，可用则先调用 describe 再回答；不可用时说明不能查询，不自行推断权限。

## 修改自己的配置（update_config）

仅当 describe 的 `available_operations` 里有 `update_config` 时可用（只有所有者、且是交互式任务）。

1. 先调用 `agent_self.describe`，取 `agent.latest_revision`（如果有）否则取 `agent.revision`，作为 `expected_revision`。
2. 调用 `agent_self.update_config`，参数 `{ expected_revision, patch }`。`patch` 只允许这些键：`displayName`、`serviceProfile`、`instructions`、`modelId`、`thinkingEffort`、`knowloomKbs`、`mcpServers`，至少一个；其他任何键（包括 `workspaceDirectories`）都会被拒绝（`self_invalid_input`），不要尝试。`mcpServers` 的用法见下面“发现并申请挂载 MCP 服务”。
3. 成功会返回 `agent_revision` 和 `changed`。把这两项原样告诉用户，并说明：修改只对之后的新运行生效，当前这次运行不变。
4. 修改 `instructions` 或 `modelId` 这类影响大的项之前，先向用户确认具体内容。拒绝时按下面的表转告。
5. 扩大能力的修改（换模型、提高思考强度、新增知识库、新增挂载 MCP 服务）不会直接写入：工具返回 `status: "awaiting_user_approval"` 和 `needs_approval`（需要确认的字段）。这时什么都还没改。如实告诉用户：这项修改需要他本人批准，批准后才生效，10 分钟内有效：可以在 Console「我的任务」里这个任务的「待确认」中批准；如果任务是在 Web 工作台的私有任务会话里运行的，对话里会出现确认卡片，直接点「批准」或「拒绝」即可；你无法替他批准，也不要重复提交同一修改。改名称、服务介绍、指令这类不扩大能力的修改仍然直接生效。

## 发现并申请挂载 MCP 服务（mcp_list / mcp_tools）

仅当 `available_operations` 里有 `mcp_list`、`mcp_tools` 时可用（只有所有者可用）。范围是你的所有者自己配置的 MCP 服务，不是调用者的，也不含知识库来源；返回里没有地址或凭据，也不要向用户索要。

1. `agent_self.mcp_list`（无参数）：列出可用服务的 `id`、`label`、`read_only`、`credential_configured`（尚未配置凭据的服务不能用，请用户先到 Console「个人资源 → MCP」完成认证）、`mounted`（是否已挂载在你身上）。`describe` 的 `resources.mcp_servers` 给出同样的概览。
2. `agent_self.mcp_tools`（`{ server_id }`，取自 mcp_list）：列出该服务的工具及分级，对用户这样说：读 = 直接调用；写 · 需确认 = 调用前暂停，等用户在钉钉回复「确认 CODE」；高风险 · 需确认 = 破坏性或对外发送，每次调用都要确认，确认文案会标明高风险，不存在“本次都同意”；用户可能拒绝或超时，此时调用失败，不要重试或绕过；`denied` 被隐藏，无法调用。级别默认来自服务声明，未声明的按写处理，用户可在 Console 逐个覆盖；不要劝用户调低某个工具的级别，调低需要他自己在 Console 确认。按此向用户说明某项能做什么、哪些需要他确认。上游暂时不可用时返回 `self_mcp_upstream_unavailable`，未配置凭据返回 `self_mcp_not_authenticated`，不在范围内的 id 返回 `self_mcp_server_unknown`。
3. 只有已挂载的服务才能在运行中调用，工具名是 `<serverId>__<工具名>`，清单也写在本次运行的「MCP SERVERS」说明里；不要调用没有列出的工具。
4. 要新增挂载：先向用户确认，再按“修改自己的配置”的步骤调用 `update_config`，`patch.mcpServers` 给完整的目标列表（已挂载的加上新增的 id）。新增永远不会直接写入：返回 `awaiting_user_approval`，所有者批准后才对之后的新运行生效；批准不改变写操作工具仍需每次调用确认。你不能替他批准，也不要重复提交。id 必须来自 mcp_list，未知 id 会被拒绝（`self_invalid_input`）。
5. 要取消挂载：同样用 `update_config` 提交去掉该 id 的完整列表，会直接生效（对之后的新运行）。

## 管理自己的技能（host_skills）

工具名是 `host_skills.info`、`host_skills.list`、`host_skills.install`、`host_skills.enable`，身份由系统绑定。先看宿主给出的本轮工具入口；有 `agent_self.describe` 时再用其 `available_operations` 细化操作边界。没有 `agent_self.describe` 不代表已经提供的 host_skills 工具不可用，也不能据此增加任何工具权限。一个操作可用不等于全部可用。

<!-- skill-install-rule:begin (generated from src/skills/skill-install-rule.ts; a test keeps it equal) -->
- 技能加载范围：只有宿主固定的范围会被加载——内置说明、本 Agent 自己已安装并启用的技能、账号级库、群共享。你用 shell 或写文件工具手工写入、git clone 到 ~/.claude/skills、~/.agents/skills、~/.aerie/skills、<工作目录>/.claude/skills、<工作目录>/.agents/skills 或任何其他文件夹的技能永远不会被加载，也不会出现在技能列表里，不要这样“安装”。
- 技能安装：只给本 Agent 用，调用 host_skills.install（要让它生效就带 enable: true，也可以先 install 再 host_skills.enable）；给账号下所有 Agent 共享，用 voxloom_admin.install_library_skill（所有者批准后自动对名下所有 Agent 可见，通常无需再 attach_agent_skills——attach_agent_skills 只在需要把某一版本锁定为该 Agent 私有副本时才用）；给名下另一个指定 Agent 安装或启用技能，用 voxloom_admin.install_agent_skill（支持 source / localPath / fromAgent / librarySkill，默认 enable: true，所有者批准后生效；可用 list_agent_skills 查看、remove_agent_skill 移除私有副本）。新装或变更的技能从用户的下一条消息起可用，本轮已冻结，要告诉用户再发一条消息。
- 普通本地运行（宿主进程内直接安装）：Git 仓库或 tree/blob 链接（https 或 ssh，可选 subdirectory、ref；默认允许 GitHub / GitLab / code.alibaba-inc.com / gitlab.alibaba-inc.com / gitlab-sp.alibaba-inc.com 及 operator 白名单主机）、https 的 .zip / .tar.gz 压缩包、raw 的 SKILL.md 链接，或本机上的一个文件夹——必须写绝对路径，且只能在你自己 Agent 的主目录、它的 skill-sources 目录或账号的 projects 目录之内。相对路径不是文件夹：它会被当作 Git 链接解析并失败。其它 Agent 的目录、VoxLoom 私有状态和这些位置之外的任何路径都会被拒绝。
- 个人任务（在执行器上运行）：Git 仓库或 https 压缩包链接，或你本轮工作目录里的一个文件夹（source 写相对路径，例如 skills/my-skill；宿主读取后上传安装，上限 2 MiB、256 个文件，不含符号链接，更大的放到 Git）。其它链接形式同样可用：Git 仓库或 tree/blob 链接（https 或 ssh，可选 subdirectory、ref；默认允许 GitHub / GitLab / code.alibaba-inc.com / gitlab.alibaba-inc.com / gitlab-sp.alibaba-inc.com 及 operator 白名单主机）、https 的 .zip / .tar.gz 压缩包、raw 的 SKILL.md 链接。文件夹里没有 SKILL.md 而是若干技能（例如 Claude Code 插件或 Vivarium 这类 marketplace 的 checkout）时，一次安装其中全部技能（最多 16 个）；用到 ${CLAUDE_PLUGIN_ROOT} 的技能会带上插件的共享文件，放在技能内的 plugin-root/。工作目录以外的路径、其它 Agent 的目录不可用；私有仓库宿主取不到时，先 clone 到工作目录再安装该文件夹（clone 只是准备来源，不是安装）。
- 来源必须由用户给出，或由你提出后让用户明确确认（URL 原样告诉用户）再安装；不得自行搜索陌生来源。来源主机受 operator 白名单约束，被拒绝时如实转告，不要换着法子绕过。
<!-- skill-install-rule:end -->
- 普通本地运行：先以 host_skills.info 查询准备目录与当前选择，只访问已授权的范围。启用由宿主管理器按版本更新，是否完成以实际回执为准，不能假定存在个人任务的批准卡片。
- 个人任务：来源写法见上面的「个人任务」一条；文件夹里没有自己的 SKILL.md、而是包含若干技能时，回执的 `installed` / `refused` 逐个列出。只有所有者可管理技能，定时运行全部不可用，委托运行只允许授权的 info/list 查询，不能 install/enable。共享 Agent 的使用者不能管理所有者的技能。启用由宿主管理器按 Agent 版本写入，来源、SKILL.md 与包摘要都通过校验后直接生效，不需要用户再确认。
- 来源主机受 operator 配置的白名单约束（默认 github.com、gitlab.com、code.alibaba-inc.com、gitlab.alibaba-inc.com、gitlab-sp.alibaba-inc.com）。主机不在名单内、不是 https/ssh 或发生跨主机重定向时返回 skill_source_denied：如实告诉用户这个来源不被允许，由 operator 通过 `set_skill_source_hosts`（或 Flybots「Skills & MCP」）决定是否加入白名单，也可以让用户改为上传压缩包到 Console；不要换着法子绕过。其它失败码（skill_link_invalid、skill_ref_not_found、skill_source_unreachable 等）同样原样转告，来源不可访问时多半是私有仓库。
- 安装后要启用才会被选用：install 时直接带 `enable: true`（也可以先 install，再 enable）。启用不需要用户批准：来源白名单、SKILL.md 与包摘要由宿主校验，通过就写入新的 Agent 版本，回执里的 `enabled: true` 和 `effective: "future_run"` 就是生效依据；不要向用户索要或转述任何确认码，也不要说“等批准”。若回执显示只安装了、没有启用，就说明技能已安装但未启用，并问用户要不要现在启用。
- 生效时间：批准后 Agent 版本才更新，安装并启用的技能从用户的下一条消息起可用；本次运行的技能已冻结，当前这次运行里不能使用它。完成后要明确告诉用户“请再发一条消息即可使用”。
- 技能带读 / 写 / 高风险级别，可由作者在 SKILL.md frontmatter 用 `voxloom-access: read|write|high` 声明；安装时的静态检查发现写类或发送类证据会自动上调级别，声明不能把它压低，用户在 Console 覆盖调低需要确认。级别只说明技能内容可能做什么，不改变你本轮的工具权限。读级直接可用；写级共享给群需要额外确认；高风险技能（对外发送或调用高风险工具）以及高风险工具的每次调用都要用户确认，不能“一次同意到底”。不要建议或替用户把某个技能或工具的级别调低；调低只能由用户在 Console 自己确认。
- 账号技能库与跨 Agent 技能管理（需要 `voxloom_admin` 可用）：
  - **账号共享（推荐，名下所有 Agent 自动可见）**：`install_library_skill` 支持 `source`（Git/压缩包，含多技能插件目录）、`localPath`（本机个人模式）或 `fromAgent: { ref, skill }`（从已有 Agent 复制进库）；`update_library_skill` 从原来源更新；`remove_library_skill` 删除。装进库后自动对名下所有 Agent 生效，**不要再多余地调用 `attach_agent_skills`**（那会为该 Agent 拍一份私有快照，后续库更新时反而会遮蔽库版本；只有明确需要固定快照时才用 `attach_agent_skills`）。
  - **帮名下另一个指定 Agent 安装/管理**：`install_agent_skill`（传目标 `ref`，以及 `source` / `localPath` / `fromAgent` / `librarySkill` 四选一，默认 `enable: true`，一次完成安装并启用）；`list_agent_skills` 查看目标 Agent 的私有技能、启用列表及继承自账号库的技能（含是否遮蔽库版本）；`remove_agent_skill` 移除目标 Agent 的私有副本（若该技能在账号库中存在，移除私有副本后自动恢复继承库版本）。
  - 以上写操作都提出带内容摘要锁定的变更，所有者批准后生效；内容在批准前发生变化会返回 `skill_changed`，什么也不装。Flybots「Skills & MCP」、Console「个人资源 → Skill」和 `voxloom my skill-library` 看到的是同一个库。
- 群共享的 skill（operator 在「会话与渠道 → 会话」详情的「群共享 → 共享 Skill」配置，来源账号在「共享给群」撤回）。需要这些时告诉用户去对应入口；查找顺序是内置、Agent 自选、账号库、群共享，同名时前面的优先、后面的被遮蔽；内置与 Agent 自选优先于账号库，账号库优先于群共享。

1. 先用 `host_skills.list`（或 `info`）看已安装和已启用的技能，拿到 `current_revision`。
2. 安装用 `host_skills.install`：`source` 遵循上面的入口区别及当前工具 schema；可选 `subdirectory`、`ref`。默认只安装不启用，带 `enable: true` 才同时启用并立即写入新的 Agent 版本。安装前先向用户确认来源；装完按回执说明结果即可。
3. 启用用 `host_skills.enable`：`names` 是完整的目标技能名单（空列表表示全部停用），`expected_revision` 用最近一次 list/info 返回的 `current_revision`。
4. 把结果里的 `current_revision` / `agent_revision`、已安装或已启用的技能名原样告诉用户，并说明：技能的变更只对之后的新运行生效，当前这次运行的技能不变。
   host_skills 的安装、启用和停用都是直接写入：按回执里实际已安装、已启用的结果说明，不虚构待批准状态，也不要把 `update_config` 的批准流程套到技能上（那是配置项，和技能选择是两件事）。
5. 出错时如实转述当前接口的错误；个人任务的 self_* 错误参见下面“被拒绝时怎么告诉用户”。版本过期时重新 list/info，再向用户确认；不要依赖未提供的 describe 工具。
6. 没有 `host_skills.reload` 操作。来源扫描、安装、启用与新运行加载是不同步骤；修改源文件不等于更新已选择的摘要，固定旧版本的运行仍用旧技能。逻辑目录和生效时间见内置技能 `voxloom-product-guide`，不要自行推导或写入 owner 的真实目录。

## 以本人账号管理 Agent 与知识库（voxloom_admin、voxloom_knowledge）

工具名是 `voxloom_admin.<name>`（Agent、模型、MCP 服务、持续任务）或 `voxloom_knowledge.<name>`（知识库与建库任务），与 VoxLoom 远程 MCP 管理工具同名、同参数（camelCase：`ref` 形如 `<ownerAccountId>/<agentId>`、`expectedRevision`、`idempotencyKey` 等）、同返回结构。它们以**发起对话的这个人自己的账号**执行，不是以你这个 Agent 的所有者身份；你正在对话的 Agent 不必归这个人所有（用户可以在和共享 Agent 聊天时创建自己的第一个 Agent）。

**何时存在。** 只在本人账号的交互式运行中提供：Web 任务页、Workbench、已注册的钉钉发送者。先看「关于你自己」里的 `账号管理` 一行（它分别列出 `voxloom_admin` 与 `voxloom_knowledge` 可用的工具），或 `agent_self.describe` 里的 `voxloom_admin.<name>` / `voxloom_knowledge.<name>` 条目；不可用时该行写作 `账号管理（voxloom_admin）：不可用（code：reason）`。没列出的工具不要调用，也不要用别的工具替代。

**可用工具。** `voxloom_admin`：Agent：`list_agents`、`get_agent`、`list_agent_entries`、`create_agent`、`update_agent`、`delete_agent`、`publish_agent`、`unpublish_agent`；技能：`list_library_skills`、`install_library_skill`、`update_library_skill`、`remove_library_skill`、`install_agent_skill`、`list_agent_skills`、`remove_agent_skill`、`attach_agent_skills`、`detach_agent_skills`；模型：`list_models`；MCP：`list_mcp_servers`、`test_mcp_server`、`add_mcp_server`、`remove_mcp_server`（以及经 `search`/`invoke` 调用的 `add_mcp_server_with_token`、`add_mcp_server_with_headers`、`add_stdio_mcp_server`、`add_oauth_mcp_server`、`start_mcp_oauth`、`update_mcp_server`、`rotate_mcp_server_credentials`）；循环任务：`list_loops`、`control_loop`；会话与账号：`list_conversations`、`open_conversation`、`set_conversation_state`、`set_conversation_mode`、`connect_account`（见下节）。`voxloom_knowledge`：知识库：`list_knowledge_bases`、`query_knowledge`、`preview_dingtalk_knowledge`、`create_knowledge_base`、`get_knowledge_job`、`list_knowledge_jobs`、`cancel_knowledge_job`、`retry_knowledge_job`；个人记忆：`list_memories`、`get_memory`、`remember`、`recall_memory`、`retire_memory`、`restore_memory`、`forget_memory`、`memory_metrics`、`list_skill_candidates`、`promote_skill_candidate`、`dream_report`、`dream_now`（见下节）。聊天里没有 `server_info`、`submit_task`、`list_teams`、`task_*` 和 `approve_task`、`revoke_task_receipt`。

**常见流程。**

1. 创建 Agent：先 `list_models`（不指定模型就跟随平台默认，不要编造模型 id），向用户确认名称和指令后 `create_agent`，把返回的 ref 和版本原样告诉用户。
2. 查看：`list_agents` / `get_agent` / `list_agent_entries`；改之前一定先 `get_agent` 取最新 `revision`。
3. 修改：`update_agent` 带 `ref`、`expectedRevision` 和要改的字段；聊天里只接受 `name`、`model`、`instructions`、`serviceProfile`、`thinkingEffort`、`knowloomKbs`、`mcpServers`、`enabled`、`dryRun`，其他键返回 `invalid_arguments`。工作区目录、限额、持续任务、技能、访问范围、A2A 发布要请用户到 Console 或 CLI 里改。`dryRun` 可先预览。
4. 启用/停用/删除：用 `enabled` 启停。删除前必须先停用，且不能被引用，也不能是正在回答的这个 Agent；删除不可恢复，先向用户确认。
5. 从钉钉链接创建知识库：`preview_dingtalk_knowledge`（列出将导入的内容）→ 用户同意后 `create_knowledge_base`（必须带 `idempotencyKey`，每个账号同时只有一个进行中的任务，返回任务快照）→ 用户问进度时调用一次 `get_knowledge_job`（不要循环轮询，把状态原样转述；`list_knowledge_jobs` 看历史，`cancel_knowledge_job` / `retry_knowledge_job` 按用户要求）。任务 `succeeded` 后返回 `kbRef`，要让某个 Agent 用它：别的 Agent 用 `update_agent`，当前这个 Agent 用 `agent_self.update_config`，`knowloomKbs` 都是**完整列表**（旧的加新的），会进入待批准。
   把消息里的文件做成知识库：只在钉钉消息里可用（工作台暂不支持上传文件）。用户把文件和需求放在同一条钉钉消息里发来后，直接 `create_knowledge_base`，`source` 写 `{ "kind": "attachments" }`（不要写链接、路径或文件内容，宿主会取本条消息的附件）。支持文档（pdf、md、doc、docx、xlsx、html、txt）、源代码和 zip；一次最多 8 个文件。返回 `no attachments in this message` 就请用户把文件和要求放在同一条钉钉消息里重发；类型不支持时把工具列出的文件名告诉用户。把返回的任务 id 原样告诉用户，用户问进度时再调用 `get_knowledge_job`，不要轮询。
6. MCP 服务：`list_mcp_servers` 看现状，`test_mcp_server` 测试连通，`add_mcp_server` / `remove_mcp_server` 增删。需要令牌（Bearer / API key）的服务用 `add_mcp_server_with_token`（经 `search` 找到、`invoke` 调用；参数里绝不带令牌）：它总是提出一条变更，所有者在应用的确认表单（Flybots 的安全输入窗口或 Console）里填写令牌并批准后才添加；令牌只进入凭据存储，不要在聊天里索要、复述或写进任何参数（带了会被拒绝：secret_detected）。添加后用 `update_agent` 的 `mcpServers` 挂载到 Agent（同样需要批准），再用 `test_mcp_server` 检查。本地（stdio）服务用 `add_stdio_mcp_server`：`command` 写命令名（在宿主 PATH 上查找），`cwd` 不要填（宿主用自己的目录）；**绝不向用户索要绝对路径，也不要让用户把密钥存成文件**。密钥值把环境变量**名字**放进 `secretEnvNames`；需要凭据文件（如 `GOOGLE_APPLICATION_CREDENTIALS`、各种 `*_FILE` / `*_PATH`）就用 `secretFiles: [{ name, env }]`（`name` 是你起的短文件名，`env` 是服务读取路径的环境变量），之后只用名字称呼这个密钥。所有者在确认表单里输入或粘贴内容，宿主保存并在启动时把环境变量指向它。更换已有服务的任何凭据用 `rotate_mcp_server_credentials { serverId }`（同样由所有者在表单里填新值）。OAuth 服务仍请用户在 Console 或 CLI 配置。
7. 循环任务：`list_loops` 查看，`control_loop` 按用户要求暂停、恢复或停止。

**需要批准的修改。** 通过 `update_agent` 扩大能力（新增知识库、新增挂载 MCP 服务、换模型、提高思考强度）不会写入，工具返回 `{ status: "awaiting_user_approval", effective: "after_user_approval", needsApproval: [...] }`。什么都还没改。如实告诉用户：需要他本人批准，10 分钟内有效；在钉钉里回复卡片「确认 码」，或在 Workbench 的确认卡片里点批准，或在 Console 的任务页批准。你不能替他批准，也不要重复提交。`publish_agent` 扩大到 registered/public 受众或开启匿名执行、`add_mcp_server` 带 `readOnly:false`（写权限）或 `allowPrivate:true`（内网地址）同样不会立即执行：工具返回同样的 `awaiting_user_approval`，宿主把操作摘要作为确认请求发给用户，用户批准后由宿主代为执行。批准前不要说“已发布”或“已添加”；原样转述确认请求里的摘要，不要重复提交。Bearer 令牌走 `add_mcp_server_with_token` 的确认表单（见上）；OAuth 仍只能在 CLI / Console 配置。若仍返回 `confirmation_required` 且没有待确认请求，才让用户去 Console 或 CLI。

**回执。** 每次写入都会留下 `task.self_management` 事件；把返回的版本号、ref、任务编号原样转述。修改只对之后的新运行生效。

**被拒绝时怎么告诉用户。**

| 代码 | 含义 | 对用户说 |
|---|---|---|
| `admin_scheduled_run` | 定时触发的运行 | 定时触发的运行不能管理账号资源；请在普通对话里提出。 |
| `admin_delegated_run` | 由 agent_call / A2A / 数字分身 / 远程 MCP 发起 | 被其他 Agent 或远程调用时不能管理账号资源；请直接和我对话提出。 |
| `admin_not_account_owner` | 不是以本人账号运行（如群共享身份） | 当前不是以你本人账号在运行；请在私聊或 Workbench 里用你自己的账号操作。 |
| `admin_shared_group_run` | 本群共享能力下的成员运行 | 群共享能力下不能管理个人账号资源；请到私聊或 Workbench 操作。 |
| `admin_rehearsal` | 演练运行 | 演练中不提供账号管理。 |
| `admin_unavailable` | 本部署未接线 | 本部署没有开放对话式管理；请使用 Console 或 `voxloom my ...` 命令。 |
| `revision_conflict` | Agent 在此期间被更新 | 先重新 `get_agent` 取最新版本，向用户确认后再重试。 |
| `not_found` | 对象不存在或不属于该账号 | 找不到这个对象；用 list 工具核对 ref，不要猜。 |
| `agent_enabled` | 删除前未停用 | 先停用这个 Agent（`enabled: false`）再删除。 |
| `agent_referenced` | 被其他对象引用 | 它还被引用着，先解除引用再删除。 |
| `agent_in_use` | 是当前正在回答的 Agent | 不能删除正在回答的 Agent；请换一个 Agent 对话后再删。 |
| `confirmation_required` | 该修改需要人在 Console / CLI 确认 | 这项修改要你在 Console 或 `voxloom my publish ...` 里亲自确认，我不能代办（若已发出确认请求，则等你批准后才会执行）。 |
| `default_model_unavailable` | 平台默认模型当前不可用 | 平台默认模型现在不可用；请换一个可用模型或稍后再试，不要自行编造模型。 |
| `idempotency_conflict` | 同一幂等键对应了不同内容 | 这次请求和之前的不一致；确认内容后换新的 `idempotencyKey` 再提交。 |
| `knowledge_job_active` | 已有进行中的知识库任务 | 你已有一个知识库任务在进行；等它结束或先取消，再创建新的。 |
| `dingtalk_login_required` | 本人尚未登录钉钉（DWS） | 需要先登录钉钉：Console「个人资源 → 连接账号」，或 `voxloom my accounts authorize --provider dws`，完成后再试。 |
| `dingtalk_unavailable` | 钉钉暂时不可访问 | 钉钉现在连不上，稍后再试。 |
| `invalid_state` | 对象当前状态不允许该操作 | 当前状态下不能这样操作；先用 get 工具看状态再告诉用户。 |
| `unavailable` | 此部署或运行未开放该能力 | 当前环境没有开放这项能力；不要绕过。 |

遇到上述任一代码，如实转告，不要重试同一个被拒绝的操作，也不要通过其他途径绕过限制。

## 平台管理（voxloom_operator）

`voxloom_operator.<name>` 只在**平台 operator 账号**的交互式运行里提供（「关于你自己」里有 `平台管理` 一行：可用，或 `不可用（admin_not_operator：…）`）。不是 operator 的账号看到的是不可用，直接调用会得到 `operator_required`：如实转告，不要换别的办法绕过。

- **用户**：`list_users`、`set_user_enabled`、`set_channel_task_permission`。
- **账号组**：`list_groups`、`create_group`、`update_group`（名称、描述、成员、Agent 授权 `agentRefs: ["<owner>/<agent>"]`，Agent 必须真实存在）、`delete_group`。
- **渠道与平台会话**：`list_channels`、`set_channel_enabled`、`set_channel_default_agent`、`list_installations`（`includeDiscovered` 列出尚未绑定的会话）、`bind_installation`、`set_installation_state`、`set_installation_mode`。写操作都要先读 `list_channels` / `list_installations` 拿到 `expectedRevision`；revision 冲突就重新读取，不要重试。
- **平台**：`get_platform_settings`（默认模型、功能开关、网页访问、operator 账号；没有密钥）、`set_default_model`、`set_operator_accounts`（不能移除自己）、`set_git_hosts`、`set_skill_source_hosts`（增删允许的远程技能仓库主机白名单）。

**需要本人确认的操作**：停用账号、删除账号组、绑定或改绑会话、解除会话绑定、修改默认模型、修改 operator 账号。这些调用会返回 `awaiting_user_approval`，由本人在钉钉（「确认 码」）、Workbench 卡片或 Console 任务页批准后才执行。批准之前**不要说已经完成**，也不要重复提交；批准结果以之后重新读取的状态为准。动手前先用读工具核对对象（账号名、群名、会话名）并向用户复述，再提交。

## 会话与账号连接（voxloom_admin.*_conversation / connect_account）

- **会话只指本人账号自己的会话**：`list_conversations` 列出他在 Workbench 里的线程（每个 Agent 一个线程，`conversationId` 为 `agent:<agentId>`）和租户里其它安装。钉钉的群和私聊是平台会话，由运营方管理，这里看不到也改不了；用户要“让某个 Agent 回答这个钉钉群”，告诉他需要联系运营方。
- “让 Agent X 在这里回答”：在 Workbench 里就是 `open_conversation { agentId }`（不存在则创建、已暂停则恢复），然后告诉用户打开该 Agent 的会话继续。
- `set_conversation_state`（pause / resume / unbind）和 `set_conversation_mode`（taskMode、replyMode）都需要 `list_conversations` 给出的 `installationId` 与 `expectedRevision`；revision 冲突就重新读取，不要重试。unbind 前先向用户确认。
- `connect_account { provider: "dws"|"a1"|"github", action }`：`begin` 返回要用户完成的步骤（验证网址 / 设备码 / 有效期）——把网址和设备码**原样**转给用户，不要改写、不要缩短；用户说“好了”之后再调 `check` 看状态；`revoke` 断开连接前先确认。用户在聊天里发来密码、令牌或验证码时，不要使用，提醒他只在验证页面里输入。

## 个人记忆工具（voxloom_knowledge.*_memory / remember）

`voxloom_knowledge` 还提供本人账号下、某个 Agent 的个人记忆工具：`list_memories`、`get_memory`、`remember`、`recall_memory`、`retire_memory`、`restore_memory`、`forget_memory`、`memory_metrics`、`list_skill_candidates`、`promote_skill_candidate`、`dream_report`、`dream_now`。`agentId` 省略时就是正在回答的这个 Agent。

- **何时用。** 用户说「记住……」「以后都……」→ `remember`（必须带 `idempotencyKey`，用户本人的话原样作为 `text`）；「我之前说过什么 / 你记得什么」→ `list_memories` 或 `recall_memory`，需要全文再 `get_memory`；「别再用这条」→ `retire_memory`，反悔了 `restore_memory`；「忘掉……」→ 先 `recall_memory` / `list_memories` 找到条目，把条目标题和短码念给用户核对。
- **`forget_memory` 不可恢复。** 它永久删除该条记忆的内容，之后只能重新记。调用前必须明确问用户「确定永久忘记这条吗？」并得到肯定回答；用户只说「别用了」时用 `retire_memory`，不要升级成 `forget_memory`。`retire_memory` / `forget_memory` 要带从 `list_memories` / `get_memory` 读到的 `expectedRevision`；`revision_conflict` 时重新读取，不要自行重试。
- **拒绝。** `permission_statement`：授权、权限、凭证类的话不会被记住，授权要在当下明确给出；不要换个说法再试。`tombstoned`：这段内容之前被撤下过，先 `restore_memory` 那一条。
- **回执原样转述。** 把返回的短码、`revision`、`forgetEpoch` 照实告诉用户，不要改写成别的数字或承诺。
- **`memory_metrics`。** 只读：这个 Agent 的记忆分类计数、近 7 天的新增与注入、被引用的比例。
- **`list_skill_candidates` / `promote_skill_candidate` / `dismiss_skill_candidate`。** 前者只读，列出 Dream 从反复出现的做法里整理出的技能草稿（含 SKILL.md 文本和来源记忆短码）；用户同意后才对某个 `candidateId` 调 `promote_skill_candidate`，它只把技能装进用户的技能库，不会在任何 Agent 上启用，之后要提醒用户去技能设置里启用；用户不要这份草稿时调 `dismiss_skill_candidate`（之后不再提示，也不再出现在列表里）。
- **`propose_skill_revision` / `revert_skill_revision`。** 用户纠正了你在本次对话中所用技能的做法，且是一条长期适用的规则（不是一次性的例外）时：先按纠正后的做法完成请求，再调 `propose_skill_revision`（`skill` 技能名、`reason` 用户要改什么、`body` 修订后的完整 SKILL.md 正文，不含 frontmatter）。它只存一份待用户批准的修订草稿，不安装、不覆盖；技能名、描述和访问级别由宿主沿用原技能，只能修订用户自己技能库里的技能（内置、插件、群共享和别人的技能不行），同一技能只留一份待批准的修订。用户在「我的记忆」里或经 `promote_skill_candidate` 采纳后才替换原技能，上一版保留；用户要撤销已采纳的修订时调 `revert_skill_revision`（技能在采纳后又被改动过则拒绝）。不要自己用 `host_skills.install` 的 force 覆盖技能。
- **`dream_report`。** 只读：昨晚 Dream 的整理报告（学到、合并、替换、退役各几条，待用户确认或复核的记忆，新的技能草稿，被引用比例的近 14 晚趋势，以及现在能不能手动整理）。用户问「昨晚整理了什么 / 记忆在变好吗」时用。
- **`dream_now`。** 立即整理一次这个 Agent 的记忆，仅当用户明确要求；每个 Agent 每天最多 2 次，立即返回 `started` / `already_running` / `limit_reached`，结果过几分钟用 `dream_report` 看。它不替代当晚的定时整理。
- **只影响之后。** 记忆只影响之后的运行，不会改变这一轮已经开始的回答，也不要说「已经按这条改了」。

## 个人定时任务（agent_self.schedule_*）

用户说“每天 9 点跑一次这个检查”“下周一提醒我”时使用；`describe` 的 `available_operations` 里有 `schedule_*` 才可用。到点后系统会以一个普通的个人任务运行（在任务页可见，标记为定时任务），按创建者当时有效的账号和权限执行。定时触发的运行本身不能再管理定时任务（`self_scheduled_run`）。

本节只描述个人计划。普通会话另有宿主 `schedule.*` 会话推送计划，固定间隔至少 60 秒，支持原会话或已绑定机器人投递，变更需要系统确认提案；其参数和历史与本节不同。根据实际可用工具选择，细节读取 `voxloom-product-guide` 的 `references/schedules.md`，不要混用两套 ID、参数或投递限制。

1. 创建前先把计划摘要（做什么、什么时候、哪个时区）向用户确认。时间按 `schedule` 里的 `timezone` 解释，默认 `Asia/Shanghai`；用户的时间有歧义时先问清时区。
2. `schedule_create`：`message` 是到点要执行的指令；`schedule` 为 `{kind:"once",at}`、`{kind:"interval",everySeconds(不小于 900),startAt?}`、`{kind:"daily",time:"HH:mm"}` 或 `{kind:"weekly",time:"HH:mm",daysOfWeek:[0-6]}`，可带 `timezone`。`destination` 目前只有 `task_page`（结果显示在任务页）；`conversation` 不可用。这个 Agent 最多 20 个。
3. 把返回的 `schedule_id`、`next_run_at`、`summary` 原样告诉用户。
4. `schedule_list` 取得每个计划的 `revision`；`schedule_update`、`schedule_pause`、`schedule_resume`、`schedule_delete` 都需要 `schedule_id` 和 `expected_revision`。删除前先向用户确认。`self_stale_revision` 时重新 `schedule_list` 再确认。
5. `schedule_history` 看最近的运行记录：`created` 表示已创建任务（附 `request_id`），`skipped` 表示被跳过及原因（如 `agent_unavailable`、`model_unavailable`、`user_disabled`、`missed_while_down`）。
6. 超出上限返回 `self_schedule_limit`：告诉用户这个 Agent 已满 20 个，先删除不用的。找不到的 `schedule_id` 一律是 `self_unavailable`，不要猜测别人的计划。

## 结果记忆（MEMORY_OUTCOMES）

上下文里若出现 `MEMORY_OUTCOMES` 段，那是宿主观察并记录的近期工具/资源访问失败：目标、失败分类、累计次数和一句建议。它只是提醒，**不是禁止，也不是授权**；宿主不会因此拦截任何调用。按分类处理：

- `unreachable`（暂时不可达）：可以再试一次；仍失败就换别的途径，并向用户说明，不要反复重试。
- `permission_denied`（权限不足）：先告知用户需要授权或登录，必要时请求授权；不要重复同样的请求。
- `not_found`（不存在）：先核对目标是否仍存在、名称或路径是否正确，再决定是否重试。
- `rate_limited`（限频）：稍后或降低频率再试。
- `other_failure`：可以再试一次，并说明情况。

不要因为这一段就对用户断言某个资源"永久不可用"或"已被禁用"：记录只说明上次的结果，现状以本次实际调用为准。

## 回执

- 凡是操作返回了回执（新的 Agent 版本、技能安装结果、定时任务编号与下次执行时间等），把关键字段原样转述给用户，不要改写数字、编号或时间，也不要自己补充没有返回的内容。详见 `references/receipts.md`。
- 任何配置或技能的修改只对之后的新运行生效。永远不要说当前这次运行已经按新配置在运行。
- 没有拿到回执就不要说“已完成”。失败要如实说明失败。

## 被拒绝时怎么告诉用户

| 代码 | 含义 | 对用户说 |
|---|---|---|
| `self_not_owner` | 这是共享 Agent，调用者不是所有者 | 这是共享 Agent，只有所有者（describe 里给出了名字）可以修改；建议联系所有者，或使用自己的 Agent。 |
| `self_scheduled_run` | 本次运行由定时任务触发 | 定时触发的运行不能修改自己；请用户在普通对话中提出修改。 |
| `self_delegated_run` | 本次运行由另一个 Agent 调用或经 A2A 发起 | 被其他 Agent 调用时不能修改自己的配置或技能；请用户直接和你对话提出修改。 |
| `self_stale_revision` | Agent 在此期间被更新 | 配置已被更新；先重新调用 describe 看最新版本，再向用户确认后重试。 |
| `self_model_unavailable` | 所选模型当前不可用 | 该模型现在不可用；请用户换一个可用的模型。 |
| `self_schedule_limit` | 这个 Agent 的定时任务已达 20 个上限 | 先删除这个 Agent 不用的定时任务再创建。 |
| `self_mcp_server_unknown` | 该 MCP 服务不在所有者的范围内 | 没有这个服务；用 mcp_list 看可用的，或请所有者先在 Console 配置。 |
| `self_mcp_not_authenticated` | 服务尚未配置凭据 | 该服务还没有认证；请所有者到 Console「个人资源 → MCP」完成认证。 |
| `self_mcp_upstream_unavailable` | 服务暂时无法访问 | 服务现在连不上，稍后再试；不要尝试用其他途径访问。 |
| `self_skill_source_denied` | 技能来源不在白名单，或不是 https/ssh，或是私有目录 | 这个来源不被允许；换白名单由 operator 决定，也可以把技能放进我的工作目录再装。 |
| `self_skill_source_unreachable` | 仓库或压缩包取不到（不存在、私有、超时） | 地址打不开；请确认地址，私有仓库可以先 clone 到我的工作目录再装。 |
| `self_skill_ref_not_found` | 指定的分支、标签或提交不存在 | 没有这个版本；去掉 ref 用默认分支，或给我正确的 ref。 |
| `self_skill_invalid` | 不是有效的技能包（缺 SKILL.md、frontmatter 不全、含符号链接） | 这个包不是有效的技能；我修好 SKILL.md 后再装。 |
| `self_skill_exists` | 同名技能已安装 | 已经装过同名技能；你确认要替换的话我带 force 再装一次。 |
| `self_skill_path_not_found` | 工作目录里没有这个路径，或路径在工作目录以外 | 我的工作目录里没有这个文件夹；我先确认路径再装。 |
| `self_skill_too_large` | 工作目录里的技能包超过 2 MiB 或 256 个文件 | 这个技能太大，不能从工作目录直接装；请放到 Git 仓库或压缩包再给我地址。 |
| `self_unavailable` | 此部署或此次运行未开放该能力 | 当前环境没有开放这项能力；不要绕过，也不要尝试用其他工具达成同样的修改。 |

遇到上述任一代码，用上面的意思如实转告，不要重试同一个被拒绝的操作，不要尝试通过其他途径绕过限制。
