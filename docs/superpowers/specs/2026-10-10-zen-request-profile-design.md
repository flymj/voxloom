# 代理调用保留 OpenCode Zen 请求适配身份

日期：2026-10-10。状态：2026-10-11 已实现并完成独立审查；验证结果见 [实施记录](../../verification/2026-10-11-zen-request-profile-receipt.md)。

源码基线：VoxLoom `9830311`；Flyclaw Runtime `e2113b40`。

## 目标

Agent 选择 Zen 模型后，无论直连、共享代理，还是 Executor 的私有模型代理，Runtime 都能使用已有的 Zen 请求适配。代理连接地址和凭证继续由宿主提供；Executor 不需要知道真实上游 URL 或上游密钥。

成功标准是最终上游收到正确的请求，而不只是某个判断函数返回 true：Zen 的请求头、session、流式请求、工具名称及无工具轮次的 stub 都要经过完整代理链。

## 已确认的断点

1. `zenFreeTierShapeActive` 只检查 `provider.base_url`。共享 provider 的 URL 是 `/p/<provider>`，私有 Executor provider 的 URL 是 `/u/<grant>`，都会被判断为非 Zen。
2. 私有 Executor provider ID 会改成 `private:<runRef>`；共享 provider 也可能因同名冲突改名，因此不能恢复成按 provider ID 判断。
3. `applyZenFreeTierHeaders` 内部还有一次 URL 判断。只修改外层激活条件，会出现工具已经适配、请求头仍未适配的情况。
4. Executor relay 和 Console LLM proxy 的白名单都会过滤 `User-Agent`、`x-opencode-session`。
5. 工具 aliases 直接读取 model store snapshot。仅在连接回调中增加信息，不能保证它和 gateway 一致。

## 配置契约

在 provider 元数据中增加：

```ts
type ProviderRequestProfile = "standard" | "opencode-zen";

interface ProviderMetadata {
  request_profile?: ProviderRequestProfile;
}
```

语义固定如下：

| 值 | 行为 |
| --- | --- |
| 缺省 | 从原 provider 配置的 URL 推断，兼容现有直连配置 |
| `standard` | 明确使用普通请求构造，不启用 Zen 适配 |
| `opencode-zen` | 明确使用 Zen 适配，传输 URL 可以是本地代理 |
| 非法显式值 | 报配置错误，不回退为 URL 推断 |

推断复用现有 Zen URL 规则：`opencode.ai` 或 `www.opencode.ai` 的 `/zen/v1`；排除 `/zen/go/v1`。不新增 `-free` 模型名称判断，保持现有适配范围。

新增的宿主管理配置始终写入 `standard` 或 `opencode-zen`。上游从 Zen 改为 Go 或其他服务时必须写入 `standard`，不能仅省略字段而留下旧值。

Runtime 的 provider upsert 接受可选 `request_profile`：有值时严格校验并更新，未提供时保留已有值。使用 `standard` 显式关闭，无需增加 null 清除语义。校验在凭证写入之前完成。

配置示例：

```json
{
  "providers": {
    "private:run-example": {
      "base_url": "http://127.0.0.1/u/grant-example",
      "api_format": "openai",
      "request_profile": "opencode-zen"
    }
  }
}
```

`request_profile` 是请求构造元数据，不授予模型、网络或工具权限，也不从模型生成的内容中读取。

## Runtime 改动

在 `agent-core/src/llm-gateway/provider-request-profile.ts` 集中定义类型、严格解析、URL 推断及有效 profile 解析，并从 `llm-gateway/index.ts` 导出，供 VoxLoom 复用。Zen URL 解析放在该模块；现有 `isOpencodeZenUrl` 保留兼容导出，避免 profile 解析与请求适配模块循环依赖。

`routes.ts` 先基于原 provider 元数据解析有效 profile，再应用 `ModelProviderConnection` 对 `baseUrl` 和 `apiKey` 的覆盖。连接回调不增加另一份 profile 来源。解析后的 `ModelProviderConfig.request_profile` 保持有效值，工具 snapshot 则用同一个 helper 解析持久化字段。

