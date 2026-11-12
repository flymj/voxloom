> **Superseded (2026-11-12)** by `docs/design/2026-11-11-workbench-openmausbot-port.md`: the Workbench client is now a React application; the hand-written client, the markdown-it/highlight.js bundle and `loop-client.ts` described here are deleted.

# VoxLoom Workbench 聊天界面重设计（设计稿）

状态：**已实现（S1–S7，2026-10-30）**，验证记录见本稿末尾 §15。
基线：`origin/main` @ `c6d12ccd`（2026-10-30 同步）。

> 为什么放在 `docs/design/` 而不是 `docs/superpowers/specs/`：`specs/` 里是功能/协议设计（持续任务、KB 向导等），
> 本稿是纯产品 UI 设计，和功能语义解耦，后续 Console 若做视觉稿也放这里。只在此说明一次。

---

## 0. 一页摘要

| 决策点 | 结论 |
|---|---|
| 视觉语言 | 深色单主题，Slack/Linear 级信息密度；主色保留 VoxLoom 橙 `#ff6a3d`，补齐一套语义 token（§3） |
| 布局 | 两栏 `rail + stage`。**合并现有 space-bar 与 stage-head 为一条会话头**，帐号/空间信息移入左栏头尾；loop-panel 改为折叠条（§4） |
| 边界 | `html/body/.shell` 全部 `overflow:hidden`，只有三处滚动容器：左栏列表、transcript、loop 展开面板。全部 `min-height:0` + `overscroll-behavior:contain`（§5） |
| 左栏 IA | 三个粘性分组：**群聊**（rooms 一等公民）/ **团队** / **私聊**。按最近消息排序，分组可折叠，搜索跨组（§6） |
| 字体 | 内嵌三族：Inter Variable（拉丁）、Noto Sans SC（中文，静态 400/500，按常用字切两片）、JetBrains Mono（代码）。全部 SIL OFL 1.1，走 `/assets/fonts/*.woff2` + `@font-face`，复用 IME 词典的 `with { type: "file" }` 嵌入与 immutable 缓存模式（§7） |
| Markdown | 放弃手写解析器，改用 **markdown-it**（`html:false` + 自定义 `validateLink`）+ **highlight.js** 精简语言包，独立 bundle `/assets/workbench-markdown.js`（同 IME bundle 的构建方式）。用户气泡也走 MD。图片渲染 `<img>`，CSP `img-src` 放开 `https:`/`http:`（§8） |
| 对话交互 | transcript 由“整段 innerHTML 重绘”改为 **按 messageId 增量更新**；滚动锚定 + “新消息 ↓”浮标；同一发言人 5 分钟内合并头部；日期分隔；悬停时间；代码块语言标签 + 复制（§9） |
| Composer | 两行结构：文本区 + 工具条；`:focus-within` 外发光环替代 `outline:none`；自动增高上限 `min(40vh, 12 行)`；IME 快捷提示有固定落点；候选面板保持 `position:fixed`，`data-web-ime-anchor` 原样保留（§10） |

---

## 1. 现状诊断（从真实代码出发）

来源：`src/channels/workbench/assets.ts`（HTML/CSS/JS 字符串常量）、`markdown.ts`、`rooms.ts`、`adapter.ts`、`ime/client/entry.ts`、`loop-client.ts`。

### 1.1 边界与溢出
- `.shell { height:100% }` 依赖 `html,body{height:100%}`，但 `body` 没有 `overflow:hidden`；移动端键盘弹起、transcript 内部 `pre` 过宽、长 URL 都会把页面撑出滚动条，chrome（头部/composer）随之被顶走。
- `.stage` 现在是 5 行 grid（space-bar / stage-head / loop-panel / transcript / composer），但 CSS 里先写了 `grid-template-rows: auto 1fr auto`，后面又覆盖成 `auto auto 1fr auto`，和 5 个 `grid-row` 声明不一致——loop-panel 实际是靠显式 `grid-row` 硬塞进去的。
- `.transcript` 和 `.composer` 都用 `8%` 水平留白，宽屏下文字列过宽、窄屏下又挤；两者的 `8%` 还会因为 composer 有 `margin` 而对不齐。
- `.loop-panel { max-height:34vh }` 展开时直接吃掉三分之一对话区。

### 1.2 左栏
- `renderThreads()` 把 `teams` 树和平铺 `agents` 拼在一起，只有 teams 存在时才出一个 `Agents` 小标题；rooms 只是 `isRoom:true` 的 agent，副标题 `讨论群 · <Group 名>`，视觉上和共享 Agent 没区别。
- 没有排序（按注册顺序），没有时间，没有计数。
- `新建讨论` 按钮在顶部 space-bar，与群列表相隔很远。

### 1.3 Transcript / Markdown
- 每个 SSE 事件都 `transcript.innerHTML = rows.join("")` 全量重绘并 `scrollTop = scrollHeight` 强制到底：用户上翻看历史时会被拉回底部；图片/代码块反复重建会闪。
- 手写解析器缺：嵌套列表、引用内列表的松紧、Setext 标题、HTML 实体、参考式链接、硬换行（两空格）、行内 HTML 转义策略不统一（当前全转义，可接受）。`![]()` 退化为文字链接；无高亮。
- 用户消息是转义纯文本 `white-space:pre-wrap`，贴代码没有等宽、贴列表没有结构。
- 没有时间戳、没有同发言人合并、没有日期分隔；房间里人类和 Agent 的消息除 `.meta` 名字外无视觉区分。

### 1.4 Composer 与 IME
- `textarea { outline:none }` 没有替代焦点态；整个 `.composer` 在聚焦时无变化。
- `+` 附件按钮永久 `disabled` 且有 `title="附件稍后支持"`，看起来像坏了。
- 自动增高上限写死 `128px`（JS）与 `8rem`（CSS）两处。
- IME 快捷提示 `.wb-ime-hint` 是 `position:fixed` 贴在 `[data-web-ime-anchor]` 下沿 4px；composer 紧贴底边时会翻到上方盖住正文最后一行。候选面板 `.wb-ime-panel` 由 Aerie `placePanel(caretRect)` 定位，本身没问题，但 `z-index:60` 与 `#feedback` toast（30）、dialog 等没有统一层级表。

### 1.5 字体
- `--sans: "SF Pro Text", "PingFang SC", …` 纯系统栈；Linux/Windows 盒子上就是 Noto/雅黑随机落到什么算什么；没有等宽变量，代码用 `ui-monospace, Menlo`。CSP 已经允许 `font-src 'self'`，但没有任何 `@font-face`。

