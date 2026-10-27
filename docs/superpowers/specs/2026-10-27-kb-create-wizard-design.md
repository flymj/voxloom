# 一键创建知识库（钉钉文档 / 文件夹链接 / 上传文件 · 文件夹 · ZIP）设计

日期：2026-10-27 · 状态：设计稿，§9 已拍板（2026-10-27），未实现 · 范围：VoxLoom 个人 Console「知识库」页 + 宿主编排；KnowLoom 两处小改
依据：本仓库 `3fb9b9bd`、KnowLoom `efdcf42` 的代码阅读。本文不改代码。

## 0. 一句话

在「知识库」页加一个**新建向导**：用户填名称，选来源（粘贴钉钉文档 / 文件夹 / 知识库链接，或拖入文件、文件夹、ZIP），点「创建」后只看到**一条进度条**。由 VoxLoom 宿主在后台跑完 KnowLoom 托管流程的全部七步：创建 → 暂存 → 上传 → 封存 → 导入 → 构建 → 激活。完成后可以直接关联 Agent。现有的七步专家流程保留，放在「高级」视图里。

## 1. 现状（代码事实）

| 事实 | 位置 |
|---|---|
| 「知识库」页对个人账号开放，`library` → `createManagedKnowledgePage` | `src/admin/console/client/app.ts:45` |
| 现有流程是七步专家模式：创建、上传、检查导入、构建、审阅、激活、关联 Agent。用户要逐步点按钮，界面上能看到 command_id、修订号、遗漏摘要 | `features/managed-knowledge/view.ts`、`library.ts:21` |
| 浏览器上传走宿主的 cookie 网关，逐块 64 KiB、base64 编码 | `features/managed-knowledge/upload.ts`、`src/knowledge/managed-control.ts` |
| KnowLoom 托管 API 没有「自动发布」：build 固定 `publish=False`，候选生成后必须调用 activate | knowloom `core/managed/builds.py:1541, 1585-1651` |
| 限额：单文件 16 MiB，单个暂存 64 MiB（含 ZIP 展开后的字节），256 个上传，256 个条目 | `builds.py:107-111` |
| ZIP 在封存时展开，目录层级保存在 `archive_path` 里。文件名不能含 `/`，所以浏览器直接传文件夹会丢掉目录结构 | `builds.py:204-215, 842-954` |
| 支持的格式：`.pdf .md .doc .docx .xlsx .html .htm` 和代码文件。**`.txt` 和 `.markdown` 会被拒绝** | knowloom `normalizer.py:1111` |
| 任务有 `stage` 和 `progress_current/total` 两组字段，但进度计数在 `managed.normalize`（按文件数）和 `managed.build`（按流水线步数）两个阶段各自从零开始 | knowloom `jobs/models.py:139-207`、`worker.py:318-328` |
| 构建模式固定为 `minimal_fts`，不调用模型 | `managed_control.py:392` |
| VoxLoom 没有直接调用钉钉文档 OpenAPI，也没有用户 OAuth。唯一能以**用户本人身份**读钉钉文档的途径是 DWS 插件的设备码登录：`dws doc +fetch --node=…` | `personal-tools/actions.ts:88, 209-211`、`plugins/dws/` |
| DWS 驱动的限制：每个用户同时只能跑一个操作（`dws_busy`）；结果最大 64 KB，嵌套最深 8 层 | `dws-driver.ts:28-32, 184` |
| DWS 有 `dingtalk-drive`（钉盘目录）和 `dingtalk-wiki`（知识库空间与节点）两个子技能，但 VoxLoom 没有封装成动作 | `plugins/dws/skills/usage/SKILL.md:20,26` |
| 后台任务可以复用 outbox 模式：SQLite 表存状态、重试次数和下次重试时间，加 worker。Console 的进度都靠轮询 | `knowledge/memory-outbox.ts:83-135`、`agent-assistant/trial.ts:50` |

## 2. 用户体验

### 2.1 入口

「知识库」页的主按钮改为「新建知识库」，打开右侧抽屉。「添加来源」（外接 KnowLoom MCP）退为次按钮。

