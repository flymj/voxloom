# Operator Agent 管理 / 配置：单屏分层改造设计

日期：2026-12-05
状态：视觉方案已获用户批准（"这版可以，就按这个单屏分层方案做，先改 operator 的 Agent 管理和配置页，参与者端先不动"），本文档待用户复核后进入实施计划。

## 1. 背景与问题

operator 的 Agent 配置页（`src/admin/console/client/features/agents/view.ts` 的 `createAgentEditor`）当前把全部分区堆在同一个滚动容器里：

- `sections = 基本与模型 / 指令 / 能力 / 工作目录 / 介绍 / 协作记录 / 通知节奏 / 高级`，operator 实际可见 6 个（协作记录、通知节奏是参与者专属）。
- 左侧 `va-nav` 只是锚点：点击调 `scrollIntoView`，所有分区始终同时挂载且同时可见（view.ts:109-121）。
- 平台选项（执行位置、QCA/A2A、对外发布、聊天访问范围）集中在 `operatorBlock`，塞进「高级」折叠里（view.ts:547-576），与「基本与模型」的模型字段分离。
- 「介绍」「协作名片」「高级」三处折叠，展开后整页更长。

结果是一屏看不清结构、找不到配置项，需要长滚屏。

Agent 列表页（`features/agents/list.ts`）的概要与操作也存在密度问题：能力信息（Skill/MCP/知识库）只在右侧概要里，行操作收在 `rowMenu` 里。

## 2. 目标 / 非目标

### 目标

1. operator 的 Agent 配置页在一屏内完成导航与编辑：页面本身不滚动，只有当前分区面板内部滚动。
2. 分层导航：三组分区菜单 + 面板内子页签，替代"长页面 + 锚点"。
3. 保存语义不变：全分区共用一份草稿、顶部统一「保存配置 / 取消修改」、现有冲突与校验流程保留。
4. operator 的 Agent 列表页与配置页使用同一套视觉语言，概要、操作、能力信息一屏可见。
5. 实装与已批准的高保真样稿保持一致，不只"功能相同"。

### 非目标（本轮不做）

- 参与者端（个人工作台）任何页面与交互：保持现有长表单、折叠、锚点导航不变。
- Agent 目录（`features/access/catalog.ts` 的只读授权视图）、全局侧边导航、其他控制台页面。
- 任何后端 / 管理 API / 草稿与修订模型改动。
- 列表概要靠右的"快速配置"直接编辑：本轮概要仍是只读 + 操作入口，不引入第二个保存入口。
- 配置助手、导出、历史的服务端能力扩展（只保留现有入口）。

## 3. 已批准的视觉参考（绑定基准）

- 高保真样稿 artifact：`http://127.0.0.1:3425/a/cqj6kdwgvw2szhmvt5l5lgp2my/`（id `cqj6kdwgvw2szhmvt5l5lgp2my`，v1）。
- 源文件：`.superpowers/brainstorm/20734-1796466121/content/agent-studio-hifi.html`（已 gitignore，不入库）。
- 已用真实 Chrome 在 1600×1000 截图逐屏自查：列表、基本信息、指令、能力绑定（未保存态）、访问与限额（冲突态）。

实装必须复用现有资产与令牌，不把样稿的占位元素当成新资产：

- 颜色 / 字体沿用 `styles/tokens.css`（`--canvas --surface --ink --muted --line --accent --tint --radius` 等），不新增第二套配色。
- 头像沿用 `servicePortrait`（`features/agents/service-profile.ts` 的现有 SVG），样稿里的几何图标只是占位。
- 样稿顶部的深青色"演示条"与"交互态"下拉是评审工具，不进入产品。
- 样稿里的「管理会话 / 定时任务 / 试一试 / 导出给 operator」是参与者专属入口，operator 实装不显示。
- operator 列表没有 `sessionCount` 数据源：实装不显示「用于会话」列与概要行，改用「能力」列。

## 4. 信息架构

### 4.1 配置页分区（operator，8 个分区 / 3 组）

