# Handoff — 部署后钉钉 run 全部失败：`Knowledge scope is invalid or unavailable`

Date: 2026-09-29 13:2x CST
Deployed triple: voxloom `5410206` + flyclaw-runtime `15d85c19` + aerie `425ebca2`
（部署本身成功：`deploy-remote.sh` EXIT=0，六步全过，二进制溯源与发布闸门见文末）
Symptom owner: 本机（Qoder 会话）已完成取证到"失败点区间"，未定位到具体 `fail()` 调用点
Next: 你在远端 `30.21.200.104 (sh01t-swu34)` 直接 debug

## 用户可见症状

钉钉里对绑定了受管知识库的 Agent 发消息，卡片最终显示：

```
这一轮没答完。请再发一次，或把问题说具体一点。
```

重发同样失败。文案常量在 `src/dispatch/stream-delivery.ts:23-24`
（`RECOVERABLE_FAILURE_CONTENT`），发出点在 `StreamDelivery.finish()` 第 312-319 行：
`deliverable === false` 时走 `publicReplyText(run)`，而 `run.resultText` 为空且
status 非 `completed`/`partial` 时就返回这句。**所以它只是表象，真因是 run 没走到完成态。**

## 已确认的证据链（全部来自远端 registry / scope 库）

1. `registry.sqlite` → `runs` 表，最近两条：

   ```
   [09-29 13:12:16] status='failed'  runtime_run_id='unavailable:337526f8-…'
                    client_request_id='voxloom:337526f8-…'  result_text=''
                    error_text='Knowledge scope is invalid or unavailable'
   [09-29 13:15:52] status='failed'  runtime_run_id='unavailable:9a24b96f-…'
                    client_request_id='voxloom:9a24b96f-…'  result_text=''
                    error_text='Knowledge scope is invalid or unavailable'
   ```

   对应 `inbox` 行 `status='completed'`、`attempts=5` —— dispatcher 重试 5 次同样失败后
   放弃并投递了兜底文案。**用户重发不会自愈。**

2. 同表里部署前的 run 是好的：

   ```
   [09-29 11:37:10] status='completed' … disposition='accepted'
   [09-29 11:39:31] status='completed' … disposition='accepted'
   ```

   那两条跑在 9-27 的旧二进制上（无 per-Run 知识作用域硬要求）。
   → **这是本次发布引入的回归，不是数据坏了。**

3. `message_effects`：两条失败 run `card_state='finalized'`、`output_disposition='none'`、
   `provider_sequence=1`、content 即兜底文案。即没有任何模型输出投影到达卡片。

4. 作用域协调器的持久化库 `/home/flymj/.voxloom/data/run-knowledge-scopes.sqlite3`
   （mtime 13:15）有 **2 行**，且 `selection_json = NULL`：

   ```
   capture_json = {"kbIds":["kb_13bb49a548364196b6ac2c19b7be4340",
                             "kb_ff11db8a8c9e4f1e9a6043c68dc891fd"],
                   "webAccessEnabled":true}
   ```

   各账号目录 `data/users/*/run-knowledge-scopes.sqlite3` 均 0 行。

   这 2 行把失败点夹在了一个区间里（见 `src/knowledge/run-knowledge-scope.ts`
   `prepareFresh`）：capture 行的 INSERT 发生在
   `const live = authority(key.identity); if (live === null) return fail();`
   **之后**，所以协调器启动成功、`authority()` 也没返回 null；而 `selection_json`
   仍为 NULL，说明失败发生在 INSERT 之后、最终 UPDATE 之前。

## 失败点区间（prepareFresh 内，INSERT 之后）

按代码顺序，候选 `fail()`/抛错点：

1. `assertAuthority(key.identity, capture.kbIds)` —— 纯本地复查，INSERT 前后 authority
   翻转才会中，概率低。
2. `capture.kbIds.length > 0` 分支（**本例必走**，kbIds=2）：
   - `proxy.issueScope(grant)` —— 本地 scope server 发 token；**需要活的 KnowLoom 连接**
     才能服务这 2 个受管 KB。
   - `knowloomMcpServerConfig(proxy.url, issued.token)` + `adapter.upsert(serverId, …)`
     —— Runtime RPC `runtime.coding.upsert_mcp`。
   - `adapter.inventory([serverId])` —— Runtime RPC `runtime.coding.mcp_status`，
     返回值要过 `inventoryRows()` 的**严格**形状校验
     （`flyclaw.runtime.mcp-inventory.v1`、`complete:true`、`total===servers.length`、
     行字段白名单、`available ⇒ enabled && status==='connected'`）。
   - `if (serverId && !inventory.some(row => row.id === serverId && row.run_scoped && row.available)) fail();`
     —— 即 Runtime 没把这个 run-scoped server 报成 available（连不上 scope proxy 就会这样）。
