# 第二阶段：skill 共享、上传、对话内安装

设计：`docs/superpowers/specs/2026-10-15-grant-store-and-skill-sharing-design.md` §3–4。依赖第一阶段（G2）。每个切片单独在本地 commit，不 push。

验证：

- 新测试；
- G0 矩阵与 G2 不变量测试；
- 108 个基线套件，外加 skill 相关套件（agent-skill-*、host-skills-*、skill-*、personal-self-skills、runtime-host-skill-forwarding、agent-self-skills-runtime），逐个运行并与基线对比；
- `tsc`、`console:check`，最后跑 `compile` 和 `smoke:compiled`。

## K1 账号级 skill 库与归档导入

**文件**：

- `src/skills/agent-skill-store.ts`：泛化为 `SkillStore(root)`，`AgentSkillStore` 改为它的薄封装，路径与行为不变。
- 新文件 `src/skills/skill-library.ts`：`SkillLibrary.open(dataRoot)`，根目录为 `<dataRoot>/skill-library/`，提供以下方法：
  - `list()` 返回 `{ name, digest, description, source, installedAt }[]`
  - `install(source, { force, actor })`
  - `remove(name, actor)`
  - `scope(names | "all")` 返回 `{ roots, refs }`
  - `audit()`
  - 审计表为同目录下的 `skill-library/audit.jsonl`，或使用 sqlite，取实现更简单的一种。审计记录 owner、name、digest、source kind 与 detail、actor、at。
- 新文件 `src/skills/skill-archive.ts`：
  - 纯 TS 的 zip 读取器，基于 `node:zlib inflateRawSync`，只支持 stored 和 deflate，拒绝加密、符号链接（external attrs）、绝对路径、`..`、压缩比大于 100，并受文件数、单文件大小、总大小上限约束；
  - `.tar.gz` 和 `.tgz` 使用已有的 `tar` 依赖，按同样的规则校验；
  - 单个 `SKILL.md` 也可以导入；
  - 导入时先解压到 staging，再交给 store 的安装流程。
- CLI：`voxloom skill-library list|install SOURCE|remove NAME (--account ID | --platform) [--force] [--json]`。SOURCE 可以是目录、`.zip`、`.tar.gz` 或 `SKILL.md`。
- 测试：
  - `tests/skill-library.test.ts`：安装、列表、删除、同名需要 force、审计；
  - `tests/skill-archive.test.ts`：每条拒绝规则各一个用例，再加正常 zip 与 tgz 各一个；
  - `tests/agent-skill-store.test.ts` 回归。

## K2 运行时解析：账号级库与群共享 grant

**文件**：

- `src/runtime/runtime-host.ts`：只改 skills scope 组装，大约在 2101-2133 行。新增输入 `extraSkillScope?: { roots, refs: { name, digest, origin: "account_library" | "group_grant" }[] }`，属于可信字段，不能出现在不可信输入中。
- 新文件 `src/skills/run-skill-scope.ts`：`resolveRunSkillScope({ agent, ownerLibrary, groupGrants, authority })`。
  - 按设计 §3.2 的顺序合并：Agent 级优先于账号库，账号库优先于群共享。
  - 同名时前者胜出，返回 `shadowed` 列表。
  - 返回值为 `{ extraSkillScope, awareness }`，其中 `awareness` 是「SKILL 位置」段落文本，见设计 §3.8。
- `src/dispatch/dispatcher.ts`：前台运行时，用 Agent 所有者的库（平台 Agent 用平台库）加上 `GrantResolver.forRun(authority, installationContext, "skill")` 的结果。
  - 前台运行的 authority 目前只在 shared MCP 段里构造，这里改为前台运行都构造，而且只用于解析，不进入 run input。
  - grant 只在 root 进程（平台安装）中解析；账号 worker 内没有 grant。
- `src/accounts/personal-tools/agent-run.ts` 与 `service.ts`：私人任务和委托任务在准入时解析出同样的 scope，并冻结在 tracked 上。
  - 从群发起的任务（intake 带 installation）才会带上群共享 grant。
  - 委托运行同样可以使用共享 skill，因为 skill 只是内容。
- `src/runtime/agent-awareness.ts`：加入「SKILL 位置」段落。
- 测试：
  - `tests/run-skill-scope.test.ts`：顺序、遮蔽、all 与所选、撤销或 epoch 变化后不可见；
  - `tests/dispatcher-shared-skills.test.ts`：operator 把部分 skill 共享给群后，群成员前台运行的 skill scope 包含这些 skill；其他群和单聊不包含；
  - `tests/personal-shared-skills.test.ts`：群发起的私人任务包含，Console 任务不包含。

