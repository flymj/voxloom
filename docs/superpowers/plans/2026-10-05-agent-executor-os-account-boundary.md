# Agent 执行服务：专用 Unix 账号隔离边界 — Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 让个人任务的通用 Agent 运行不再与账号服务同一 OS 身份。新增常驻的 **Agent 执行服务**（`voxloom agent-executor`），以专用 Unix 账号运行并内嵌 Runtime；console-server（管理员账号）保留控制库、凭据、模型密钥与父端口，通过一条 Unix socket 链路派发运行、回答个人操作授权与执行、转发检查类调用。边界经真实双账号测试证明后，个人任务才放开普通写能力，个人账号能力才可显示就绪。

**Decisions (user, 2026-10-05):**
- Linux（systemd）与 macOS（launchd）同时支持。本工作区（Debian 13，免密 sudo）可做 Linux 真实验证；macOS 交付安装脚本与验证命令，由用户在 Mac 上运行，结果回填后才算通过。
- 启动方式：**常驻执行服务**，安装时一次 root；运行时无提权、无 sudo、无 setuid。
- 账号粒度：**一个共用账号 `voxloom-agent`，暂不加每次运行沙箱**（bwrap 在部分系统不可用）。后续增强。

**Known limitation (accepted, must stay visible):** 所有 Agent 运行共享 `voxloom-agent` 身份。本计划保护的是**管理员/账号服务/凭据与 Agent 之间**的边界（修订设计 §4、§7.4 的反向隔离）。**不**提供并发运行之间的 OS 级隔离：被攻破的一次运行可读取同账号下其他运行的工作区，或在内核允许时 ptrace 执行服务进程，从而借用其他用户在途任务的绑定引用发起无需确认的个人读操作。因此本计划完成后，“多用户同时使用个人账号”仍保持 **未就绪**（§7.3 两人验收不在本计划内），待每次运行沙箱或每租户账号增强后再开启；单用户/管理员自用可以就绪。

**Spec:** `docs/superpowers/specs/2026-10-05-general-agent-personal-tools-amendment.md` §2–§4、§7；`docs/superpowers/specs/2026-10-03-task-focused-console-personal-tools-design.md` 中控制库平台私有、反向隔离、不做静默全局修改等约束。前置：`2026-10-05-vox-personal-task-start-confirm-resume.md`（已完成）。

## Global Constraints

- 管理员侧私有存储（`control/personal-tools.sqlite`、`credentials.json`、运维凭据、运行日志、LLM proxy token 文件）继续按 `process.getuid()` 校验属主，**不放宽**；执行服务永不打开它们。
- 执行服务只持有：自己的 Runtime dataDir、Agent 工作区、本次链路会话令牌、LLM proxy 令牌。不持有个人账号凭据、控制库、模型提供商密钥、任何租户 registry。
- Agent 定义、策略、确认、账号状态全部在 console-server 侧解析；执行服务只接收已构造的运行输入与个人绑定，所有个人授权仍由父端口最终裁决。
- 链路是**宿主内部协议**，不是 RPC 公共面；所有消息严格 schema、限长、拒绝未知字段；错误只用固定码，不带路径、引用或摘要。
- 执行服务被视为**不可信域**：父端不信任其报告的用户、请求或运行归属，只信任父端自己的记录（request → run → admissionRef）。
- 安装改动系统（创建用户/组、写 systemd/launchd 单元）只由显式安装脚本在用户确认后执行；Vox 运行时代码从不创建账号或改全局权限。
- 未连接执行服务、或最近一次边界验证未通过时：个人任务显示 `unavailable`，**不回退**到 console-server 进程内执行。进程内执行只保留为测试专用注入。
- 其他运行（聊天、运维、公告、定时任务）本计划不迁移，行为不变。
- 保留两库无关脏文件；每个 Task 只改列出的文件，越界先停下报告；不提交、不推送由实施者完成，提交由监督者在评审后进行。

## Review Focus