| 文件 | 修改内容 |
| --- | --- |
| `llm-gateway/model-config.ts` | 扩展 provider 类型、构造器和 `providerFromDict`，保留并校验 profile |
| `rpc-server/handlers.ts` | `runtime.config.upsert_provider` 原样传递字段，保留“未提供”的区别 |
| `rpc-server/model-config-write.ts` | `configUpsertProvider`、`mergeProviderRow` 校验、写入、保留 profile |
| `llm-gateway/routes.ts` | 在传输连接覆盖前解析 profile |
| `llm-gateway/zen-free-tier-shape.ts` | 激活条件、请求头 helper、工具 aliases 统一按有效 profile 判断；移除 header helper 对最终传输 URL 的第二次拦截 |
| `llm-gateway/gateway.ts` | stub tools 和请求头使用同一有效 profile |
| `llm-gateway/wire-protocol-probe.ts` | probe 的 stream、stub、headers 使用 profile，并将有效 profile 加入并发 probe 去重键 |
| `rpc-server/provider-discovery.ts` | 独立的 provider 解析路径同样在 URL 覆盖前保留 profile |

`agent-run/governed-assembly.ts` 继续通过 `zenFreeTierToolAliasesForModel` 读取 provider snapshot，不再引入第二套判断。现有 JSON provider 字段可保留，无需数据库迁移或改变配置文件 schema version。

## VoxLoom 改动

配置文件使用 `request_profile`；TypeScript 宿主类型和 Executor wire 使用 `requestProfile`，在边界明确转换。

### 共享模型

- `src/config/provisions.ts`：为非敏感的 `SharedProviderProvision` 增加 profile；`sharedProviderView` 在隐藏真实 URL 前，根据原 `ProviderProvision.baseUrl` 生成 profile。已脱敏的共享配置保留此字段。profile 参与现有 digest，使类型改变触发同步。
- `src/accounts/provision-applier.ts`：tenant provider upsert 明确写入 profile，同时保留代理 URL；共享 catalog row 写入已知的 `api_format`。
- `src/executor/link-server.ts`：`buildExecutorModelConfig` 及严格 schema 同时保留共享 provisions 的 `requestProfile` 和 runtime provider 的 `request_profile`，不能在脱敏时丢掉它。
- `src/accounts/provision-connection.ts`：继续只替换代理地址和凭证，不覆盖或重新推断 profile。

### 私有模型

- `src/accounts/private-model-route.ts`：对所有者的完整原 provider 元数据调用同一个有效 profile helper（显式字段优先，缺省时根据真实上游 URL 推断），生成 `requestProfile`，纳入 `PrivateModelRoute` 和解析后的上游信息。不能仅检查 URL 而覆盖所有者的显式值。
- `src/accounts/personal-tools/service.ts`：构造 dispatch 时带上已解析的 profile。
- `src/executor/link-server.ts`：扩展宿主 dispatch 类型、`privateModel` 严格 schema 和发送 payload。
- `src/executor/executor-main.ts`：`registerPrivateModel` 将 profile 写入 `private:<runRef>` provider；仍使用 `/u/<grant>` 地址，catalog 保留已知 `api_format`。

完整数据流：

```text
原上游 provider 配置
  → 宿主解析 requestProfile（显式值优先，缺省时推断 URL）
  → 共享配置 / 私有 dispatch
  → Executor provider.request_profile
  → Runtime 解析 profile
  → 覆盖传输 URL、凭证
  → 按 profile 构造请求
  → relay → Console proxy → 上游
```

## 代理转发