### 1.6 可以直接复用的基础（不要重做）
- 二进制资产嵌入与分发：`src/channels/workbench/ime/indexes.ts` 的 `import x from "…" with { type: "file" }`，`adapter.ts#imeBinary` 的 `etag + cache-control: private, max-age=31536000, immutable + HEAD/304`。字体和 MD bundle 都照此办理。
- 浏览器 bundle 构建：`scripts/build-workbench-ime.ts` → `ime/generated.ts`（提交到仓库，`--check` 进 `bun run build`）。MD bundle 复制这个脚本。
- Enter 守卫：`imeEnterGuard()`（`isComposing || keyCode===229`）与 `compositionstart/end` 捕获监听，**原样保留**。
- 事件模型：`applyWorkbenchEvent()` 已经维护 `state.messages / state.stream / state.activity / state.task`，增量渲染只改 `renderTranscript()`，不碰事件层。
- Loop 面板：`createWorkbenchLoopPanel({container})` 自己管理容器内 DOM 和 `host.hidden`，设计只在外面包一层折叠壳。

---

## 2. 设计目标与非目标

**目标**
1. 边界明确：任何内容都不能把 chrome 推出视口；三处滚动容器各自为政。
2. 高密度但可读：14px 正文、1.6 行高、紧凑行距；列表在面板内滚动，不撑页面。
3. 群聊 / 团队 / 私聊 一眼可辨。
4. 现代聊天级 Markdown，离线可用，XSS 面不扩大。
5. 内嵌字体，断网/无字体的 Linux 盒子上观感一致。
6. IME（智能拼音/五笔）行为零回退。

**非目标（本轮不做）**
- 浅色主题、主题切换（预留 token 结构，不实现）。
- 附件上传、图片粘贴、语音。
- 未读计数/已读回执（数据层没有；预留 UI 槽位）。
- 消息编辑/删除/引用回复/表情回应。
- Console（`src/admin/console/**`）任何视觉改动；只要求 Workbench 的 `--accent` 与 Console 的 `#166f75` 不混用——两者是不同产品面，各自保持。
- 右侧详情栏（成员列表、工作目录详情）：先把这些信息放进会话头的弹层/对话框，不新开第三栏。

---

## 3. 视觉语言与 Design Token

单一深色主题。所有颜色经 token，禁止在组件 CSS 里再写裸色值（现状里 `#222 / #1a1a1a / #161616 / #101010` 散落十几处）。

```css
:root {
  /* 表面（由深到浅） */
  --bg:        #0f1012;   /* 页面底、transcript */
  --rail:      #141518;   /* 左栏 */
  --panel:     #1a1b1f;   /* 卡片、composer、dialog、代码块头 */
  --panel-2:   #202127;   /* hover、代码块体、表头 */
  --bubble:    #262830;   /* 用户气泡 */
  --peer:      #1b2531;   /* 同事委派卡 */
  --line:      rgba(255,255,255,.08);
  --line-2:    rgba(255,255,255,.14);  /* 聚焦/选中边 */

  /* 文字 */
  --ink:       #e9e9ec;
  --ink-2:     #c4c6cc;   /* 次级正文（bot 消息 meta、表格体） */
  --muted:     #8b8d94;
  --muted-2:   #62646b;   /* 时间戳、占位 */

  /* 语义 */
  --accent:    #ff6a3d;
  --accent-ink:#1a0d08;   /* 橙底上的文字 */
  --accent-soft: rgba(255,106,61,.16);
  --ring:      rgba(255,106,61,.35);   /* focus-within 外环 */
  --good:      #3dd68c;
  --warn:      #e0b48a;
  --bad:       #ff8a7a;
  --link:      #8fc1ff;

  /* 形状 */
  --r-1: 6px;  --r-2: 10px;  --r-3: 14px;  --r-pill: 999px;

  /* 字体（§7） */
  --sans: "Inter", "Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;

  /* 尺度 */
  --fs-base: 14px;  --lh-base: 1.6;
  --rail-w: 272px;  --content-w: 52rem;
  --z-rail-drawer: 20; --z-dialog: 40; --z-toast: 50; --z-ime-hint: 55; --z-ime-panel: 60;
}
```

规则：
- 正文 14px / 1.6；meta 与时间 12px；左栏标题 13px、副标 12px；代码 13px / 1.55。
- 圆角：行/按钮 `--r-1`~`--r-2`，气泡与 composer `--r-3`，头像与 pill `--r-pill`。不要再出现 `1.4rem` 这种单独值。
- 阴影只用于悬浮层（IME 面板、toast、dialog）：`0 8px 24px rgba(0,0,0,.45)`。
- 动效：busy 扫光条和 thinking 三点保留；全部受 `prefers-reduced-motion` 关闭（已有）。
- 头像色相 `tone-0…5` 保留，但降饱和到与新表面协调（给 Sonnet：以现有六色为基础各降 15% 饱和度即可，不必精确）。

---

## 4. 结构线框

### 4.1 桌面（≥ 1024px）

```
┌──────────────┬──────────────────────────────────────────────────────────┐
│ RAIL 272px   │ STAGE  minmax(0,1fr)                                      │
│┌────────────┐│┌────────────────────────────────────────────────────────┐│
││ brand+空间 ││ │ [avatar] 会话标题           状态/成员数   [私有任务][群成员][⋯]││ ← stage-head (单条)
││ 🔍 搜索    ││ └────────────────────────────────────────────────────────┘│
│├────────────┤│┌ loop-strip (折叠) ─ 持续任务 · 2 执行中 ▸ ──────────────┐│ ← 可选，默认折叠
││ ▾ 群聊  (3)│││ (展开时 ≤ 40% stage 高, 内部滚动)                      ││
││  # 周报讨论│││                                                        ││
││  # 产品评审│││                                                        ││
││ ▾ 团队  (1)│││                                                        ││
││  ◆ 研发团队│││                                                        ││
││    · 协调人│││            TRANSCRIPT  (唯一纵向滚动)                  ││
││    · 成员A ││ │            内容列 max-width 52rem 居中                 ││
││ ▾ 私聊  (6)│││                                                        ││
││  ● 写作助手│││                                                        ││
││  ● 翻译    │││                               [ 新消息 ↓ ] ← 浮标      ││
││  ● 共享Agent│││                                                        ││
││   (列表滚动)││└────────────────────────────────────────────────────────┘│
│├────────────┤│┌ composer (grid row, 非悬浮) ─────────────────────────────┐│
││ ⌁ 插件/工作目录││ │ ┌──────────────────────────────────────────────┐   ││
││ 👤 我  [⋯] ││ │ │ textarea (自动增高)                             │   ││
│└────────────┘│ │ ├──────────────────────────────────────────────┤   ││
│              │ │ │ [+]  [拼音 · Ctrl+Shift+Space]        Enter 发送 [↑]│   ││
│              │ │ └──────────────────────────────────────────────┘   ││
│              │ │   ← IME 快捷提示落点（固定 20px 预留行）              ││
│              │ └────────────────────────────────────────────────────────┘│
└──────────────┴──────────────────────────────────────────────────────────┘
```

