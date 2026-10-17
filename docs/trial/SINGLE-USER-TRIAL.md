# VoxLoom 单用户试用手册

本手册带你在自己的 macOS 上做一次真实的个人任务试用：安装执行服务、固定 DWS 二进制、连接 DWS、先读后写。每一节都标出 Linux 的差异。

约定：命令里的 `voxloom` 指你刚编译的 `dist/voxloom`，先执行一次 `export PATH="$PWD/dist:$PATH"`。数据目录统一用 `$HOME/.voxloom`（`deploy/launchd/install.sh` 的默认值）。界面上的按钮和文字用「」标出，与 Console 里看到的一致。

## 0. 适用范围与限制

- 只支持一位用户（你自己，同时是管理员）。多个用户同时使用个人账号还没有开放：所有 Agent 运行共用同一个执行账号 `voxloom-agent`，彼此不隔离。
- 先读后写：先做只读任务；每一个写操作都会弹出确认卡，你批准才会执行，没有“一次授权、长期有效”。
- 任务结果和个人操作记录只保存在内存里：重启 Console 后，已完成任务显示「结果在此会话中不可用」，正在执行的任务会失败（不会自动重试）。任务的执行轨迹保存在本机文件里，重启后仍可查看（见 11.1）。
- Linux 没有沙箱后端：`VOXLOOM_PERSONAL_PROVIDER_SANDBOX=required` 在 Linux 上会显示未就绪（`dws_sandbox_unavailable`）。默认不加沙箱，DWS 以你的用户权限运行，只适合单用户。macOS 可选 Seatbelt 沙箱，本试用不要求。
- 内置 Aone / Code、GitHub 和钉钉 DWS 插件；本手册只验证 DWS。管理员统一提供插件包，用户在「个人资源」的「工作帐号」页为自己安装（可安装的插件以「安装」按钮列在同一页），再连接自己的账号。安装不等于授权成功。
- 「演练模式」是一个可选的预演开关：个人任务照常经执行服务运行、照常弹确认卡，但个人操作只返回示例数据，写操作确认后也不执行；不连接 DWS，不读任何凭据。它证明执行服务、模型、任务页面和确认流程是通的，不证明 DWS 真实输出、真实登录、隔离边界或真实写入。真实试用必须关闭它。

## 1. 构建与安装最新版

```bash
cd <voxloom 仓库>
git log -1 --oneline
bun install --frozen-lockfile
bun run compile                      # 先检查控制台前端 bundle，再写出 dist/voxloom
export PATH="$PWD/dist:$PATH"
voxloom version --json               # 看 sourceRevision / sourceDirty
git rev-parse HEAD                   # 应与 sourceRevision 一致，sourceDirty 应为 false
```

若 `bun run compile` 报 Console generated bundle is stale，先 `bun run console:build` 再重新编译。

任务时限调整使用执行器链接协议 v3。升级时应同时更新 Console 与执行服务；旧版执行服务会在连接阶段被拒绝，避免运行到一半才发现不支持无限时任务或续跑截止时间。

首次创建 serve 和 console 两个 LaunchAgent（之后的升级不要重复执行，见下）：

```bash
VOXLOOM_BIN="$PWD/dist/voxloom" VOXLOOM_CODING_EXECUTOR=runtime deploy/launchd/install.sh --print-plists   # 先预览
VOXLOOM_BIN="$PWD/dist/voxloom" VOXLOOM_CODING_EXECUTOR=runtime deploy/launchd/install.sh
deploy/launchd/install.sh --status
```

日志在 `$HOME/Library/Logs/voxloom/`。Console 地址（含令牌，不要分享）：

```bash
grep -h '^VoxLoom console:' "$HOME/Library/Logs/voxloom/console.out.log" | tail -1
```

升级：重新 `bun run compile`，然后 `launchctl kickstart -k gui/$(id -u)/com.voxloom.console`（serve 同理，标签 `com.voxloom.serve`）。重新运行 `deploy/launchd/install.sh`（带上和首次相同的 `VOXLOOM_BIN`、`VOXLOOM_CODING_EXECUTOR=runtime`）现在也是安全的：它重写 console plist 前会用 plutil 读回已有 plist 里第 2、3 节写入的键（执行服务、DWS、沙箱、演练共 8 个），环境变量里给出的值优先；如果仍有键会被丢掉（例如你手工加的），它会在 stderr 打印警告并列出键名。要有意清掉这些键，加 `--reset-console-env`。执行服务有自己的代码副本，升级后要按第 2 节重装并重新验证。

> Linux 差异：Console 是 `systemctl --user` 单元 `voxloom-console.service`，不用 `deploy/launchd/install.sh`。构建命令相同。

## 2. 安装执行服务

先完成第 3 节的 3.1–3.3（放好 DWS 二进制并算出 sha256），再回来执行 2.2；2.1 可以现在做。

### 2.1 预览

```bash
deploy/agent-executor/macos/install.sh --dry-run \
  --admin-user "$(id -un)" --admin-data-root "$HOME/.voxloom" \
  --source-binary "$PWD/dist/voxloom" --wire-console \
  --dws-binary "$DWS_BIN" --dws-sha256 "$DWS_SHA"
```

