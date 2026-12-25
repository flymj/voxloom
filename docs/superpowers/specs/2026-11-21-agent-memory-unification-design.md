# Agent 记忆系统：统一边界与本轮优化

日期：2026-11-21 · 范围：flyclaw-runtime（agent-core）、Aerie、VoxLoom、Flybots · 分支：四仓均为 `feat/memory-system-20261121`（本地提交，未推送）
依据：Anthropic《The components of agent memory》（2026-11-06）；四仓当前代码的实际读写、检索、注入链路（逐条追到调用方）。
前序文档：`2026-11-04-agent-memory-diagnosis.md`、`2026-11-04-outcome-memory-and-memory-p0-design.md`、`2026-11-04-memory-p1-p2-design.md`。

## 1. 结论

1. **Flybots 没有、也不应该有自己的记忆系统。** 它只通过 Agent API 调用内置的 VoxLoom。Flybots 里的 Agent 就是 VoxLoom 的 Agent，记忆按（账号 × Agent）存在 VoxLoom 的受治理存储里。这一对在构造上已经是同一套，本轮不改这个关系，只补它在 Flybots 运行方式下断掉的两段链路（§4 的 V1、V2）。
2. **Aerie 与 VoxLoom 不统一存储，也不统一治理。** 两边的身份模型不同：
   - Aerie：单个本地用户 × 工作区（仓库）× 会话，另有能力档位（build / plan 等）一维；一个进程一个库（`~/.aerie/runtime/memory`）。
   - VoxLoom：账号 × Agent，另有群、租户、敏感条目、遗忘纪元（forget epoch）、所有者确认；每个（账号 × Agent）一个库。
   把两边并进一个库，要么让 Aerie 背上用不到的多租户治理，要么让 VoxLoom 的隔离退化成 Runtime 的 scope 字段。Runtime 的 scope 是精确匹配的字符串维度，表达不了“敏感条目只对所有者本人的私聊可见”“忘记之后旧运行的结果不得再学”这类规则。
3. **统一放在两层。**
   - **机制层**（agent-core，已有，继续复用）：分词与词法检索、近重复聚类与合并解析、凭据扫描。VoxLoom 直接引用这些模块；Aerie 通过 Runtime 原生存储使用同一份。本轮没有新增机制抽象。
   - **Agent 侧契约层**（本轮补齐）：不论哪个产品，Agent 看到的记忆是同一个形状——**一小段注入内容 → 按需检索 → 读全文 → 写一条待确认的笔记**。写入一律是候选，不是已确认记忆；一律过凭据扫描；注入层一律有字节上限。工具名随宿主不同（Aerie 是 `memory.search / get / propose`，VoxLoom 是 `agent_self.memory_search / memory_get / memory_note`），语义一致。
4. **跨产品流动走显式导出与导入，不走共享库。** VoxLoom 的 Agent bundle 已支持 `memory: none | agent | agent+person` 的可选导出，这是记忆在机器之间、产品之间迁移的通道。不同 Agent 的私人记忆不合并；跨 Agent 共享只有 VoxLoom 已有的 person 层（同一账号、只收非敏感的偏好与身份事实、Agent 不能直接写）。
5. **不把 Runtime 的记忆工具接进 VoxLoom。** `src/memory/voxloom-memory-port.ts`（只读 MemoryPort 适配器）仍不接线。原因经本轮重新核对仍然成立：Runtime 按自己选的身份（principal、能力档位）取 scope，一个进程一个 port，没有按次运行绑定（账号 × Agent）的位置；宿主自带 port 时 Runtime 也没有审核、晋升、合并的管理面。VoxLoom 已有按次运行绑定、父进程鉴权的宿主能力通道（`agent_self`），本轮的 Agent 侧操作走这条通道。

## 2. 文章观点对照