### 2.2 抽屉：两步

**第 1 步：选来源。** 两个页签：

- **钉钉文档**
  - 文本框，可以粘贴多条链接，每行一条。支持：
    - 单篇文档：`alidocs.dingtalk.com/i/nodes/<id>`
    - 文件夹节点
    - 知识库空间
  - 粘贴后宿主立即**解析预览**，展示一棵树：标题、类型、篇数。默认全选，用户可以取消勾选子项。
  - 预览底部汇总，例如：「将收录 37 篇文档，跳过 4 项（表格 2、视频 1、无权限 1）」。
  - 前置条件：用户已登录 DWS。没登录时，页签里直接嵌入现有的 `plugin-auth-panel` 设备码登录，**不跳页**。
- **上传**
  - 一个拖放区，支持文件、文件夹（`webkitdirectory`）和 ZIP，可以混着放。
  - 列表显示每一项的相对路径和大小。不支持的格式（例如 `.txt`，见 §6）**当场标灰并写明原因**，不等到服务端再报。
  - 底部显示总量，以及距上限还有多少（§5）。

**第 2 步：名称与关联。**

- 名称（必填）。默认值：钉钉来源取第一个文件夹或空间的标题，上传来源取 ZIP 或文件夹的名字。
- 「创建后关联到 Agent」（可选，多选）：复用 `ui/kb-picker.ts` 的样式，选项是本人的 Agent。
- 点「创建」后，抽屉换成进度视图。

### 2.3 进度视图

```
新建「产品 FAQ」                                   62%
[██████████████████████░░░░░░░░░░░░░]
✓ 读取钉钉文档   37/37
✓ 上传           37/37 · 18.4 MB
● 建立索引       正在解析 21/37
○ 发布
○ 关联 Agent
可以关闭此窗口，任务在后台继续。                     [取消]
```

- 只有**一条进度条**，下方列出各阶段。每个阶段显示自己的计数。
- 关闭抽屉或离开页面不会中断任务。回到列表后，这一行的状态列显示「创建中 62%」和一条迷你进度条，点进去回到进度视图。
- 成功后显示：「已收录 37 篇，未收录 4 项」，可以展开查看每一项的原因；另有「去关联 Agent」或「已关联到 X」，以及「在对话中试问」。
- 失败时进度条停在原处、变红，写明是哪个阶段、什么原因，给出「重试」按钮（从失败的阶段继续，不从头开始）。如果已经上传成功，重试不会重新上传。

### 2.4 「高级」视图

KB 详情右上角提供「高级」入口，进入现有的七步专家视图（`view.ts` 原样保留）。用它来处理遗漏审阅、撤销文档、回滚候选等少见操作。

## 3. 架构

```
浏览器 ──(1) 新建任务 / 上传字节 / 轮询进度──▶ VoxLoom 根进程
                                              │  KbCreateJob（SQLite 持久化，可恢复）
                                              │
         (2a) 钉钉：DWS 驱动以用户身份列目录、导出 ─┤
         (2b) 上传：读宿主暂存区 spool ───────────┤
                                              ▼
                                 打包成一个或多个 ZIP（保留目录层级）
                                              │
                         (3) supervisor 描述符 → KnowLoom 托管 API
                             kbs → uploads → chunks → seal → import
                             → builds（轮询任务） → candidates → activate
                                              │
                         (4) 可选：把 Agent 的 knowloomKbs 加上新 KB 引用
```

### 3.1 为什么由宿主编排，而不是浏览器逐步调用

1. 钉钉内容只能在服务端读取：需要用户的 DWS 凭据，而凭据不出宿主。
2. 构建可能要几分钟。由服务端编排时，用户关掉页面任务也会继续；浏览器编排做不到。
3. 拆分暂存（超过 64 MiB 或 256 项）、确认遗漏、取激活所需的版本号，这些都是机械步骤，不需要用户做决定。

### 3.2 统一宿主暂存区 spool（上传也先进 VoxLoom）

