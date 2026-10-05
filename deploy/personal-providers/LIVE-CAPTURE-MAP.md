# LIVE-CAPTURE 对照表

## 2026-10-05 真实捕获状态

DWS v1.0.62（commit 70323e14）的 00-04 已用真实脱敏输出验证，夹具在 `tests/fixtures/dws-1.0.62/`（回归测试 `tests/personal-dws-real-trace.test.ts`）。夹具中 `callerUmt` 与用户码已换成合成值（见该目录 README）。

| 项 | 状态 | 确认它的夹具 |
|---|---|---|
| #1/#2 总述（提示/login/profile/get-self/auth status 形状） | 已证实（针对有效登录） | 01-04 |
| #5 get-self 信封 `{result:[…]}` | LIVE-CONFIRMED 2026-10-05 | 03-get-self.stdout.json |
| #6 `result[]` 数组，元素含 `orgEmployeeModel` | LIVE-CONFIRMED 2026-10-05 | 03-get-self.stdout.json |
| #7 用户 id 为 `userId`、姓名为 `orgUserName`、自带 `corpId` | LIVE-CONFIRMED 2026-10-05 | 03-get-self.stdout.json |
| A 设备码提示（含轮询进度行、Step 3/4） | LIVE-CONFIRMED 2026-10-05 | 01-login.stderr.txt |
| B 登录 stdout JSON（snake_case，`success:true`，`corp_id`/`user_id`） | LIVE-CONFIRMED 2026-10-05 | 01-login.stdout.json |
| C profile list（`isCurrent`、`currentProfile`） | LIVE-CONFIRMED 2026-10-05 | 02-profile-list.stdout.json |
| D `auth status` 有效时退出码 0（JSON 含 `authenticated:true`；健康检查只看退出码） | LIVE-CONFIRMED 2026-10-05（仅有效登录） | 04-auth-status.* |

代码中保留的其他候选格式（`data` 信封、单对象 result、其他 id/姓名字段名）仍标 `LIVE-CAPTURE`，是未经证实的备选，待第二份样本再收紧。`dws-driver.ts` 的标记（#3、#4）不变。

版本字符串：真实输出为 `Version: v1.0.62`；代码只把 `"1.0.62"` 作为配置常量（`provider-environment.ts`、`auth-protocol.ts`），不与 `dws version` 输出比较，因此无不一致。后续 `trial check` 比较输出时需接受前缀 `v`。

**仍待捕获**：`doc +search`（05）、`doc +fetch`（06）、`todo +remind` 回执（07，含钉钉里确实出现）、失效/撤销登录（08/09，`auth status` 与 get-self 的退出码和措辞）。对应下表 #3、#4、E。

**OAuth 说明**：profile list 含 `clientId`，说明 DWS 使用自带的 OAuth 客户端，不需要钉钉应用凭据（AppKey/AppSecret）。

---

供下一轮拿到脱敏捕获后快速校正解析器。捕获文件名对应 `DWS-LIVE-CHECK.md` 的 Part A（`NN-名字.stdout.json / .stderr.txt / .exit.txt`）。行号为本次提交时的位置。

代码里共有 **7** 处 `LIVE-CAPTURE` 标记（下表 1-7）；表后“未标记但同样未经实机验证”的 4 项来自 `dws-auth.ts:23` 的声明和 `detail.ts` 的 `searchHits`，一并列出。

## 已标记

| # | 位置 | 编码的假设 | 由哪个捕获确认/否定 | 结果 → 代码修改 |
|---|---|---|---|---|
| 1 | `src/accounts/personal-tools/dws-protocol.ts:4` | 总述：整个文件按源码报告推导，未见过真实输出；下列分支是猜测 | 全部 01-04 | 全部符合 → 删除各处 LIVE-CAPTURE 标记，把真实脱敏输出作为 `tests/` 夹具；有出入 → 按 #5-7 及下表 A-C 项逐个改 |
| 2 | `src/accounts/personal-tools/dws-auth.ts:23` | 总述：stderr 提示、login/profile/get-self/auth-status JSON 的形状；`auth status` 退出码 0 即“仍有效” | 01、02、03、04、08 | 见 #5-7 与未标记项 A、B、D；若 08 显示失效时 `auth status` 仍退出 0（只在 JSON 里 `authenticated:false`），则在 `dws-auth.ts:182-190` 的 health 检查里加解析 `authenticated`，并新增 protocol 解析函数；get-self 仍是最终依据 |
| 3 | `src/accounts/personal-tools/dws-driver.ts:33`（`AUTH_EXPIRED`） | “登录失效”可由 stderr/stdout 中的英文措辞（not logged in、token expired、unauthorized、401 等）识别，用于映射 `dws_auth_expired` | 08-expired-status、09-expired-self，以及任意动作在失效后的 stderr/stdout | 措辞命中 → 保留并把真实措辞加入测试；真实措辞不命中 → 把精确措辞（或稳定的 JSON 错误码字段）加入正则/改为字段判断；如果失效时 stdout 是 JSON 且有稳定 `error.code`，改为按该字段判断，并收紧到只检查该字段（避免误判业务文本） |
| 4 | `src/accounts/personal-tools/dws-driver.ts:221`（classify） | 逻辑失败表现为退出码 0 + JSON `success:false`（和/或 `error` 字段）；动作结果无固定结构，仅限长转发 | 05-doc-search、06-doc-fetch、07-todo-remind 的 stdout 与 exit；任意故意失败（如无权限文档地址） | 失败为非 0 退出 → 当前路径已覆盖，删标记；失败为 0 退出且字段不同（如 `error`、`errcode`）→ 在 `classify` 增加该判断，写操作应归 `unknown_outcome` 还是 `failed` 取决于是否有“提供商未执行”的证据；结果有稳定结构 → 为各动作增加类型校验，并产出回执 id（todo）供 `dws.todo.self.create` 做回读证据 |
| 5 | `src/accounts/personal-tools/dws-protocol.ts:329` | get-self 外层信封为 `{result:…}`、`{data:…}` 或扁平对象 | 03-get-self.stdout.json | 信封是别的键（如 `content`、`payload`）或文本嵌套 JSON → 在 `parseDwsGetSelf` 增加候选/先解字符串内的 JSON；符合 → 删多余候选，只保留真实的一种 |
| 6 | `src/accounts/personal-tools/dws-protocol.ts:332` | 内部解码器读 `result[]` 数组，对象或数组都接受 | 03-get-self.stdout.json | 实际是数组 → 去掉对象分支；是单对象 → 去掉数组分支；多条且无 corpId 匹配 → 保持严格失败（不得取第 1 条） |
| 7 | `src/accounts/personal-tools/dws-protocol.ts:335` | 用户 id 字段 `userId/userid/user_id/orgUserId`，姓名字段 `orgUserName/name/userName/displayName`，且记录自带 `corpId`（可包在 `orgEmployeeModel`） | 03-get-self.stdout.json；对照 02-profile-list 的 corpId/userId | 记录没有 `corpId` → 不可放宽为推断组织，只能改成从 profile list 已核对的 corpId 配对（需新的验证规则并评审）；字段名不同 → 更新 `USER_ID_FIELDS`/`NAME_FIELDS`；id 与 profile list 的不同种类（如 userId 与 staffId）→ 以 get-self 的用户 id 为准重新设计 selector |