与现状的结构差异：
1. **space-bar 消失**。`VOXLOOM / 个人空间` 品牌行移到左栏顶部（`rail-head`）；`管理控制台`、`退出登录` 移到左栏底部 `我 [⋯]` 的弹出菜单（原生 `<dialog>` 或 `popover`，不引库）。`新建讨论` 移到「群聊」分组头的 `+`。
2. **stage-head 单条**：左=会话身份（头像、标题、副标：群聊显示 `N 位成员 · Group 名`；私聊显示 `正在思考…` / 最近活动；团队显示 `团队 · 协调人 X`），右=动作区（`私有任务` 开关、`群成员`、`组内共享`、`@同事` chips 收进 `⋯` 溢出菜单当宽度不足时）。`busy-bar` 保留在头部下沿。
3. **loop-strip**：`#loop-panel` 容器仍交给 `createWorkbenchLoopPanel`，外面包 `<details class="loop-strip">`：summary 显示标题与计数（由面板的 `host.hidden`/卡片数驱动，用 `MutationObserver` 或在 `refresh` 后回调更新计数——给 Sonnet：最小改动是面板 `render()` 后 `host.dispatchEvent(new CustomEvent("loop:change"))`）。展开面板 `max-height: 40%`（相对 stage）、内部 `overflow:auto`。
4. **transcript 内容列**：`padding: 20px 24px`，内层 `.transcript-inner { max-width: var(--content-w); margin: 0 auto; }`。composer 用同一 `--content-w` 居中，两者左右对齐。
5. **composer 在 grid 行里**，不是 `position:sticky/fixed`，所以永远不会盖住内容；transcript 底部 `padding-bottom: 12px` 即可。

### 4.2 中屏（720–1023px）
- `--rail-w: 240px`；stage-head 动作区自动溢出到 `⋯`。

### 4.3 移动（< 720px）
- 左栏变抽屉：`position:fixed; inset:0 auto 0 0; width:min(85vw,320px); z-index:var(--z-rail-drawer)` + 半透明遮罩；stage-head 左侧出现 `☰`。
- `height: 100dvh`；transcript 监听 `visualViewport.resize` 保持贴底（仅当用户本就在底部）。
- composer 水平 `padding: 8px 12px`，IME 预留行保留。

---

## 5. 边界 / 溢出规则（实现必须逐条满足）

```
html, body        { height:100%; overflow:hidden; }
.shell            { height:100dvh; display:grid; grid-template-columns: var(--rail-w) minmax(0,1fr); overflow:hidden; }
.rail             { display:grid; grid-template-rows: auto auto minmax(0,1fr) auto; min-height:0; overflow:hidden; }
.thread-list      { overflow-y:auto; overscroll-behavior:contain; scrollbar-gutter:stable; min-height:0; }
.stage            { display:grid; grid-template-rows: auto auto minmax(0,1fr) auto; min-width:0; min-height:0; overflow:hidden; }
.loop-strip       { max-height: 40%; display:grid; grid-template-rows: auto minmax(0,1fr); }   /* 展开时 */
.loop-strip > div { overflow:auto; min-height:0; }
.transcript       { overflow-y:auto; overflow-x:hidden; overscroll-behavior:contain; scrollbar-gutter:stable; min-height:0; }
.composer         { /* 普通 grid 行 */ }
.composer textarea{ max-height: min(40vh, calc(12 * 1.6em)); overflow-y:auto; }
```

内容侧：
- `.msg, .md { min-width:0; overflow-wrap:anywhere; }`（`word-break:break-word` 换成 `overflow-wrap:anywhere`，对 URL 更友好）。
- `.md pre { max-width:100%; overflow-x:auto; }`；`.md table` 外包一层 `.table-wrap { overflow-x:auto; max-width:100%; }`（markdown-it 可用 renderer rule 包裹），`table` 本身不再 `display:block`。
- `.md img { max-width:100%; height:auto; max-height:60vh; display:block; border-radius:var(--r-2); }`。
- 左栏行：标题/副标 `white-space:nowrap; overflow:hidden; text-overflow:ellipsis`，右侧时间 `flex:none`。
- 任何祖先（`.shell/.stage/.composer`）**禁止** `transform / filter / contain:paint / will-change`，否则 IME 候选面板与提示（挂在 `body` 的 fixed 元素）定位依赖的 `caretRect` 没问题但层叠上下文会乱；现状没有，写进规则防止回归。
- 层级表见 §3 `--z-*`；`#feedback` toast 改用 `--z-toast`，dialog `::backdrop` 不变。
- 滚动条：WebKit/Firefox 都走细滚动条 `scrollbar-width: thin; scrollbar-color: var(--line-2) transparent;`，`scrollbar-gutter:stable` 防止内容宽度在滚动条出现时跳动。

验收：窄到 360px、拉到 2560px、粘 2000 字符无空格 URL、贴 60 列表格、贴 300 行代码、键盘弹起，四个 chrome（rail-head、stage-head、composer、rail-foot）都不位移、页面无滚动条。

---

## 6. 左栏信息架构：群聊 / 团队 / 私聊

### 6.1 数据来源（不改后端 schema）
- 群聊：`state.agents.filter(a => a.isRoom)`（`rooms.ts#entry` 已给出 `roomId / members / ownerDisplayName(=Group 名) / canManage / lastMessage`）。
- 团队：`state.teams`（`adapter.ts#sessionTeams`），成员含 `openable / isCoordinator / role`。
- 私聊：`state.agents.filter(a => !a.isRoom && !inTeam[a.agentId])`，含 `shared`（组内共享）与 `workspace`。