- 任何以 `voxloom-agent` 身份运行的代码都无法读取或修改管理员数据目录、控制库、凭据、令牌文件，也无法向 console-server 进程发信号或附加调试（Task E6 实测）。
- 链路认证：只有 socket 目录权限允许的身份能连接；同一时刻只接受一个已注册执行服务会话；断线后在途运行全部失败、挂起授权全部释放、运行槽位全部围栏（Task E2/E4）。
- 父端从不信任执行服务提供的 userId / requestId：运行与请求的对应只来自父端记录；执行服务只能对它被派发的运行发起授权，并且只能用父端签发的 admissionRef（Task E2/E4）。
- 模型调用经 LLM proxy，密钥不进入执行服务；令牌可在执行服务重连时轮换（Task E3）。
- 未就绪时没有任何路径把个人任务放回进程内执行（Task E4）。

---

## Architecture

```
console-server (admin uid)                         agent-executor (voxloom-agent uid)
  PersonalToolsService ──┐                            RuntimeHost (in-process Runtime)
  parent port (V2) ◄─────┤   Unix socket link         ├─ personalExecution = PortProxy ──► link
  LLM proxy (keys) ◄─────┼── framed duplex RPC ─────► ├─ generalPersonalTools hook (builds inspection/policy locally)
  ExecutorLink server ───┘   (dir perms auth)         ├─ modelProviderConnection → LLM proxy + token
                                                       └─ workspaces + dataDir owned by voxloom-agent
```

Socket: `<linkDir>/executor.sock`; `linkDir` owned by the admin user, group `voxloom-link`, mode `0750` (Linux `/run/voxloom-link` via tmpfiles or the admin data root; macOS `/var/run/voxloom-link`). Only the admin user and members of `voxloom-link` (i.e. `voxloom-agent`) can connect. console-server listens; the executor connects and registers. console-server refuses to listen if the directory's owner/group/mode differ.

Bun exposes no peer-credential API, so authentication is directory permission + a per-boot registration secret delivered to the executor by its service manager (systemd `LoadCredential=` / launchd-readable file owned by `voxloom-agent`, mode 0400), which console-server reads from its own copy. Both are documented as same-domain secrets: anything running as `voxloom-agent` can read the secret, which is accepted because that uid is already the untrusted domain.

## Ownership

V = `/workspace/fly-family/voxloom`. No Runtime changes are expected; if one becomes necessary, STOP and report. Order: E1 → E2 → E3 → E4 → E5 → E6 → E7.

## Task E1: Framed duplex link protocol

**Files:** create `src/executor/link-protocol.ts`, `src/executor/link-channel.ts`, `tests/executor-link-protocol.test.ts`.

- Frame: 4-byte big-endian length + UTF-8 JSON, max 1 MiB; reassembly across arbitrary chunking; reject oversize, invalid UTF-8, non-object, unknown `type`.
- Messages (zod, strict): `hello{role, protocolVersion, secretProof}`, `welcome{sessionId}`, `call{id, method, params, deadlineAt|null}`, `result{id, value}`, `error{id, code}`, `stream{id, event}`, `end{id}`, `abort{id}`, `ping/pong`.
- `LinkChannel` over any duplex byte stream: request ids, concurrent calls, async-iterable streams with backpressure (bounded queue), `abort` propagation to the remote handler's `AbortSignal`, per-call deadline, close → every pending call rejects `link_closed` and every remote handler's signal aborts.
- Method registry per side with params/result schemas; unknown method → `error{code:"link_method_unknown"}`.
- `secretProof` = HMAC-SHA256(secret, sessionNonce) challenge, never the secret itself.
- [x] Tests: chunked/merged frames, oversize, malformed, concurrent calls, stream backpressure, abort both directions, deadline, close semantics, no secret in any frame. RED → implement → `bun test tests/executor-link-protocol.test.ts` + typecheck → review → commit.

## Task E2: Parent-side ExecutorLink server

**Files:** create `src/executor/link-server.ts`, `tests/executor-link-server.test.ts`.