| 文章观点 | 是否适用 | 代码现状与本轮动作 |
| --- | --- | --- |
| 记忆分层：转录（可检索事件日志）→ 记忆笔记 → 表示（wiki）→ 注入上下文；Dreaming 跨层整理 | 适用，作为两边共同的契约形状 | 两边都有“笔记 + 注入”，但各缺一段：Aerie 已批准的记忆不进注入层；VoxLoom 的 Agent 不能自己往下查。本轮各补一段。 |
| 注入层要小，细节下沉并留链接；错误的注入会被带进每个会话 | 适用 | Runtime 新增的已批准记忆索引上限 6 条 / 1500 字节，只给指针（`memory.get <id>`），并写明“与当前观察冲突时以观察为准”。VoxLoom 的注入预算不变，新增的是向下查的入口。 |
| 告诉模型记忆是做什么用的，不要定死规则；让模型判断哪些值得记 | 适用 | VoxLoom 之前只有宿主侧抽取（每轮至多 3 条事实），Agent 自己不能记。本轮给一段用途说明和 `memory_note`，不加“必须检索 / 禁止检索”的规则。 |
| 较弱的模型经常不读记忆，需要提示先读 | 部分适用 | 两边都保留宿主注入作为兜底，不依赖模型主动读；用途说明里只点明什么时候该查。 |
| Dreaming 用转录校正笔记、合并重复、调节注入内容 | 适用，本轮只取已有部分 | VoxLoom 有 Dream（合并、重做、技能化），Runtime 有晋升与衰减扫描、近重复合并。缺口是 VoxLoom 的 Dream 与清理在个人模式（Flybots 的运行方式）下不启动，本轮修。“用转录逐条核对笔记”不做，见 §6。 |
| 多个 Agent 写同一页会互相覆盖；每页单一写者 | 适用，支持“不合并私人记忆” | VoxLoom 每个（账号 × Agent）一个库；`memory_note` 只写本 Agent 的库，不写 person 层。 |
| wiki 类表示在多文档综合题上有收益 | 本轮不适用 | 两边的记忆量级是几十到两千条原子事实，不是几十万文件的语料；VoxLoom 的知识库问答由 KnowLoom 承担。不新增表示层。 |
| 持续全量复查所有记忆不现实，应按变化与访问频率调节 | 适用，沿用现有做法 | Runtime 按独立会话的读取次数晋升、30 / 90 天衰减；VoxLoom 观察类 90 天 TTL，被注入或读取时续期。本轮让 `memory_get` 也计入读取。 |
| 转录作为可检索的事实来源 | 部分适用，本轮未扩展 | Runtime 的 `transcript.recall` 覆盖当前 Run 与同一 Session 的早先 Run，不跨 Session。跨会话转录检索没有做，见 §6。 |

## 3. 现状：哪些已经生效，哪些只有接口

本轮逐条追到调用方后的结论（“昨天的只读观察”中，“Flybots 用内置 VoxLoom、VoxLoom 自有治理、Runtime memoryTools 被禁用”三点属实；但“VoxLoom 记忆在 Flybots 聊天链路上不生效”不属实）。

### 3.1 Runtime / Aerie

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 原生存储（SQLite + FTS，`<dataDir>/memory`） | 生效 | Aerie 不传任何记忆选项，拿到的是默认原生存储加管理面。 |
| `memory.search / get / propose / confirm` | 生效 | confirm 由 Aerie 通过环境变量默认打开。 |
| Run 结束后的自动采集（一次模型调用，至多 3 条候选） | 生效 | Aerie 默认开（`AERIE_MEMORY_EVOLVE`、TUI 设置、`--no-memory-evolve` 可关）。 |
| 晋升 / 衰减扫描、近重复合并 | 生效 | 仅原生存储；6 小时窗口。 |
| Run 开始时注入：经验教训、**观察期候选索引** | 生效 | 候选索引至多 5 条。 |
| Run 开始时注入：**已批准记忆** | **本轮之前不存在** | `/remember` 写下并立即生效的记录，下个会话不会出现在提示词里，除非模型恰好用对了检索词。未经审核的候选有索引，审核过的没有。 |
| 工具描述与行为一致 | **本轮之前不一致** | `memory.search` 说“不返回待审提案”，`memory.propose` 说“批准前读不回来”，而 Run 实际以 `readCandidates: true` 创建，候选读得到。 |
| Aerie 桌面端的记忆查看 / 编辑界面 | 不存在 | TUI 与 CLI 有完整命令；桌面端只做 `/retro` 关联。 |
| `/agent` 的 Steering 管理（含导入记忆）、VoxLoom bundle 记忆导入导出的 Aerie 调用方 | 只有接口 | 没有宿主实现 `manageAgent`；客户端方法无人调用。 |