`--dry-run` 不需要 root、不改任何东西，会打印每条命令和将写入的 plist 键。

### 2.2 安装并接线

```bash
sudo deploy/agent-executor/macos/install.sh \
  --admin-user "$(id -un)" --admin-data-root "$HOME/.voxloom" \
  --source-binary "$PWD/dist/voxloom" --wire-console \
  --dws-binary "$DWS_BIN" --dws-sha256 "$DWS_SHA"
```

它会：创建隐藏账号 `voxloom-agent` 与链接组 `voxloom-link`；把代码复制到 root 拥有的 `/usr/local/lib/voxloom-agent/voxloom`；安装并启动 LaunchDaemon `com.voxloom.agent-executor`；以你的身份备份并修改 `~/Library/LaunchAgents/com.voxloom.console.plist`（`com.voxloom.console.plist.bak.<时间>`），写入 `VOXLOOM_EXECUTOR_LINK_DIR`、`VOXLOOM_EXECUTOR_LINK_GROUP`、`VOXLOOM_EXECUTOR_SECRET_FILE`、`VOXLOOM_DWS_BINARY`、`VOXLOOM_DWS_SHA256`。plist 里只有路径和哈希，没有密钥。重复运行相同参数不会再改动。

退出码：64 参数错误，77 没有 root（或不是 macOS），70 隔离边界不成立（见 2.4），1 其他失败。

### 2.3 重新登录并重载 Console

加入链接组 `voxloom-link` 只在新的登录会话里生效：注销再登录（或重启）。然后在你自己的登录会话里，运行安装脚本最后打印的两条命令（以脚本输出为准，通常是）：

```bash
launchctl bootout gui/$(id -u)/com.voxloom.console
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.voxloom.console.plist"
```

`launchctl kickstart -k` 只重启进程、保留旧环境，plist 改过时不要用。若提示还没有 console plist，先做第 1 节的 `deploy/launchd/install.sh`，再运行 `deploy/agent-executor/macos/install.sh` 并把 `--wire-console` 换成 `--wire-console-only`（其余参数同上，不重装服务）。

### 2.4 验证隔离边界

以你自己（不是 root）运行：

```bash
deploy/launchd/install.sh --status     # 记下 com.voxloom.console 的 pid
scripts/verify-agent-boundary.sh --admin-root "$HOME/.voxloom" --dry-run
scripts/verify-agent-boundary.sh --admin-root "$HOME/.voxloom" --console-pid <上面的 pid>
```

成功会打印 boundary verified; report stored，并写入 `$HOME/.voxloom/control/executor-boundary-report.json`（0600）。退出码：0 通过，1 未通过（旧报告会被删除，个人任务保持不可用），64 参数错误，69 前置条件缺失（找不到 Console 进程、代码副本或 control 目录）。报告 30 天过期，更新代码副本后也会失效，需要重新运行。

**“admin home readable”类失败是什么意思**：执行账号能列出或打开你的主目录（探测项 `admin_home_readdir`、`admin_home_open_read`）。macOS 默认主目录往往是 0755，所以第一次很可能在这里失败。安装脚本在同一处也会以 70 退出，并列出暴露了什么，但不会启动服务。

安装脚本和验证脚本都**不会**改你的主目录权限，这个决定由你做：常见做法是 `chmod 0700 ~`。收紧之前想一想：别的账号、共享服务、备份或同步工具是否依赖读取你的主目录。收紧后，重新运行安装脚本（或只重跑 2.4）。若你不愿意收紧，就不能做真实试用，可以只做第 6 节的演练。

> Linux 差异：安装脚本是 `deploy/agent-executor/linux/install.sh`，没有 `--wire-console`：它写 systemd 用户 drop-in `~/.config/systemd/user/voxloom-console.service.d/executor.conf`，之后 `systemctl --user daemon-reload && systemctl --user restart voxloom-console.service`。数据根按你的部署（例如 `--admin-data-root /home/<你>/.voxloom/data`），`scripts/verify-agent-boundary.sh` 的 `--admin-root` 同值。DWS 参数相同；组成员关系重新登录生效。详见 `deploy/agent-executor/README.md`。

## 3. 固定 DWS 二进制

要求版本 v1.0.62、commit 70323e14（`dws version` 输出 `Version: v1.0.62` 和 `Commit: …`）。官方发布页：github.com/DingTalk-Real-AI/dingtalk-workspace-cli 的 v1.0.62 release，下载与你机器架构匹配的包。

3.1 放置位置：放在只有你能写的目录，例如：

```bash
mkdir -p "$HOME/voxloom-tools/dws"
cp <解压出的 dws> "$HOME/voxloom-tools/dws/dws"
chmod 0755 "$HOME/voxloom-tools/dws/dws"
export DWS_BIN="$HOME/voxloom-tools/dws/dws"
```

3.2 规则（不满足会显示 `dws_binary_invalid`）：规范的绝对路径，不含 `..`；不是符号链接；普通可执行文件；属主是你或 root；组和其他人不可写；没有 setuid/setgid。它的每一级上层目录都必须归 root 或你所有，且组和其他人不可写（root 拥有的 sticky 目录如 `/tmp` 例外）。