- 浏览器上传的字节先写入账号私有目录 `<accountRoot>/kb-imports/<jobId>/files/<相对路径>`，目录权限 0700。由服务端统一打包，再推给 KnowLoom。
- 这样钉钉来源和上传来源在打包之后走**同一条**管线，进度条也只有一个口径。
- 文件夹层级由服务端打成 ZIP 保留，浏览器不需要写 ZIP 编码器。
- 可以断点续传：spool 按文件记录已收到的偏移，浏览器刷新后从断点继续。
- 上传协议沿用现有思路，但改用 `application/octet-stream`、每块 1 MiB 的原始字节（不再 base64），带每块的 sha256。路径在服务端规范化：去掉 `..`、绝对路径、隐藏段和符号链接。
- 任务结束（成功、失败超过 7 天，或取消）后删除 spool。
- 代价：临时占用双份磁盘（每个任务最多 1 GiB，见 §5）。接受任务前检查 spool 所在分区的剩余空间：至少要有声明总量的 2 倍再加 1 GiB 余量，否则以 `insufficient_disk` 拒绝。

### 3.3 持久任务 `kb_create_jobs`

- 写在账号自己的 registry 里，加一次新的 migration。
- 字段：
  - `job_id`、`account_id`、`name`、`source_kind`（`dingtalk` | `upload`）
  - `source_spec`（JSON：链接列表与勾选结果，或上传清单）
  - `phase`、`phase_done`、`phase_total`、`state`（`collecting | uploading | importing | building | publishing | binding | succeeded | failed | cancelled`）
  - `kb_id`、`stage_ids[]`、`knowloom_job_id`、`candidate_id`
  - 每一步的 `command_id`：创建任务时**一次性生成并落盘**。KnowLoom 按 `command_id` 保证幂等，所以宿主崩溃后用同一个 `command_id` 重放是安全的。这一点与现有网关遵守的「不换命令重放」规则一致。
  - `report`（JSON：已收录的文件、遗漏项及原因、钉钉来源映射）、`error_code`、时间戳
- worker 沿用 `memory-outbox` 模式：每个账号最多跑 1 个任务，全局并发有上限；重启后接着跑处于非终态的任务。
- 调用 KnowLoom 的方式与 `managed-control.ts` 相同：每次调用前向 supervisor 取描述符，401 时重新取描述符后**只重放读操作**；写操作结果未知时先查询再决定，不盲目重放。

### 3.4 进度口径

服务端算出一个整体百分比，前端只负责显示。各阶段权重：

| 阶段 | 权重（钉钉 / 上传） | 计数来源 |
|---|---|---|
| 读取钉钉文档 | 30 / 0 | 已导出篇数 / 勾选篇数 |
| 上传 | 15 / 35 | 已确认字节数 / 总字节数（含宿主推给 KnowLoom 的部分） |
| 导入 | 5 / 5 | 已导入暂存数 / 暂存总数 |
| 建立索引 | 40 / 50 | `managed.normalize` 占本阶段 70%（按文件），`managed.build` 占 30%（按步骤），跟着 KnowLoom 任务事件推进 |
| 发布 | 5 / 5 | 激活完成即 100% |
| 关联 Agent | 5 / 5 | 已关联数 / 所选 Agent 数 |

- 浏览器上传阶段的进度直接用浏览器侧已确认的字节数，不等轮询。
- 其余阶段由前端每秒请求一次 `GET /knowledge/create-jobs/{id}`。这与现有任务轮询的频率一致，不新增 SSE。

