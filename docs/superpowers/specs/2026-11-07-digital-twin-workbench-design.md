# Digital twin unified workbench design

Date: 2026-11-07
Status: Design approved in conversation; written specification pending user review

## 1. Goal and approved choices

Replace the nested digital-twin editing experience with one daily-editing workbench. The page must make three different ownership boundaries obvious without making the owner understand implementation objects:

1. Agent base configuration belongs to the existing Agent page.
2. Digital-twin-specific configuration belongs to the digital-twin workbench.
3. Group-specific runtime configuration belongs to the same workbench and is committed together with the twin draft.

The user approved these choices:

- Layout A: a single unified workbench, not a review page or wizard.
- One sticky **“保存全部修改”** action for the twin and all dirty group runtime drafts.
- Agent base creation/editing leaves the twin page and uses the existing Agent page. Returning restores the twin draft.
- A twin may add instructions to its Agent. The twin instruction is appended to, never copied over or used to replace, the Agent base instructions.
- Advanced permission controls are collapsed by default; common daily controls remain visible.
- Leaving and saving errors identify the exact affected items and preserve every draft.

This is an interaction and configuration-ownership redesign, not a new execution model. It does not change model selection, add a second monitoring system, widen tool permission, or relax any existing identity, revision, resource, or delivery fence.

## 2. Current problems and evidence

The current implementation nests three editors:

- The twin `configDraft` is saved through **“保存分身”**.
- Every group owns an independent draft and **“保存群设置”** button.
- `createTwinAgentSetup` embeds the complete Agent editor, with its own save and completion lifecycle, inside the twin page.

Consequences in the current code:

- The sticky/global meaning of **“保存分身”** is ambiguous: it is not a final save for group drafts.
- The leave guard collapses all changes into **“尚未保存的群或分身设置将丢失。”**, so the owner cannot tell what will be lost.
- Agent loading uses both the full `/agents` editor data source and `/api/auth/v1/agents` ownership summaries inside a nested editor, while the twin picker only needs the personal summary. This extra lifecycle is unnecessary and makes an unavailable Agent surface as a generic read failure.
- **“会话启用”**, **“工作环境访问”**, **“回复策略”**, and **“owner”** describe implementation nouns rather than the resulting behavior.

The redesign removes the nested Agent editor from this workflow. Agent base editing remains an existing, fully supported feature elsewhere.

## 3. Information architecture and daily editing

### 3.1 Workbench structure

The page title is **“<分身名称> · 数字分身”**. Below it, the workbench contains:

1. **“基本设置”**: twin name, execution Agent, global enablement, and default trigger names.
2. **“分身追加指令”**: the twin-specific instruction appended to the Agent base instruction.
3. A group sidebar with each selected group, its dirty marker, and **“添加会话群”**.
4. **“当前群设置”** for the selected group: common controls first, advanced controls collapsed.
5. Existing runtime, telemetry, sharing, and history tabs. Tab and group switches preserve drafts.
6. A sticky bottom save bar with the exact dirty-item summary and one **“保存全部修改”** button.

There is no **“保存分身”** button and no per-group **“保存群设置”** button.

The Agent row contains only the selector and these navigation actions:

- **“去 Agent 页面编辑”**
- **“创建 Agent”**

These actions use the existing Agent page. They do not open an embedded Agent editor. The navigation preserves the current workbench draft and displays **“分身草稿已保留，返回后继续编辑。”** when the user returns.

### 3.2 Daily edit flow

A normal edit is:

1. Open the twin.
2. Change one or more fields, across one or more groups if needed.
3. Review the dirty summary in the sticky save bar.
4. Click **“保存全部修改”** once.

Changing groups, tabs, or the collapsed advanced section does not discard a draft. There is no per-group save step and no review page.

New twin creation is a smaller initial form with name, Agent, default trigger names, and additional instructions. Its primary action is **“创建分身”**. Creation always produces a disabled twin with no group bindings; global enablement is edited only after creation. After creation, the same unified workbench and save contract applies.