## K3 executor 获取 skill

**文件**：

- `src/executor/link-server.ts`：parent 侧新增 `skills.fetch`，只返回该运行冻结 scope 内的 digest，内容为文件列表，受大小上限约束。
- `src/executor/executor-main.ts`：
  - 运行前对 scope 中缺失的 digest 调用 fetch，写入 `skill-cache/<digest>/<name>`；
  - 校验 digest，不匹配时拒绝运行，错误码为 `skill_fetch_mismatch`；
  - 再把这些目录作为 root 交给 RuntimeHost。
- Agent 级 skill 也走同一条路径，以修复现有缺口。
- 测试：
  - `tests/executor-skill-fetch.test.ts`：fetch 范围限制、digest 校验、缓存复用；
  - 用真实 executor 子进程的冒烟测试：一个已选的 Agent skill 加一个群共享 skill 能被看到。真实 executor 依赖环境，按基线规则判断结果。

## K4 对话内安装闭环

**文件**：

- `src/skills/agent-skill-source.ts`：
  - 新增 https 归档来源：只允许 https，不跟随跨主机重定向，按 content-length 和流式累计执行 64 MiB 上限，超时 75 秒，记录 sha256；
  - 允许本 Agent 的 `agent-homes/<agentId>` 路径作为来源；
  - 结果写入 metadata.source：`{ kind, url | path, commit | sha256 }`。
- `src/skills/agent-skill-manager.ts` 与 `src/admin/host-skills-route.ts`：接受上述来源。
- `src/accounts/personal-tools/self-approvals.ts`、`service.ts`、`channel-coordinator.ts`、`channel-messages.ts`：钉钉内确认自修改审批。
  - 审批记录带一个 6 位码。
  - coordinator 在 `#followUp` 中先尝试 MCP 码，再尝试自修改码，只有同一 sender 且该 sender 是 Agent 所有者时才有效。
  - 群里只显示安全摘要，码私信给本人；无法私信时在群里 @ 所有者。
  - Console 和 Workbench 的确认方式不变。
- `skills/voxloom-self-management/SKILL.md` 和产品指南：完整写明安装流程。
- 测试：
  - `tests/skill-source-archive.test.ts`：用本地 https 测试服务器，覆盖正常、超限、跨主机重定向、非 https；
  - `tests/personal-self-skills.test.ts` 扩展：从 agent-homes 安装、钉钉确认码；
  - **端到端** `tests/skill-install-conversation-e2e.test.ts`：走钉钉私人任务路径，假模型依次调用 `host_skills.install`（归档来源）和 `host_skills.enable`，所有者回复「确认 CODE」，下一轮运行的 skill scope 包含新 skill。尽量使用 fake 执行器，并在报告中写明是否走了真实 executor。

## K5 Console、CLI 与文档

**文件**：

- Console 新页面「Skill 库」：operator 可以选择平台或账号，账号用户看到本人的库。
  - 列表、删除，显示来源与 digest；
  - 上传 zip 或文件夹（多文件表单）或 `SKILL.md`，同名时需要勾选覆盖。
- 服务端：
  - `POST /api/admin/v1/skill-library/:owner/upload`，multipart，有大小上限；
  - `GET` 和 `DELETE`：operator 在 root 中可以选择 owner，worker 只能操作本人；
  - `/api/auth/v1/skill-library`：cookie 用户操作本人的库。
- 会话编辑页「群共享」新增「共享 Skill」：
  - 选择来源账号；
  - 全部，或在其库中多选；
  - 显示预览并确认，对应 grant `family skill` 的创建、更新、撤销。
- 「我的能力被共享到」列出 skill grant，可以撤回。
- CLI：`voxloom installation shared-skills --installation ID --source X (--all | --skills a,b | --clear) [--ack]`，以及 `voxloom my skill-library …`。
- 文档：产品指南、self-management skill、CHANGELOG。
- 测试：
  - console-client：「Skill 库」上传和列表、「共享 Skill」、撤回；
  - `tests/skill-library-http.test.ts`：上传 zip、文件夹、SKILL.md，并验证上传后能被加载，也就是下一次运行的 scope 中出现该 skill。

## 收尾

- 全量基线对比、`tsc`、`console:check`、`compile`、`smoke:compiled`。
- 在本地 commit，由用户 push。
- 给用户一份简短总结：各类 skill 的存放位置、Console 入口、在对话中如何让 Agent 安装 skill。