3.3 计算哈希并确认版本：

```bash
export DWS_SHA="$(shasum -a 256 "$DWS_BIN" | awk '{print $1}')"
echo "$DWS_SHA"            # 64 位小写十六进制
"$DWS_BIN" version         # 确认 v1.0.62 / 70323e14；不要给它任何真实凭据目录
```

3.4 配置：通过第 2 节的 `--dws-binary` / `--dws-sha256` 写入 console plist（对应环境变量 `VOXLOOM_DWS_BINARY`、`VOXLOOM_DWS_SHA256`），重载 Console。文件被替换后哈希会不一致（`dws_binary_mismatch`），重新计算并再运行 `--wire-console-only`。

默认不加沙箱，不需要任何设置。

> Linux 差异：校验用 `sha256sum`；DWS 参数同上，写入 systemd drop-in。

## 4. 模型：确认平台已下发共享模型

执行服务里的 Agent 只使用平台下发的共享模型，没有共享模型就跑不起来。

- Console：用「操作者令牌」登录（Console 地址里的令牌），进入「平台供给」，应有至少一个平台供应商且模型已分享。没有就用「添加平台供应商」，勾选默认全部分享，或用「授权分享」选择模型。
- 命令行：

```bash
voxloom --data-dir "$HOME/.voxloom" provisions list
```

没有时用 `voxloom --data-dir "$HOME/.voxloom" provisions add-provider --provider ID --label TEXT --base-url URL --api-key KEY --models ID,ID`，再 `voxloom --data-dir "$HOME/.voxloom" provisions share --provider ID`，然后重启 Console。
- `voxloom trial check` 里的「共享模型」一项会给出已下发的模型数和提供方数（不显示密钥）。

个人任务页面要用「帐号登录」，不能用操作者令牌（平台模式会提示「平台模式不能读取个人任务，请使用个人账号登录。」）。还没有个人账号时：退出操作者模式，在控制台或工作台用「注册帐号」填写用户名和密码即可，不需要任何邀请。还需要有一个对你的用户组开放的助手（Agent），否则首页提示「你的用户组还没有可以使用的助手」。

## 5. 预检：voxloom trial check

只读，不改任何东西，不开可写存储，不触发迁移，不使会话过期。以你自己（不是 root）运行。它检查的是 **Console 自己的配置**：macOS 读 `$HOME/Library/LaunchAgents/com.voxloom.console.plist` 的 `EnvironmentVariables`（通过 `plutil`），Linux 读 `~/.config/systemd/user/voxloom-console.service` 及其 `voxloom-console.service.d/*.conf` 里的 `Environment=`。不再需要手工把 plist 的值导出到 shell。

- 第一项「配置来源」说明用了哪个来源。找不到 Console 配置文件时退回当前 shell 的环境（⚠️，结果可能与 Console 不一致）。
- 你的 shell 里同名变量与 Console 配置不同（包括 Console 没有设置而 shell 有）时，每个变量一行 ⚠️「配置差异」；以 Console 配置为准，shell 的值对 Console 本来就无效。
- `--shell-env` 强制只用当前 shell 的环境（旧行为）。

```bash
voxloom --data-dir "$HOME/.voxloom" trial check
voxloom --data-dir "$HOME/.voxloom" trial check --json     # 机器可读：items、ready、rehearsal、rehearsalReady
voxloom --data-dir "$HOME/.voxloom" trial check --shell-env  # 只看当前 shell 的环境
```

健康安装、尚未连接 DWS 时的输出（路径与数字以你的机器为准）：

```
VoxLoom 单用户试用预检（只读，不会改动任何内容）

✅ 执行服务代码副本：/usr/local/lib/voxloom-agent/voxloom 存在且与记录的 sha256 一致。
✅ 执行服务 launchd plist：/Library/LaunchDaemons/com.voxloom.agent-executor.plist 存在。
✅ Console 执行服务配置：链接目录 …，链接组 gid …，密钥文件 …
✅ 执行服务链接目录：… 属主、属组与权限 0750 均正确。
✅ 管理员侧链接密钥文件：… 属主与权限正确（内容不会被读取或显示）。
⚠️ 执行服务会话在线：无法从命令行确认会话在线（…）。
    修复：在 Console 检查执行服务状态…
✅ 隔离边界报告：边界报告有效。报告生成于 …
✅ DWS 二进制：… 已配置，哈希与 VOXLOOM_DWS_SHA256 一致。
✅ DWS 版本：DWS 1.0.62（commit 70323e14），与已验证版本一致。
✅ DWS 运行方式：未沙箱（默认）：DWS 以你的用户权限运行，只适合单用户试用。
✅ 共享模型：已下发 N 个共享模型（M 个提供方），…
⚠️ DWS 账号连接：还没有用户连接 DWS。
    修复：通过预检后，在 Console 的「个人资源」安装 DWS 插件，再连接账号并核对身份。
⚠️ 个人任务闸门：按以上检查，闸门应当开放；但无法从命令行确认执行服务会话在线，…

可以开始单用户试用
```

图标含义：✅ 通过；❌ 未通过，下一行「修复」告诉你怎么做；⚠️ 不阻塞但需要你知道；➖ 因前一项失败而跳过。❌ 的项目不通过时，最后一行是“还不能试用：N 项未通过”。