### 3.3 Advanced controls

The following controls live under **“高级权限与特殊消息”**, collapsed by default:

- self-message handling;
- local-workspace execution permission;
- shared skills, plugins, and MCP entry points that require independent preview/confirmation.

The following remain visible in the common group editor:

- group message reception;
- reply mode;
- send mode;
- trigger names when applicable;
- content monitoring enablement, action, and instructions.

## 4. Configuration ownership and instruction composition

### 4.1 Agent-owned configuration

The Agent page exclusively owns model, thinking effort, base instructions, skills, base workspaces, and other fields already in the Agent definition. The twin page never writes those fields and never silently switches to another Agent.

The twin picker reads only `/api/auth/v1/agents`, filtering to the current owner and local Agents. It does not combine full editor records with personal summaries.

### 4.2 Twin-owned configuration

The twin owns:

- display name;
- Agent reference;
- global enablement;
- default trigger names;
- additional instructions;
- group runtime configuration already supported by the instance API.

The new additional instruction is bounded to 4000 characters and is additive. It does not override the model or the Agent base instruction.

Instruction composition is explicit:

1. Agent base instructions, owned by the Agent definition;
2. twin additional instructions, owned by the current twin and used by its full Agent tasks;
3. current group monitoring/task instructions, owned by that group and used as the monitoring filter and downstream task supplement.

All three are host-owned trusted configuration. Group messages remain untrusted data. None of these instructions grants a tool, recipient, local workspace, shared resource, approval result, or delivery right.

### 4.3 Persistence

Add an additive schema38 migration with a dedicated table:

`twin_instance_instructions(twin_id PRIMARY KEY, instructions, updated_at)`

A separate table mirrors the existing group-instruction design and avoids rewriting legacy instance rows or authority bytes. Existing instances read as an empty additional instruction. Existing groups, revisions, monitoring evaluations, task captures, and delivery authorities remain unchanged.

The instance create API accepts the optional additional instruction. Existing instance DTOs include it using the same validated read path as other instance configuration.

## 5. Atomic unified save contract

### 5.1 Scope

**“保存全部修改”** includes only the current page's twin and group runtime drafts:

- twin name, Agent reference, global enablement, default trigger names, and additional instructions;
- each dirty group's reception, reply mode, send mode, self-message permission, local-workspace permission, alias override/default receiver, monitoring instructions, monitoring enablement, and monitoring action.

It does not include:

- Agent base configuration;
- DWS credentials or connection authorization;
- shared-resource preview/confirmation;
- an already accepted reply, task cancellation, archive, or delete operation.

The save bar carries this exact scope note:

> 保存本页的分身与群运行配置；Agent 基础配置和共享能力确认需分别完成。

### 5.2 Batch API

Add an owner-scoped batch configuration endpoint for a twin:

`PUT /api/auth/v1/personal-digital-twins/:twinId/configuration`

The request contains the instance expected revision and full runtime values, plus one complete runtime patch for each dirty group with its expected revision. Unchanged groups are not resent.

The server performs one immediate transaction that:

1. verifies owner, current identity, unarchived state, and expected instance revision;
2. verifies the referenced Agent still exists, is local, and belongs to the owner;
3. verifies every group belongs to the twin and every expected group revision matches;
4. validates all fields, alias uniqueness, monitoring instruction requirements, and required shared-resource currency under the existing prepared-scope and resource-fence rules;
5. writes the instance, additional instructions, and every group patch;
6. returns the saved instance and saved groups.

Any failure rolls back every write. The host reconfigures once after the transaction. There is no client-side sequence of independent saves and no partial-success presentation.

A post-commit listener/reconfiguration failure is reported separately from persistence. It must not claim that the committed save failed or invite a blind duplicate submit.

### 5.3 Save bar and result states

No dirty items:

- Button disabled: **“保存全部修改”**
- Summary: **“当前没有未保存的修改。”**

Dirty items:

