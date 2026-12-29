# Open Artifacts（默认内置）

Flybots 的引擎（VoxLoom）出厂内置 [Open Artifacts](https://github.com/openartifactsai/open-artifacts)
skill：让 Agent 在本机制作幻灯片、设计稿、白板、数据看板、文档、表格和动画短片，产物存成本机文件夹，
在浏览器里打开、直接修改、评论和导出。默认启用，无需手动安装。

## 它是怎么工作的

- 内嵌的是上游 npm 包 `@openartifactsai/cli@0.40.3` 的官方 light-launcher skill（SKILL.md +
  `scripts/open-artifacts.mjs` + `reference/`），随 VoxLoom binary 一起编译分发，宿主规则段按
  Flybots 改写，其余正文与上游一致。
- 引擎每次准备 Run 的 skill scope 时把它落盘到数据目录 `host-skills/open-artifacts/`
  （幂等：内容一致不重写；被篡改会按内嵌版本恢复），并注册进 Runtime 的 skill 发现，
  `skill.search` / `skill.load` 即可找到 `open-artifacts`。所有运行入口（对话、个人任务、
  coding、定时任务）共用这一条链路。
- **daemon 按需启动**：skill 的 launcher 在首次调用时自动拉起本地 daemon，空闲 30 分钟自退；
  宿主不常驻、不主动杀。编辑页在 `http://127.0.0.1:<port>/a/<id>`。
- **runtime 首次使用时下载**：launcher 会从 npm registry 下载钉死的 0.40.3 runtime
  （压缩约 39 MB，落盘约 114 MB，sha512 校验）到 `<数据目录>/open-artifacts/runtime/`。
  需要联网和 Node.js ≥ 22.18；Node 缺失或过旧时该命令报错，不影响 Flybots 其他功能。
- 产物默认保存到 `~/OpenArtifacts/<project>/<slug>`，可通过
  `open-artifacts config set artifactsLocation home|workspace` 调整（见 SKILL.md）。

## 关闭方法

两条开关，环境变量优先：

1. **环境变量**（对单次进程生效）：
   - 引擎侧：`VOXLOOM_OPEN_ARTIFACTS=0` 关闭、`=1` 强制开启；
   - Flybots 应用侧：`FLYBOTS_OPEN_ARTIFACTS=0/1`，会转成上面的变量传给打包引擎。
2. **配置文件**：
   - Flybots：应用 settings.json 加 `"openArtifacts": {"enabled": false}`；
   - VoxLoom 数据目录：`settings.json` 加 `"openArtifacts": {"enabled": false}`
     （也可通过管理台 `PATCH /api/admin/v1/settings` 修改，每次 Run 即时生效）。

关闭后不安装、不注册、不启 daemon；已落盘的 skill 副本会被移除。已下载的 runtime 与已有产物
不会被删除（需要时手动清理 `<数据目录>/open-artifacts/` 与 `~/OpenArtifacts/`）。

## 统计与隐私

上游有匿名统计功能，Flybots 默认**双层关闭**：

1. 首次安装时在 `<数据目录>/open-artifacts/settings.json` 写入 `{"statistics": false}`；
   该文件已存在则**永不覆盖**（你自己的选择保留）。
2. SKILL.md 强制每次 CLI 调用带 `OPEN_ARTIFACTS_STATISTICS=off OPEN_ARTIFACTS_RUNTIME_UPDATE=off`
   前缀，daemon 由此继承，后台 runtime 更新检查也一并关闭。

Open Artifacts 的 home 放在引擎自己的数据目录里，与本机其他 app 的共享 daemon 隔离，
统计默认值不会被别的宿主翻转。没有任何默认上传数据或需要账号的行为；模板市场列表按需从
GitHub 拉取（纯下载，不上报）。

## 许可归属

内嵌文件来自 `@openartifactsai/cli@0.40.3`（Apache-2.0），上游 LICENSE 与 NOTICE 随 skill
一起分发（`skills/open-artifacts/LICENSE.txt`、`NOTICE.txt`）。SKILL.md 的宿主规则段
（"Flybots' rules"）按本宿主改写，launcher 与 reference 文档与上游逐字节一致。