## 未标记，但同属“从未实机观察”

| # | 位置 | 编码的假设 | 确认/否定的捕获 | 结果 → 代码修改 |
|---|---|---|---|---|
| A | `dws-protocol.ts:88-168`（`createDwsDevicePromptParser`） | stderr 未加框；`authorization code: X`、`... expire in N seconds`、`Authorization link (code included):` 后一行是完整链接、`Link for entering the code manually:` 后一行是手动链接、`(polling every N seconds)`；链接固定在 `login.dingtalk.com/oauth2/device/verify.htm`，查询只含 `user_code`/`caller`/`callerUmt`；只出现一次 `Step 1` | 01-login.stderr.txt（含 ANSI/颜色、是否 TTY 才输出） | 措辞/空行/颜色不同 → 调整各行正则；多出的查询参数 → 加入 `URL_KEYS`（需评审，仅限已确认字段）；无输出直到结束 → 说明 stderr 被缓冲/需伪 TTY，需调整进程宿主；手动链接带不同路径 → 更新 `VERIFY_BASE` 并复审 |
| B | `dws-protocol.ts:215`（`parseDwsLoginResult`） | 登录 stdout 为 snake_case JSON，`success:true`，可选 `corp_id`/`user_id`，不是身份证明 | 01-login.stdout.json、01-login.exit.txt | 字段名不同 → 更新键名；`success` 不存在但退出码 0 → 放宽为仅依赖退出码，身份仍靠 get-self |
| C | `dws-protocol.ts:247`（`parseDwsProfileList`） | camelCase：`success`、`profiles[].corpId/userId/isCurrent`、`currentProfile`；刚登录的是唯一 current | 02-profile-list.stdout.json | `isCurrent` 缺失/多个 → 调整选择规则（评审：不得用“第一个”）；刚授权的账号并非 current → 改用以登录前后差集或 `--profile` 精确选中；没有 userId（外部账号）→ 无法形成 `corpId:userId`，需产品决策 |
| D | `dws-auth.ts:182`（health：`auth status` 退出码 0 即继续做 get-self） | `auth status` 可联网刷新，退出 0 表示仍有登录；真正的身份依据是随后的 get-self | 04-auth-status.*、08-expired-status.*、09-expired-self.* | 失效时 `auth status` 退出 0 → 当前流程仍由 get-self 失败兜底，一般无需改；若 get-self 在失效时也退出 0 且返回空/匿名结构 → `parseDwsGetSelf` 会 `identity_unparsed`，健康状态应显示“需重新连接”，据此调整 `recordHealth` 的映射 |
| E | `src/admin/console/client/features/personal-tasks/detail.ts:117`（`searchHits`） | 文档搜索结果可在 `result/items/documents/docs/data` 或其下的 `items/documents/docs/data/list` 中找到数组；元素用 `title`/`name` 与 `url`/`link` | 05-doc-search.stdout.json | 实际键不同 → 更新候选键与标题/链接键；无法识别时界面已回退为“查看结果”JSON，不影响安全，只影响展示；同时核对该输出里的 `url` 是否 https（否则不显示链接） |

## 处理流程（建议）

1. 先看 `00-version.txt` 与各 `.exit.txt`，确认确是 1.0.62（70323e1）且命令成功。
2. 用 #5-7 / A-C 逐文件对照，把真实脱敏输出放进 `tests/fixtures/dws-live/`，让测试直接读取。
3. 先改解析器使真实夹具通过，再保留原有的“严格失败”用例（歧义、不一致、续发新码），不要放宽身份规则。
4. 每解决一项就删除对应的 `LIVE-CAPTURE` 标记并更新本表。
