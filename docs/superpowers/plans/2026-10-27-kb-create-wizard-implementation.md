# 一键创建知识库 · 实施计划

Spec: `docs/superpowers/specs/2026-10-27-kb-create-wizard-design.md`（§9 已定）。
Base: local `main` 3fb9b9bd。

## 与 spec 的一处偏差（实现层）

任务与清单不写进账号 registry migration：编排器在 **Console 根进程**（与 `managed-control.ts` 同进程，持有 supervisor 令牌，账号 worker 拿不到），根进程不打开账号 registry。改为模块自有 SQLite：
`<dataRoot>/knowledge-imports/jobs.sqlite`（表 `kb_create_jobs`、`kb_create_files`、`kb_dingtalk_sources`，每行带 `account_id`），spool 在 `<dataRoot>/knowledge-imports/spool/<accountId>/<jobId>/`。不动 `REGISTRY_SCHEMA_VERSION`。

关联 Agent 由浏览器在任务成功后做（Agent 在账号 worker 里，沿用现有 `PATCH /agents/{id}` + revision 校验），完成后 `POST …/bindings` 记账，服务端只记录。

## 模块布局 `src/knowledge/kb-create/`

| 文件 | 内容 |
|---|---|
| `store.ts` | bun:sqlite，三张表，所有查询带 account_id |
| `managed-client.ts` | 宿主到 KnowLoom 托管 API 的客户端。supervisor 配置、描述符获取与校验**从 `managed-control.ts` 抽出共享**，不复制 |
| `zip-writer.ts` | 仅存储（method 0）的 ZIP 写入器，CRC32，流式写文件 |
| `packer.ts` | 把 spool 文件分批（按 KnowLoom 实际暂存预算核算），每批一个 ZIP，保留相对路径 |
| `orchestrator.ts` | 每任务状态机；所有 command_id 落盘；进度计算 |
| `worker.ts` | 每账号 1 个、全局 4 个；启动时续跑非终态任务 |
| `http.ts` | 路由（仅 cookie 个人会话） |
| `dingtalk.ts` | S4：DWS 收集器 + 预览 |

## HTTP 合同（S3 前端按此实现）

前缀 `/api/admin/v1/knowledge/create-jobs`（前端 `ctx.request` 路径为 `/knowledge/create-jobs…`）。守卫与托管网关一致：拒绝 `authorization` 头、`x-voxloom-account-id` 必须等于会话用户、写操作校验 Origin、仅根进程（worker 中 403 `personal_account_required`）。

- `POST /knowledge/create-jobs`
  body `{ name: string(1..100), source: { kind: "upload", files: [{ relPath: string, size: number }] } | { kind: "dingtalk", links: string[], excludeNodeIds?: string[] }, agentIds?: string[] }`
  → `201 JobView`。upload 任务状态 `awaiting_upload`，`files[]` 带服务端分配的 `fileId`。dingtalk 任务直接 `queued`。
  错误码：`invalid_request`、`limit_exceeded`（>1 GiB / >5000 文件 / 单文件 >16 MiB）、`unsupported_type`（含 `details: [{relPath, reason}]`）、`insufficient_disk`、`job_active`（该账号已有运行中的任务）。
- `PUT /knowledge/create-jobs/{jobId}/files/{fileId}?offset=N`，`content-type: application/octet-stream`，body ≤ 1 MiB，头 `x-content-sha256: <hex>`（该块）→ `200 { fileId, received }`。offset 必须等于已接收字节，否则 `409 { code: "offset_mismatch", received }`。
- `POST …/{jobId}/start` → `200 JobView`（所有文件收齐才行，否则 409 `upload_incomplete`）。
- `GET /knowledge/create-jobs` → `{ jobs: JobView[] }`（最近 50 个）；`GET …/{jobId}` → `JobView`。
- `POST …/{jobId}/retry`（仅 failed；从失败阶段继续）、`POST …/{jobId}/cancel`。
- `POST …/{jobId}/bindings` `{ agentId }` → `JobView`（记录 boundAgentIds）。
- `POST /knowledge/dingtalk/preview` `{ links: string[] }` → `{ roots: [{ link, ok: boolean, error?: string, node?: DtNode }], totals: { docs, skipped } }`
  `DtNode = { nodeId, title, type: "doc"|"folder"|"space"|"file"|"other", includable: boolean, skipReason?: "sheet"|"unsupported"|"no_permission"|"too_large", children?: DtNode[] }`。DWS 未登录 → `409 { code: "dws_login_required" }`。

```ts
JobView = {
  jobId: string; name: string; sourceKind: "upload" | "dingtalk";
  state: "awaiting_upload" | "queued" | "collecting" | "uploading" | "importing" | "building" | "publishing" | "succeeded" | "failed" | "cancelled";
  percent: number;                       // 0..100，整数，服务端按权重计算
  phases: Array<{ key: "collect" | "upload" | "import" | "build" | "publish"; label: string;
                  state: "pending" | "active" | "done" | "failed" | "skipped"; done: number; total: number; unit: "docs" | "bytes" | "batches" | "files" | "steps";
                  skipped?: number }>;       // collect 阶段被跳过的项数，不计入 done/total
  kbId: string | null; kbRef: string | null;   // kbRef = Agent 可绑定的引用（与 GET /knowledge/visible 一致）
  error: { code: string; phase: string } | null;
  report: { included: number; omitted: Array<{ path: string; reason: string }>; skipped: Array<{ path: string; reason: string }> } | null;  // succeeded 与 failed 都有值：失败也给出未收录明细
  agentIds: string[]; boundAgentIds: string[];
  files?: Array<{ fileId: string; relPath: string; size: number; received: number }>;  // 仅 awaiting_upload
  createdAt: number; updatedAt: number;
}
```

进度权重（dingtalk / upload）：collect 30/0（upload 来源 collect 为 skipped），upload 15/35（宿主推 KnowLoom 的字节；浏览器上传阶段由前端自己显示），import 5/5，build 40/50（normalize 70% + build 30%，跟 KnowLoom 任务 stage/progress），publish 5/5。剩余 5 留给前端的 binding。服务端 percent 上限 95，succeeded 时 95；前端在 binding 完成（或无 agentIds）后显示 100。

## 切片与负责人

| 切片 | 负责 | 文件所有权 |
|---|---|---|
| A = S1+S2 服务端编排 + 上传 spool | Sonnet A | `src/knowledge/kb-create/*`（除 dingtalk.ts）、`src/knowledge/managed-control.ts`（只做抽取）、`src/admin/console-server.ts`（挂路由与 worker）、`tests/kb-create-*.test.ts` |
| S5 KnowLoom 接受 .txt/.markdown | Sonnet B | `../knowloom` 仓库 |
| S3 Console 向导 | Sonnet C（A 合入后） | `src/admin/console/client/features/managed-knowledge/*`、`core/api.ts`（如需 octet-stream）、`generated.ts`（console:build）、`tests/console-client/*kb-create*` |
| S4 钉钉 | Sonnet D（A 合入后，与 C 并行） | `src/knowledge/kb-create/dingtalk.ts`、DWS 驱动导出入口、`tests/kb-create-dingtalk*.test.ts` |