### 3.2 VoxLoom / Flybots

| 入口 | 写 | 注入 | 备注 |
| --- | --- | --- | --- |
| Agent API 运行（Flybots 聊天、SDK 调用方；provider `mcp`） | 抽取（至多 3 条事实）+ 结果记忆 | 画像、每轮检索、person 层、结果记忆 | 生效。记忆工具此前只在带 management 标记的运行里有（Flybots 主窗口）。 |
| Workbench 私聊 | 同上 | 同上 | 生效。 |
| 钉钉私聊（已绑定所有者） | `记住：`、抽取、结果记忆 | 同上 | 生效。 |
| 定时任务（非群来源） | 同上 | 同上 | 生效；无管理工具。 |
| 群内任务、团队委托、演练 | 不写个人记忆 | 不注入个人记忆 | 既有决定（群可见的回答不带私人上下文）。 |
| 入站 A2A 任务 | **本轮之前会写** | **本轮之前会注入** | 邀请令牌归属签发它的账号，对端的任务以（所有者 × Agent）身份运行，所有者的个人记忆（含敏感条目）被注入到回答给对端的运行里。本轮修（§4 V3）。 |
| 夜间 Dream、每小时清理（过期、上限、结果记忆清扫） | 只在 `serve` | — | **`voxloom up`（Flybots 的运行方式）下两者都不启动**，只有所有者手动“整理一下”。本轮修（§4 V2）。 |
| Agent 自己检索 / 读全文 / 记一条 | 只在可管理账号的运行里（`voxloom_admin`） | — | 普通 Agent API 运行、定时任务里没有。本轮补（§4 V1）。 |
| Runtime 记忆工具、`createVoxloomMemoryPort` | 显式关闭 / 未接线 | — | 保持不变，理由见 §1 第 5 条。 |

## 4. 本轮改动

### 4.1 flyclaw-runtime

- **R1 已批准记忆索引。** Run 开始时在经验教训之后、候选索引之前加一段 `# Memory (approved)`：至多 6 行、1500 字节，每行是 `- [范围/类型] 首行 (memory.get <id>)`。选取顺序：与本次目标词法相关的已批准记录 → 工作区范围最近的已批准记录 → principal 范围的。不含本会话范围、不含非 active 状态、不含被更晚的已批准记录声明冲突的旧记录。门控与候选索引相同（有记忆读工具、非对话模式、`experience !== "none"`），所以关闭记忆工具或传 `experience: "none"` 的宿主（VoxLoom 两者都做）不受影响。有截止时间，失败只丢索引，不影响 Run 启动。记账为 `surfaced`，不算读取。
- **R2 提示词说真话。** `memory.search / get / propose` 的描述改成与候选可读的实际行为一致；启用现代 Steering 时，自我认知文本只在 Run 确有记忆读工具时才提 `memory.search / memory.get`。
- **开关。** `FLYCLAW_MEMORY_INDEX=0`，或 in-process 选项 `memoryIndex: "off"`（off 优先）；默认开。

### 4.2 Aerie