**健康安装上本来就会出现的 ⚠️**：

1. 「执行服务会话在线」：命令行为避免被误当成执行服务，不做带密钥证明的握手，只能确认服务在运行且链接 socket 可连接。真正的执行可用性以 Console 中执行服务的在线状态及实际任务准入结果为准；插件显示「已安装」或「已连接」不能证明执行服务在线。服务离线时重启执行服务；边界报告缺失或无效时重新运行边界验证（2.4 节）。
2. 「个人任务闸门」：它跟随上一项，只要会话那项是 ⚠️，闸门也是 ⚠️。

另外「DWS 账号连接」在第 7 节连上之前也是 ⚠️；连接之后消失。「个人任务闸门」变为 ❌ 才意味着个人任务会返回 unavailable，并列出原因（执行服务、隔离边界、DWS、共享模型）。

各项含义和常见修复：

| 项 | 检查什么 | ❌ 时 |
|---|---|---|
| `config_source` 配置来源 | 用的是 Console 配置还是 shell 环境，以及 shell 与 Console 配置的差异（`config_diff_*`） | 不会 ❌；⚠️ 时让 shell 与 Console 一致，或确认 Console 已安装 |
| `executor_code` 执行服务代码副本 | 代码副本存在且与安装时记录的 sha256 一致 | 重新运行安装脚本，不要手工替换文件 |
| `executor_unit` 执行服务 plist/单元 | LaunchDaemon plist（Linux 为 systemd 单元）存在 | 重新运行安装脚本 |
| `executor_console_config` | Console 的链接目录、链接组、密钥文件三项都解析出来 | 用 `--wire-console` 写入后重载；或确认当前 shell 带了这些变量 |
| `executor_link_dir` | 目录属主是你、属组是链接组、权限 0750 | 按提示 `chown`/`chmod`，或重装 |
| `executor_secret` | 密钥文件属主是你、权限不超过 0600、非空 | `chmod 600`，或重装 |
| `executor_session` | 服务在运行、socket 可连接 | 服务没运行：`sudo launchctl kickstart -k system/com.voxloom.agent-executor`；socket 不存在或拒绝：确认 Console 已带环境启动、你在 `voxloom-link` 组且已重新登录，必要时重启 Console |
| `boundary_report` 隔离边界报告 | 报告存在、文件安全、全部探测通过、与当前代码和 plist 匹配、未过期 | 按提示重新运行 `scripts/verify-agent-boundary.sh`；输出里有原因码 |
| `dws_binary` | 路径、权限、祖先目录、哈希 | 见第 3 节 |
| `dws_version` | `dws version` 是 1.0.62；commit 不同则 ⚠️ | 换成 v1.0.62 并更新哈希 |
| `dws_run_mode` | 沙箱设置合法、平台支持、凭据根目录安全 | 去掉 `VOXLOOM_PERSONAL_PROVIDER_SANDBOX`，或先启动一次 Console |
| `workspace_write` Agent 工作目录写入 | 沙箱启用为 ✅；已用 `voxloom config set --workspace-write-without-sandbox true` 确认无沙箱写入为 ⚠️（Agent 命令以当前系统账号权限运行）；两者都没有则 ➖，工作目录只读 | 不会 ❌；多人使用请启用账号沙箱，或用 `--workspace-write-without-sandbox false` 关闭 |
| `model_provisions` 共享模型 | 平台已下发至少一个模型 | 见第 4 节 |
| `dws_account` | 已连接 DWS 的用户数 | ⚠️ 即可，见第 7 节 |
| `personal_gate` | 综合以上，个人任务是否会 unavailable | 先修复上面的 ❌ |

退出码：0 可以试用（没有 ❌，允许有 ⚠️）；1 还不能试用。命令参数写错等其他错误退出码为 2。

## 6. （可选）演练模式

先预演一遍流程再碰真实账号。演练模式不需要 DWS、不需要边界报告（没有边界报告时 Agent 的普通命令保持只读），但需要执行服务在线和共享模型。

开启（用安装脚本重写 console plist 并重载两个 LaunchAgent；其余已写入的键会被保留）：

```bash
VOXLOOM_BIN="$PWD/dist/voxloom" VOXLOOM_CODING_EXECUTOR=runtime VOXLOOM_PERSONAL_REHEARSAL=1 deploy/launchd/install.sh
```

值必须正好是 `1`，其他值安装脚本直接拒绝（退出码 64，什么都不写）。关闭：给一个空值，只清掉这一个键，其余保留：

```bash
VOXLOOM_BIN="$PWD/dist/voxloom" VOXLOOM_CODING_EXECUTOR=runtime VOXLOOM_PERSONAL_REHEARSAL= deploy/launchd/install.sh
```

**真实试用前必须关闭**；执行服务安装脚本的 `--wire-console` 不会替你加这个变量（`--unwire-console` 会连同它一起删掉）。

你会看到：