**不改**后端返回结构；若实现时需要「团队成员也出现在私聊」的决策：**保留现状**（在团队下出现的 Agent 不重复列在私聊），搜索命中时两处都可见。

### 6.2 分组与排序
| 分组 | 内容 | 排序 | 空时 |
|---|---|---|---|
| 群聊 | rooms | `lastMessage.occurredAt` 降序，无消息的按标题拼音/字典序 | 隐藏整组（但 `sharingAvailable && !operator` 时显示空组头 + `+`，引导新建） |
| 团队 | team 树 | registry 顺序（与 Console 一致） | 隐藏 |
| 私聊 | 直连 Agent（自有 + 组内共享） | 自有先于共享；各自按 `lastMessage` 降序 | 显示空态文案「还没有可对话的 Agent…」 |

- 组头粘性：`position:sticky; top:0; background:var(--rail); z-index:1`，内容 `▾ 群聊 (3)` + 右侧动作（群聊：`+` 新建讨论；团队/私聊：无）。折叠状态存 `localStorage` key `voxloom.workbench.rail.collapsed`（沿用 `readCollapsedTeams()` 的存法，升级为 `{sections:[], teams:[]}`）。
- 搜索：`state.filter` 非空时所有组强制展开，只渲染命中行；组头仍显示命中数。

### 6.3 行形态（Row anatomy）

```
┌─────────────────────────────────────────┐
│ [#]  周报讨论                     14:02  │  ← 群聊：方形 24px 头像 '#'，标题，时间
│      李雷：下周排期我来整理…        ●    │  ← 副标：发言人：摘要；右侧预留未读点槽位（本轮常 hidden）
├─────────────────────────────────────────┤
│ [◆]  研发团队                      昨天  │  ← 团队：菱形/叠层图标，可折叠 ▸
│   ·  协调人 产品经理 [协调]              │  ← 成员缩进行 (现有 .thread.member)
│   ·  后端工程师 · 后端                    │
├─────────────────────────────────────────┤
│ (●)  写作助手                      周一  │  ← 私聊：圆形头像 tone-N，忙碌时橙环（现有 .is-busy）
│      正在思考…                            │
│ (●)  数据分析  [共享]              10-21 │  ← 共享：pill 徽标 + 副标 "组内共享 · 所有者名"
└─────────────────────────────────────────┘
```

- 行高 44px（主标 13px/600 + 副标 12px），头像 24px；分组头 28px；列表 `padding: 4px 8px`。
- **类型区分靠形状 + 图标，不靠颜色**：群聊方形 `#`，团队菱形 `◆`（沿用现有 `TEAM_ICON` svg），私聊圆形字母。色盲安全。
- 时间格式：当天 `HH:mm`；昨天 `昨天`；7 天内 `周X`；更早 `MM-dd`；跨年 `YYYY-MM-dd`。无 `lastMessage` 不显示。
- 选中行：`background: var(--panel-2)` + 左侧 2px 橙条（`box-shadow: inset 2px 0 var(--accent)`），不用整行变橙。
- 不可打开（`openable:false` / 团队停用）：`opacity:.5` + `title` 说明，保留现有 a11y 文案。
- 右键/长按菜单：不做。

### 6.4 左栏头尾
- `rail-head`（固定）：品牌符号 + `VOXLOOM` 小字 + 空间名（`个人空间 / 操作者工作台`）；下方搜索框（高 32px）。
- `rail-foot`（固定）：第一行「⌁ 插件 / 工作目录」沿用 `#plugin-row/#workspace-row` 两行合一（显示当前会话上下文，无会话时显示 `插件`）；第二行 `我 · 显示名` + `⋯` 菜单（管理控制台、退出登录、IME 设置入口占位）。

---

## 7. 字体：内嵌方案

### 7.1 选型
| 角色 | 字体 | 许可 | 文件 | 预估体积 |
|---|---|---|---|---|
| 拉丁 / 数字 / 标点 | **Inter Variable**（4.x） | SIL OFL 1.1 | `inter-latin.var.woff2`（子集 Latin + Latin-Ext + 常用符号，wght 100–900 轴保留） | ~110 KB |
| 中文 | **Noto Sans SC**（静态实例 Regular 400、Medium 500） | SIL OFL 1.1 | `noto-sans-sc-400.a.woff2` / `.b.woff2`、`noto-sans-sc-500.a.woff2` / `.b.woff2` | a 片 ~650 KB、b 片 ~750 KB，每字重 |
| 等宽 | **JetBrains Mono**（变量） | SIL OFL 1.1 | `jetbrains-mono-latin.var.woff2` | ~90 KB |

- 为什么不要 Source Han Sans：字形与 Noto Sans CJK 同源，Noto 的静态 SC 实例更易取子集；Google Fonts 版本号稳定。
- 为什么静态而非变量 CJK：Noto Sans SC Variable 子集到 GB2312 仍 >3 MB/文件；静态两字重合计 ~2.8 MB，首屏只需 a 片 ~650 KB。
- 中文粗体用 500（Medium）而不是 700：深色底上 700 的 CJK 发黑，UI 标题 600 由 Inter 承担拉丁、Noto 500 承担中文，视觉匀。CSS 里 `font-weight: 600` 的中文会被浏览器就近匹配到 500 实例。

### 7.2 子集策略
- **a 片**：GB2312 一级常用字 3755 + 全部 ASCII/中文标点/全角符号/「」『』【】《》等 → `unicode-range` 显式列出。
- **b 片**：GB2312 二级 3008 字 + 常用繁体/日文假名（Agent 回复里偶有）→ `unicode-range` 其余 CJK 区段（`U+3400-4DBF, U+4E00-9FFF` 排除 a 片字符后的集合；工具生成）。
- 工具：`fonttools`（`pyftsubset --flavor=woff2 --layout-features='*' --unicodes-file=...`）。一次性生成，产物提交；在 `assets/fonts/MANIFEST.json` 记录来源版本、命令、sha256。不写 build-time 下载脚本（离线构建要能过）。
- 兜底：`--sans` 栈里保留 `PingFang SC / Microsoft YaHei`，b 片缺字时系统补。