- 不改产品代码（Aerie 通过 `file:` 依赖使用同级 Runtime；发布时校验的 Runtime pin 未动）。
- 新增回归测试：经 Aerie 自己的 `/remember` 命令路径（提议后由宿主接受，工作区范围）写入，再开新会话，断言模型首个请求的系统指令里有这条记录的索引行；另一个工作区没有。
- `docs/memory.md` 增加“新会话会被告知什么”一节与关闭方式。

### 4.3 VoxLoom

- **V1 Agent 侧记忆操作。** `agent_self` 能力新增三个操作，凡是绑定了个人记忆库的运行都有（即 `#withPersonalMemory` 绑定成功的运行：功能开、非群来源、非团队委托、非演练、非 A2A）：
  - `memory_search {query, limit?}`：检索本运行自己的（账号 × Agent）库与同账号的 person 层。
  - `memory_get {id}`：读一条全文；读取会续期并计入使用。
  - `memory_note {text, idempotency_key}`：写一条“自动学到、未确认”的观察。走生命周期的正常创建路径（`extractor` 来源、observation 层），因此凭据扫描、墓碑、去重、遗忘纪元绑定、90 天续期 TTL、Dream 合并都适用；授权 / 权限类的话被拒绝（`permission_or_rule`）；规则 / 硬性要求类的话原来同样被拒绝，2026-12-25 起按所有者的决定，在所有者自己的运行里直接记下、不需要确认，群聊和 A2A 笔记本仍拒绝。不写 person 层。
  - 鉴权全部在父进程：身份取运行自身的（主体账号 × 本 Agent），没有任何参数能指向别的账号、Agent 或库；访客拒绝；敏感条目、对话摘录、结果记忆行、过期或非 active 条目永不返回，不存在与不可见不可区分。每次运行上限：检索 8 次、读取 8 次、记录 5 条。来源为 `agent / a2a / digital_twin` 的运行不能记。
  - 只在可用时授予并出现在「关于你自己」里（父进程通过 dispatch 的 `selfMemory` 标记告诉 executor 子进程）；同时给一段用途说明（什么时候查、什么值得记、什么不要记）。轨迹里只记次数与状态，不记内容。
- **V2 个人模式的记忆维护。** `voxloom up` 启动的 Console 宿主现在运行个人库的夜间 Dream 与每小时清理（`startAdminConsole({ memoryUpkeep: true })`，只有 `up` 传；单独的 `voxloom console` 不启动，因为它可能与 `serve` 共用数据目录）。复用 `DreamScheduler`（`installations: false`）与原来 `serve` 里的清理函数（移到 `src/memory/personal-upkeep.ts`，`serve` 调用同一份）。Runtime 仍是惰性启动，只有真的到点做 Dream 时才启动。Dream 的调度是“当天过了设定时刻且今天还没做过就做”，所以桌面应用白天才打开也会补做当天的一次。
- **V3 入站 A2A 隔离。** 入站 A2A 任务不再注入、不再学习所有者的个人记忆，也不持有上述记忆操作（轨迹原因 `remote_a2a_caller`）。理由与群内任务相同：回答交给对端，私人上下文不应进入。

- **V4 运行启动的可靠性。** 事件流在运行写下第一条事件之前被打开时不再报 `events_expired`（`00c2851d`、`d414af4c`）；
  个人模式下，添加模型后 executor 被替换的窗口内准入的运行，在共享本地 executor 重新连接前最多等 20 秒再启动，而不是被拒绝（`28713dc4`、`f0f0b006`）；
  轨迹写明等待与连接两步，等不到则与以前一样拒绝；细节与测量见 §7.5。

### 4.4 Flybots

- 不改产品代码。新增集成测试：经应用主进程自己的运行路径，对真实的 `voxloom up`（同级 VoxLoom 工作树）和脚本化模型端点，验证非管理面运行里 Agent 能记、之后的运行能查到、另一个 Agent 查不到。`docs/release.md` 增加一段说明记忆行为随内置 VoxLoom 二进制走。

