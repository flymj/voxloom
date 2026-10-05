# DWS 实机捕获与端到端检查（D7）

目的：在有内网访问和钉钉账号的机器上，捕获官方 DWS 1.0.62（70323e1）的真实输出，并跑通一次 Vox 的连接 → 搜索文档 → 创建待办 → 撤销流程。当前所有解析器都是按源码推导的夹具写的，从未见过真实输出；你带回的脱敏捕获用于校正它们（对应关系见 `LIVE-CAPTURE-MAP.md`）。

注意：本流程会真实登录钉钉并创建一条测试待办。只用测试账号或可接受的个人账号；捕获前不要在其他窗口使用同一 DWS 配置。

## 0. 前提

1. **DWS 二进制**：官方 1.0.62 发布包，对应本机平台。解压后得到 `dws`，确认版本：
   `./dws version`（只用于确认，不要传入真实凭据目录）。
2. **计算并配置哈希**（管理员侧，写入 Vox 服务环境）：
   ```bash
   shasum -a 256 /opt/voxloom/dws/dws        # macOS；Linux 用 sha256sum
   export VOXLOOM_DWS_BINARY=/opt/voxloom/dws/dws
   export VOXLOOM_DWS_SHA256=<上一步输出的 64 位十六进制>
   ```
   `VOXLOOM_DWS_BINARY` 必须是规范的绝对路径（不含 `..`、不是符号链接），普通可执行文件，属主为运行 Vox 的用户或 root，不可被组/其他用户写入，无 setuid/setgid；`VOXLOOM_DWS_SHA256` 为 64 位十六进制。哈希不匹配时 DWS 保持未就绪。
3. **沙箱设置**：默认**不加沙箱**（Linux、macOS 相同），无需设置。macOS 若要求沙箱：`export VOXLOOM_PERSONAL_PROVIDER_SANDBOX=required`（使用 Seatbelt）。Linux 设置 `required` 时 DWS 会显示未就绪（`dws_sandbox_unavailable`），不会静默降级。请在结果表里记下本次使用的平台和运行方式。
4. **Agent 执行器**已安装并通过边界校验：按 `deploy/agent-executor/README.md` 安装，并运行其中的 `scripts/verify-agent-boundary.sh --admin-root <数据目录>`，输出通过后再继续 Part C。

## Part A：在 Vox 之外捕获原始输出

全部在一个一次性目录中进行，不要使用 `~/.dws`。每条命令的 stdout、stderr 分别写文件，并记录退出码。

```bash
export CAP=$HOME/dws-capture-raw
mkdir -p "$CAP" && chmod 700 "$CAP"
export DWS=/opt/voxloom/dws/dws
export DWS_CONFIG_DIR=$CAP/home/config
export DWS_KEYCHAIN_DIR=$CAP/home/keychain
export DWS_DISABLE_KEYCHAIN=1
export LANG=en_US.UTF-8
mkdir -p "$DWS_CONFIG_DIR" "$DWS_KEYCHAIN_DIR"
# 小函数：run <名字> <参数...> -> $CAP/<名字>.stdout.json / .stderr.txt / .exit.txt / .argv.txt
run() { n=$1; shift; printf '%s\n' "$*" > "$CAP/$n.argv.txt"
  "$DWS" "$@" > "$CAP/$n.stdout.json" 2> "$CAP/$n.stderr.txt"; echo $? > "$CAP/$n.exit.txt"; }
```

按顺序执行：

1. **设备码登录**（会在 stderr 打印验证链接和用户码；在另一台浏览器里完成授权）：
   `run 01-login auth login --device --no-browser --format json`
   - 授权过程中**另开终端** `cat "$CAP/01-login.stderr.txt"` 查看提示并完成授权。
   - 想捕获“续发新码”：不要授权，等待超时（最长约 10 分钟），看 stderr 是否出现第二个 `Step 1`。可选。
2. **profile 列表**：`run 02-profile-list profile list --format json`，从输出里取 `corpId:userId`，记为 `SEL`。
3. **本人身份**：`run 03-get-self --profile "$SEL" contact user get-self --format json`
4. **认证状态**：`run 04-auth-status auth status --profile "$SEL" --format json`
5. **文档搜索**（无害关键词，例如你已知存在的文档标题的一部分）：
   `run 05-doc-search --profile "$SEL" doc +search "--query=<关键词>" --limit 5 -f json`（与 Vox 实际调用的参数完全一致，见 `src/accounts/personal-tools/actions.ts`）
   - 同时把 `"$DWS" doc +search --help` 的输出存为 `05-doc-search-help.txt`，用于核对参数名。
6. **文档读取**：取上一步结果中的一个文档地址或 id：
   `run 06-doc-fetch --profile "$SEL" doc +fetch "--node=<文档 ID 或 https://alidocs.dingtalk.com/i/nodes/<ID>>" -f json`，并保存 `doc +fetch --help` 输出。