### 7.3 落盘与分发（给 Sonnet 的确切路径）
```
assets/fonts/
  inter-latin.var.woff2
  jetbrains-mono-latin.var.woff2
  noto-sans-sc-400.a.woff2   noto-sans-sc-400.b.woff2
  noto-sans-sc-500.a.woff2   noto-sans-sc-500.b.woff2
  LICENSE-Inter.txt  LICENSE-NotoSansSC.txt  LICENSE-JetBrainsMono.txt   (OFL 原文)
  MANIFEST.json      { files: [{name, source, version, subset, sha256, bytes}] }
src/channels/workbench/fonts.ts
  import interPath from "../../../assets/fonts/inter-latin.var.woff2" with { type: "file" };  …
  export const WORKBENCH_FONT_FILES: Record<string, {path:string; sha256:string}>  // sha256 在启动时算一次并缓存
adapter.ts
  GET/HEAD /assets/fonts/<name>.woff2   → 复用 #imeBinary 的头部策略：content-type font/woff2,
     cache-control: private, max-age=31536000, immutable, etag "<sha256>", 304 处理。名字白名单，拒绝路径穿越。
```
- `@font-face` 写在 `WORKBENCH_CSS` 顶部，`font-display: swap`；URL 带 `?v=<sha256 前 12 位>`（CSS 由服务端渲染时注入，保证改字体即换 URL）。
- HTML `<head>` 加 `<link rel="preload" as="font" type="font/woff2" crossorigin>` 三条：Inter、JetBrains Mono、Noto 400 a 片。b 片与 500 按需。
- CSP 不变：`font-src 'self'` 已允许。
- 离线保证：所有字体来自同源二进制，编译态走 bunfs（与 IME 词典一致），源码态读仓库路径。`scripts/smoke-compiled.ts` 增加一条：GET `/assets/fonts/inter-latin.var.woff2` 200 且 `content-type: font/woff2`。
- 仓库体积：+~3 MB 二进制。可接受；若用户反对，备选是只内嵌 Inter + Mono（~200 KB），中文继续系统栈——在实现 PR 里给出两档，默认全嵌。

### 7.4 排版细则
- `font-feature-settings: "cv11", "ss01"`（Inter 的单层 a / 直引号可选）**不开**，保持默认。
- 数字：左栏时间、表格用 `font-variant-numeric: tabular-nums`。
- 中英混排：`text-spacing-trim` 等新属性不用；靠 Inter 负责拉丁字形自然有间距。
- 代码 13px，`font-variant-ligatures: none`（避免 JetBrains 连字误导阅读 `=>`、`!=`）。

---

## 8. Markdown 渲染管线

### 8.1 选型：markdown-it + highlight.js（独立 bundle）
- 放弃手写解析器（§1.3 缺口清单）。`marked` 体积更小但 CommonMark 偏差多、`html` 透传需要自己堵；`markdown-it` `html:false` 一开即安全，插件生态成熟。
- 高亮用 **highlight.js** 精选语言包，不用 Shiki（aerie-desktop 虽有 `shiki ^4`，但 WASM/语法包 >1 MB，流式重复高亮代价高）。
- 两者都是 MIT/BSD-3，加入 `devDependencies`（只在构建期打包，运行期不 import）。

### 8.2 功能清单（必须）
CommonMark 全部 + GFM：表格（含对齐）、删除线、任务列表（自定义 core rule，10 行；不引插件）、自动链接（`linkify:true`，仅 http/https）、围栏代码 + 语言标签 + 高亮、标题、有序/无序/嵌套列表、引用（可嵌套）、`hr`、行内代码、图片、硬换行（`breaks:true`——聊天场景单回车就换行，与钉钉/Slack 一致）、HTML 实体、转义。
不做：脚注、数学公式、Mermaid、HTML 透传、`[[wiki]]`。

### 8.3 安全策略
- `html: false`：任何 `<…>` 原样转义，杜绝注入主路径。
- `validateLink` 覆盖：链接仅 `https?:`；图片仅 `https?:` 和 `data:image/(png|jpeg|gif|webp);base64,`（data URI 上限 512 KB，超出渲染为链接）。`javascript:`、`vbscript:`、`file:`、`blob:` 一律丢弃。
- 链接属性：`target="_blank" rel="noopener noreferrer"`；图片 `loading="lazy" decoding="async" referrerpolicy="no-referrer"`，alt 保留，`onerror` 不用（CSP 禁 inline），用 CSS `img:not([src])` 占位即可。
- CSP：`img-src 'self' data: https: http:`（当前只有 `'self' data:`，不放开图片无法显示；`http:` 是为内网图床；`no-referrer` 降低外链追踪面）。其余指令不变。
- 不引 DOMPurify：输出全部来自 markdown-it 自己的 renderer rules，不会出现未知标签/属性；用测试保证：对 ~40 条恶意样本（`<script>`、`<img onerror>`、`[x](javascript:…)`、`![](data:text/html…)`、嵌套 `<iframe>` 等）断言产出不含 `<script`、`on[a-z]+=`、`javascript:`。
- 行内 `code`/`pre` 内容只做实体转义。

### 8.4 代码块
- 结构：`<figure class="code"><figcaption><span class="lang">ts</span><button class="copy">复制</button></figcaption><pre><code class="hljs language-ts">…</code></pre></figure>`。
- 语言包（highlight.js 精选，~160 KB min）：`javascript typescript json bash shell python go rust java kotlin c cpp csharp sql yaml xml css markdown diff dockerfile ini makefile plaintext`。未知语言 → 不高亮，仍显示标签。
- 流式：**只高亮已闭合的围栏**（open fence 渲染为普通 `pre`）；markdown-it 对未闭合围栏会把后续全部吞进代码块，这是期望行为（和 ChatGPT 一致）。整篇重渲染用 `requestAnimationFrame` 合并多次 delta。
- 复制按钮：`navigator.clipboard.writeText`，成功后文案 1.5s 变「已复制」；失败回退 `execCommand`（非 HTTPS 的内网 http 页面 clipboard API 不可用）。

### 8.5 用户气泡
- 用户消息也走同一 MD 管线（`breaks:true`），但 `.msg.is-user .md` 收紧：标题全部降为 `strong` 大小（CSS），列表左缩 1.1rem，不显示代码块头（`figcaption` 隐藏），保留行内代码等宽。贴代码/列表能看清，又不会把一句话渲染成巨大 H1。
- 「待重试消息」这类客户端拼出来的错误文本，原本当 assistant 文本 push，现在改 `messageType:"notice"` 走通知样式（§9.3），不进 MD 渲染。