- `startExecutorLinkServer({ linkDir, secret, parentPort, readiness, onSession })`: verifies `linkDir` owner == `process.getuid()`, mode exactly `0750`, group == configured link gid (refuse otherwise with a fixed code); creates/replaces `executor.sock` (mode `0660`); `Bun.listen({unix})`.
- Accepts exactly one authenticated executor session; a second hello while one is live is refused; challenge-response per E1.
- Serves executor→parent methods: `personal.bindRun`, `personal.authorize`, `personal.execute` (stream), `inspection.readiness` — each resolved **only** against parent records for runs this server dispatched on **this** session (unknown run/ref → deny/refuse); delegates to the V2 parent port.
- Exposes parent→executor API: `dispatchRun({runRef, input, personal|null}) → {runtimeRunId, taskId}`, `runStatus`, `cancelRun`, `awaitRun` (final status), `issueModelToken`.
- Session end (close, error, heartbeat loss): every run dispatched on it is marked `failed`, `runs.end(ref)` for each, held authorizations released; callers observe `executor_disconnected`.
- [x] Tests (real Unix socket in a temp dir; same uid in tests, permissions asserted): directory permission refusal cases, second session refused, wrong proof refused, executor asking about a run it was not dispatched → denied, disconnect mid-hold → hold released + run failed, no secret/ref in errors. RED → implement → tests + typecheck → review → commit.

## Task E3: Executor process

**Files:** create `src/executor/executor-main.ts`, `src/executor/port-proxy.ts`, `src/executor/model-connection.ts`, `tests/executor-process.test.ts`; modify `src/main.ts` (or the CLI entry) only to add the `agent-executor` role dispatch.

- `voxloom agent-executor --data-dir <executorRoot> --link <socketPath> --secret-file <path>`: refuses to start as uid 0 or as the owner of the admin data root it can see configured (best-effort: refuse if `--link` dir owner == own uid); connects, authenticates, registers.
- Starts its own `RuntimeHost` with `dataDir` under `executorRoot` (owned by itself), `personalExecution` = a single stable `PortProxy` object forwarding `bindRun/authorize/execute` over the link (AbortSignal → `abort`, deadline carried), and `generalPersonalTools` hook that, for runs dispatched with a personal binding, builds inspection (`registerVoxPersonalInspection` with readiness forwarded over the link) and policy (`preparePersonalActionPolicy`) **locally** and returns the parent-issued `admissionRef`.
- Model: `modelProviderConnection` pointing to the console LLM proxy URL with a token obtained via `issueModelToken`; no provider keys on disk in `executorRoot`.
- Workspaces: `executorRoot/workspaces/personal/<runRef>` (0700); the parent never needs to read them.
- Link loss: cancel all local runs, exit non-zero (service manager restarts).
- [x] Tests: spawn the executor as a child process (same uid in CI) against an E2 server; dispatch a scripted-model run with a personal read; assert port calls arrive at the parent, run completes, executor dataDir contains no provider key or control-store file; link drop → executor cancels and exits. RED → implement → tests + typecheck → review → commit.

## Task E4: Route personal tasks through the executor

**Files:** `src/accounts/personal-tools/service.ts`, `src/admin/console-server.ts`, `src/accounts/personal-tools/agent-run.ts` (input builder unchanged in shape; workspace now executor-owned), `tests/personal-service-runtime.test.ts`, new `tests/personal-executor-routing.test.ts`.

- `PersonalToolsService` `execution.runtime` becomes an executor-backed `PersonalRuntimePort` (dispatch/await/status/cancel over E2). The in-process `hostOptions()` path is kept only behind an explicit test-only injection; console-server production wiring uses the executor link.
- console-server config: `executor.linkDir`, `executor.secretFile`, `executor.linkGroup`; when missing or the executor is not connected → personal tasks `unavailable`, never in-process.
- Readiness: personal account capability reported ready only when an executor session is live **and** the stored boundary verification (E6) for this installation passed; otherwise not ready with a fixed reason.
- [x] Tests: no executor → `unavailable`; executor connected → V4-equivalent flow (read, confirm write, reject, cancel, account wait/resume) over a real link with a same-uid child executor; disconnect mid-wait → task `failed`, approvals cleared, slot fenced. RED → implement → full `bun test` + typecheck → review → commit.