## 5. 数据兼容与回退

- **没有任何存储结构变化。** Runtime 的 SQLite 结构与记录格式未动；VoxLoom 的 `WORKSPACE_SCHEMA_VERSION` 仍是 32，没有新列、新表、新来源值（笔记复用 `extractor` 来源，审计行带 `autoSediment: "agent_note"` 以便区分）。旧版本二进制可以直接打开新版本写过的库，反之亦然，不需要迁移，也就不存在迁移回退问题。
- **回退方式。**
  - Runtime 索引：设 `FLYCLAW_MEMORY_INDEX=0` 即关，记录不受影响；或回退提交。
  - VoxLoom V1：回退提交即可。已写下的笔记是普通的未确认观察，旧版本照常读取、过期、合并；所有者可在记忆页或用管理工具逐条忘记。
  - VoxLoom V2：回退提交即可；Dream 的日记与 `last_dream_day` 是既有字段。个人模式下新增的是每日一次的 Dream 模型调用（每个有内容的个人库，与 `serve` 相同的每日块数上限），介意成本时可把 Agent 的 dreamTime 设为关闭。
  - VoxLoom V3：回退提交即可；已有数据不变。此前由 A2A 对端对话学进所有者库里的条目不会被自动清除，所有者可在记忆页检查来源并忘记。
- **本轮没有操作任何运行中的真实记忆库**，测试全部在临时目录。

## 6. 没有做的事和原因

- **跨会话的转录检索。** 文章把转录当作可检索的事实来源。Runtime 的 `transcript.recall` 只到同一 Session；跨 Session 需要先定清楚“哪些会话的原文可以给哪次运行看”，这是权限设计，不是检索实现。VoxLoom 里每个 Agent 是一条长对话加抽取，缺口较小。
- **Dream 用转录逐条核对笔记。** 需要评测集证明收益大于每日成本；现有 `tests/memory-eval` 没有“错误笔记被纠正”的题型，先补评测再做。
- **Aerie 桌面端的记忆界面**、**Aerie 调用 VoxLoom bundle 记忆导入导出**：产品面工作，不属于本轮的链路修复。
- **钉钉私聊走 dispatcher 路径的运行**没有 `agent_self`（该能力只注册在 executor 子进程），因此没有新的记忆操作；那条路径有 `记住：` 命令与同样的注入、抽取。
- **A2A 对端专属记忆**（按令牌或对端分库）：本轮只做隔离，不新增存储范围。
- **删除 `voxloom-memory-port.ts`**：它仍无调用方，但带契约测试且与 Runtime 侧的 scope 契约测试成对，保留；其可见性规则已抽成与新操作共用的一个函数。

## 7. 验证记录

所有测试都在临时目录里进行，没有接触任何运行中的应用或真实记忆库。命令在各仓根目录（或注明的子目录）执行。

### 7.1 flyclaw-runtime（提交 `8428d566`）

| 命令（`cd agent-core`，Bun 1.3.14） | 结果 |
| --- | --- |
| `bun test src/experience/approved-index.test.ts src/memory-port/approved-index-selection.test.ts` | 20 通过，0 失败 |
| `bun test src/in-process/in-process.test.ts`（含 3 个新端到端用例：会话 A 批准 → 新会话 B 的系统指令含索引行；关闭开关 / `memoryTools: "disabled"` / `experience: "none"` 时没有） | 39 通过，0 失败 |
| `bun test src/rpc-server/memory-evolution.test.ts` | 5 通过 |
| `bun test src/memory-port/voxloom-scope-contract.test.ts` | 13 通过 |
| `bun test src/memory-port/retrieval-acceptance.test.ts`（基线 JSON 未变） | 3 通过 |
| `bun test src/experience/` | 66 通过 |
| `bun run typecheck` | 无错误 |
| `src/memory-port` 整目录 | 1128 通过，1 失败：`runtime-memory-service.test.ts` 的 “reference hydration holds one read snapshot…”，撤掉本轮改动后同样失败（基线既有） |

