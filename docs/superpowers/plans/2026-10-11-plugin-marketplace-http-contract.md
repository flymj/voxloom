# 个人插件市场 HTTP 契约

本文件固定 Task9 服务端与 Task10 并行客户端的 JSON 协议，属于已批准实施计划的接口细化。所有权、cookie/Origin/account marker、异步复核及 no-store 沿用主计划，不增加功能。

## 目录

`GET /api/auth/v1/plugins` 返回裸 `PluginCatalogItem[]`，每个合法插件 ID 一项。

```ts
type PluginCatalogItem = {
  id: string;
  display: { name: string; description: string; icon: "package" | "code" | "office" };
  availability: {
    global: "enabled" | "documents_only" | "disabled" | "removed";
    dependencies: { ready: boolean; reason: string | null };
    execution: { supported: boolean; reason: string | null };
  };
  installation: {
    pluginId: string; installed: boolean; revision: number;
    installedAt: number | null; removedAt: number | null;
    config: Record<string, string | boolean>;
  };
  account: PersonalAccountView | null;
  activeAuthSessionId: string | null;
  authKinds: ("browser_authorization" | "device_code")[];
  configFields: PluginConfigField[];
};
```

`PersonalAccountView` 使用 `src/accounts/personal-tools/model.ts` 的确切结构与既有字段边界，provider 为通用合法 ID；界面不显示内部 generation、runtime 协议细节。`PluginConfigField` 使用 `src/plugins/model.ts` 的 text/boolean/select 联合类型及 key/label/required/default/options；select 至少一个选项，值不重复，default 必须为其中一项。客户端独立声明结构与纯解析器，不导入服务端运行时代码。

可用性语义：

- `enabled`：明确全局选定且准入执行；`documents_only`：只准入说明，尚未准入执行；`disabled`：可见但未准入；`removed`：仅当前用户保留状态所需的管理项。按注册表显式标志产生，不因依赖修复自动提升准入。
- dependencies 表达选定内容的实际依赖情况；execution 只表达现有执行环境/桥支持，两者不合并。reason 为最多 64 字符的固定安全代码（`^[a-z][a-z0-9_]{0,63}$`），成功时为 null，失败时非空；不能使用包含路径的 registry 异常文本。未知代码在 UI 显示固定通用说明。
- 可见插件允许个人安装，不自动登录；removed 不允许新安装。连接账号需 installed、global=enabled、dependencies.ready、authKinds 非空；execution.supported 不阻止在父宿主连接账号。docs-only 显示可读说明与执行未就绪的真实状态。
- 无认证插件 authKinds=[]，安装后主操作为管理/配置。保留账号的检查与断开不被个人卸载或全局维护挡住；服务端仍按实际维护资源核验。activeAuthSessionId 只来自当前用户的 liveAuthSession，目录不携带链接/验证码/challenge。
- 无实际绑定时 account=null，不把合成空账号当保留绑定。所有重复 pluginId/provider/sessionId 必须与父项、请求及会话匹配。移除项的资料由保留的确切包提供；失效/缺资料保持简短管理状态，不能选任意新版代替清理资源。

## 请求与响应

| 方法 / 路径 | 正文 | 成功响应 |
| --- | --- | --- |
| PUT `/api/auth/v1/plugins/:id/installation` | `{installed,expectedRevision,idempotencyKey}` | PluginCatalogItem |
| PUT `/api/auth/v1/plugins/:id/config` | `{config,expectedRevision}` | PluginCatalogItem |
| POST `/api/auth/v1/plugins/:id/auth` | `{}` | PluginAuthSessionView |
| POST `/api/auth/v1/plugins/:id/check` | `{}` | PersonalAccountView |
| DELETE `/api/auth/v1/plugins/:id/account` | 无正文 | PersonalAccountView |
| GET `/api/auth/v1/plugin-auth-sessions/:sessionId` | 无正文 | PluginAuthSessionView |
| DELETE `/api/auth/v1/plugin-auth-sessions/:sessionId` | 无正文 | 204 |
| POST `/api/auth/v1/plugin-auth-sessions/:sessionId/input` | `{stepId,expectedRevision,value}` | PluginAuthSessionView |

正文严格拒绝额外 owner/userId 等字段。config 是完整映射替换，不是 PATCH；安装初始 revision=0 合法。安装幂等结果可能是历史响应，安装/配置后刷新目录；409 或网络结果未知时重读，不能自动重启登录或重发认证输入。会话开始可用 201，其他非空成功响应 200；客户端接受合法成功状态并严格解析。

`PluginAuthSessionView` / step 使用 `src/plugins/auth-contract.ts` 的确切字段和七种状态。浏览器步骤 authorizationUrl/acceptsCallback；设备步骤 verificationUrl/userCode/可选 verificationUriComplete；每步 id/revision/expiresAt。重开面板读取目录中的同一 activeAuthSessionId；失效 ID 只刷新目录，不自动 authorize。面板关闭只取消本地请求/轮询，显式取消才 DELETE；切换用户/路由/插件及同会话步骤变更都隔离过期响应并 scrub 旧输入。

## 有界解析

服务端与客户端均严格拒绝未知字段、重复 ID/key、错误类型和超限数据，不截断或丢弃项目来假装成功。最多 256 个目录项、64 个配置字段/键、256 个 select 选项、256 项账号 capabilities、2 个不重复 authKinds。配置 key 与插件 ID 沿用既有格式；展示、字段、选项、配置字符串最多 4096 字符，普通文本按已有 manifest 语义保留内容，不套用身份字段的控制字符过滤，也不静默删除换行。配置写入允许 LF/CR/tab，仍保留其余既有类型、键、长度和非法字符校验；文本编辑器必须能往返保存多行内容。身份/能力字段保留现有 control-validation 的边界。时间戳、generation 和 revision 均为非负安全整数，step revision 为正数。ID 沿用合法插件标识或规范 UUID，不混用。

认证 URL 最多 8192 字符，设备码最多 256，input value 最多 16384；auth errorCode 最多 64 字符且使用固定代码。客户端链接只接受无凭据、无控制字符的 HTTPS URL；宿主保留允许 origin 的最终校验，界面不用解析 provider-specific URL。回调输入仅作为有界文本提交，绝不自行 fetch。配置不接受 secret 字段类型或 HTML/JS。

超出公开目录/元数据上限时明确拒绝并给安全错误，不静默截断；不因此改写已存插件或其内容 digest。Task9/10 用相同边界样例验证两端契约。