- 首页和「我的任务」顶部的「演练模式」横幅：任务只使用示例数据，不会连接 DWS，也不会执行任何真实操作；写操作仍需你逐次确认，确认后也只返回“未执行”回执。
- 演练任务使用示例账号与数据，无需真实 DWS 授权。「工作帐号」页中的账号连接是独立功能；预演时不要发起真实连接。
- 任务和首页最近任务上有「演练」标记；读操作结果带「演练数据，非真实结果」，写操作回执是「演练：未执行任何真实操作」。
- `console.err.log` 里有“VoxLoom 个人任务演练模式已开启”。
- `voxloom trial check` 多一行「演练模式」（⚠️），结论变为“仅可演练，不能真实试用”或“演练模式已开启：任务不会执行任何真实操作。真实试用的条件已满足…”。

它证明：执行服务在线、模型可用、Agent 能发起个人操作、任务页面、确认卡、批准/拒绝/取消流程。它不证明：DWS 真实输出和解析、真实登录与身份核对、隔离边界、真实写入。演练产生的任务关闭模式后依然带「演练」标记，不会和真实任务混淆。

## 7. 连接 DWS

前提：`voxloom trial check` 没有 ❌，演练模式已关闭，已用个人账号登录。

1. 打开「个人资源」→「工作帐号」，找到钉钉 DWS，点「安装」。这只为当前用户启用插件，不会自动登录。若显示「不可执行：执行器未就绪」或「不可执行：所需工具未就绪」，先由管理员按 `docs/plugins/README.md` 准备固定依赖并启用执行。
2. 在「已安装」中打开 DWS 的「连接账号」或「管理」，再点「连接账号」。面板显示「等待你完成授权」、验证码和「打开授权页面」；按面板显示的截止时间完成验证。
3. 在钉钉授权页输入验证码并授权。面板自动更新为「正在确认授权」，成功后显示「授权完成」。离开页面后可以返回继续，不需要重新发起登录。
4. 账号状态变为「已连接」，面板显示账号名称和身份编号。**核对这是你本人和正确的账号**；不对就点「断开账号」。
5. 「检查连接」重新核对授权；「重新连接」发起新的连接；「取消授权」终止本次授权。超时显示「授权已过期，请主动重新连接。」。卸载插件会停止插件使用，但保留已有授权；需要撤销授权时应单独「断开账号」。

授权失败时，面板显示「授权未完成」及安全提示；未知诊断显示「暂不可用，请稍后重试或联系管理员。」。以下是管理员预检或日志中的原因码，用于定位问题，不是界面逐字提示：

| 原因 | 代码 | 怎么办 |
|---|---|---|
| DWS 程序尚未配置、文件不可用或校验不一致 | `dws_binary_unconfigured`、`dws_binary_invalid`、`dws_binary_mismatch` | 检查第 3 节的路径、权限和哈希，并核对插件依赖绑定 |
| 平台不支持沙箱或设置无效 | `dws_sandbox_unavailable`、`dws_sandbox_setting_invalid` | 检查 `VOXLOOM_PERSONAL_PROVIDER_SANDBOX`；只接受空或 `required`，Linux 没有该沙箱后端 |
| 授权根目录不可用 | `dws_credential_root_invalid` | 检查数据目录属主、写权限和符号链接 |
| 授权码重新签发或登录失败 | `dws_device_code_renewed`、`dws_login_failed` | 主动重新连接，并及时完成授权 |
| 授权提示无法解析 | `dws_prompt_invalid`、`dws_prompt_oversize`、`dws_prompt_missing` | 核对 DWS 版本，提供脱敏诊断 |
| 无法读取或确认身份 | `dws_profile_failed`、`dws_profile_unparsed`、`dws_profile_ambiguous`、`dws_identity_failed`、`dws_identity_unparsed` | 主动重连；反复失败时提供脱敏诊断 |
| 身份不一致或授权过期 | `dws_identity_mismatch`、`dws_auth_expired` | 使用正确账号重新连接 |
| 清理仍在进行 | `dws_cleanup_pending` | 等待当前操作结束；仍未恢复时由管理员按第 11 节检查 |

任务执行中的 DWS 错误（不出现在连接页）：`dws_busy` 同一用户的 DWS 正被占用，稍后重试；`dws_not_ready` 执行时 DWS 未就绪；`dws_account_changed` 批准后账号被重连或撤销，旧批准作废；`dws_credentials_missing` 显示已连接但授权目录不存在，需重连；`dws_approval_required` 写操作没有有效确认；`dws_timeout` 读 45 秒、写 60 秒超时；`dws_output_unparsed` 退出码 0 但输出不是预期 JSON；`dws_exec_failed` 命令失败或被中断，写操作此时记为「结果未知」。

## 8. 最小只读任务

在首页选一个助手，输入（把关键词换成你确定存在的文档标题的一部分），点「开始」：

```
请在我的钉钉文档里搜索标题包含“<关键词>”的文档，列出前几条的标题和链接。只读，不要创建、修改或发送任何东西。
```

到「我的任务」打开这个任务。状态应依次是「进行中」→「已完成」（卡在「待授权」说明 DWS 还没连；「待确认」说明 Agent 想做写操作，先点「拒绝」）。重点看：