3. `prepare` 外层 `catch { return fail(); }`（约 340 行）——**会把真实错误吞掉**，
   这就是为什么 error_text 只有一句通用文案。

## 头号嫌疑（未证实）：远端没有 KnowLoom endpoint

`src/knowledge/endpoint.ts`：无 `settings.json` 的 `knowloomMcpUrl`、也无
`<root>/knowloom/endpoint.json` 时，连接解析为 `{ url: "", token: null }`。
早前一次 `ls /home/flymj/.voxloom/data/` 的输出里**没有 `knowloom/` 目录**
（只有 `knowledge-scope-grants.sqlite3`）。若确实两者皆无，则 kbIds>0 的 run
必然在 issueScope/inventory 处失败，与观测完全吻合。

**这一步我没能最终证实**（`settings.json` 内容与 grants 库内容没取到，本地 ssh 间歇性
EBADF 断了两次）。现成取证脚本：`/tmp/remote-scope-forensics.sh`（本机），
`bash -c 'ssh flymj@30.21.200.104 bash -s' < /tmp/remote-scope-forensics.sh` 即可跑，
它会打印 grants 库行、endpoint 存在性、settings 键、以及 registry 里 KB 绑定来源。

区分 2 与 3 的快捷办法：看 `knowledge-scope-grants.sqlite3` 里有没有这 2 个 scopeId
的 grant 行。**有 grant ⇒ issueScope 成功 ⇒ 死在 upsert/inventory/available 检查；
无 grant ⇒ 死在 issueScope（即 KnowLoom 连接）。**

## 远端 debug 的环境坑（都是这轮实测出来的）

- **日志不在 journald。** unit drop-in `~/.config/systemd/user/voxloom.service.d/logging.conf`
  把 stdout/stderr 都 `append:` 到 `~/.voxloom/data/serve.log`。`journalctl --user -u voxloom`
  是 0 行。
- **serve.log 不记单次 run。** 只有连接生命周期（`connect success` / `VoxLoom stopped`）
  和少量结构化事件（如 `dingtalk_inbound_media`）。run 级取证只能查
  `registry.sqlite` 的 `runs` / `inbox` / `message_effects` 和两个 scope 库。
- 时区：serve.log 是 UTC（`Z` 后缀）；registry 的时间列是 epoch 毫秒；CST = UTC+8。
  13:15 CST = 05:15 UTC。
- `doctor --json` **退出码 1 是设计内的**（存在非发布诊断时），`deploy-remote.sh` step 5
  显式容忍并改为硬断言发布关键字段。别把 exit=1 当部署坏了。
- **回滚到 `voxloom.previous` 已不可能**：registry 已迁到 schema 53，旧二进制
  `exit=2 unsupported registry schema version 53`。要退必须连
  `~/.voxloom/data/backups/deploy-20260929-13…` 的 DB 快照一起退。
- 本机（Qoder 会话）到这个远端的 ssh 间歇性 `Bad file descriptor`；套一层
  `bash -c 'ssh …'` 或 `env -i … ssh …` 就正常。你在自己终端里应该不受影响。
- 部署机磁盘 101G 空闲、服务 `NRestarts: 0`、控制台 47821 与 workbench 47823 均 200。
  服务本身是健康的，坏的只是带受管 KB 的 run。

## 修的方向（诊断确认后选，别先动手）

- 若确认是缺 KnowLoom endpoint：这是任务 #50（个人知识库闭环）的部署面问题——
  要么在远端把 per-account KnowLoom 服务立起来并写 `endpoint.json`，要么产品上决定
  "配置了 KB 但没有服务侧" 时该怎么办。注意 AGENTS.md 规定 VoxLoom 不得自己拉起 KnowLoom。
- 若是 Runtime inventory 形状/available 问题：那是 VoxLoom `5410206` 与 Runtime
  `15d85c19` 之间的契约不一致，改一边并在隔离树重跑 verify 后再部署。