7. **创建待办**（写操作，会真实创建一条给自己的待办）：
   `run 07-todo-remind --profile "$SEL" todo +remind "--task=DWS 实机检查 请忽略" --yes -f json`（Vox 只在你确认后才追加 `--yes`；可选 `--at=<ISO 时间>`）
   然后在钉钉待办里确认确实出现了这一条，并把结果记入 pass/fail 表。
8. **失效登录场景**（尽量做）：在钉钉“已授权应用/安全设置”里撤销该授权，或备份后删除 `$DWS_CONFIG_DIR` 里的令牌文件，然后再运行：
   `run 08-expired-status auth status --profile "$SEL" --format json` 和 `run 09-expired-self --profile "$SEL" contact user get-self --format json`。
   重点是失效时的退出码和 stderr/stdout 的措辞（Vox 靠措辞判断 `dws_auth_expired`）。
9. 另存环境信息：`"$DWS" version > "$CAP/00-version.txt" 2>&1; uname -a >> "$CAP/00-version.txt"`。

清理：捕获完成后删除授权，`rm -rf "$CAP/home"`（令牌和密钥都在里面，绝不要发送）。

## Part B：脱敏

```bash
rm -rf "$HOME/dws-capture-clean"
bun scripts/dws-capture-sanitize.ts "$CAP" "$HOME/dws-capture-clean"
```

工具会：把企业/用户 id 换成 `CORP_A`/`USER_A` 等一致占位符；把用户码、令牌、URL 里的 `callerUmt` 等查询值、邮箱、手机号和 32 位以上的长串换成占位符；name/title/content/text 类字段的字符串换成 `<redacted-text-N:S|M|L|X>`（保留长度档位）；JSON 结构和键名保持不变；非 JSON 文件只做逐行脱敏后才复制；二进制文件不复制；输出目录必须为空，自检发现残留则不写任何文件并以非零退出。打印的汇总请保留。

发送前请自己快速浏览 `dws-capture-clean`（尤其 stderr 文件）。**不要发送 `$CAP` 原始目录，尤其不要发送 `home/`。**

## Part C：Vox 端到端

完整的单用户试用流程（安装、预检、连接、只读与写操作、出问题时的收集）见 [`docs/trial/SINGLE-USER-TRIAL.md`](../../docs/trial/SINGLE-USER-TRIAL.md)；下面是联调检查清单。

1. 带上述环境变量启动 Vox 控制台（`voxloom console`）。在「我的账号」应显示 DWS 就绪并标明运行方式（未沙箱 / 沙箱）；若显示未就绪，按下方表格处理。
2. 点「连接」DWS：页面显示链接、用户码和倒计时。用浏览器完成授权。成功后页面应显示你的姓名/组织。**核对身份是你本人和正确的企业。**
3. 创建个人任务，例如：“搜索我的文档里包含 <关键词> 的内容，然后给我自己建一条待办：DWS 联调检查”。批准待确认的写操作。
4. 检查：任务详情「个人操作」里出现文档搜索结果（标题/链接）；待办显示“已创建”；钉钉里确实有这条待办；Agent 的后续回复使用了搜索结果。
5. 在「我的账号」断开 DWS（撤销）。再运行（先停止控制台）：
   `voxloom personal recover --user <你的用户 UUID> --provider dws --dry-run`
   预期：报告没有需要恢复的残留（`nothing_to_recover`），或仅列出可清理项。把输出（已无敏感内容）一并记录。

## 当前进度（2026-10-05）

Part A 步骤 1-4（设备码登录、profile list、get-self、auth status）及 `dws version` 已于 2026-10-05 捕获并脱敏，已转为 `tests/fixtures/dws-1.0.62/` 夹具，解析器与之一致。版本：v1.0.62，commit 70323e14。

| 项 | 结果 | 备注 |
|---|---|---|
| A1 设备码提示（stderr）出现 | 通过（2026-10-05） | 夹具 01-login.stderr.txt |
| A1 登录 stdout JSON | 通过（2026-10-05） | 夹具 01-login.stdout.json |
| A2 profile list | 通过（2026-10-05） | 含 `clientId`：DWS 使用内置 OAuth 客户端 |
| A3 get-self | 通过（2026-10-05） | `result[].orgEmployeeModel` |
| A4 auth status | 通过（2026-10-05） | 退出码 0，`authenticated:true` |
| A5 doc +search | 未做 | 待捕获 |
| A6 doc +fetch | 未做 | 待捕获 |
| A7 todo +remind（钉钉里确实出现） | 未做 | 待捕获回执 |
| A8 失效/撤销登录的措辞 | 未做 | 待捕获 08/09 |
| C 全部 | 未做 | 待实机 |

## 带回什么

1. `dws-capture-clean/` 目录（打包即可）和脱敏汇总输出。
2. 下表填写后的版本：

