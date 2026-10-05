# DWS 账号连接与操作驱动（单用户闭环）— Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 一个 Vox 用户在「我的账号」用自己的钉钉身份完成 DWS 设备码登录 → 账号已连接并显示身份 → 发起个人任务 → `dws.doc.search` / `dws.doc.fetch` 真实执行 → `dws.todo.self.create` 经确认后执行一次 → 结果回到同一任务并被 Agent 用于后续工作。

**Decisions (user, 2026-10-06):** 先做 DWS；DWS **绑定到每个 Vox 用户账号**（服务端账号服务按用户保管令牌，DWS CLI 在服务器上运行，仅在执行该用户的个人操作时使用其授权）。模型 provider 与钉钉渠道继续由平台下发给客户端，与 DWS 无关。

**Supervisor decision (to confirm with user):** Linux 上没有已验证的 credential-cli 沙箱（`isolation.ts` 仅 darwin/Seatbelt）。Linux 只有在管理员显式设置 `VOXLOOM_PERSONAL_PROVIDER_UNSANDBOXED=1` 时才运行 DWS CLI（替换环境 + 私有 HOME/TMP + 每代独立授权目录 + 固定二进制哈希），并在「我的账号」中显示“未沙箱运行”；未设置时 DWS 在 Linux 上保持未就绪。macOS 使用现有 Seatbelt 配置。

**Facts:** `docs/superpowers/handoffs/2026-10-05/task3-dws-1.0.62-source-report.md`（官方 v1.0.62 / 70323e1；设备码由 CLI 自行轮询；提示在 stderr，未加框，链接带 `caller`/`callerUmt`；成功 JSON 在 stdout；`DWS_CONFIG_DIR` / `DWS_KEYCHAIN_DIR` / `DWS_DISABLE_KEYCHAIN=1`；身份需 `profile list` + `--profile <corpId:userId> contact user get-self`）、`task3a-brief-draft.md`（auth-session fence）、`task4-personal-result-preflight.md`（私有结果）。真实输出从未实机捕获：所有解析器以源码推导的夹具实现，并在 D7 由用户实机捕获后校正。

## Global Constraints

- 凭据只在管理员侧：`<platformRoot>/personal-auth/<userId>/dws/generation-<N>/`（0700、管理员 uid、无符号链接、不在 `users/` 或 `chat-sandboxes/` 下）；每代新目录，撤销后删除。执行服务、模型、日志、公共视图永不接触令牌或授权目录路径。
- DWS 二进制：管理员配置路径与 SHA-256（`VOXLOOM_DWS_BINARY`、`VOXLOOM_DWS_SHA256`），每次启动前核对（按 inode/mtime 缓存）；不匹配 → 未就绪。
- 连接成功的唯一依据：登录成功 **且** 新鲜 get-self 返回与 `corpId:userId` 一致的身份；退出码 0 / `success:true` 不是身份证明。出现第二个“Step 1”（续发新码）一律失败，不采用。
- 所有进程经 `PersonalControlStore` 的 claim / intent / `startClaimedProcess` 与 `PersonalProcessHost`；关闭需正向证明，不按计时释放。
- 写操作仍需 caller_exact 确认；只有父端在确认后追加 `--yes`。
- 结果披露：只向**同一私有运行**的模型披露经类型校验、限长的业务结果；不进入公共记录、群、记忆或其他任务。
- a1/acode 保持 `UNAVAILABLE`；不改宿主全局权限；保留无关脏文件；Runtime 改动在 flyclaw-runtime 提交后由协调者刷新 Vox 依赖。

## Tasks

### D1: DWS output parsers (Vox)
`src/accounts/personal-tools/dws-protocol.ts` + tests：解析官方未加框设备码提示（stderr 流式，允许 `caller`/`callerUmt`，验证地址固定 `login.dingtalk.com/oauth2/device/verify.htm`，用户码可打印、过期/轮询间隔有界），检测续发新码；解析登录 stdout JSON（snake_case）；解析 `profile list`（camelCase）得到 `corpId:userId`；解析 get-self 身份为 `{subjectId, displayName, organizationId}`（字段未知时严格失败）。旧的加框解析器保留但不用于官方构建。夹具来自源码报告。

### D2: Provider runtime (Vox)
`dws-binary.ts`（路径+哈希核对）、`credential-dirs.ts`（按用户/代创建/删除，属主与模式核对）、Linux 未沙箱运行器（显式开关）与 macOS Seatbelt 选择、生产构建 `PersonalProcessHost` 与 `assertReady`（二进制、平台策略、目录）。readiness 原因码进入账号视图。

### D3: Auth session fence and account lifecycle (Vox)
控制库：认证会话（durable，绝对截止 ≤900s，停止即阻断候选激活，回调/完成只消费一次，不存原始输出）。服务：DWS 的 `authorize` / `authSession` / `cancelAuth` / `check` / `revoke` 实现（claim→beginCandidate→登录进程流式解析→`awaiting_user`→等待→身份核对→`activateCandidate`；失败/取消→`cancelCandidate`+删目录；`check` 走 health；`revoke` 走 beginRevoke→确认关闭→删目录→finishRevoke）。Console「我的账号」启用 DWS 的连接/更新/断开与设备码展示（链接、用户码、倒计时、取消），a1 仍禁用。

### D4: DWS action driver (Vox)
`dws-driver.ts` 实现 `PersonalActionDriver`：在钉住的代目录下经 claim/intent/ProcessHost 执行 `actions.ts` argv + `--profile <corpId:userId>`（写操作确认后加 `--yes`）；解析 stdout JSON，按动作做宽松但限长的类型校验，映射为 canonical 事件（成功 `completed` 携带私有业务结果、失败码、无法判定 `unknown_outcome`）；写操作以回执/回读为证据。console-server 接入该驱动（替换 `unavailablePersonalActionDriver`），未就绪时仍为安全失败。

### D5: Private result disclosure to the same run (Runtime, flyclaw-runtime)
按 `task4-personal-result-preflight.md`：仅对 general-personal 运行、仅原调用者私有运行、仅类型白名单内的已完成结果，把业务结果（限长、无凭据字段）作为工具结果交给下一轮模型；公共投影/记录保持脱敏。测试覆盖：不同运行/调用者/失败结果不披露。

### D6: Task view and end-to-end (Vox)
任务详情「任务与结果」显示个人操作的业务结果摘要（私有）；端到端测试使用**假 DWS 二进制**（脚本模拟设备码提示、轮询成功、profile list、get-self、doc +search、todo +remind）跑通：连接 → 读 → 确认写 → 结果回到任务并被 Agent 使用；含续发新码失败、身份不一致、撤销、二进制哈希不匹配。

### D7: Live capture checklist (docs)
`deploy/personal-providers/DWS-LIVE-CHECK.md`：用户在内网机器上执行的步骤，捕获真实的提示、登录 JSON、profile list、get-self、三个动作输出（脱敏），据此校正 D1/D4 夹具；记录 Linux 是否启用未沙箱运行。

## Not in this plan
a1/acode；Linux 沙箱后端；多用户并发个人账号（共享执行账号限制仍在）；任务结果持久化与跨重启续接。