- **不要**把 `fail()` 改成静默降级（丢掉 KB 继续跑）。fail-closed 是刻意设计，
  `tests/.../run-knowledge-scope.test.ts` 有断言守着"未解析/冲突即硬失败"的哲学；
  静默丢知识会让 run 以为自己查过库。

## 处置结果（2026-09-29 13:4x）

根因由远端 debug 确认，与上文"头号嫌疑"不同：**不是缺 endpoint，而是服务侧版本
skew**。`settings.json` 有 `knowloomMcpUrl=http://127.0.0.1:8100/mcp/`、8100 活着
（`knowloom-mcp.service`），grant 行也在（issueScope 成功）；死在
`if (serverId && !inventory.some(row => row.id === serverId && row.run_scoped && row.available)) fail()`
——上游 KnowLoom 0.2.3（Sep-22 进程）忽略 `response_format:"json"`，对 `list_kbs`
回 markdown 表格，scope proxy 的 `parseCatalog` 要求严格
`{schema:"knowloom.kb-list.v1", status:"completed", knowledge_bases:[…]}`，
`JSON.parse(markdown)` 必抛 → deny → Runtime initialize 失败 → available=false →
fail-closed。两个 kbId 其实都在目录里。旧二进制能跑是因为它不走 per-Run scope。

已执行：

1. 远端 `~/knowloom`（editable 安装源）由用户本人从 `6739a4c` 推进到 `1f9dc49`
   （含 `d6bf1ee`，0.2.4，实现新契约）。**注意**：此前那 4 个 query 管线脏文件
   （recipe/answerer/query_rewrite/self_review）未进任何提交——被 reset 摘掉的
   `f4233ea` 只含 skill 安装器 3 个文件，stash 0 条；该 WIP 在远端 git 已不可恢复。
2. `systemctl --user restart knowloom-mcp.service`：pid 2171738 → 2156296，加载 0.2.4。
3. 契约探测绿：`list_kbs` 带 `response_format:"json"` 返回
   `schema=knowloom.kb-list.v1 status=completed kbs=19`，两个目标 kbId 均在目录。
4. 部署闸门补洞：新增 `scripts/knowloom-contract-probe.sh`，作为
   `deploy-remote.sh` 的 **step 2/7**（push/pull/restart 之前）在目标机运行。
   绑了受管知识却无 endpoint → exit 2；endpoint 违反契约 → exit 3（打印响应头部
   证据并提示升级 KnowLoom）；无知识在用 → skip。已红绿验证：对回 markdown 的
   stub 上游 exit 3、对"绑了 KB 但无 endpoint"的数据目录 exit 2、对升级后的真
   远端 exit 0。提交 `5b312ad`（alibaba/master）/ `7de5ef1`（origin/main），两线
   树哈希一致 `2750dcf6`。

已闭环：13:55:29 的真实钉钉 run `status='completed'`（回答内容引用了受管 KB 检索结果），
scope 库新增行 `run-knowledge-188edb022d…` 的 `selection_json` 非 NULL。两条历史失败行
保持 NULL 符合设计（失败过的 attempt 不得变成可用）。

fail-closed 语义全程未被破坏，`fail()` 未改。

## 附：本次部署的验证状态（供对照）


- 本地隔离树（voxloom 5410206 + runtime 21edc3aa + aerie 6dd532e4）：
  `bun test` 4088 pass / 0 fail / 2 skip / 5 todo；typecheck 双通过；compile 通过；
  `smoke:compiled` `"status":"passed"`。
- 部署后远端 `doctor --json`：`binaryMode: compiled`、
  `voxloomSourceRevision: 5410206…`、`runtimeSourceRevision: 15d85c19…`、双 dirty=False；
  `pathFirewall: passed`、`issues: 0`、coding/intake `eventSchemaSupport: ready`、
  `projection.lag: 0`、`divergenceCount: 0`、`legacySenderState: disabled_for_protocol_v3`、
  `providerPresentationCapability: verified`、`aerieContractCompatible: true`。
- 即：**构建、溯源、发布闸门全绿；坏的是"带受管 KB 的 run"这条业务路径**，
  门禁里没有覆盖到"远端没有 KnowLoom 服务侧"这个部署前置。
- 相关交接：`docs/handoffs/2026-09-29-aerie-pty-barrel-unified-build.md`
  （aerie neutral staging 的 pty barrel 解析 bug，已被并行会话的 `425ebca2` 独立修掉）。