### 7.2 Aerie（提交 `6d7be7d8`）

| 命令 | 结果 |
| --- | --- |
| `cd packages/interaction-core && bun test test/remember-next-session.test.ts` | 1 通过（真实同级 Runtime + 脚本化模型；`FLYCLAW_MEMORY_INDEX=0` 时按预期失败） |
| `interaction-core` 的 `memory-commands`、`retro-memory` 与上面一起 | 47 通过，0 失败 |
| `packages/runtime-client/test/memory-client.test.ts` | 8 通过 |
| `cli/test/runtime/memory-evolve.test.ts`、`cli/test/commands/memory.test.ts` | 7 通过、16 通过 |
| `cli-tui/test/v2-memory-notice.test.ts` | 12 通过 |
| `cli-tui/test/v2-memory-auto-evolve-setting.test.ts` | 未运行：`cli-tui` 缺依赖 `effect`（本机未安装） |

### 7.3 VoxLoom（提交 `29a04223`、`8bdf5534`、`680b4243`、`00c2851d`、`d414af4c`、`28713dc4`、`f0f0b006`、`2661ee95`）

每个文件单独一次 `bun test tests/<文件>`（Bun 1.3.14；整仓 `bun test` 在本机有已知的环境性失败与级联，不用它判断）。

| 文件 | 结果 |
| --- | --- |
| `agent-memory-ops`（可见性、凭据扫描、墓碑、去重、幂等、跨账号 / 跨 Agent 隔离） | 11 通过 |
| `agent-memory-self-port`（真实个人任务服务，Agent API 来源、无 management：操作被授予并往返；`voxloom_admin` 仍拒绝；预算；参数不能改道；入站 A2A 隔离） | 6 通过。A2A 用例在撤掉 V3 修复时失败（`selfMemory` 为 true），证明修复前对端确实拿得到 |
| `personal-self-context`、`personal-self-capability` | 31、14 通过 |
| `personal-memory-upkeep`（清理扫掉过期观察、到点的 Dream 经桩模型执行、不带选项时不调度、stop 后无定时器） | 7 通过 |
| `personal-memory-wiring`、`personal-memory-service`、`memory-service`、`person-scope`、`voxloom-memory-port`、`memory-runtime-isolation`、`outcome-memory-personal`、`fact-extractor` | 20、16、15、36、6、3、3、21 通过 |
| `dream-scheduler`、`dream-service`、`personal-memory-hygiene`、`memory-b1-personal-dream`、`personal-dream-identity`、`dream-report` | 6、9、5、16、6、8 通过 |
| `run-authority-invariants`、`agent-a2a-inbound`、`a2a-pm-scenario`、`a2a-handrolled-peer`、`agent-api-a2a`、`agent-call-a2a` | 54、26、3、16、1、38 通过 |
| `personal-executor-wait`（新：假链路，`isLive` 在 N 毫秒后为真则启动且有两步轨迹；永不在线则预算耗尽后照旧拒绝；等待中取消；隔离或专属 executor 立即拒绝；预算为 0 不等待；派发被 `executor_unavailable` 拒绝后重派一次 / 一直拒绝则照旧失败） | 8 通过。初版用墙钟延迟让假链路上线，冷启动时偶发失败（7 次中 2 次）；`2661ee95` 改为测试显式上线后连续 8 次全过 |
| `personal-executor-routing`、`personal-executor-dedicated`、`personal-executor-agent-call`（既有的 `personal_executor_unavailable` 断言在隔离模式下立即拒绝，未改动任何既有测试） | 95、6、14 通过（routing 与 e2e 同时运行时曾有 1 个用例失败，单独重跑 95 通过） |
| `agent-api`（含事件流新用例）、`agent-client` + `agent-api-contract` | 21 通过；19 通过 |
| `personal-up-e2e`、`personal-no-web-ui`、`personal-host-env` | 3、3、8 通过 |
| **真实 executor**：`VOXLOOM_PROVIDER_SKILLS_DIR=<seed> bun test tests/workbench-private-task-e2e.test.ts`（脚本化模型经真实 executor 子进程调用 `agent_self.memory_note` 再 `memory_search`；没有记忆库的运行不被授予） | 21 通过，0 失败（对接新 Runtime `8428d566` 后重跑） |
| `bun run typecheck` | server 与 workbench-client 各 1 个错误：`src/plugins/builtin-packages.ts(44,13)` TS2322，该文件本轮未改动，基线既有；console、workbench-ime 无错误 |
| `VOXLOOM_FEATURES=a2a,group-memory-basic,outcome-memory,personal-memory bun run compile`（Bun 1.4.2） | 通过，产物 `dist/voxloom-a2a+group-memory-basic+outcome-memory+personal-memory`；`version --json` 报 `sourceRevision 2661ee95…`、`runtimeRevision d3307226…`、`sourceDirty false`。这是含全部代码改动的提交；其后只有文档提交。编译前需先 `bun install --frozen-lockfile` 刷新安装的 Runtime 副本，否则构建脚本会因副本与同级 Runtime 不一致而拒绝 |
| 编译产物在临时数据目录 `up --json --port 0` | `ready`，executor `connected`，无记忆维护报错；随后停止并删除目录 |

