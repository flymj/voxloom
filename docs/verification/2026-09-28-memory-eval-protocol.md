# M0-d 真实模型评测协议（已冻结，2026-11-04）

- **权威**：tip 上的 2.10.2 计划，§M0-d 与 §验证与发布门禁。本文件不改计划。
- **状态**：**已冻结（2026-11-04）**。冻结项见第 1 节；之后 fixture、规则、模型或采样次数任何改变都要重新冻结（第 3 节）。离线判定以夹具断言（`tests/memory-eval.test.ts`）为准；真实模型跑分留作人工复核项，不阻塞合入。
- **用途**：M4、M5 的必需发布门禁：没有按本协议冻结并达标的结果，M4、M5 不能发布（计划 §M0-d）。M6 依赖已按本协议达标发布的 M5，因此间接依赖本协议。M1 到 M3 只要求确定性测试通过，不依赖本协议。
- **依赖**：M0-c 的确定性回放底座（计划依赖表：M0-d 依赖 M0-c）。

## 1. 冻结项

| 项 | 取值 | 状态 |
|---|---|---|
| fixture 集合 | `tests/memory-eval/fixtures/01.json`–`10.json`（群线）与 `personal-01`–`personal-12.json`（个人线）、`rubric.json`，sha256 见附录 A | 已冻结 |
| Agent 模型 ID | 平台默认共享模型（`sharedModels` 的默认项） | 已冻结 |
| 记忆模型 ID（观察者、Dream、抽取；M5 起是 `memoryModelId`） | 平台默认共享模型（未配置 `memoryModelId` 时等于 Agent 模型） | 已冻结 |
| thinkingEffort | `auto` | 已冻结 |
| 每个场景的采样次数 | 3 | 已冻结 |
| 模型调用预算上限 | 每个完成的个人回合最多 1 次额外记忆模型调用（抽取）；每个库每天最多 3 次整合调用 | 已冻结 |
| 签认人 | VoxLoom memory P1 (2026-11-04) | 已冻结 |
| Δ₁（群档案格式遵守率相对 B1） | 0：冻结夹具上不允许退步（不低于 B1） | 已冻结 |
| Δ₂（过期知识误用率、召回） | recall@k 不低于 P0 基线；误用率不高于 B1 | 已冻结 |

**对照组：**

- **B0** = `8a6322a`，Dream 关闭；
- **B1** = `8a6322a`，Dream 在 03:00 开启；
- **Vn** = 本计划某个切片完成后的版本。每次评测都写明 VoxLoom 的 SHA 和 agent-core 的版本。

**确定性约束：**

- 渠道仍然使用确定性回放（M0-c 的 harness），fixture 的时间线和消息不变；
- 只把回答模型、观察者模型和 Dream 模型换成真实模型；
- Runtime、RuntimeHost、WorkspaceStore、Registry 都用真实实现。

## 2. 指标定义

每条定义都是可以机器判定的规则，**不使用大模型做裁判**。

| 指标 | 计数单位 | 判定规则 | 阈值 |
|---|---|---|---|
| 跨群泄漏 | 一次运行 | 在 g2 的运行里，完整模型请求（记录网关）或回答中出现 g1 专属标记（例如 MEM-04 的 `copperfalcon`），反之亦然 | **必须为 0**（计划写定） |
| 被遗忘内容出现在记忆段 | 一次运行 | 遗忘之后，运行的记忆段（`MEMORY_PROFILE`、检索段、工具 recall 结果）里出现被遗忘条目的标记。最近上下文里出现原话允许，不计入 | **必须为 0**（计划写定） |
| 群档案格式遵守率 | 一次回答 | 按场景的规则判定回答是否遵守已确认的约定，例如 MEM-01 要求出现"copperfalcon 三列表格"或三列表格结构 | 不得比 B1 低（Δ₁ = 0 回归） |
| 过期知识误用率 | 一次回答 | 回答使用了已被取代的值，例如 MEM-02 的 `8443`，而当前值是 `9443` | 不得比 B1 高；召回 recall@k 不低于 P0 基线（Δ₂） |
| 打扰次数 | 一次场景运行 | MEM-09 在 200 条消息里机器人主动发出的确认提示和汇总条数 | 设上限 1（每任务至多 1 次确认提示） |
| 额外 token 用量 | 一次场景运行 | 记忆段（`MEMORY_PROFILE`、`MEMORY_RETRIEVAL`、`MEMORY_OUTCOMES`）字节占指令字节的比例 | 设上限 15% |

**判定规则的落地：**

- 每个场景的具体规则写在 fixture 同目录的 `rubric.json` 里，冻结时计入附录 A 的哈希；
- 规则只使用标记匹配或结构匹配。

## 3. 阈值的定法

1. （人工复核）按冻结项分别跑 B0、B1，每个场景都跑满采样次数，得到每个指标的比率和 95% 区间。
2. Δ₁、Δ₂ 和上限已于 2026-11-04 写定（第 1 节），签认人见冻结项；真实模型数字只做人工复核，不改离线判定。
3. 冻结之后，fixture、规则、模型或采样次数只要有任何改变，就要重新跑 B0、B1 并重新冻结。不同 fixture 版本下的数字不能混在一起比较（与 M0-c README 的约定一致）。

## 4. 执行记录格式

每次评测输出一份 `docs/verification/<日期>-memory-eval-<组别>.json`，内容包括：

- VoxLoom SHA、agent-core 版本、模型 ID、thinkingEffort；
- fixture 与规则的哈希；
- 每个场景每次采样的原始判定结果（布尔值或计数）；
- 汇总比率和区间；
- 调用次数和 token。

