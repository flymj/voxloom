# Twin Self Message Catchup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 仅对用户主动开启selfTriggerEnabled且已授权的群，每30秒安全补收本人新消息，复用现有执行和原群回复。

**Architecture:** 持久epoch/watermark定义新消息边界；独立受管twin_history读权限冻结群、identity、窗口和argv。单飞调度执行有界历史读取，经原messageId/echo与admission链，关闭即取消并停止。

**Tech Stack:** TypeScript、Bun、SQLite、现有固定DWS CLI及PluginCommandHost。

**Spec:** docs/superpowers/specs/2026-10-31-twin-self-message-catchup-design.md（用户已批准B，继续实施，无二次确认）。

## Global Constraints

- 仅enabled+selfTriggerEnabled+hostExecutionAuthorized群；默认关闭；同owner/组织/subject/generation，verifiedSelf。
- 首次/重新启用从now开始，普通重启保留水位。30秒周期、2分钟重叠、5分钟窗、3页/300条、30分钟积压暂停。
- 不扩大MULTI_USER、不发测试消息、不重发unknown；不commit/push；保留初始dirty。
- 新schema预期35，最终binary构建后先通知root审查，再按其协调本地部署。

## Review Focus

- 开关关闭/权限撤回发生在查询期间，结果必须失效（任务1/2/3）。
- 同秒消息跨页且分页不完整不能越过水位（任务2）。
- stream与补收并发、崩溃再读只允许一次任务（任务1/3）。
- 自动回帖引用元数据缺失不能产生自触发循环（任务2/3）。
- 多群轮转/普通claim忙不能阻塞执行结果交付或无限占用（任务3）。

### Task 1: 持久水位与事务intake

Files: digital-twin/store.ts、control-store.ts；新tests/personal-digital-twin-catchup.test.ts。

Interfaces: `TwinCatchupWindow`保存identity、groupId/revisions、epoch、from/to/through；store提供prepare/assert/commit/status，commit原子调用现有ingest再CAS水位。

- [x] 写失败测试：默认无窗口、首次从now、重启保留、关开重置、撤权拒绝、overlap、30min gap、并发窗口CAS/原ID去重。
- [x] 运行确认RED；实现schema35和窗口存储，group/config变更同步epoch，无历史正文新表。
- [x] 运行目标测试GREEN；更新schema相关精确版本断言。

### Task 2: 有界历史契约与受管权限

Files: 新digital-twin/history.ts、managed-port.ts、managed-contract.ts；control-store.ts、plugins/command-host.ts；新history/authority tests。

Interfaces: `historyArgv(window)`精确group/start/end/asc/page-limit3/max-items300；`parseHistory(stdout,window,self)`返回经过校验的顶层本人message records；`ManagedTwinDwsPort.history(window,self,signal)`。

- [x] 写失败测试：partial/截断/外群/未知身份/超限/畸形引用拒绝或安全跳过，原message ID与同群quote保留；动态窗口变化拒绝launch/运行。
- [x] 实现专用twin_history claim/intent、精确schema probe与argv哈希；deadline30s/output1MiB；confirmed cleanup才release。
- [x] 实现严格`im.message-list.v1`完整性和queryRange校验；缺引用身份的reply不入队；GREEN。

### Task 3: 开关绑定单飞调度

Files: 新digital-twin/catchup.ts、composition.ts、http.ts与Console状态视图；catchup tests/host tests。

Interfaces: `TwinSelfCatchup.tick()`单飞非阻塞、`stop()`取消并drain；owner生命周期创建/关闭；状态公开水位/gap固定原因，无正文。

- [x] 写失败测试：关闭取消在途/不再读取、首次不回放、30秒周期、单帐号单飞轮群、完整后commit、失败不推进、stream+history去重与echo。
- [x] 实现独立调度，复用verifiedSelf和agent revision；不阻塞既有task tick；开启/关闭/撤权同步恢复水位状态。
- [x] GREEN并请求root中间审查。

### Task 4: 验证与本地交付

- [x] 运行有关store/权限/历史/调度/echo/host端到端测试、typecheck。
- [x] 运行compile和适当compiled smoke，记录现有dirty provenance与全库未解决失败，避免无根据宣称全绿。
- [x] 更新报告和实际行为说明，通知root审阅最终diff及构建，等待其协调部署/用户真实测试；不自行发消息。

2026-10-31 实施进度：前3任务完成，review通过。已本地部署，schema35 baseline active；固定schema probe须用同冻结窗口twin_history operation，不能用被stream occupation拒绝的普通health。最新31测213断言、四套typecheck、console:check、compile通过。最终冻结verify正在运行，live单条回复待root协调。

最终验收（2026-10-31）：本地默认binary已部署SHA 5acc1872ea3da627760f4750cc809428e0d4d61633f657677f207e8aad816cad；本人测试只有1task/1条原群回复，含@kafe无echo回环，正常15分钟stream轮换后水位继续。最终冻结verify已运行完成但失败：11441pass/4skip/5todo/9fail，另1个超时后异步错误，11459tests/737files/1323.06s；失败清单 /tmp/kafe-catchup-verify-final-failures.txt，同名9项在补收改动前也出现。不是全绿。专项31测213断言、四套typecheck、console:check、defaultcompile及compile:all通过；compiledsmoke因工作区dirty provenance被拒绝，未绕过。all产物dist/voxloom-all未部署，已验证默认安装未变。无commit/push。