- 「任务与结果」：「任务结果」卡片显示“执行已完成”；其下的「个人操作」里有一条「搜索文档」，结果「已完成」，命中的标题和链接可点击（无法识别结构时退回「查看结果」展开 JSON，这不是错误）。
- 「执行过程」：「技术记录」、「本次请求的工作账号」（身份应是你本人）、「具体操作确认」（只读应为空）、「个人操作记录」、「过程」。
- 「结果仅本人可见」。

## 9. 一次写操作

输入：

```
请给我自己建一条待办：VoxLoom 试用检查，请忽略。
```

1. 任务停在「待确认」，详情里出现「待你确认一项操作」卡片：操作「创建我的待办」、目标、执行账号 DWS、预期影响、到期时间。核对内容与你的请求完全一致。
2. 点「批准」执行，或「拒绝」放弃。批准前不会执行任何操作。
3. 完成后「个人操作」里「创建我的待办」显示「已创建」，可展开「查看回执」。**到钉钉待办里确认这条待办出现，并且只有一条。**

若某一项操作显示「结果未知」：表示无法确认是否已执行（超时、中断等），页面会提示“请先到对应的工作应用核对，不要直接重试”。先去钉钉看待办有没有创建：已创建就不要再做；没有创建再重新提出请求。盲目重试可能创建两条。

任务可随时点「取消任务」（确认后「确认取消」）；已进行的操作不会自动撤回。

## 10. 日常试用守则

- 先只读：先让 Agent 搜索、读取；确实需要写再提。
- 写操作逐次确认：每张确认卡都读一遍目标和预期影响，不是你要的就「拒绝」。
- 一次只做一件事，看到结果再做下一件。
- 收到「结果未知」先到钉钉核对，不要重试。
- 重启 Console 或执行服务会丢失结果并使正在执行的任务失败；不要在有任务进行时重启。
- 不要让别人使用你机器上的个人账号功能，不开放多人。
- 演练模式保持关闭（除非你在预演）。
- 更新代码副本、改 plist 或改主目录权限之后，重新运行 `scripts/verify-agent-boundary.sh`，再运行 `voxloom trial check`；报告超过 30 天也要重跑。
- 不用时可在「个人资源」的 DWS 管理面板点「断开账号」撤销授权。

### 10.1 用钉钉测试通用 Agent（私有任务模式）

私有任务模式下，发给某个 Agent 的每条钉钉消息，都会成为**发送者本人**的一个私有任务，在执行服务里运行；结果回到钉钉。它不是 Agent 的普通对话。

**前置条件**（缺一不可）：

1. 执行服务已安装并通过验证（第 2～5 节，`voxloom trial check` 无失败项）。
2. 你的钉钉身份已对应一个 VoxLoom 账号：本企业成员第一次私聊机器人就会自动建号，无需绑定；如果你已有用密码注册的账号，私聊机器人发送「关联已有帐号」，按链接用该账号的密码登录一次即可关联。关联结果在 Console「我的账号」的「钉钉身份」一栏查看。身份只认这份已验证的对应关系，不认消息里的名字。
3. 你的账号的钉钉任务权限没有被关闭（默认开启；Console「帐号」页可开关）：

```bash
voxloom channel users list
voxloom channel users enable <你的账号 UUID>
```

**切换安装**：管理员在 Console「安装」页面打开要用的安装，把「任务模式」从「普通对话」改为「私有任务」并保存。切回「普通对话」即恢复原行为。

**你会在钉钉里看到**：

- 先收到一条确认“已接收，正在为你处理”，随后是结果。
- Agent 提问时，直接回答即可：你的下一条消息就是答案，仍是同一个任务。
- 回复「取消」取消正在运行的任务；回复「新会话」重置这个聊天的私有会话（之前的上下文不再带入）。
- 任务失败或中断时，会收到失败说明，里面有原因码（例如 `runtime_failed`）和一句“回“继续”可接着做”的提示。直接再发一条消息，就在同一会话里开始新任务。

**结果送到哪里**：

- 单聊：完整结果发在这个 1:1 聊天。
- 群聊（需要 @ Agent）：只要这个会话还没用过个人工具，完整结果发在群里；一旦用过个人工具（例如读了你的钉钉文档），群里只看到一条状态（“完整结果已私信发给发起人”），完整文字私信给你。群里未 @ 的消息不会被处理。
- 推送到绑定机器人：在请求里直接说（例如“……做完推送到机器人”，Agent 绑定了多个机器人时要点名）。只有这个会话没用过个人工具时才会推送，内容会先做公开内容清洗；用过个人工具就不推，并在发给你的结果里说明。机器人不明确或找不到时也会告诉你。
- 写操作确认仍然只在 Console 里进行，钉钉里不会有确认按钮，也不会替你确认。

**出问题时看哪里**：

```bash
voxloom personal intake --limit 20     # 只读：最近的入口记录、原因码、每条投递的状态（不含消息正文和身份编号）
voxloom personal trace --task <任务 id> # 任务的执行轨迹；也可在 Console「我的任务」查看
voxloom trial check                     # 其中「钉钉私有任务」一节：任务权限、安装、账本积压
```

`trial check` 里这一节在你没设置钉钉私有任务时显示为 ➖（跳过），不影响结论；一旦设置了却不通（例如有私有任务安装但所有帐号的任务权限都已关闭，或入口消息排队超过 60 秒、投递停滞超过 5 分钟），会报失败。

