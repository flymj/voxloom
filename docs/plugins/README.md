# 插件包管理

本文供管理员管理全局插件包。所有路径示例都是占位符，执行前替换成部署中经过确认的值；不要向普通用户展示真实主机路径、凭据或内部摘要。

## 全局包与个人安装

管理员统一保存、选择版本、启停和移除全局包。普通用户在「个人资源」的插件市场中安装所需插件，再按需要配置或连接自己的账号。内置 Aone / Code、GitHub、GitLab、钉钉 DWS、Gerrit；管理员加入的合规包也进入同一目录，目录不限于这些插件。普通用户首版没有上传自定义包的界面。

市场的「安装」只改变当前用户的安装关系，不改全局版本、不影响其他用户、不修改 Agent 自选 Skills，也不自动登录或执行业务操作。账号按任务发起人解析，共享 Agent 不继承所有者的个人连接。配置是清单 schema 定义的非秘密数据；凭据、验证码和一次性回调不是配置。

用户卸载立即撤销使用授权，旧运行的后续调用也会被拒绝；已开始的调用按实际取消和进程清理结果结算。卸载保留账号连接，仍可检查或断开；重新安装可复用兼容且有效的连接，但不能恢复旧运行授权。全局移除后同样保留账号管理入口和必要的清理资源。断开先封闭本地授权；服务端撤销是否完成须以实际结果为准。

## 管理员 CLI

以下是实际支持的入口；每项都支持 `--data-dir` 和 `--json`。`DIR` 是包目录，`ID` 是清单中的插件 ID，`VERSION` 必须明确指定。`N` 是最近一次列表返回的对应修订号，不能直接复制示意值。

```text
voxloom --data-dir <数据根> plugin install DIR --json
voxloom --data-dir <数据根> plugin list --json
voxloom --data-dir <数据根> plugin enable ID --version VERSION --expected-revision N --json
voxloom --data-dir <数据根> plugin enable ID --version VERSION --expected-revision N --documents-only --json
voxloom --data-dir <数据根> plugin bind ID --version VERSION --bindings FILE --expected-revision N --json
voxloom --data-dir <数据根> plugin disable ID --expected-revision N --json
voxloom --data-dir <数据根> plugin remove ID --expected-revision N --json
```

- `install` 校验并复制包到不可变存储，只保存，不隐式启用、不执行安装脚本，也不下载依赖。解析清单或列目录不会导入适配器。
- `list` 返回每个可见版本的 `ref`（`pluginId/version/digest`）、`enabled`、`documentsAdmitted`、`revision`、`dependencyBindingRef`、`bindingRevision`、`readiness`。`readiness.ready` 是全局包和资产检查结果，不能证明某用户或执行器已准备好。
- `enable` 选择已保存的确切版本，检查依赖、平台、别名和凭据格式兼容性后准入执行及说明。失败保留原生效版本。
- `enable --documents-only` 只准入该版本的说明，`documentsAdmitted=true`、`enabled=false`；可用于缺 CLI 的部署。它不会授予命令或新认证权限；若原先已启用执行，此操作也会切换为仅说明。
- `bind` 为该包版本选择完整且经过验证的部署依赖映射。它不启用插件；返回 `dependencyBindingRef` 和新的 `bindingRevision`。
- `disable` 关闭后续新运行的说明与执行准入以及新认证；`remove` 还从新使用目录隐藏该 ID 的所有版本。它们不会撤销用户保留的账号，也不会立即删除仍被引用的资产。

`enable/disable/remove` 的 `--expected-revision` 使用插件的 **`revision`**；`bind` 使用该确切包版本的 **`bindingRevision`**，两者独立，首次通常为 0。要求非负安全整数。发生 revision conflict 时先重新 `list`、核对他人的修改，再决定新操作；不要盲目增加修订号重试。个人安装和配置也有各自的修订检查；网络结果未知时先刷新状态，不盲重放认证或业务命令。