| 组 | 分区 | 内容 | 现有来源 |
|---|---|---|---|
| 身份与模型 | 基本信息 | Agent 名称、头像 + 预览、允许持续任务、所属团队（只读链接）、会话行为说明 | 原 basic 的 `name` / `portrait` / `continuousRow` / `teamLine` / 仅问答 note |
| 身份与模型 | 模型与思考 | 使用的模型、备用模型、思考强度、手动填写模型标识、目录提示、重新读取模型目录 | 原 basic 的 `model` / `backup` / `effortHost` / `manualField` / `catalogNote` |
| 身份与模型 | 平台与发布 | 执行位置（本地 / QCA / 外部 A2A）、QCA 远端 Agent 与环境 + 目录状态、A2A Card 地址 / 认证 / Bearer 令牌、对外发布（A2A） | 原 `operatorBlock` 的 `kind` / `remote` / `a2a` / `readiness` / `qcaReload` / `conversion` / `publishRow` |
| 行为与资源 | 指令 | 指令编辑区（等宽、面板内滚动、字数、恢复内置指令） | 原 instructions |
| 行为与资源 | 能力绑定 | 子页签 Skill / MCP / 知识库；披露选项（展示知识来源、展示代码路径）放在知识库子页签 | 原 capabilities 的 `skills` / `mcpHost` / `knowledgeHost` / 披露开关 |
| 行为与资源 | 工作目录 | 目录表格（逻辑名 / 访问 / 默认 / 删除）、添加目录、沙箱提示 | 原 workspaces |
| 对外与限制 | 介绍与名片 | 对外介绍 4 字段 + 协作名片 5 字段，两列排布，不再折叠 | 原 `introFold` / `cardFold` |
| 对外与限制 | 访问与限额 | 聊天访问范围（单选列表）、5 项执行限额、经验整理默认时间，不再折叠 | 原 `advancedFold` + `operatorBlock` 的 `access` |

参与者端分区、折叠、字段归属一律不变（现有测试 `agents.test.ts:1007-1015` 是这条边界的回归保障）。

### 4.2 列表页（operator）

- 列：名称（头像 + 名称 + tagline）、状态、模型、类型、能力（`Skill n · MCP n · KB n`）、操作（编辑、配置助手，行内直出）。
- 去掉 operator 的 `rowMenu`；停用 / 启用、删除保留在右侧概要面板，沿用现有禁用规则（删除须先停用）。
- 右侧概要：头像 + 名称 + tagline + 状态/类型/修订 chips，`dl.properties` 键值（主模型、备用模型、思考强度、能力、工作目录、对外发布、更新于），主操作「编辑配置」，其次「配置助手」「停用 Agent」「删除」。
- 搜索、状态/类型筛选、选中行高亮、窄屏 drawer（`masterDetail`）行为不变。
- 参与者端列表列与 `rowMenu` 不变。

## 5. 布局与交互契约

### 5.1 单屏骨架

```
┌ 顶栏（固定）：‹ Agents ｜ 头像 名称 [v12][已启用][本地 Agent][qwen3-max]
│              副行：更新于 …                          未保存 N 项 · 历史 · 配置助手 · 取消修改 · 保存配置
├ 分区导航（固定宽，独立滚动）｜ 通知条（按需）＋ 当前分区面板（固定高，内部滚动）
│   身份与模型                  │   ┌ 面板头：标题 + 说明 + 分区级操作（停用 Agent / 重新读取模型目录 / 恢复内置指令 / 子页签）
│    基本信息 ●                 │   │ 面板体：唯一滚动区
│    模型与思考 ●               │   └ 面板脚：生效范围说明 · 修订 v12
│    平台与发布                 │
│   行为与资源 …                │
│   对外与限制 …                │
└ 导航底部固定提示：一次只看一个分区；所有分区共用顶部同一份草稿，保存一次提交，不运行 Agent。
```

- 视口高度内页面不滚动；面板体是唯一滚动容器（指令分区是编辑区内部滚动）。
- 切分区不跳路由、不丢草稿、不触发额外请求；分区内容全部常驻 DOM，用 `hidden` 切换，避免重复挂载导致的监听与加载状态丢失。
- 分区切换不再使用 `scrollIntoView`；焦点留在导航按钮上，`aria-current` 标记当前分区。
- 窄屏（约 1100px 以下）：分区导航转为顶部横向滚动条，其余不变。

### 5.2 草稿与脏标记

- 顶部保存状态：`配置已同步` / `未保存 N 项` / `正在保存…` / `版本冲突`。
- 字段级脏标记：与已保存值不同的字段显示"已修改"与暖色描边。
- 分区级脏标记：导航项右侧小圆点；含义是"该分区有未保存修改"，不是"非默认值"。
- 介绍与名片、访问与限额面板头右侧保留原折叠摘要信息，改名避免歧义：介绍用"已填 3 / 4"，限额用"非默认 N 项"（沿用 `advancedChangedCount` 的"相对默认值"语义）。
- 新建 Agent（`original === null`）不显示逐字段脏点，顶部只显示整体未保存状态。
- 「取消修改」仍是现有 `reload()`；「保存配置」仍走 `instance.save()`，含现有的 MCP 新增挂载确认、知识库确认与修订检查。