**当前限制**：

- 默认的 `shared_host` 隔离下所有成员共用本机；多人部署见 10.2。
- 只处理文本消息；图片、文件、卡片回复都会被拒绝并提示。
- Agent 配置的知识库在执行服务里不可用。
- 重启 Console 或执行服务时正在运行的任务会如实失败；给同一聊天再发一条消息即可继续。

### 10.2 多人模式（尚需在真实主机上验证）

多人模式（隔离模式设为 `dedicated_executors`）在帐号任务权限之外，对每条钉钉请求再加四个硬条件，缺一就按固定原因码拒绝并如实回复到对话里：本机执行已禁用、Console 与接收进程以隔离方式启动、发送者有在线的专属执行服务、且该服务的边界报告通过验证。没有任何绕过开关，退路是把模式改回默认的 `shared_host`。

**开启步骤（按顺序）**

1. `voxloom isolation set --local-execution disabled`：关闭管理员账号下的本机执行。
2. 为每位要用的用户配置一个专属执行服务（独立 OS 账号、独立边界报告），写入 `control/executor-pool.json`，步骤见 `deploy/agent-executor/README.md`。
3. `voxloom isolation set --mode dedicated_executors`，再用 `voxloom isolation show` 和 `trial check` 核对每一项（也可在 Console「平台设置」页「运行设置」里的「隔离」操作）。
4. 重启 serve 和 Console。运行中改设置不会让已启动的进程生效，未重启的进程会以 `ingress_not_isolated` 或 `console_not_isolated` 拒绝请求。

别人账号下的 Agent 不需要逐个批准：由管理员安装到群里的 Agent 以发送者本人的身份运行。

**代价**：本机执行为 `disabled` 时，管理员账号下的编码任务和带写权限的对话都不可用，`voxloom doctor --deep` 也会拒绝运行。

**未绑定的同事**：请求会保留 30 分钟，并提示对方去绑定；绑定完成后请求自动继续，超时则作废，需要绑定后重发。

**验证状态**：这个模式目前只通过本仓库的测试验证，没有在真实的多用户主机上跑过。上线前请先用两位真实用户按上面的步骤走一遍。

## 11. 出问题时

### 11.1 先看执行轨迹

任务页只显示「已停止」，原因在执行轨迹里。每件任务都有一份按时间记录的步骤：控制台做了什么（接收、派发、绑定、确认、结束原因）、执行服务做了什么、Agent 每一轮请求模型、调用了哪个工具（含参数）、工具结果、模型或运行的错误信息。

- 页面：打开任务 →「Telemetry」。事件表一行一个事件，固定高度滚动，表头保留时间、阶段、事件、摘要和状态。点击行或按回车查看详情弹窗；详情默认按字段展示，需要时可查看事件 JSON。「完整 trace」显示这件任务已记录的全部事件，不受「只看异常」筛选影响。任务进行中会自动刷新；「只看异常」只留警告和错误。任务已停止时，「任务与结果」里的「查看原因」直接列出出错的步骤。
- 命令行（只读，Console 运行时也能用）：

  ```bash
  voxloom --data-dir "$HOME/.voxloom" personal trace                      # 最近的轨迹文件，新的在前
  voxloom --data-dir "$HOME/.voxloom" personal trace --task <任务 ID>      # 这件任务的全部步骤
  voxloom --data-dir "$HOME/.voxloom" personal trace --task <任务 ID> --errors   # 只看警告和错误
  ```

  任务 ID 在「执行过程」的技术记录里；加 `--json` 输出 JSON。
- 文件：`$HOME/.voxloom/traces/personal/<账号 ID>/<任务 ID>.jsonl`，每行一个步骤（JSON），可以直接 `tail -f`、`grep`、`jq`：

  ```bash
  tail -f "$HOME/.voxloom/traces/personal/<账号 ID>/<任务 ID>.jsonl" | jq -c '[.seq,.time,.level,.origin,.kind,.title]'
  jq 'select(.level != "info")' "$HOME/.voxloom/traces/personal/<账号 ID>/<任务 ID>.jsonl"
  ```

怎么读：最后一步 `task.finished` 的 `reason` 是任务结束的原因，往上找最近的 `error` 步骤是直接原因。常见的 `reason`：

| reason | 含义 | 怎么办 |
|---|---|---|
| `runtime_failed` | Agent 运行失败。往上看 `run.failed` / `model.error` 的 `code` 与 `message` | 多为模型供应商错误（鉴权、限流、超时）；看第 4 节 |
| `runtime_partial` | 运行被截断，例如超过了明确配置的任务运行时限；未配置时不设整轮时限 | 看 `run.partial` 的详情；若原因是时限，按任务需要调整或清空 Agent 的任务运行时限 |
| `executor_disconnected` | 执行服务断开或重启 | 看执行服务日志，`voxloom trial check` |
| `executor_unavailable` / `run.gate_closed` | 派发时执行服务不在线，或隔离边界报告失效 | `voxloom trial check`，必要时重跑 `scripts/verify-agent-boundary.sh` |
| `executor_run_failed` | 执行服务没能启动这次运行。往上看 `executor.*` 步骤里的 `error` | 按错误信息处理；常见为模型配置 |
| `personal_agent_unavailable` / `personal_model_unavailable` | Agent 已被修改、停用，或它的模型没有下发给执行服务 | 重新选择 Agent 发起；检查「平台供给」 |
| `unanswerable_wait_*` | Agent 进入了个人任务无法应答的等待（如计划确认） | 调整 Agent 指令后重试 |
| `console_restarted` | 任务进行中 Console 重启 | 重新发起 |
| `owner_cancelled` | 你取消了任务 | — |