## 部署依赖绑定

清单的 `dependencies` 可声明三类来源：

| 来源 | 管理方式 |
| --- | --- |
| `package` | 包内文件，清单固定相对 `path`、`sha256` 和 `executable`。 |
| `managed` | 管理员预先准备在 `<数据根>/plugins/managed/` 下的文件，清单固定相对路径、hash 和可执行要求。 |
| `deployment` | 清单只声明逻辑槽 `id`、`executable`、`verification: "sha256"`；管理员用 `bind` 提供确切资产。可选 `versions` 列出本插件开发验证时所依据的 CLI 版本（标准 semver，1 到 16 项，不接受 `v` 前缀，不得重复）。 |

绑定文件是以 deployment 槽 ID 为键的 JSON 对象，最多 128 项，文件最大 1 MiB。每个值严格包含 `source/path/sha256/executable/platform/arch`，不接受额外字段或未声明的槽。示意模板（必须替换占位符后再使用）：

```json
{
  "cli": {
    "source": "external",
    "path": "/<管理员准备的目录>/<CLI文件>",
    "sha256": "<该文件的64位小写SHA256>",
    "executable": true,
    "platform": "darwin",
    "arch": "arm64"
  }
}
```

`external.path` 必须是规范的绝对文件路径；`source: "managed"` 时使用相对 `<数据根>/plugins/managed/` 的规范路径。平台和架构必须与实际宿主一致，可执行要求必须匹配清单槽。CLI 的 `bind` 会验证所有 deployment 槽完整、文件内容及目标一致后才选择映射；保存候选的内部接口不代表允许选择不完整绑定。依赖不会从 PATH 猜测，也没有个人配置路径字段。

运行、认证和账号清理捕获独立的不可变绑定引用，每次使用核验原路径和原 hash。后来重新绑定不改变旧运行；捕获的空绑定不会补用当前绑定。保留旧引用所需的外部文件，避免原位覆盖；变化或缺失会明确失败。宿主回收不会删除管理员的原始外部文件。

`versions` 是发布契约，不是执行闸门。控制台启动之后对已配置的 deployment CLI 各运行一次 `version`：替换式最小环境、2 秒上限、超时即终止整个进程组，输出只用于提取第一个 semver 记号，原文（可能含授权地址等信息）不进入日志。观测版本落在白名单内记为一致，否则记为漂移；两者都只写日志（`VoxLoom plugin a1: cli version ...`），不改变 `dependencies.ready`、不阻塞连接与执行，也不参与绑定哈希——真正的边界仍是绑定中的 `sha256`。无法解析出合法 semver 时报告为「不可读」，绝不视为匹配。

内置包当前只钉住协议敏感的 `a1`（`0.2.72`）与 `dws`（`1.0.62`、`1.0.67`，数字员工两种 build 均受支持）；`github`/`gerrit`/`gitlab` 未声明即不探测。清单字节参与包 digest，所以修改 `versions` 必须同时提升插件 `version`：新包与旧包同级共存，既有部署不会自动采纳，仍需管理员 `bind` / `enable`。

## 最小目录包

下面是无需认证、没有命令的最小说明包；所有字段均为必填（`auth` 可以为 `null`）。示例清单可直接通过当前 `parsePluginDefinition` 校验，安装还会检查实际文件。

```text
hello-docs/
  plugin.json
  skills/usage/SKILL.md
```

`plugin.json`：

```json
{
  "id": "hello-docs",
  "version": "1.0.0",
  "hostApiVersion": 1,
  "display": {
    "name": "Hello Docs",
    "description": "说明包示例",
    "icon": "package"
  },
  "configFields": [],
  "auth": null,
  "capabilities": [],
  "skills": [
    {
      "name": "usage",
      "description": "阅读示例用法",
      "entry": "skills/usage/SKILL.md",
      "resources": []
    }
  ],
  "scripts": [],
  "commands": [],
  "dependencies": [],
  "credentialFormat": "hello-docs-v1"
}
```