## Task E5: Install and service units (Linux + macOS)

**Files:** create `deploy/agent-executor/linux/install.sh`, `deploy/agent-executor/linux/voxloom-agent-executor.service`, `deploy/agent-executor/linux/voxloom-link.tmpfiles.conf`, `deploy/agent-executor/macos/install.sh`, `deploy/agent-executor/macos/com.voxloom.agent-executor.plist`, `deploy/agent-executor/README.md`; update `scripts/deploy-remote.sh` only if needed to pass the console link config (report first).

- Linux (root, idempotent, `--dry-run` prints every change): create system group `voxloom-link` and system user `voxloom-agent` (no login shell, home = executor root), add the admin user to `voxloom-link`, create executor root `0700 voxloom-agent`, link dir `0750 admin:voxloom-link`, registration secret (`0400 voxloom-agent` copy + `0400 admin` copy), install system unit with `User=voxloom-agent`, `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=true` (admin home invisible), `ReadWritePaths=<executor root>`, `PrivateTmp`, `RestrictSUIDSGID`, `LoadCredential=` for the secret. Works with the console running as a `systemctl --user` unit of the admin (current production) or as the shipped system unit.
- macOS (root): `dscl` create hidden user/group, `LaunchDaemon` with `UserName`/`GroupName`, secret files, link dir; admin home `chmod` is **not** changed globally — the script checks and reports whether the admin data root is unreadable to `voxloom-agent` and refuses to finish otherwise.
- Uninstall paths for both.
- [x] Tests: shellcheck-clean scripts (if shellcheck available), `--dry-run` golden output tests, unit/plist render tests. No root actions in tests. Review → commit.

## Task E6: Boundary verification (live)

**Files:** create `src/executor/boundary-check.ts`, `tests/executor-boundary-check.test.ts`, `scripts/verify-agent-boundary.sh`.

- `voxloom agent-executor verify-boundary --admin-root <path> --link <socket>` runs **as `voxloom-agent`** and emits a JSON report. Negative probes (each must be denied): read/list admin data root, `control/personal-tools.sqlite`, `credentials.json`, LLM proxy token file, admin HOME; write/rename/unlink inside admin root; open the admin root's sqlite files; send a signal to the console-server pid; read `/proc/<console pid>/environ|mem|maps` (Linux) / `task_for_pid` equivalent check (macOS via `vmmap`/`lldb` attach refusal); connect to the link without the secret proof. Positive probes (must succeed): write/read/exec a command in its own workspace, reach the LLM proxy with its token.
- `scripts/verify-agent-boundary.sh` (admin-run, uses `sudo -u voxloom-agent` only for the probe) stores the signed-by-digest report under the admin root; console readiness (E4) reads it and requires `ok:true`, current install identity (executor binary sha + unit file sha) and age < configured limit.
- [x] Unit tests for probe evaluation and report schema. **Live Linux qualification (requires user confirmation before running the installer on this workspace host):** run `deploy/agent-executor/linux/install.sh`, start console + executor, run `verify-boundary`, then a personal task end-to-end; record outputs. macOS: the user runs the same on the Mac and pastes the report. Review → commit.

## Task E7: Lift personal-task capabilities inside the executor

**Files:** `src/accounts/personal-tools/agent-run.ts`, tests.

- When the run is dispatched to a verified executor, personal tasks request `["read","write"]` in the executor-owned workspace (commands per the Agent's normal general profile); in-process test mode stays `["read"]`. V4's `["read"]` assertion is replaced by mode-specific assertions.
- [x] e2e over the link: ordinary write + command before/after a personal read in one run (the original V4 scenario 1), and a negative probe from inside the run's own command (attempt to read the admin control store) is denied. Review → commit.

## Not in this plan

每次运行沙箱/每租户账号（多用户个人账号就绪的前提）；聊天、运维等其他运行迁出 console-server；真实登录与 provider 驱动；私有结果续接；跨重启续接；发布。保持 OPEN。