### 8.6 构建与分发
```
scripts/build-workbench-markdown.ts         ← 复制 build-workbench-ime.ts 的骨架（--check / --write，拒绝绝对路径与 sourcemap）
src/channels/workbench/markdown/client/entry.ts   ← import markdown-it, hljs/lib/core + 语言；注册 task-list rule、validateLink、
                                                      renderer 覆盖(link/image/fence/table)；暴露 globalThis.voxloomWorkbenchMarkdown = { render(text, {final}) }
src/channels/workbench/markdown/generated.ts      ← 生成的 IIFE 字符串，提交入库
adapter.ts  GET /assets/workbench-markdown.js      ← 与 workbench-ime.js 同样 textResponse；HTML 加 <script defer>
package.json  devDependencies: markdown-it, @types/markdown-it, highlight.js；scripts: workbench-markdown:build / :check；typecheck 加 tsconfig.workbench-markdown.json
scripts/build.ts  加 checkWorkbenchMarkdownBundle()
```
- 旧 `markdown.ts` 与 `workbenchMarkdownBrowserSource()` 删除；`tests/workbench-markdown.test.ts` 改为直接 import `markdown/client/entry.ts` 的 `createRenderer()`（纯函数，Bun 下可跑），保留现有用例并补 §8.3 恶意样本与 §8.2 功能样本。
- 体积预算：markdown-it ~105 KB + hljs core + 23 语言 ~165 KB ≈ 270 KB min（gzip ~85 KB）。同源 + immutable 缓存，可接受。

---

## 9. Transcript 对话交互

### 9.1 渲染策略：按 key 增量
- `renderTranscript()` 改为 reconcile：每条 `state.messages[i]` 的 key = `messageId`（无 id 的 assistant 文本在 push 时补 `local:<counter>`），流式行 key = `stream:<streamId>`，thinking 行 key = `thinking`，审批卡 key = `approval:<id>`。
- DOM 侧 `Map<key, HTMLElement>`；只对新增/变更（`text`/`card.state`/`card.revision`）的条目重建 `innerHTML`；流式行只替换 `.md` 内容。切换会话时整体清空。
- 这样图片不闪、复制按钮状态不丢、选中文字不丢。

### 9.2 滚动锚定
- 维护 `atBottom = scrollHeight - scrollTop - clientHeight < 24`。只有 `atBottom` 时新内容才自动贴底；否则显示浮标「新消息 ↓」（`position:absolute` 在 transcript 容器右下，不是 fixed），点击贴底。
- 发送自己的消息时无条件贴底。
- 图片加载完成（`load` 事件冒泡捕获）若 `atBottom` 再贴一次底。
- 切换会话首帧直接贴底（`scrollTop = scrollHeight`，无动画）。

### 9.3 消息形态
```
                         ┌ 日期分隔 ───── 2026-10-30 ─────┐

 (●) 写作助手  14:02                              ← bot: 头像 24px + 名 + 时间（同人 5 分钟内后续消息不重复头部）
     正文（无气泡，文档式排版，max-width 52rem）
     ┌ figure.code ┐ …

                                   ┌──────────────────┐
                                   │ 我的消息（气泡）   │ 14:03   ← user: 右对齐，--bubble，max-width 70%
                                   └──────────────────┘

 (●) 李雷  14:05                                   ← 群聊里其他人类：与 bot 相同布局，头像走 tone(actorId)
     人类消息也无气泡

 ┃ 后端工程师 委派  14:06                           ← peer（委派进来的任务）：左侧 3px 蓝灰条 + --peer 底
 ┃ 任务：…

 ┆ 发送未完成 · 待重试消息：…  [重试]               ← notice：居中、muted、虚线左条；重试把文本填回 composer
```
- 时间默认 `--muted-2` 12px，始终显示在头部行；悬停整条消息时右侧再出现精确 `HH:mm:ss`（`title`）。
- 日期分隔：相邻消息 `occurredAt` 跨自然日插入；流式/thinking 不算。
- 群聊中 Agent 发言头像加小角标 `AI`（6px 字），人类无角标——在成员混排时一眼区分。
- 审批卡（`approval-card`）保留现结构，样式换 token；按钮用 `primary-btn`/`quiet-btn`。
- thinking 行：三点 + `activity` 文案 + `task.step`，位置永远在最后；不再和流式行二选一时跳动——流式行出现后 thinking 行移除。
- 空态文案保留，样式居中、`--muted`，加一个 32px 的会话头像。

### 9.4 性能
- 500 条消息（rooms 上限）全渲染 md 一次 ~几十 ms，可接受；首帧用 `requestAnimationFrame` 分两批（最近 60 条先渲染并贴底，其余随后插前，期间保持 `scrollTop` 差值补偿）。

---

## 10. Composer 与 IME

### 10.1 结构
```html
<form class="composer" id="composer" data-web-ime-anchor>      <!-- 属性与 id 不变 -->
  <div class="composer-box">                                   <!-- 边框、底色、focus ring 都在这层 -->
    <textarea id="draft" rows="1" …></textarea>
    <div class="composer-bar">
      <button type="button" class="icon-btn" id="attach" aria-disabled="true" data-tip="附件即将支持">+</button>
      <span class="composer-ime" id="composer-ime" aria-hidden="true"></span>   <!-- 见 10.3 -->
      <span class="composer-hint">Enter 发送 · Shift+Enter 换行</span>
      <button type="submit" class="icon-btn send" id="send" aria-label="发送">↑</button>
    </div>
  </div>
  <div class="composer-foot" aria-hidden="true"></div>          <!-- 20px 预留行：IME 快捷提示落点 -->
</form>
```
- `.composer-box { border:1px solid var(--line); background:var(--panel); border-radius:var(--r-3); }`
  `.composer-box:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--ring); }` — 这就是 `outline:none` 的替代；textarea 自身 `outline:none` 保留（环在容器上）。
- textarea：`padding: 10px 12px 4px; line-height:1.6; max-height: min(40vh, calc(12*1.6em))`；JS 自动增高只写一处上限（读 CSS `max-height` 计算值）。
- `+`：不再 `disabled`（禁用态看起来像坏了），改 `aria-disabled` + muted 样式 + 悬停 tooltip「附件即将支持」；点击无动作。
- 发送按钮状态：有文本且非发送中 → 橙底 `--accent`/`--accent-ink`；空 → `--panel-2` 灰、`disabled`；发送中（`state.activity==="正在发送"`）→ 显示 spinner 代替箭头。不提供「停止」——当前协议无取消端点，不画假按钮。
- 快捷键：Enter 发送、Shift+Enter 换行（不变）、新增 Ctrl/⌘+Enter 也发送；`Esc` 清空草稿不做。
- 占位文案沿用现有三种（群聊 / 有同事 / 普通）。
- `@` chips：从 stage-head 移到 composer-bar 左侧？**不**。保持在 stage-head 右侧（现状），composer-bar 空间留给 IME 状态。