`skills/usage/SKILL.md`：

```markdown
---
name: usage
description: 阅读示例用法
---

# Hello Docs

这是一个只提供用法说明的插件，不执行外部操作。
```

保存后先读取列表，再以返回的 `revision` 显式准入版本。对该示例可以使用 `enable --documents-only`；用户仍须在市场中安装，后续运行才按宿主准备结果获得 `hello-docs:usage` 索引及按需正文。

ID 和 Skill 名使用小写字母开头、后接小写字母/数字/连字符，最长 64 字符，不能使用产品 builtin 保留名。版本为 SemVer。资源路径必须为规范包内相对路径，不允许绝对路径、反斜杠、空段、`.`、`..` 或控制字符；包不得含符号链接、硬链接或预造的保留库存文件 `.voxloom-package.json`。所有声明的资源必须存在，包内依赖的 hash 与可执行位须符合清单。

## 有认证或命令的包

有认证需求时，把 `auth` 改为包含 `adapter`、`allowedAuthorizationOrigins`、`kinds` 的对象：适配器入口使用可加载的 `auth/adapter.js`，浏览器允许地址是无凭据的 HTTPS origin，步骤类型为 `browser_authorization`、`device_code` 或 `credential_input`。仅使用 `credential_input` 时允许地址可为空；该步骤只声明 label、description 和 expiresAt，由宿主密码输入框收集一次性输入，沿用会话所有权、步骤修订和过期检查。秘密不得加入 configFields。模块导出 `createAuthAdapter`，遵守宿主认证契约；连接后须验证真实身份才能激活。未连接时仍可解释已准入且准备好的说明。

`auth: null` 表示无需账号认证，也可声明命令；它不表示伪造一个“已连接”账号。此类命令保留空账号/凭据上下文，仍须通过个人安装授权、固定包与依赖、当前运行准备、命令绑定及执行环境检查。有认证声明的命令则还需要本轮捕获且仍有效的账号连接；之后登录不能给旧运行补发身份。是否可调用必须看实际宿主支持和本轮回执，不能仅凭清单判定。

每条 `commands` 声明 `alias`、`adapter`、`executable`、`platforms`；`executable` 指向声明为可执行的依赖 ID。命令适配器 JS 导出 `createCommandAdapter`，由宿主加载；业务子命令继续由 Agent 根据 Skill 或 CLI 帮助组合。适配器属于管理员信任的进程内代码，启动作用域契约不是 JavaScript 沙箱。

目录包必须自带无需源码 checkout 即可加载的 JS 适配器及全部必要模块和声明资产。发布前把 TS 和构建依赖编译或打包到交付目录，避免依赖宿主源码路径、开发机 `node_modules` 或现场下载；安装阶段不负责转译、构建或运行 scripts。`scripts` 是声明的运行资源，不是安装钩子。清单校验成功不等于适配器可加载或端到端运行已验证。

## 升级、保留与运行准备

相同 `id/version` 只能对应一个内容 digest，修改任何包内容都需新版本。先 `install` 新目录、为新版本准备和绑定依赖，再使用当前全局 `revision` 显式 `enable --version`。不存在隐式自动升级；新版本也必须兼容仍在使用或被保留的 `credentialFormat`，首版不隐式迁移账号格式。

后续新运行和新认证采用选定版本；进行中、等待回复或可恢复的运行以及活动认证保留原包、原绑定和原配置。旧包、脚本和 CLI 在相关运行、认证及账号清理引用释放并确认资源关闭后才可回收；缺失不能改用新版继续。全局停用/移除阻止新捕获，个人卸载仍立即撤销旧运行使用权。

公共产品说明对所有 Agent 可用；插件说明按当前发起人的安装关系独立发现，不写入 Agent 自选 Skills。实际正文只能从本轮已确认的固定资源按需读取，说明与执行权限分开。只读 Chat 可解释，不获得命令入口。Aerie 或远端执行器没有确认资源准备时不能声称就绪，父宿主有包不代表远端已部署。