### 3.5 HTTP 接口（只限个人 cookie 会话，与托管网关一样拒绝 `authorization` 头）

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/admin/v1/knowledge/dingtalk/preview` | `{links[]}` → 节点树：标题、类型、是否可收录、跳过原因；有上限，见 §5 |
| POST | `/api/admin/v1/knowledge/create-jobs` | `{name, source, agentIds[]}` → `{jobId}`。上传来源先进入 `awaiting_upload` 状态 |
| PUT | `…/create-jobs/{id}/files/{fileId}?offset=` | 上传原始字节块 |
| POST | `…/create-jobs/{id}/start` | 上传完毕，开始编排 |
| GET | `…/create-jobs`、`…/create-jobs/{id}` | 任务列表和进度（百分比、各阶段、报告） |
| POST | `…/create-jobs/{id}/retry`、`/cancel` | 从失败的阶段继续；取消（如果构建已经开始，同时取消 KnowLoom 任务） |

## 4. 钉钉来源

### 4.1 身份与权限

- 一律使用**用户本人的 DWS 登录**。用户只能导入自己有权限读的文档，不使用机器人的应用令牌。
- 凭据留在 DWS 驱动里，编排器只拿到导出的文件。

### 4.2 链接解析与遍历

- 链接规范化：只接受 `https://alidocs.dingtalk.com/i/nodes/<id>` 和知识库空间链接（具体格式实现前用真实链接核实），去掉查询串和 `#`。
- 遍历：
  - 文件夹或空间：调用 DWS 的 wiki、drive 列目录命令，递归深度 ≤ 10，节点数 ≤ 5000。
  - 单篇文档：只取它自己。
- **待核实**：本机没装 DWS CLI，`dingtalk-wiki` 和 `dingtalk-drive` 的确切子命令和输出字段需要在 box 上运行 `dws wiki --help` 和 `dws drive --help` 确认。S2 的第一项任务就是写这份命令对照表。

### 4.3 每种节点怎么转成文件

| 节点类型 | 转换方式 |
|---|---|
| 钉钉文档 | `dws doc +fetch`，取 Markdown 正文，存成 `<目录路径>/<标题>.md`，文件头部写入来源链接、最后修改时间和版本签名（见 §4.4） |
| 钉盘里的 pdf / docx / xlsx / md / html | 原文件下载（drive 下载命令），保留扩展名 |
| 钉钉表格、脑图、白板、多维表、音视频 | v1 跳过，预览和报告里都列出并注明原因（已定，§9-3）。核实 DWS 能导出 xlsx 后再收录 |
| 无权限、已删除 | 跳过，写入报告 |

- 标题转成文件名时：替换 `/\:*?"<>|`，截断到 200 字节；同一目录下重名的文件追加 ` (2)`。

### 4.4 来源清单：链接 + 版本签名 + 时间戳（已定，§9-4）

每篇收录的钉钉文档都在 VoxLoom 里记一条来源记录。v1 不做同步，但 v2 的「重新同步」只依赖这张表，不需要再改数据结构。

表 `kb_dingtalk_sources`，放在账号 registry，和 `kb_create_jobs` 用同一次 migration；主键 `(kb_id, node_id)`：

| 字段 | 含义 |
|---|---|
| `kb_id`、`node_id`、`url` | KB、钉钉节点 ID、规范化后的原文链接 |
| `root_node_id`、`rel_path` | 来自用户粘贴的哪个链接；在 KB 里的相对路径（也就是 archive_path） |
| `title`、`node_type` | 标题；文档 / 钉盘文件 |
| `remote_modified_at` | 钉钉侧的最后修改时间（来自列目录或 fetch 的元数据） |
| `remote_version` | 钉钉侧的版本号或修订号。如果 DWS 输出里有就记，没有则为 null（待核实，见 §4.2） |
| `content_sha256` | 导出文件字节的 sha256。这是**宿主自己算的签名**，与钉钉是否提供版本号无关 |
| `size_bytes`、`fetched_at` | 导出大小、抓取时间 |
| `document_id`、`version_id` | 导入后从 KnowLoom 的 `import_receipt` 回填，用于以后的撤销和更新 |
| `job_id`、`state` | 来自哪次创建任务；`active` / `skipped`（附原因）/ `revoked` |

- 上传来源也记一份精简清单（`rel_path`、`content_sha256`、`size_bytes`、`document_id`），放在任务报告里；不进这张表，因为没有远端可以比对。
- `.md` 的头部写入同样的信息，例如 `<!-- source: <url> · modified: <ISO> · version: <v|-> · sha256: <hex> -->`。这样检索片段本身也能带上来源和版本。为了不形成循环，sha256 按「去掉这行头部之后的正文」计算。
- v2 同步的判断顺序：先比 `remote_version`，没有版本号时比 `remote_modified_at`；两者都显示「已变化」时再导出一次，用 `content_sha256` 确认内容真的变了，再导入新版本。源端消失的节点用 `document_id` 撤销。
- 详情页的文档列表显示每篇的「钉钉原文」链接和「源端修改于 …」。

