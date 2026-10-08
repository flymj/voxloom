# A2A 真实执行器子进程回执（H6 / L13）

**记录日期：** 2026-10-08
**范围：** `agent_call` 与 `agent_artifacts` 经真实 `voxloom agent-executor` 子进程和 link 的往返。仅脚本化上游模型；不涉及真实 DWS/a1。

## 环境

- 仓库：`/workspace/fly-family/voxloom`，HEAD `00a00f5`（工作树含其他切片的未提交改动，本回执只覆盖下列测试文件）。
- Bun 1.4.2，Linux x64，`@aerie/agent-core` 0.1.10（`file:../flyclaw-runtime/agent-core`，runtime 仓库 HEAD `4f5b7d2b`）。
- provider skills 包：`tests/provider-skills-fixture.ts` 的 `seedDefaultProviderSkills` 在临时目录中生成 `provider-skills/dws-v1.0.58+a1-0.64.0`（夹具内容，不是真实发布包），通过 `VOXLOOM_PROVIDER_SKILLS_DIR` 指向该目录。新测试会把该变量转给执行器子进程。
- 执行器子进程与父进程同 uid，使用 `VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK=1`，所以 **没有验证隔离边界**。

## 命令与结果

```text
bun -e 'import { seedDefaultProviderSkills } from "./tests/provider-skills-fixture.ts"; console.log(seedDefaultProviderSkills(process.argv[1]))' <scratch>
VOXLOOM_PROVIDER_SKILLS_DIR=<bundle> bun test tests/personal-executor-routing.test.ts
  -> 50 pass, 0 fail (107.9 s)   基线：现有真实执行器夹具在播种后可用

VOXLOOM_PROVIDER_SKILLS_DIR=<bundle> bun test tests/personal-executor-agent-call.test.ts
  -> 6 pass, 0 fail, 49 expect() (约 22 s)；连续跑两次结果一致

bun run compile
  -> 通过（dist/voxloom）

bun run typecheck
  -> 新测试文件无类型错误；剩余两条为已知的 run-submission.ts migration_fixtures TS2307（环境，见基线记录）

bun run smoke:compiled
  -> 失败：compiled provenance has a stale VoxLoom revision
     (scripts/compiled-provenance.ts:18，由 scripts/smoke-compiled.ts:144 调用)
```

`smoke:compiled` 的失败原因与基线记录（`doctor --deep` 的 runtime.unavailable）不同：本次在到达 doctor 之前就因为工作树有未提交改动、编译产物的 VoxLoom 修订被判定为过期而停止。没有修改，也没有重新用干净提交验证。因此 `bun run verify` 没有完整跑过。

## 场景（tests/personal-executor-agent-call.test.ts）

所有场景都经真实 executor 子进程、真实 LLM 代理，上游模型按请求里的工具 schema 选工具；断言同时看模型收到的 tool result、控制库里的 `collaboration` 记录和两端任务视图；并断言父进程没有启动 Runtime。

| 场景 | 结果 | 断言要点 |
| --- | --- | --- |
| a) A 调 B 并继续 | 通过 | A 下一轮 tool result 含 B 的答复与 `completed`；调用记录 `completed`、depth 1；B 的来源为 `agent`，`collaboration.parent` / A 的 `collaboration.children` 互相指向；两个运行都走了执行器 |
| b) B 提问，A `send_input` | 通过 | 第一轮结果为 `input_required` 且带问题；`send_input` 后 B 完成，A 拿到最终答复，调用 `question` 清空 |
| c) 发布 json 与工作目录文件，读取文件版本 | 通过 | 文件发布成功；`agent_artifacts.read` 落盘到 `artifacts/<revision>-stack.txt`，字节一致；`list` 同时列出 json 与文件 |
| c2) 8 MiB 文件（上限） | 通过 | 经 link 发布并 materialize，大小与全部字节一致 |
| d) 交接产物 `artifacts:[rev]` | 通过 | B 首轮即可读到 A 发布的 json（含内容），A 收到 B 的结果 |
| e) 取消 A 时 B 运行中 | 通过 | A、B 任务与调用记录均为 `cancelled` |

## 发现（对后续测试有用，不是缺陷）

- 个人任务在执行器内以 read+write 派发，运行工作区就是 `<executor-root>/workspaces/personal/<runRef>/` 本身；只有只读运行才会落在 `.../runtime-root`。`agent_artifacts` 的相对路径以前者为准。测试用 `runRefs[0]`（派发结果）定位工作区，并在模型选择发布步骤时才写入夹具文件。
- 模型侧工具名与点号名一致地被规范化（例如 `agent_call.call` 对应的函数名去掉分隔符后相等），脚本化上游按去掉 `._-` 后的名字匹配。若某个名字缺失，夹具会让模型返回 `NO_TOOL ...` 并在断言里暴露，不会静默通过。

## 仍未验证