### 10.2 IME 不变量（必须保持）
1. `#composer[data-web-ime-anchor]` 存在且是 `#draft` 的祖先。
2. `compositionstart/compositionend` 捕获监听与 `imeEnterGuard()` 不动；Enter-while-composing 不发送（已有测试 `tests/workbench-ime.test.ts`）。
3. 候选面板 `.wb-ime-panel` 继续 `position:fixed`、挂 `body`、由 Aerie `placePanel(caretRect)` 定位；只允许改它的**样式**（token 化：底 `--panel`、边 `--line-2`、活跃项 `--accent`、阴影；高度 32px、候选项间距 12px、页码 `↑↓` 用 `--muted-2`）。
4. `scripts/build-workbench-ime.ts`、`tsconfig.workbench-ime.json`、`src/channels/workbench/ime/**` 不改一行（样式在 `WORKBENCH_CSS`，不在 bundle 里）。
5. `.stage/.composer` 祖先链无 `transform/filter`（§5），保证 `caretRect` 的视口坐标与 fixed 面板一致。

### 10.3 IME 快捷提示的落点
- 现状 `.wb-ime-hint` 固定定位在 anchor 下沿 +4px，空间不够就翻到上方。新设计让 `.composer-foot` 预留 20px 高，于是「下方」永远有位置，提示稳定落在 composer 之下、不会翻上去盖正文。CSS：`.wb-ime-hint { font-size:12px; color:var(--muted-2); }` 左对齐 anchor 左边（已是）。
- `#composer-ime` 占位 span 本轮不填内容（IME bundle 不暴露状态 API）；留给后续把提示移入工具条——**不要**为此改 IME bundle。

### 10.4 草稿
- 切换会话清空草稿（现状）。不做跨会话草稿记忆。

---

## 11. 组件清单（现状 → 变化）

| 组件 | 现状 | 变化 |
|---|---|---|
| `.login-veil / .login-card` | 居中卡，橙顶线 | 只换 token 与字体；结构不动 |
| `.shell` | 18rem + 1fr，`height:100%` | `var(--rail-w)`，`100dvh`，`overflow:hidden` |
| `.space-bar` | 独立顶栏（品牌、新建讨论、控制台、退出） | **移除**；内容分流到 rail-head / 群聊组头 / rail-foot 菜单 |
| `.rail` | 搜索 + 列表 + 底部三行 | rail-head（品牌+空间+搜索）/ 分组列表 / rail-foot（上下文行 + 我+菜单） |
| `.thread-list` / `renderThreads()` | teams 树 + 平铺 agents | 三分组、排序、时间、形状化头像、粘性组头、折叠持久化 |
| `.stage-head` | 身份 + 动作 + busy-bar | 单一头部；副标规则；动作溢出 `⋯`；移动端 `☰` |
| `#loop-panel` | 固定 34vh 面板 | `<details.loop-strip>` 折叠壳 + 计数；面板实现不动 |
| `.transcript` | 全量 innerHTML、8% 留白 | 增量 reconcile、内容列 52rem、锚定与浮标、日期分隔、分组头部、notice 类型 |
| `.msg.is-user` | 转义纯文本气泡 | MD 渲染（收紧样式）、时间 |
| `.msg.is-bot / .is-peer` | md / 委派卡 | token 化、头像 + 时间头部、AI 角标（群聊） |
| `renderMarkdown()` | `markdown.ts` 字符串内联 | **替换**为 `/assets/workbench-markdown.js` bundle（markdown-it + hljs） |
| 代码块 | `pre>code` 无高亮 | `figure.code` + 语言标签 + 复制 + 高亮 |
| 表格 | `display:block` 自滚 | `.table-wrap` 包裹 |
| 图片 | 文字链接 | `<img>` 安全策略 + CSP 放开 |
| `.composer` | 单行 pill | 两行盒 + focus ring + 工具条 + IME 预留行 |
| `.icon-btn.send` | 白底黑箭头 | 三态（灰/橙/旋转） |
| `.wb-ime-panel / .wb-ime-hint` | 固定定位、硬编码色 | 仅样式 token 化 |
| `.approval-card` | 已有 | token 化 |
| `#feedback` toast | fixed 底部中央 | `--z-toast`，样式 token 化，4s 自动消失（现状不消失） |
| `dialog.workbench-dialog` | 已有 | token 化、字体；结构不动 |
| 字体 | 系统栈 | `@font-face` ×6 + preload ×3 + `/assets/fonts/*` 路由 |
| `WORKBENCH_MANIFEST` / icon | 已有 | `background_color/theme_color` 改为新 `--bg` |

---

## 12. 实现顺序（给 Sonnet 的切片；每片独立可提交、可回滚）

> 每片结束：`bun test && bun run typecheck`。S3、S4 影响二进制，必须 `bun run verify`。
> 每片前先 `git fetch origin && git merge --ff-only origin/main`（用户会并行推 Console 改动）。
> 只改 Workbench 文件；Console 不碰。

**S1 · 骨架与边界（无功能变化）**
`assets.ts`：token 表（§3）、§5 全部 overflow 规则、移除 space-bar 并迁移其按钮到临时位置（rail-foot 菜单可先用 `<details>`）、单一 stage-head、`.transcript-inner` 内容列、loop-strip 折叠壳。更新 `tests/workbench.test.ts` 中对 HTML 结构的断言。验收 §5 末尾清单。

**S2 · 左栏 IA**
`renderThreads()` 重写为三分组（§6）；时间格式函数；折叠持久化；`新建讨论` 入群聊组头。验收：有/无 rooms、有/无 teams、搜索、操作者模式四种状态截图。

**S3 · 内嵌字体**
`assets/fonts/*` + LICENSE + MANIFEST、`fonts.ts`、路由、`@font-face`、preload、smoke 断言（§7.3）。字体子集生成命令写入 MANIFEST 与 `docs/runbooks/`（新建 `workbench-fonts.md` 一页）。