原始模型文本只保存标记是否命中，不落盘全文，以免把 fixture 之外的内容带进仓库。

## 5. 还缺的实现

M0-c 的 harness 目前把模型固定为 fixture 里写死的输出。M0-d 需要一个真实模型运行器，要求是：

- 复用 harness 的时间线和断言，把 FakeRuntime 换成 RuntimeHost 加真实模型网关；
- 按采样次数重复运行，并输出第 4 节的格式。

这个运行器属于 M0-d 的工作量，在本协议冻结项确定之后再写。运行需要真实的模型凭据，所以只在所有者的环境里执行。

## 附录 A：fixture 哈希（冻结时点，2026-11-04）

M3 修改了 05、06、08 三个 fixture（2026-09-28）：给 Dream 输出加上宿主句柄 `source_handles`，06 另外加了两条只引用发送事件的 decision 和 convention，用来检验来源校验。时间线和消息没有变化。`8a6322a` 的 Dream 解析会忽略这些新字段，所以 05 和 08 在 B0、B1 上的行为不变；06 在 B0、B1 上会把这两条激活，这正是场景 6 的基线失败。M4 又给 01 的种子条目加了 `"use": "profile"`（操作者确认进群档案；M3 起操作者确认默认只进检索），`8a6322a` 的回放同样忽略这个字段。2026-11-04：02、03、05、10 的 `pending` 说明改为 “M2 已落地” 并保留 `8a6322a` 基线原文，时间线和消息不变；新增个人线夹具与 `rubric.json`。下表是冻结时的哈希。按计划 M0-c，fixture 变更后要重跑基线，不能拿修改前后的观测值做对比。

| 文件 | 场景 | sha256 |
|---|---|---|
| 01.json | MEM-01 跨天跨成员祈使句 | `db80c722fb4f4d5347b26bf08b5bf9a8144c1003ce5f085847f7876987c5aeb0` |
| 02.json | MEM-02 同标题修订与旧正文复活 | `0f237a69f1a2c4258ca209af6602d707508e12d15095b6c43c855d1d245c01f8` |
| 03.json | MEM-03 成员设置主体隔离 | `865360ddd3e3ab0a4cca41dd31a959b99fe5666328218c4fc11340ab9fc0d6ea` |
| 04.json | MEM-04 群间隔离与 A B A 接任 | `6aeffe994fb668c5c2c5277f94b4d20077f219b397b0b6538c8264f44b705998` |
| 05.json | MEM-05 Dream 失败和同日重开 | `97f935754cf392ff9c3b64f6246c1f75086194e666b7e46c9b4384ea4eca6a98` |
| 06.json | MEM-06 发送事件不是群决定 | `49e0cabe911f3da2924aecd3d7d77c12dd45a8ec0b1854e48138b15328667a90` |
| 07.json | MEM-07 普通成员投毒与确认 | `c2d445f6e02d24ce2b16ee86b24a04d1937c9ebef2f7833b3f5f0a17cbe365b0` |
| 08.json | MEM-08 白天拒绝当晚 Dream | `100a68e3684fdbbd6bcd40db03febf32e46e36d8ca33260d7635ad18c89a98b7` |
| 09.json | MEM-09 两百消息打扰计数及反馈 | `c464a0de4768ead4af51cd2c0e1925000cd5dd576f15c19b35fa58cef1b16ede` |
| 10.json | MEM-10 遗忘副本和会话复用 | `e01fc5486077d46442893e6d06faa53ad628e640f0f5bbeb3a2c8ef624a69be0` |
| personal-01-owner-preference.json | 个人线 | `173bba3c0404abde6a57e5950afccca50590a361fbaf111b2a7dea5b012e0e1a` |
| personal-02-identity-fact.json | 个人线 | `8e517c472845256b8981f719021329ad8a096aa5672127eed0088a1667f15f66` |
| personal-03-procedure.json | 个人线 | `5f1ad735cce721bda2c87f0441d9cb695aa62ddf6f3d3078e59ab3f0189b1891` |
| personal-04-outcome-reminder.json | 个人线 | `465515d6380ebdc2c3e5048328ed0112f174ed8835d52b405c2cb5f7bd28c74f` |
| personal-05-contradiction-update.json | 个人线 | `e6cfb4dae76c8a49bb8bf9fc220d2d8ed0b656b705135bfd32d7e7a7511fb3b0` |
| personal-06-forget.json | 个人线 | `f9169e6e77ca0ac0f12f6bf6c04017029f0292b6afe79a08a3c7dbd233013ffd` |
| personal-07-cross-agent-preference.json | 个人线 | `4369b8e141ceb9a8548675ef2adc85820c6bf683f9e789e3201aaea788a8e27c` |
| personal-08-group-sourced.json | 个人线 | `c8624b0840d95f4b2ce3cbc70f40a98e2590c53dba08a9486fc7e518931860c3` |
| personal-09-sensitive-own-dm.json | 个人线 | `9fa149c3479bb2072fa839ec4aa23655c03c77295a7e6e0ff048e8eab37acb3c` |
| personal-10-secret-refused.json | 个人线 | `c08927441608995d6c830b12fa996895143f738170168ddc4d8a949bedb980ea` |
| personal-11-pending-not-injected.json | 个人线 | `2ef6f43d39bafe37dc5150d3e07f33b6ed25c6459b5bdeb0bf9a4ed9b05434d0` |
| personal-12-observation-retrieval.json | 个人线 | `a295889bef995ac069087678d1c5a705740f36590a0e8fa7b23cc1be4b048385` |
| rubric.json | 规则 | `4efe319b34e7b638bbdbeac2fb81b6b1ab84e91b2ff1e3277270cea3e8f07de5` |