- 真实 DWS / a1 provider 与真实 provider skills 发布包（本次是夹具包）。
- 隔离边界（独立 Unix 用户、`mode: isolated` 的真实边界校验）；本次是同 uid 测试路径。
- `bun run smoke:compiled` 与完整 `bun run verify`（见上，需要在干净提交上重跑）。
- 真实模型的工具选择与长任务行为（见 `2026-10-08-a2a-four-role-evaluation-protocol.md`，尚未执行）。
- 重启后对账（H1）、跨平台文件交换（H2）、入站问题回复（H3）经真实执行器的端到端本次没有覆盖。

## 补充：`bun run verify` 四步在干净提交 8b059f7 上的实际结果（2026-10-08）

在 `/workspace/fly-family/` 下用 `git worktree add --detach` 建干净 worktree（`node_modules` 软链到主检出并写入 `.git/info/exclude`，否则 provenance 判脏），逐步执行：

| 步骤 | 结果 |
|---|---|
| `bun run compile` | 通过 |
| `bun run smoke:compiled` | **通过**（`status: passed`，含编译态进程重启、deep doctor、管理控制台鉴权与技能/仓库绑定检查）。此前基线记录的 doctor 失败未复现；在脏工作树上会先报 `compiled provenance is dirty` |
| `bun run typecheck` | `typecheck:server` 只剩 `node_modules/@aerie/agent-core/src/rpc-server/run-submission.ts` 两条 TS2307（缺 migration_fixtures，环境问题）；`typecheck:console` 干净 |
| `bun test`（全量，466 文件 7859 用例，850 s） | 183 失败。逐文件单独重跑并与 A2A 之前的基线 4af7727 对照后分类见下 |

全量失败分类：

- **级联（非回归）**：110 条 `VoxLoom already has an active in-process Runtime`，由 `runtime-host-telemetry` 等先失败的套件遗留 in-process Runtime 引起（测试基线已记录）；单独运行受影响文件全部通过（如 `memory-m6-group-memory` 10/10、`agent-artifacts-local`、`personal-service-runtime`）。
- **环境（基线 4af7727 上同样失败）**：console-client 84 条（"real Console app bundle" 等）、`personal-dws-account` 2、`knowloom-endpoint` 2、`telemetry-delivery`、`skill-cli`、`run-events-service-lifecycle`、`run-event-sender-process`、`personal-service`、`personal-fixed-runtime-launch`、`personal-console-root`、`managed-knowledge-e2e`、`executor-process`、`doctor`、`chat-worker-live`、`account-runtime-integration`、`account-console`、`deploy-script` 4、`credential-store` 互斥锁偶发。
- **本轮引入并已修复（提交随本回执）**：11 个测试文件把 registry 版本写死为 57（我们升到 59）→ 改为 `REGISTRY_SCHEMA_VERSION`；`personal-auth-sessions` 把 control-store 版本写死为 9（现为 16）且降级夹具未删新表；`personal-account-console` 的"不支持的私有 schema"夹具同样未删新表；`account-groups` 的目录行期望缺 kind / a2a / maxTaskRuntimeSeconds 字段。修复后这些文件单独运行全部通过。

结论：`verify` 的 compile 与 smoke 两步在干净提交上通过；typecheck 与全量 test 在本环境因既有环境问题不能整体为零失败，但 A2A 工作没有留下未修的回归。

## 补充 2：修复后在干净提交 e66304f 上逐文件运行全套（2026-10-08）

为排除 in-process Runtime 级联，把 463 个测试文件各自在独立 bun 进程里运行（两批并行，种入 provider skills bundle）：

| 指标 | 值 |
|---|---|
| 文件 | 463 |
| 用例通过 | 7653 |
| 用例失败 | 102 |
| 失败文件 | 26（console-client 9 个共 84 条；其余 17 个文件共 18 条） |

26 个失败文件全部在 A2A 之前就失败的环境清单内（见测试基线与补充 1 的基线对照）：account-console、account-runtime-integration、chat-worker-live、doctor、executor-process、knowloom-endpoint、managed-knowledge-e2e、personal-account-console、personal-console-root、personal-dws-account、personal-fixed-runtime-launch、personal-service、run-event-sender-process、run-events-service-lifecycle、skill-catalog、skill-cli、telemetry-delivery，以及 console-client 的 agent-skill-editor、app、contextual-shell、library-leave、participant-visual、personal-tools-http、personal-tools、route-migration、settings。本轮引入的 4 类测试回归（补充 1）修复后全部通过；A2A 新增的全部测试文件（a2a-*、agent-*、artifact-store、net-policy、personal-executor-agent-call）在本次运行中 0 失败。

## 补充 3：typecheck 的两条 agent-core 错误已消除（2026-10-08）

`node_modules/@aerie/agent-core` 是 flyclaw-runtime 的安装副本，其 `rpc-server/run-submission.ts` 引用 `../../../migration_fixtures/...`，而包里不含该目录。把检出里的目录链入即可：

```bash
ln -s /workspace/fly-family/flyclaw-runtime/migration_fixtures node_modules/@aerie/migration_fixtures
bun run typecheck   # typecheck:server 与 typecheck:console 均通过
```

这是本机 node_modules 的环境修复，不改仓库。至此 `bun run verify` 四步中 typecheck、compile、smoke 在本机均通过；`bun test` 全量仍有 102 条既有环境失败（补充 2），与 A2A 工作无关。