- Summary: **“N 项未保存：<item 1>；<item 2>；<item 3>”**
- If more than three categories are dirty: **“N 项未保存：<item 1>；<item 2>；另有 M 项”**

Saving:

- Button disabled: **“正在保存…”**
- Summary: **“正在校验并保存本页修改，请稍候。”**

Committed:

- Status: **“已保存全部修改（共 N 项）。”**
- The dirty summary and leave warning clear after the authoritative response is applied.

Post-commit runtime refresh not confirmed:

> 配置已保存，但运行状态尚未刷新。请刷新运行状态；不要重复提交相同修改。

Unknown transport result:

> 保存结果未确认。请重新读取当前配置后再试，避免重复提交；你的草稿已保留。

## 6. Draft lifecycle and navigation

A workbench-scoped draft store exists outside the individual page component so navigating to the Agent page and back does not discard it. It stores instance fields, group runtime drafts, selected group/tab, and dirty-item metadata keyed by owner and twin.

Drafts are in-memory editing state, not authority and not a server-side auto-save. A full reload or leaving the workbench without returning through the preserved Agent-navigation path still requires the leave guard.

Every save response is applied only if the owner, twin, and draft epoch still match. A late response cannot overwrite a newer draft or another twin.

The leave dialog title is:

> 放弃未保存的修改？

Its body is:

> 以下内容尚未保存，离开后将丢失：
> <item 1>
> <item 2>
> <item 3>
> （如有更多：另有 M 项）

Actions:

- **“继续编辑”**
- **“放弃修改并离开”**

Dirty-item labels are specific, for example:

- **“分身基本设置”**
- **“分身追加指令”**
- **“产品研发群：回复方式”**
- **“产品研发群：发送方式”**
- **“产品研发群：监测说明”**
- **“运营通知群：本地工作环境权限”**

Discarding one group's draft uses:

> 放弃群「<群名称>」的未保存修改？其他分身和群草稿会保留。

Actions are **“继续编辑”** and **“放弃此群草稿”**.

## 7. Exact Console copy

### 7.1 Global and basic fields

| Element | Approved text |
|---|---|
| Page title | **“<分身名称> · 数字分身”** |
| Back action | **“返回分身列表”** |
| Basic section | **“基本设置”** |
| Name label | **“分身名称”** |
| Agent label | **“执行 Agent”** |
| Agent navigation | **“去 Agent 页面编辑”** |
| Agent creation | **“创建 Agent”** |
| Global enable label | **“启用分身”** |
| Global enable help | **“总开关。关闭后，所有群都停止接收新任务；历史任务、消息和未发送草稿保留。”** |
| Trigger-name label | **“默认触发名（可选）”** |
| Trigger-name help | **“留空时只响应真实 @。填写后可用逗号分隔，最多 8 个；每个 1–32 位，不含 @。群可继承或单独覆盖。”** |
| Additional-instruction section | **“分身追加指令”** |
| Additional-instruction help | **“追加到 Agent 基础指令之后，只影响此分身的完整任务；不会修改 Agent，也不改变任何权限。”** |
| Additional-instruction placeholder | **“例如：重点关注版本发布、线上故障和回归结论；先给我简要结论。”** |
| Save action | **“保存全部修改”** |
| Create action | **“创建分身”** |
| Create note | **“创建后默认关闭且没有绑定群，可继续在当前工作台添加群。”** |

### 7.2 Group fields