- `src/executor/model-connection.ts`：在现有白名单上增加 `User-Agent`、`x-opencode-session`，原样保留 Runtime 生成的值。relay 不需要知道真实上游。
- `src/admin/llm-proxy.ts`：根据该 `/p` 或 `/u` 路由解析出的原上游配置确定有效 profile。共享配置没有显式 profile 输入，按 root 上游 URL 推断；私有配置使用完整 provider 元数据并遵循显式值优先。仅有效 profile 为 Zen 的路由转发上述两个额外请求头；仍由 Console 注入上游凭证。
- Console 解析真实上游时，私有 grant 中记录的 profile 必须与当前原 provider 元数据解析出的有效 profile 一致；不一致返回固定的 `model_request_profile_mismatch`，重新准备模型路由后才能继续。
- 对共享路由，Zen 目标要求同时收到 Runtime 生成的 Zen UA（当前 `opencode/1.18.30`）和符合 `ses_` 格式的 session；普通目标若收到任一 Zen 适配特征则拒绝该请求，避免上游类型已变化却继续发送旧的适配请求体。UA 和 session 的验证复用 Runtime 的常量及格式定义，不再复制一套版本字符串。此检查仅验证请求构造是否一致，不用于授权或选择目标。

为了在不访问外网的情况下验证最终请求，给 Console proxy 增加内部、可选的上游 `fetch` 注入点，默认仍为正常 `fetch`。测试配置保留真实 Zen URL，由注入传输捕获最终请求。

## 协议、探测和升级边界

Executor 的 schema 是 strict；新增字段即使是 optional，也不能让旧 Executor 接受带有它的新 payload。本次同步升级 Console 和 Executor，将 host-internal `LINK_PROTOCOL_VERSION` 从 1 提升到 2，使不匹配在握手阶段失败。保留旧磁盘配置的缺省推断，不静默删除 profile 重试。

代理按已配置格式限制 completion 路径。本次对所有下发的模型持久化已知 `api_format`，避免在代理上盲目尝试另一种格式。Runtime 的直接协议探测仍需使用正确 profile。

Executor relay 当前只收 POST，Console 的模型列表接口返回本地列表。此次不扩大 relay 的 GET 能力；经 Executor 调用 discovery 的现有限制单独处理，不能将其当作已经修复。直接 discovery 的 profile 构造属于本次范围。

## 验证

优先写能复现当前断点的测试，再修改实现：

1. **Runtime 契约**：profile 的读写、保留和严格校验；缺省 URL 推断；显式 standard；代理 URL + Zen profile；连接覆盖不丢 profile；非法值不写入凭证。
2. **下发链路**：共享 provider 改名和私有 `private:<runRef>` 都保留 profile；Zen → Go 同步为 standard；严格 wire schema 接受合法值、拒绝非法值；版本不匹配在握手失败。
3. **最终请求**：共享 `/p`、私有 `/u` 各跑一次 `Runtime → relay → Console proxy → 捕获传输`。检查 URL 仍指向代理、上游请求含正确 UA/session、stream、stub；带工具轮次的 aliases 能逆映射回 Runtime 工具。
4. **回归**：普通 provider、Go、token 更新、代理移动、私有 grant 撤销保持原行为；profile 与真实上游不匹配时不发送请求。

沿用现有 `zen-free-tier-shape.test.ts`、`gateway.test.ts`、`wire-protocol-probe.test.ts`、`model-config-write.test.ts`，以及 VoxLoom 的 `provisions.test.ts`、`provision-proxy-binding.test.ts`、`executor-link-server.test.ts`、`executor-link-protocol.test.ts`、`personal-executor-routing.test.ts`、`llm-proxy.test.ts` 等测试位置。

完成针对性测试后运行两个仓库各自要求的检查；VoxLoom 必须通过 `bun install --frozen-lockfile` 和 `bun run verify`。运行时改动会进入发布二进制，需编译验证新的 Console 与 Executor 组合。测试不调用真实 Zen 模型。

## 实施顺序和提交

1. Runtime profile 契约、统一解析和适配入口。
2. VoxLoom 共享、私有模型的 profile 下发及协议版本。
3. 两级代理转发、profile 一致性校验与本地完整链路测试。
4. 两仓验证，重新构建包含新版 Runtime 的 VoxLoom 二进制。

保留 VoxLoom 已有的 `src/admin/console/generated.ts` 未提交修改。提交只包含本任务文件；按各仓库自己的发布约定处理。VoxLoom 的落地提交必须分别落到 `alibaba/master` 与独立历史的 `origin/main`，不能向两个 remote 推送同一 SHA。部署另行执行，不将本设计评审视为部署授权。