| 项 | 结果 (通过/失败/未做) | 备注 |
|---|---|---|
| 平台 / 运行方式（未沙箱/沙箱） | | |
| 二进制哈希核对通过，账号页显示就绪 | | |
| Agent 执行器边界校验通过 | | |
| A1 设备码提示（stderr）出现 | | |
| A1 登录 stdout JSON | | |
| A2 profile list | | |
| A3 get-self | | |
| A4 auth status | | |
| A5 doc +search | | |
| A6 doc +fetch | | |
| A7 todo +remind（钉钉里确实出现） | | |
| A8 失效登录的措辞已捕获 | | |
| C 连接并显示正确身份 | | |
| C 搜索结果出现在任务详情 | | |
| C 待办已创建且仅一次 | | |
| C 撤销后 `personal recover --dry-run` 无残留 | | |

## 排错：错误码对照

| 错误码 | 可能原因 |
|---|---|
| `dws_binary_unconfigured` | 未设置 `VOXLOOM_DWS_BINARY` / `VOXLOOM_DWS_SHA256` |
| `dws_binary_invalid` | 路径非绝对/不规范、是符号链接、不可执行、可被组/其他用户写、属主不对、有 setuid，或哈希格式不对 |
| `dws_binary_mismatch` / `dws_binary_unavailable` | 二进制 SHA-256 与配置不符（换了版本或文件被改）；重新计算哈希 |
| `dws_sandbox_setting_invalid` | `VOXLOOM_PERSONAL_PROVIDER_SANDBOX` 只接受空或 `required` |
| `dws_sandbox_unavailable` | 设置了 `required` 但平台无沙箱后端（Linux）；去掉该设置或改用 macOS |
| `dws_credential_root_invalid` | 平台根目录下的授权目录属主/权限不对或含符号链接 |
| `dws_credential_dir_exists` | 上次连接残留了同代目录；先停控制台，运行 `personal recover` |
| `dws_launch_failed` | 无法创建授权目录或启动进程（权限、磁盘、沙箱配置） |
| `dws_cleanup_pending` | 进程关闭未得到确认，授权保持占用；停控制台后 `personal recover` |
| `dws_prompt_invalid` | 设备码提示格式与解析器不符（链接域名、用户码格式、数字范围）；见 A1 stderr |
| `dws_prompt_oversize` | stderr 提示超过 64 KiB |
| `dws_device_code_renewed` | CLI 在同一次登录里续发了新码（出现第二个 Step 1，或码/链接变化） |
| `dws_prompt_missing` | 登录进程结束，但从未解析出完整提示 |
| `dws_login_failed` | 登录退出码非 0、超时，或 stdout JSON 不是 `success:true` |
| `dws_profile_failed` / `dws_profile_unparsed` | `profile list` 失败 / 输出结构与解析器不符 |
| `dws_profile_ambiguous` | 多个 profile 且没有唯一的 current 标记 |
| `dws_identity_failed` | `get-self` 退出码非 0（网络、授权未生效） |
| `dws_identity_unparsed` | `get-self` 输出结构与解析器不符（见 `LIVE-CAPTURE-MAP.md`） |
| `dws_identity_mismatch` | get-self 返回的企业/用户与 profile 不一致，或登录 JSON 与所选 profile 不一致 |
| `dws_activation_failed` | 控制库拒绝激活（会话已被取消/过期，或账号状态已变） |
| `dws_auth_expired` | 连接超过 15 分钟未授权；或操作时输出命中“登录失效”措辞（推断，见 A8） |
| `dws_auth_failed` | 连接被取消或其他未分类失败 |
| `dws_not_ready` | 执行时 DWS 未就绪（同上，先看就绪原因） |
| `dws_account_changed` | 任务批准后账号已被重连或撤销，旧批准不再适用 |
| `dws_credentials_missing` | 账号显示已连接，但当前代授权目录不存在 |
| `dws_approval_required` | 写操作没有有效的 caller_exact 确认 |
| `dws_busy` | 同一用户的 DWS 正被连接/检查/另一操作占用，稍后重试 |
| `dws_exec_failed` | 命令非零退出、被中断或启动未确认；写操作此情形记为 unknown，需到钉钉核对，不要直接重试 |
| `dws_timeout` | 读操作 45 秒 / 写操作 60 秒超时 |
| `dws_output_unparsed` | 退出码 0 但 stdout 不是 JSON、被截断或过大 |

### 孙进程与撤销、恢复的限制

- 进程组探测（`personal recover` 与关闭确认）只能看到 DWS 的进程组。若 DWS 用 `setsid` 之类让孙进程脱离进程组，探测会判定“组已不存在”，而该孙进程仍可能在写授权目录。
- 因此 `operation`（执行操作）占用不可由 `personal recover` 恢复（`unsupported_claim`）：撤销会一直停在 `revoking`，返回 CONFLICT，直到占用被正常释放。操作员需先确认无残留 dws 进程（`pgrep -af dws`，必要时手动结束），再按运维流程处理。
- 撤销只在没有任何未释放占用/意图时才删除授权目录，且每次重试都会重新删除；若发现 `generation-N/config/token` 在撤销后重新出现，说明仍有脱离进程组的 DWS 进程在运行。
- 二进制校验要求其所有上级目录不可被组/其他用户写（`dws_binary_invalid`）。仍按路径而非已校验的文件描述符 exec，哈希到 exec 之间的同属主改写属于残余风险。