### 4.5 DWS 驱动的改动

1. 新增一个专门用于导出的入口，例如 `exportDoc(node, destPath)`：输出**写入文件**，不再经过 JSON stdout，单篇上限 16 MiB。现有的 64 KB 上限只用于对话动作，保持不变。
2. **逐篇**获取和释放 provider 锁，不在整个导入过程中一直持有。这样导入期间，用户在对话里用 DWS 的请求最多只等一篇文档的时间。
3. 节流：每秒不超过 2 次调用。遇到 429 或限流时退避，最多 5 次，仍然失败就把这一篇记为跳过，不让整个任务失败。

## 5. 限额（v1）

| 项目 | 上限 | 依据 |
|---|---|---|
| 单个文件 | 16 MiB | KnowLoom |
| 单个任务合计 | **1 GiB**，5000 个文件（已定，§9-5） | 宿主自定。按约 60 MiB 拆一个暂存，满额时约 18 个暂存，依次导入后只构建一次 |
| 单个暂存 | 每满约 60 MiB 或 250 个条目就新开一个暂存 | 低于 KnowLoom 的 64 MiB 和 256 个条目，留出余量 |
| 钉钉预览 | 5000 个节点，深度 10，180 秒超时 | 宿主自定 |
| 并发 | 每个账号 1 个运行中的任务，全局 4 个 | 宿主自定 |

多个暂存依次导入，导入完成后**只发起一次构建**：构建锁定的是最后一次导入后的 `revision`。这一点已经核对过，与 `builds.py` 的 pin 校验一致。

## 6. KnowLoom 需要的小改（另一个仓库，单独提交）

1. **接受 `.txt` 和 `.markdown`。** 用户上传纯文本是常见需求，而 TS 端口本来就把 `.markdown` 当原生格式，Python 端是落后了。如果 KnowLoom 侧暂时不改：宿主把 `.markdown` 重命名为 `.md`；`.txt` 在前端标灰，提示「暂不支持」。
2. **（可选）在 `begin` 时传入 `original_url`。** `ManagedVersion.original_url` 字段已经有了，但导入时一直写成 `None`。如果 KnowLoom 支持传入，检索结果就能带上钉钉原文链接，答案也能引用来源。不改的话，VoxLoom 自己保存「路径 → 链接」的映射，只在报告里展示。

## 7. 安全与边界

- 编排器运行在根进程，以账号为单位隔离：spool、registry 和 supervisor 描述符都按 `account_id` 绑定。账号 worker 和模型都拿不到 supervisor 令牌或托管令牌。这与 `managed-control.ts` 的约束相同。
- 上传路径在服务端规范化；ZIP 由服务端自己生成，用户上传的 ZIP **原样转交** KnowLoom 展开（KnowLoom 已经处理不安全路径、符号链接和加密条目），宿主不解压。
- 预览接口只返回标题和类型，不返回正文。
- 自动激活时会自动确认遗漏摘要。这是已定的产品决定（§9-2），遗漏项完整写入报告并在界面上展示，用户随时可以去「高级」视图查看或回滚候选。
- 关联 Agent 走现有的 Agent 修改接口和修订号检查，不新开写入路径。

## 8. 切片