### 5.3 校验、冲突与加载

- 保存被校验拦截时：通知条显示原因，并自动切到责任分区（模型选择 → 模型与思考；Skill / 知识库选择 → 能力绑定；名称 / 指令 → 对应分区），字段给出错误态；不依赖浏览器原生校验（`form.noValidate` 保持）。
- 版本冲突沿用现有 `conflictBar`：「查看我的修改」列出变更字段，「载入最新」放弃本地草稿；通知条位于面板之上，不挤占导航。
- Skill / MCP / 知识库 / 模型目录的读取策略不变：进入配置页按现有 `load()` 一次性加载，子页签只做展示切换；读取失败沿用现有的降级与重试入口（如「刷新知识库」「重新读取 QCA 目录」），不新增健康探测。
- 只读 / 远端 Agent（QCA、A2A）继续沿用现有禁用与提示逻辑，只改变摆放位置。

## 6. 实现方案

原则：**控件与状态逻辑只写一份，布局按身份分流**。不复制一套 operator 编辑器。

### 6.1 `features/agents/view.ts`（主要改动）

1. 把控件装配从"直接 append 到分区"改为"先装配到逻辑组节点"：`identityGroup`、`modelGroup`、`platformGroup`、`accessGroup`、`instructionsGroup`、`skillGroup`、`mcpGroup`、`knowledgeGroup`、`workspaceGroup`、`introGroup`、`cardGroup`、`limitsGroup`。现有控件、事件、`change()` / `update()` / `render*()` 逻辑不变。
2. 新增 `operator` 布局分支：用第 6.2 节的分区注册表把逻辑组挂进 8 个面板；`actions.operator !== true` 时走现有装配路径（分区、折叠、锚点导航逐字保留）。
3. `switchSection` 在 operator 分支改为"切换 `hidden` + `aria-current`"，不再滚动；参与者分支保持原实现。
4. `introFold / cardFold / advancedFold` 仅在参与者分支创建；operator 分支把摘要文本接到面板头 chip，`change()` 里的 `refresh()` 调用随之分支。
5. 校验返回结构升级为 `{ section, message }`（内部使用），operator 用于定位分区；参与者仍只取 message，外部提示文案不变。
6. 脏标记一律在 `change()` / `update()` 里由 `draft` 与 `state.original` 计算，不监听 DOM input 事件：Skill、MCP、知识库等子组件的改动走同一条路径，字段样式、分区圆点与顶部计数同时刷新。

### 6.2 新增 `features/agents/studio.ts`

operator 专属的展示层，不包含业务规则：

- 分区注册表：`id / 组 / 标题 / 说明 / 面板头操作 / 面板脚生效范围文案 / 子页签定义`。
- 字段 → 分区映射：基于 `changedFieldLabels` 使用的同一组 `checks` 重构出 `changedAgentFields(draft, original): Array<{ key, label, section }>`，`changedFieldLabels` 改为从它派生（冲突条文案不变，避免两处漂移）。`kind` 变化从"模型"拆成独立的"执行位置"项并归入平台与发布，冲突条相应多一个字段名。另附 `key → 控件 id` 映射，用于字段级"已修改"样式与校验定位。
- 布局装配函数：接收逻辑组节点与动作，返回 `{ node, activate(section), setDirty(fields), setSummary(...) }`。
- 子页签：Skill / MCP / 知识库，标签计数沿用现有 `Skill · …`、`MCP · 已挂载 K/N` 数据源。

### 6.3 `features/agents/list.ts`

按 `actions` 是否含 operator 能力分流列定义与行操作（现有 `remove` 是否传入已是 operator 信号，沿用同一判断）；新增「能力」列与行内「编辑 / 配置助手」，概要面板按第 4.2 节调整。参与者路径不改。

### 6.4 样式

- 追加到 `src/admin/console/client/styles/ui.css`，统一以 `.va-page[data-layout="studio"]` 作用域，避免影响参与者与其他页面；`dataset.design = "v2"` 保留以继续复用共享 v2 词汇。
- 构建约束（`scripts/lib/console-bundle.ts:25-31`）：CSS 禁止 `url(`、`@import`、`@font-face`、`image-set`、反斜杠转义与 http(s) 资源。样稿里 `select` 的 data-URI 下拉箭头**不能搬入**，沿用控制台现有原生 select 外观。
- 新增样式文件需要改 `console-bundle.ts` 的显式 CSS 清单，本轮不新增文件。
- 产物：改完必须 `bun run console:build` 重新生成 `src/admin/console/generated.ts`，`console:check` 会校验一致性。