`task.not_started` 表示任务被保留但从未开始（执行服务未连接，或边界未验证），页面显示「执行尚不可用」。

轨迹只保存在你的机器上（目录 0700、文件 0600），只有任务本人能在页面上读取。它包含你的请求原文、模型输出、工具参数和结果（可能含文档标题等业务内容）；常见形态的密钥、令牌和数据目录路径在写入前会被屏蔽，但发给别人前仍请自己看一遍。单个轨迹最多 5000 步 / 8 MiB，保留 30 天。重启 Console 不会丢轨迹。

### 11.2 其他要收集的

（不要包含密钥、令牌、授权码或 `home/` 授权目录）

1. `voxloom --data-dir "$HOME/.voxloom" trial check --json`（先导入第 5 节的环境变量）。
2. 执行轨迹（`personal trace --task <任务 ID>` 的输出，已检查无敏感内容）和页面截图：任务的「执行过程」，账号页的提示文字。
3. 日志，只取出问题时间附近的几十行并先浏览一遍：
   - Console / serve：`$HOME/Library/Logs/voxloom/console.out.log`、`console.err.log`、`serve.out.log`、`serve.err.log`
   - 执行服务（需要 sudo 才能读）：`/Library/Application Support/VoxLoom/agent/executor.out.log`、`executor.err.log`
4. `voxloom --data-dir "$HOME/.voxloom" personal recover --user <你的账号 ID> --provider dws --dry-run`。账号 ID 在「我的账号」的“用户名：… · 账号 ID：…”。`--dry-run` 只读：不迁移、不使会话过期、不写任何行，只报告会释放或删除什么。若报 `store_needs_migration` 或 `store_unavailable`，先停掉 Console 再试。
5. 如果问题涉及 DWS 输出，用 `bun scripts/dws-capture-sanitize.ts <原始目录> <脱敏目录>` 脱敏后再发送（见 `deploy/personal-providers/DWS-LIVE-CHECK.md` Part B）。

什么时候用 `voxloom personal recover`（去掉 `--dry-run`）：连接或断开异常中断后，账号持续显示「正在断开」，或诊断表明清理未完成，且 dry-run 报 `would_recover`。必须先停 Console，用管理员本人运行：

```bash
launchctl bootout gui/$(id -u)/com.voxloom.console
voxloom --data-dir "$HOME/.voxloom" personal recover --user <账号 ID> --provider dws
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.voxloom.console.plist"
```

退出码 0 表示 `recovered` 或 `nothing_to_recover`，1 表示被拒绝：`console_running`（控制库被占用，Console 没停）、`not_admin`、`process_not_verified_gone`（无法证明旧进程已结束，命令不会杀进程）、`evidence_mismatch`、`unsupported_claim`（操作类占用不可由它恢复）、`boot_time_unavailable`。拒绝时不要硬来，回报。

回报模板：

```
时间：
做了什么（第几节、点了什么、输入了什么）：
期望：
实际（页面原文、错误代码）：
voxloom version --json 的 sourceRevision / sourceDirty：
trial check --json：（附）
personal trace --task <任务 ID>：（附，已检查无敏感内容）
personal recover --dry-run 输出：（附）
日志片段：（附，已检查无密钥）
演练模式是否开启：
```

## 12. 仍待捕获的 DWS 输出

DWS 前四步（设备码登录、profile list、get-self、auth status）的真实输出已捕获并与解析器一致。还没见过真实输出的是 `deploy/personal-providers/DWS-LIVE-CHECK.md` 里的：

| 项 | 内容 | 什么时候做 |
|---|---|---|
| A5 | `doc +search` | 第 8 节之后 |
| A6 | `doc +fetch` | 第 8 节之后 |
| A7 | `todo +remind` 回执，钉钉里确实出现 | 第 9 节之后（会再建一条测试待办） |
| A8 | 失效或撤销登录时 `auth status` / `get-self` 的退出码和措辞 | 最后做 |

请在做完第 8、9 节后，按 DWS-LIVE-CHECK 的 Part A 步骤 5–8 在一次性目录里捕获（那里用独立的 DWS 配置目录和自己的设备码登录，不要碰 Vox 里的授权目录），用 Part B 脱敏，再把 `dws-capture-clean` 目录、脱敏汇总和该文件末尾填好的结果表一起发回。A8 要在钉钉里撤销授权或删除令牌，可能影响同一账号的其他登录，放在最后做，做完在「个人资源」的 DWS 管理面板检查是否需要重新连接。

对应的解析器修改见 `deploy/personal-providers/LIVE-CAPTURE-MAP.md` 的“仍待捕获”。