| 切片 | 内容 | 验收 |
|---|---|---|
| S1 | `kb_create_jobs` + `kb_dingtalk_sources` migration、worker、KnowLoom 编排器（创建 → 暂存拆分 → 推送 → 封存 → 导入 → 构建 → 激活 → 关联）、进度计算、HTTP 接口 | 用 fake supervisor 和 fake 托管服务跑单元测试：崩溃后在每一步恢复、command_id 重放、多暂存拆分、遗漏处理、取消 |
| S2 | 上传来源：spool 上传协议，文件夹在服务端打成 ZIP，磁盘空间检查，每批导入后清理 spool | 测试：断点续传、路径规范化、1 GiB / 5000 文件上限、空间不足拒绝、`.markdown` 重命名 |
| S3 | Console 向导和进度视图（上传页签）、列表行的「创建中 x%」、把专家视图收进「高级」 | `console:check`；在 box 上实测：上传一个文件夹和一个 ZIP，截图进度条 |
| S4 | 钉钉来源：先写 DWS 命令对照表（在 box 上核实，包括版本号和修改时间字段），再做导出入口、`kb_dingtalk_sources` 清单、逐篇释放锁、预览接口、钉钉页签 | 在 box 上以 flymj 导入一个真实的钉钉文件夹，核对篇数、跳过原因、清单里的签名和时间戳，以及对话里的问答效果 |
| S5（KnowLoom） | 接受 `.txt` 和 `.markdown`；可选的 `original_url` | 运行 KnowLoom 测试 |

S1 到 S3 可以先上线，不依赖钉钉；S4 依赖 DWS 命令核实的结果。

## 9. 已定决策（用户 2026-10-27）

1. 上传先进 VoxLoom spool（§3.2）。
2. 向导在构建完成后自动激活，并自动确认遗漏项；遗漏项在报告里展示，逐项审阅用「高级」视图。
3. 钉钉表格、多维表 v1 跳过，在预览里明确列出。
4. 「重新同步」放到 v2。v1 为每篇文档保存**链接、版本签名和时间戳**：钉钉的修改时间、钉钉版本号（如果有）、宿主计算的内容 sha256，以及导入后的 KnowLoom document/version ID（§4.4）。
5. 单个任务上限提高到 **1 GiB**（§5）。

### 1 GiB 带来的影响

- **磁盘**：spool 临时最多占 1 GiB，按账号私有目录存放；所以接受任务前要检查剩余空间（§3.2）。一个暂存推给 KnowLoom 并导入成功后，**立即删除**这一批的 spool 文件，不等整个任务结束。
- **浏览器上传**：1 GiB 按 1 MiB 一块，大约 1000 次请求，依次上传，可以断点续传。上传进度直接用浏览器确认的字节数，能实时显示。
- **构建时间**：`minimal_fts` 不调用模型，但几千个文件的解析可能要十几分钟，所以进度视图要明确告诉用户「可以关闭」。KnowLoom 任务**没有**宿主侧超时；只要还在产生事件就继续等。连续 10 分钟没有新事件时，再查一次任务状态，并在界面上标注「KnowLoom 无响应」，不会自动取消。
- **文件数**：原定 1000 个，按 1 GiB 等比例放宽到 5000 个。钉钉预览的节点上限同步提高到 5000，超时提高到 180 秒。
- KnowLoom 侧没有按租户的配额，不用改 KnowLoom。

## §A DWS 命令对照表（1.0.62，来自 --help 与随包文档）

来源：npm 包 `dingtalk-workspace-cli@1.0.62` 的 Linux amd64 二进制（校验和已核对）的 `--help`，以及随包的 `skills/references/products/{wiki,doc,drive}.md`。本机没有登录，**输出 JSON 的真实字段没有抓到过**。实现里把这张表放在 `src/knowledge/kb-create/dingtalk.ts` 的常量 `DWS_COMMANDS`，注释标注 `LIVE-CAPTURE`。

所有调用都经 `src/accounts/personal-tools/dws-export.ts` 的导出入口：以用户本人的 DWS 登录（`--profile <orgId>:<subjectId>`）运行，每次只持有 provider 一次调用，输出上限 24 MiB（对话动作仍是 64 KB），每个用户每秒不超过 2 次调用。