**S4 · Markdown 管线**
`scripts/build-workbench-markdown.ts`、`markdown/client/entry.ts`、`generated.ts`、路由、HTML `<script defer>`、CSP `img-src`、删除 `markdown.ts`、测试迁移与补样本（§8.3/8.2）。代码块结构与复制按钮一并在此片完成（JS 事件委托在 transcript 上）。

**S5 · Transcript 交互**
增量 reconcile、滚动锚定与浮标、日期分隔、同人合并、时间、notice 类型、群聊 AI 角标、thinking 行规则（§9）。`tests/workbench-private-task-ui.test.ts` 若断言 innerHTML 全量字符串需调整为按节点查询。

**S6 · Composer**
两行结构、focus ring、三态发送、自动增高单一上限、Ctrl/⌘+Enter、`.composer-foot` 预留、IME 面板/提示 token 化（§10）。回归：`bun test tests/workbench-ime*.test.ts`，并手动验证拼音候选面板在 composer 增高到 12 行时仍贴 caret。

**S7 · 收尾**
dialog/toast/approval-card token 化；移动端抽屉与 `visualViewport`；manifest 颜色；`docs/design/` 本稿顶部状态改为「已实现，见验证记录」。

---

## 13. 验收清单（实现 PR 自测）

- [ ] 360 / 768 / 1280 / 2560 宽度，页面无滚动条；三处滚动容器各自滚动。
- [ ] 2000 字符无空格 URL、60 列表格、300 行代码、`data:` 图、`https:` 图、`javascript:` 链接样本：布局不破，恶意样本不生效。
- [ ] 断网（DevTools offline）刷新后字体仍为 Inter / Noto Sans SC / JetBrains Mono（检查 `document.fonts.check`）。
- [ ] 流式回复期间上翻历史不被拉回底部；浮标出现并可点击贴底。
- [ ] 拼音：输入 `nihao` 出候选面板，Enter 只上屏不发送；Shift 切中英；composer 增高到上限时面板仍跟随 caret。
- [ ] 群聊 / 团队 / 私聊 三组可折叠、搜索跨组、操作者模式（无 rooms）不出群聊组头。
- [ ] 编译态二进制：`/assets/fonts/*`、`/assets/workbench-markdown.js` 200 + immutable 缓存头；`bun run verify` 通过。

---

## 14. 待用户确认的点（不阻塞实现，默认按括号内执行）

1. 仓库新增 ~3 MB 字体二进制（默认：接受；备选只嵌拉丁+等宽）。
2. CSP `img-src` 放开 `https: http:` 以显示远程图片（默认：放开 + `no-referrer`；备选服务端代理，后续再做）。
3. 用户气泡渲染 Markdown（默认：渲染，样式收紧）。
4. space-bar 取消、控制台/退出入口收进左下菜单（默认：执行）。

---

## 15. 验证记录

实现：S1–S7 为 `main` 上的七个提交（81c01cc9 → b1962d3c）加一轮浏览器修正提交。验证于 2026-10-30，
源码态 `bun src/main.ts serve` 跑在一份 box 测试数据副本上（真实会话历史），headless Chrome 经 CDP 截图。

- 360 / 768 / 1280 / 2560 宽度：`document.documentElement.scrollWidth === clientWidth`，页面无滚动条；
  `#transcript` 是唯一纵向滚动容器（`scrollHeight` 远大于 `clientHeight`，`scrollWidth === clientWidth`）；
  360 宽下 `☰` 抽屉 + 遮罩可开合，stage-head 动作自动收进 `⋯`。✅
- 2000 字符无空格 URL、60 列表格、300 行代码、`data:` 图、`https:` 图、`javascript:` 链接样本（经
  `voxloomWorkbenchMarkdown.render` 注入 transcript）：1280 与 360 宽下 transcript 无横向溢出，表格在
  `.table-wrap` 内滚动，代码高亮且带语言标签/复制，两种图片渲染为 `<img>`，`javascript:` 链接与
  `<script>` / `onerror` 样本全部退化为纯文本。✅（另有 `tests/workbench-markdown.test.ts` 132 条用例）
- 字体：`document.fonts.check` 对 Inter / Noto Sans SC / JetBrains Mono 均为 true；全部同源
  `/assets/fonts/*`，`font/woff2` + `immutable` + etag。断网刷新未做（环境无法切 offline），同源 + preload
  下等价。✅
- 流式上翻不被拉回、浮标：浏览器里无法触发真实流式（需模型）；由 `tests/account-ui.test.ts` 的
  reconcile / 锚定 / 浮标用例覆盖，注入消息后 `#jump-new` 在非贴底时出现并可点击。✅（单测）
- 拼音：输入 `nihao` 出候选面板（`拼音 ni'hao 1. 你好 …`），面板由 Aerie `placePanel` 贴 caret，
  Enter-while-composing 不发送（`tests/workbench-ime.test.ts`）；IME 提示现落在 composer 下方的
  `.composer-foot` 预留行内，不再翻到正文上方。✅ composer 增高到 12 行时的面板跟随未手测。
- 左栏三组：box 数据只有私聊（群聊 0 显示空组头 + `+`）；分组折叠/搜索/操作者模式由
  `tests/account-ui.test.ts` 覆盖。✅（单测 + 截图）
- 编译态：`bun run verify` 在本机无法通过——`scripts/build.ts` 的 IME bundle 与 Console bundle 新鲜度
  检查在 `origin/main` 基线（c6d12ccd）上就已失败（Aerie 同级仓库前进、Console 源码提交未重建），
  与本稿无关。改用等价的 `bun build --compile`（同 build.ts 的 define）产出二进制，`serve` 后
  `/assets/fonts/*` 200 `font/woff2` `immutable`（`wOF2` 魔数）、`/assets/workbench-markdown.js` 200、
  CSS 含 `@font-face`。`scripts/smoke-compiled.ts` 已加同样的断言，待 bundle 重建后随 `verify` 运行。⚠️

浏览器里发现并修正的问题（单测测不到）：`WORKBENCH_JS` 作为 `type="module"` 加载，S2 与 S5 各声明了
一个顶层 `pad2`，模块作用域下是 SyntaxError，整页不启动——已去重并加「以 ES module 导入三份浏览器脚本」
的测试；IME 提示翻到 composer 上方盖住正文——`.composer-foot` 移到 `<form>`（IME anchor）之外；360 宽下
stage-head 的动作挤压标题——`.stage-identity` 加最小宽度，溢出检测改为累加子元素宽度（`scrollWidth`
不计 `flex-end` 起始侧溢出）；抽屉打开时隐藏 IME 提示。