说明：生成包新鲜度检查（Console / Workbench client / IME）在 Bun 1.4.2 下全部通过，1.3.14 下全部报过期，1.4.4 下 Workbench client 报过期；这与本轮改动无关（三者源码未动），编译请用 1.4.2。

### 7.4 Flybots（提交 `eee0649`）

| 命令（Bun 1.3.14） | 结果 |
| --- | --- |
| `FLYBOTS_VOXLOOM_WORKING_TREE=1 bun test tests/integration-memory.test.ts` | 1 通过，54 个断言。经 `createCore` 与主进程运行通道、真实 `voxloom up`（同级工作树）、脚本化模型：`quick` 面（应用拒绝了页面请求的 management）运行里没有任何 `voxloom_admin*` 工具、三个记忆工具都在，`memory_note` 返回 `noted`；重启 sidecar；同一 Agent 的新对话里这条事实既已被注入系统提示（标为未确认观察），`memory_search` 也返回它；另一个 Agent 检索为空；假密钥只出现在 Authorization 头与 `provisions.json` |
| 同一测试不带环境变量 | 跳过，退出码 0 |
| `bun run typecheck` | 三个 tsc 项目均无错误 |
| `bun test tests/vendor.test.ts`（内置 SDK 与同级 VoxLoom 一致性） | 4 通过（SDK 未变，无需重新同步） |
| `FLYBOTS_VOXLOOM_WORKING_TREE=1 bun test tests/integration-real-model-plumbing.test.ts`（既有测试） | 修复前不稳定；`f0f0b006` 上连续 10 次通过 10 次，见 7.5 |
| `FLYBOTS_VOXLOOM_WORKING_TREE=1 bun test tests/integration-memory.test.ts`（`f0f0b006`，重跑） | 连续 6 次，每次 1 通过、54 个断言（只有第一部分修复时 7 次中失败 3 次，见 7.5） |

### 7.5 发现的既有问题（非本轮引入，已取证）

`integration-real-model-plumbing` 在第 3 步（添加模型后立刻发起首次运行）间歇失败。留存的运行轨迹只有一条：`task.not_started · 任务未开始：执行服务未连接 · personal_executor_unavailable`；`voxloom.log` 同时有 executor 链路 `session_closed`。机制：`voxloom up` 每 2 秒检查模型配置摘要，变化后在空闲时替换 executor 子进程；落在替换窗口内的首次运行被拒绝启动，任务状态停在 `unavailable`。这与记忆无关，基线同样发生。