| 用途 | argv（省略 `--profile`） | 读取的字段 | 核实情况 |
|---|---|---|---|
| 链接解析、类型、元数据 | `doc info --node <id｜/i/nodes/ URL｜document/edit?dentryKey=… URL> --format json` | `nodeId`、`name｜title`、`contentType`（`ALIDOC`｜`DOCUMENT`…）、`extension`（`adoc`｜`axls`｜`able`｜`pdf`｜`dlink`…）、`nodeType`、修改时间、版本 | 命令与参数：help／文档；字段名：文档文字描述，**未抓包** |
| 知识库名称 | `wiki space get --workspace <id> --format json` | `name｜title｜workspaceName` | 同上 |
| 知识库根或其中文件夹的子节点 | `wiki node list --workspace <ws> [--folder <nodeId>] --limit 50 [--cursor <c>] --format json` | 列表数组（`items｜nodes｜nodeList｜…`）、`nextCursor｜nextPageToken｜pageToken`、`hasMore` | 命令与分页参数：help（`--cursor` 取上次的 `pageToken`）；输出形态：**未抓包** |
| 文档文件夹的子节点（`/i/nodes/` 链接指向文件夹） | `doc +list --folder <nodeId> --limit 50 [--cursor <c>] --format json` | 同上；help 写明分页游标是 `nextPageToken` | 同上 |
| 在线文档正文（Markdown） | `doc read --node <id> --format json`（`doc +fetch --node` 也存在，对话动作在用；导出用更简单的 `read`） | `content｜markdown｜text｜body｜data｜result` 中的字符串 | 命令：help／文档（只返回 Markdown，仅限有「下载」权限的文档）；字段：**未抓包** |
| 钉盘文件大小、时间 | `drive info --node <fileId> [--space-id <n>] --format json` | `fileSize`、修改时间 | 命令：help；help 另写明 `doc info` 可能不返回大小 |
| 下载钉盘文件 | `drive download --node <fileId> --output <path/file.ext> [--space-id <n>]` | 落盘到 `--output`（临时目录在用户的 DWS tmp 下，导入后即删） | 命令：help／文档（大文件自动分片、断点续传） |

识别规则（`describe`）：`extension=adoc` → 文档；`axls`、`able` → 跳过 `sheet`；其他 ALIDOC 类型（脑图 `amind`、白板 `adraw`、演示 `appt`、快捷方式 `dlink`）和音视频、图片 → 跳过 `unsupported`；`pdf｜doc｜docx｜xlsx｜md｜markdown｜html｜htm｜txt` → 钉盘文件原样下载；无扩展名或未知 → `unsupported`。文件夹由 `nodeType｜type｜dentryType` 为 folder 判定。

链接规范化：接受 `alidocs.dingtalk.com/i/nodes/<id>`、`/i/spaces/<ws>/overview`、`/document/edit｜preview?dentryKey=<k>`（只保留 `dentryKey`，其余查询串和 `#` 丢弃）。`/i/p/…` 分享短链被 DWS 明确不支持，预览报 `share_link_unsupported`。`/i/spaces/<ws>/<段>/<nodeId>` 形式按「空间内的单个节点」处理，**未核实**。

错误分类（`dws-export.ts`）：登录过期复用对话驱动的判断（stderr 与结构化错误码）；限流 `429｜rate limit｜too many requests｜限流｜频率…` → 退避 5 次后该篇记 `rate_limited`；`forbidden.accessDenied｜not found｜NodeNotExist｜无权限｜已删除…` → 该篇记 `no_permission`。这些措辞同样**未抓包**。

### 已核实与待核实

- 已核实（help／随包文档）：上表全部子命令与参数名、`--profile`、`--format json`、`--cursor` 分页、`drive download --output`、`doc read` 返回 Markdown、`hasMore／nextCursor／nextPageToken` 分页约定（`references/global-reference.md`）、`doc info` 的 `contentType／extension／nodeType` 路由规则。
- 待在 box 上用已登录账号核实：各命令 JSON 的真实字段名（尤其是修改时间、版本号、`fileSize`、列表数组的键名和游标键名）、`/i/spaces/` 子路径链接格式、限流与无权限的报错措辞、`wiki node list` 返回的文件夹节点能否继续用同一 workspace 展开、知识库里的上传文件能否用 `drive download` 下载（可能需要 `--space-id`）。实现对未知形态一律保守：该节点记 `unsupported`，不会让任务崩溃。
