# 平台根模型迁移

本命令只在平台根执行，账号 worker 拒绝执行。升级二进制不会自动启用托管。

1. 确认没有在途任务，停止消息服务、Console 和本地执行器。
2. 使用权限为 0700 的私有目录完整备份数据、执行器数据及旧二进制，保留文件权限。
3. 用新二进制生成预览：
   `voxloom --data-dir ROOT platform-models migrate --preview --json`
4. 核对 provider、模型别名、删除清单、引用及原有分享范围。预览不含凭据；请勿把原始配置写入工单或 Git。
5. 按刚生成的摘要应用：
   `voxloom --data-dir ROOT platform-models migrate --apply --expected-digest DIGEST --json`
6. 相同摘要可以重试；中断时私有恢复记录保留，禁止手工删除。配置、引用或凭据变化会拒绝旧摘要。
7. 只有返回 `state=applied` 才启动服务。核对两个服务的模型目录和生效修订、Agent 模型引用、账号目录及分享范围。

供给管理修改地址、密钥或模型后，根 Runtime 会同步；在用绑定不允许删除。无法确认 V2 待运行任务所用模型时，先完成或取消这些任务再移除模型。账号个人供给不受此迁移影响。

旧凭据仅按迁移前 provider 的引用收集，仍被其他 Runtime JSON 配置引用的条目保留；无法安全扫描时保留。其他凭据不会整体清空。

若验证失败，停止三个服务，恢复匹配的完整数据和旧二进制，再启动并核对健康状态。历史任务不重投，聊天消息不作为迁移测试发送。

## 本次已授权的历史会话处理

2026-10-14 用户批准：远端 17 个 AMD、9 个 claude、1 个 opencode-zen 会话，以及 1 个指向缺失模型的会话，共 28 个，仅解除默认模型固定。保留会话历史、消息与执行记录，之后使用当前可用模型。

停止服务并完成全量备份后，先执行 `platform-models release-session-defaults --preview --json`，核对精确清单及数量，再执行 `platform-models release-session-defaults --apply --expected-digest DIGEST --json`。解除动作与回执在同一 SQLite 事务内提交，可按相同摘要重试。随后重新生成 provider 迁移预览，不能复用解除前的摘要。

模型供给的发布修订与服务采用状态分开显示；两个不同存活服务进程均确认读到同一修订后，页面才显示已生效。过期或单一进程确认不构成双进程验证。