是否被本轮改动放大：把 VoxLoom 与 Runtime 同时切回基线（`084efadc` / `39e5d380`）与本轮分支交替运行同一测试，两轮共各 12 次，基线通过 5 次、本轮通过 5 次。没有证据表明本轮改动改变了失败率；这个测试需要显式环境变量，平时是跳过的，所以此前没人看到。

修复（`28713dc4`、`f0f0b006`）：个人模式下共享本地 executor（`mode: "local"`）不在线时，运行在准入之后最多等 20 秒（常量 `LOCAL_EXECUTOR_WAIT_MS`，服务选项 `executorWaitMs` 可覆盖，0 为不等待）：请求已经准入、调用方已拿到任务，等待期间不持锁、不挡其他任务的准入，任务状态显示为 `running`；任务被取消或服务关闭即结束等待；轨迹写两步，`task.waiting_for_executor` 与 `task.executor_connected`；等不到则照旧写 `task.not_started`、原因 `personal_executor_unavailable`、状态 `unavailable`。同一幂等键的重试在等待期间返回同一个任务，不会再开一个等待；等完启动的任务与立即启动的任务之后无从区分。只对共享本地 executor 等待：它正是 `voxloom up` 自己会替换的那个；专属或隔离 executor 掉线不会因为这次运行而回来，仍立即拒绝。第二个提交处理同一窗口的另一半：准入时 executor 在线、派发时会话刚好被替换，链路在发出任何东西之前以 `executor_unavailable` 拒绝；对首次派发（非续接）同样等待后重派一次，其他错误原样抛出。这第二半是在 `integration-memory` 里取证到的：修复第一部分之后该测试 7 次中失败 3 次（轨迹：准入后 `run.error executor_unavailable`，`voxloom.log` 在同一毫秒有 `session_closed`），修复第二部分后连续 6 次通过 6 次。修复后同一测试 `integration-real-model-plumbing` 在 `f0f0b006` 上连续 10 次通过 10 次（基线 12 次中 5 次）。没有说“已完全解决”的是：只做第一部分（`28713dc4`）时该测试 28 次中有 2 次失败，且是另一种失败：运行被 executor 接收后在 Runtime 内以 `model_id is not authorized for coding` 失败，连续 12 次尝试、37 秒内 executor 没有被替换（日志里没有 `session_closed`，轨迹里没有更早的挂起任务），原因没有查清（`voxloom up` 的“延期替换”提示写在标准错误，测试没有留存）；`f0f0b006` 上的 10 次没有再出现，但不能据此认为这一种已被排除。

本轮顺带修了事件流的一个相邻问题（`00c2851d`、`d414af4c`）：流在运行写下第一条事件之前被打开时，原来会把“日志还没建”当成“已过期”。现在对确实在运行的任务改为等待；对从未启动（`unavailable`）或状态未知的任务仍立即报 `events_expired`。它不解决上面的 executor 替换竞态；`00c2851d` 的提交说明里把两者混为一谈，以本节为准。

### 7.6 没有验证的部分

- 没有真实模型参与：所有“模型调用了记忆工具”的证据都来自脚本化端点，不能说明真实模型会不会主动去查、去记，也没有度量回答质量的变化。
- 没有安装版验证：未安装或替换任何正在运行的 Aerie、Flybots、VoxLoom；Flybots 没有重新打包，也没有跑 `smoke:package`。
- 个人模式的夜间 Dream 只在测试里用桩模型跑过；编译产物只验证了能启动。
- 来源为 `agent`、`digital_twin` 的运行“不能记”只有状态行与守卫的单元测试，没有端到端运行。
- 钉钉入口（私聊、群）本轮没有跑真实通道。
- Aerie 的 `cli-tui` 其余测试、桌面端未运行。