### 6.5 明确的兼容边界

- 无新增 / 修改管理 API，无新增本地存储键，无路由变更（`#agents`、`#agents/:id/edit` 不变）。
- 参与者端 DOM 结构、分区 id、折叠行为不变；现有参与者测试不需要改。
- 不删除现有 `va-*` 样式：参与者分支仍在使用。

## 7. 测试与验收

### 7.1 自动化

- 更新 `tests/console-client/agents.test.ts` 中描述旧 operator 布局的用例（约 983-1006、1016-1027 行）：分区清单与分组、平台字段归属、折叠存在与否、锚点滚动断言改为"仅当前分区可见"。
- 新增覆盖：分区切换保留草稿与加载状态；子页签切换与计数；脏字段 → 分区圆点 → 顶部计数；校验失败定位到责任分区；冲突条文案与操作不变；operator 列表的能力列与行内操作。
- 参与者既有用例必须原样通过（尤其 `agents.test.ts:1007-1015` 的字段可见性边界）。
- 命令：`bun run console:build`、`bun test tests/console-client`、`bun test`、`bun run typecheck`、`bun run verify`（改动进入 shipped binary，必须跑 verify）。

### 7.2 真实浏览器视觉验收（必需，桩 DOM 测不出布局）

- 用外部 Chrome + 只读合成 fixture（所有非 GET 一律 403，避免误写真实配置），或用户已登录 tab 的只读走查。
- 视口：桌面 1600×1000 与 1280×800；逐分区截图 + 未保存 / 校验错误 / 版本冲突 / 保存中 / 空目录 / 长指令 / 多 MCP 服务状态。
- 每张截图标注平台、视口、fixture 或真实后端；与第 3 节的批准稿逐屏对照，不一致先修再交付。
- 验证"一屏"契约：页面 `scrollY` 恒为 0、仅面板体可滚动、所有分区与顶部保存入口在视口内可达。

### 7.3 交付边界

- 本轮只交付代码与验证证据；提交、双远端推送（`alibaba/master` 与 `origin/main` 需 cherry-pick 双推）、远端部署另行取得授权。

## 8. 实施后的范围修正（2026-12-05，用户追加"完整实现 + 参与者对齐"）

第 2 节"参与者端不动"被用户后续指令取代：同一编辑器已在两端共用 studio 布局，原第 4.1 节的"参与者保持不变"随之作废，改为下表。

- 参与者分区：基本信息 / 模型与思考 / 指令 / 能力绑定 / 工作目录 / 协作记录 / 通知节奏 / 访问与限额（协作记录与通知节奏按 owner 数据源出现）。不出现平台与发布、介绍与名片；参与者打开非本地 Agent 时，执行位置仍挂在「基本信息」内（沿用原"平台选项"规则）。折叠与锚点导航在两端都不存在。
- 参与者顶栏入口不变：试一试 / 导出给 operator / 管理会话 / 定时任务 / 历史 / 配置助手 / 取消修改 / 保存配置；「停用 Agent」在两端都位于基本信息面板头。
- 参与者列表页本轮保持原样：保留「用于会话」列与 `rowMenu`，未加能力列（operator 列表已是 6 列，参与者再叠加会超过密度预算）。
- `dataTable` 列数上限从 5 放宽到 6，注释说明行内操作列这一例外；行内操作单元格阻止行选中的冒泡。
- 样式集中在 `styles/ui.css` 的 `[data-layout="studio"]` 作用域；studio 下显式解除 `.editor-form` 的 `max-width: 1000px`（layout.css:159），否则面板右侧留一条死空白。
- 验收证据：console-client 2846 通过；真实 Chrome（1600×1000）下 operator 走临时真实后端、参与者走"真实 bundle + 页面内 fetch 桩"的只读 fixture，逐分区截图（含能力三个子页签、未保存态），页面 `scrollY = 0`、文档无溢出、保存入口在视口内、无 JS 异常、无写请求。截图在 `/tmp/vx-studio-*.png` 与 `/tmp/vx-participant-*.png`（桌面、fixture 数据）。
- 测试基建：`tests/console-client/support/app-harness.ts` 与 `feature-harness.ts` 新增 `section(id)` / `tab(id)` 导航助手；studio 展示层只用 `className` 与 `parentNode` 走查，不依赖桩 DOM 没有的 `classList` / `closest`。