当前原生命令桥仍限定为可信、已固定当前用户的共享本机执行目标；专用/远端目标不因此取得父宿主凭据。插件安装不提供多用户隔离，也不额外授予 shell、网络或写入权限。只有实际工具和运行回执能确认可执行能力。

## Gerrit

Gerrit 包随 VoxLoom 内置，使用现有插件市场、个人安装与群共享账号机制。它通过用户名和 HTTP token / HTTP password 连接任意配置的 HTTPS Gerrit 实例，支持部署路径；连接时调用 `accounts/self/detail` 校验真实账号。普通配置只保存 `baseUrl` 和 `username`，token 经密码框写入该账号代次的私有凭据目录。配置修改后重新连接才会切换实例；进行中的任务仍使用捕获的连接。

管理员为 Gerrit 的 `cli` 依赖绑定独立 Bun 可执行文件（建议与构建使用的 Bun 版本一致，当前验证为 1.3.14）。插件自带编译后的 `scripts/cli.js`，运行不需要源码或 node_modules。首次引入内置包时可以配置：

```text
VOXLOOM_GERRIT_BINARY=<独立 Bun 可执行文件的规范绝对路径>
VOXLOOM_GERRIT_SHA256=<该文件的 SHA-256>
```

这里的运行时必须是独立 Bun，不能填写编译后的 VoxLoom 二进制。缺依赖时市场仍提供说明；管理员随后按前述 `bind` / `enable` 流程绑定并启用。既有部署不会因环境变量变化自动重绑。内置包由 `scripts/build-plugin-packages.ts` 打包，无需从源码目录安装；该脚本输出的是宿主不可变存储，外部分发须仅导出清单和声明资产，不得包含保留的 `.voxloom-package.json` 库存文件。

用户安装后保存实例地址与用户名，点击「连接账号」，从 Gerrit Settings → HTTP Credentials（旧版 HTTP Password）生成并填写 token。登录与业务请求要求 HTTPS，固定连接地址且拒绝重定向。断开删除本地连接；远端 token 不自动撤销，可在 Gerrit 设置中手动删除。

原生命令 `gerrit api <endpoint> [--method GET|POST|PUT|DELETE] [--data JSON]` 提供通用 REST 能力；endpoint 省略 `/a/`，默认 GET，写操作显式指定方法。查询、变更详情、文件差异、评审、投票和提交等由 Gerrit 实际权限决定。输出移除 XSSI 前缀并序列化为 JSON，单次响应上限 4 MiB、请求超时 60 秒，不自动重试。Git push 仍使用原有 Git 工作流。完整示例见插件的 `gerrit:usage` Skill。

协议参考：[Gerrit REST API](https://gerrit-review.googlesource.com/Documentation/rest-api.html)。

## GitLab

GitLab 内置插件使用绑定账号的 access token 和 HTTPS 实例地址，支持 GitLab 相对部署路径；连接与检查通过 `/api/v4/user` 验证身份。普通配置只保存地址，token 通过密码输入保存到账号私有凭据目录，断开删除本地凭据，服务端 token 需自行撤销。实例配置变更后重新连接才会生效。

首次引入时可设置 `VOXLOOM_GITLAB_BINARY`（独立 Bun 的规范绝对路径）和 `VOXLOOM_GITLAB_SHA256`；依赖、后续绑定和固定版本机制与 Gerrit 一致。命令 `gitlab api <endpoint> [--method GET|HEAD|POST|PUT|PATCH|DELETE] [--data JSON]` 使用绑定实例 `/api/v4/` 下的相对路径，返回 `data` 和分页信息。插件提供通用 REST 能力，权限取决于 token，拒绝跨实例地址和重定向；请求超时 60 秒、响应上限 4 MiB、JSON 输出上限 850,000 字节。请求不自动重试，写入结果未知时先读取外部状态核对。