| Current text | Approved text | Help copy |
|---|---|---|
| 会话启用 | **“接收此群消息”** | **“控制是否接收此群的新消息，不影响其他群，也不会删除历史消息。”** |
| 群角色 | **“回复方式”** | Options: **“只接收，不回复”**, **“仅真实 @ 时回复”**, **“关键词或真实 @ 时回复”** |
| 回复策略 | **“发送方式”** | Options: **“审批后发送”**, **“自动发送”** |
| 处理本人消息 | **“处理我发出的消息”** | **“默认关闭。开启后，分身才处理自己在此群发出的触发消息；其他成员不受影响，已知自动回复仍会被过滤。”** |
| 工作环境访问 | **“允许此群任务使用本地工作环境”** | **“允许任务访问本人可访问的本地文件、工作目录和工具，可能接触其中的凭据。仅为信任的群开启；发回群里的内容仍受共享设置约束。”** |
| 触发关键词 | **“触发名”** | **“不含 @，用逗号分隔，最多 8 个。留空时此群只响应真实 @。”** |
| 高级区域 | **“高级权限与特殊消息”** | **“本地工作环境、本人消息和共享能力；请只在理解影响后修改。”** |

Observer help:

> 只接收并保留此群消息，不回复，包括真实 @。内容监测仍可独立判断是否产生后续动作。

Mention help:

> 只有真实 @ 当前分身时才回复；触发名不会触发。

Keyword help:

> 命中触发名或真实 @ 时回复；同一条消息不会重复执行。

### 7.3 Content monitoring

| Element | Approved text |
|---|---|
| Section | **“内容监测”** |
| Enable label | **“逐条监测普通消息”** |
| Enable help | **“每条符合条件的普通消息先做一次无工具筛选，只有命中才创建完整任务；@ 和触发名消息仍走原路径，不重复执行。”** |
| Action label | **“命中后”** |
| Owner action | **“私信我”** |
| Group action | **“回复原群”** |
| Prompt action | **“由完整 Agent 决定”** |
| Instruction label | **“监测说明（当前群）”** |
| Instruction help | **“描述哪些消息值得处理以及命中后希望怎么做；作为当前群筛选与后续任务的补充指令，不能扩大权限。”** |
| Blank-instruction validation | **“启用内容监测前，请先填写监测说明。”** |
| Owner-action help | **“结果只会私信我，不会生成原群回复；未确认私信已接受时不算完成。”** |
| Group-action help | **“结果进入原群现有的审批或自动发送流程。”** |
| Prompt-action help | **“完整 Agent 可在现有权限内选择私信、回复原群、使用工具或保持静默。”** |

### 7.4 Empty, archived, and read-only states

No Agent:

> 还没有可用的 Agent。请先去 Agent 页面创建，再回来继续；当前填写内容已保留。

Agent list read failure:

> 暂时无法读取 Agent 列表。请重试；当前填写内容已保留。

No groups:

> 还没有选择会话群。先保存分身基本配置，再搜索并添加需要接收消息的群。

No search result:

> 没有找到可添加的群。请更换关键词，或检查钉钉权限。

Archived twin:

> 此分身已归档，配置只读。历史任务和诊断仍可查看。

Shared-resource scope note:

> 共享能力不会随“保存全部修改”一起变更；需要单独预览并确认。

## 8. Exact validation and exception copy

### 8.1 Agent failures

Bound Agent unavailable while loading:

> 当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。

Agent becomes unavailable before create/save:

> 所选 Agent 已不可用，未保存任何修改。请重新选择后重试；你的草稿已保留。

Missing required Agent:

> 请选择执行 Agent。

Agent save target changed by another editor:

> 此 Agent 已在其他页面被修改。请回到 Agent 页面重新读取后再编辑；本页分身草稿不受影响。

The implementation never substitutes the first available Agent and never drops the existing Agent reference silently.

### 8.2 Field validation

Blank twin name:

> 请输入分身名称。

Additional instructions over 4000 characters:

> 分身追加指令最多 4000 个字符，请精简后再保存。

Missing trigger name in keyword mode:

> 请填写至少一个触发名，或把回复方式改为“仅真实 @ 时回复”。

Alias conflict:

> 触发名“<触发名>”已被同群的分身“<分身名称>”使用，未保存任何修改。请更换触发名。

Blank monitoring instructions:

> 群“<群名称>”已启用内容监测，请先填写监测说明；未保存任何修改。

### 8.3 Revision and authority conflicts

Twin revision conflict:

> 分身配置已被其他页面更新，未保存任何修改。请重新读取；你的草稿已保留，可核对后重新应用。

Group revision conflict:

> 群“<群名称>”的配置已被其他页面更新，未保存任何修改。请重新读取；你的草稿已保留。

Identity or authorization changed:

> 当前账号身份或授权已变化，未保存任何修改。请检查钉钉连接后重新读取；你的草稿已保留。

Resource no longer current:

> 群“<群名称>”的共享资源已变化，未保存任何修改。请重新读取并确认最新权限；你的草稿已保留。

### 8.4 Save and navigation failures

Atomic validation failure summary:

> 未保存任何修改。请处理下方标出的项目后重试；你的草稿已保留。

Read-after-save failure:

> 修改已保存，但页面暂未重新读取成功。请刷新页面核对，不要重复提交。

Generic operation failure:

> 操作未确认，请重新读取并检查账号授权后再试；你的草稿已保留。

Discarding a new twin:

> 放弃新建分身？名称、Agent 选择、默认触发名和分身追加指令将丢失。

Actions: **“继续填写”** and **“放弃新建”**.

## 9. Error presentation rules

- Validation errors appear beside the affected field and in the page status region. They never rely on a bare error code or a generic “找不到 Agent”.
- A failed atomic save keeps every draft and marks the failing item. Successfully committed data is never represented as a partial save.
- A post-commit runtime issue appears under **“运行状态”**, separate from the save result.
- Agent navigation never clears a draft. A hard navigation away from the workbench invokes the itemized leave guard.
- Disabled controls explain why through nearby text; no disabled button requires the user to guess which hidden condition failed.

## 10. Testing and acceptance

### 10.1 Console tests

Use real DOM tests to assert:

- only one **“保存全部修改”** action exists, with no **“保存分身”** or **“保存群设置”**;
- all approved labels and help strings appear exactly as written;
- advanced controls are collapsed by default and common controls remain operable;
- group/tab switches preserve drafts and dirty summaries;
- leave dialogs enumerate the actual dirty fields;
- Agent navigation restores the same draft and selected group;
- missing Agent, alias conflict, instance/group CAS conflict, unknown save result, and archive states use the approved copy;
- narrow layouts keep the sticky save bar and dirty summary readable without horizontal overflow.

### 10.2 API and transaction tests

Use real schema38 SQLite fixtures and producer-shaped requests to prove:

- existing instances migrate with an empty additional instruction and unchanged runtime behavior;
- create/read/save round-trips preserve additional instructions;
- one batch request saves the twin and multiple groups with one reconfiguration;
- a missing/foreign Agent, alias conflict, stale instance/group revision, or invalid monitoring prompt rolls back every write;
- owner and twin scoping rejects cross-owner/cross-twin requests;
- post-commit reconfiguration failure is distinguished from persistence failure;
- old authority bytes, monitoring evaluations, tasks, and deliveries remain compatible.

### 10.3 Instruction and execution tests

Prove the full-task input composes Agent base instructions, twin additional instructions, and current group instructions in the approved order. The lightweight monitor continues to use the current group monitoring instructions without tools. No instruction field changes model selection, tool policy, recipient policy, workspace permission, or approval outcome.

### 10.4 Browser and verification gates

Verify new-create, edit, missing-Agent recovery, itemized leave warning, one-click multi-group save, and narrow layout with a local test account and mock APIs. Do not enable monitoring on a production group or send real messages.

Run focused Console/API/execution tests, Console bundle generation checks, TypeScript checks, and the repository verification workflow. Any unrelated baseline failure must be identified separately rather than hidden.

## 11. Explicit non-goals

- No twin-specific model override or Agent base-instruction replacement.
- No embedded Agent base editor in the twin workbench.
- No automatic server-side draft persistence or collaborative editing.
- No client-side sequence presented as an atomic save.
- No change to shared-resource confirmation, DWS authorization, task execution, delivery approval, or monitoring permission rules.
- No new visual card system, onboarding wizard, or separate review page.
