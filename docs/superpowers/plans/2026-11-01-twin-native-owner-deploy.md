# Twin native owner messaging and deployment implementation plan

**Goal:** 提供通用静默和 owner 消息能力，固定三仓版本，完成 Linux 目标机升级。
**Architecture:** 原生 agent_self 能力由宿主绑定 owner，工具只接受正文及幂等键。静默使用精确的保留最终输出契约，宿主正常结束任务并不创建群草稿。部署保留现有帐号、进程和数据库证据门禁。
**Spec:** ../specs/2026-11-01-twin-observe-self-summary-design.md
**Constraints:** 不固定总结行为；不覆盖已有工作区改动；双 remote 提交；Linux schema26→36 显式离线迁移；不启动 KnowLoom。
**Review focus:** 撤权后的发送、owner 与发起群成员混淆、发送不确定时重复、静默标记泄露、错误重启旧二进制读取新数据库。

### Task 1: Native owner messaging
- [ ] 测试原生工具参数拒绝指定收件人、owner 绑定、幂等和撤权。
- [ ] 增加 agent_self.send_owner_message，贯穿 self protocol、executor link 和原生 capability；宿主绑定 owner 的认证身份并发送，保留审计，不开放共享外部帐号。
- [ ] Agent 自我认知说明可用性；支持个人运行及定时运行使用此能力，不自动创建业务任务。
- [ ] 运行相关 self / executor / owner 测试。

### Task 2: Silent observation
- [ ] 测试精确静默结果不生成群草稿、不调用 sender、任务完成释放占用；普通回复及混合正文保持正常。
- [ ] 在 TwinDelivery 识别精确保留标记，正常落账并返回 null；工具说明/上下文告知 Agent。
- [ ] 运行 twin delivery / composition 测试。

### Task 3: Linux upgrade and revision pinning
- [ ] 测试 Linux/systemd 离线证据和三仓漂移检查，确认失败后再实现。
- [ ] 支持 Linux 真实进程、数据库持有者和服务停止禁用检查；固定 Runtime 和 Aerie 精确 revision。
- [ ] 部署显式备份 control 数据库，停用三项服务，升级后恢复原服务配置；保留脏源码现场。

### Task 4: Validation and release
- [ ] 查清已有冷启动探针测试超时，运行 bun test、typecheck、verify。
- [ ] 检查变更并提交任务相关内容，分别发布两个远端。
- [ ] 目标机构建固定版本，执行备份升级部署，核验版本、服务、Console 和执行器。

## 执行证据

- Native owner 能力：7 文件 117 项通过；支持真实受管 fake executable 的 owner argv、profile、回执、重试与撤权验证，未发送真实消息。
- 静默投递与相关 admission/sharing：66 项通过；冷探针夹具修正为实际超过 15 秒宿主预算后，isolated timeout 测试通过。
- 发布脚本：19 项通过，包括运行中 masked 服务恢复顺序的独立审查修复；Linux gate、migration、quarantine 专项通过。
- 完整 typecheck 通过；全量测试继续。原工作区编译通过，compiled smoke 因无关脏文件导致 provenance dirty 被正确拒绝，改用干净发布 checkout 验证。
- 远端固定 Aerie 候选已从独立干净目录构建到 aerie.next，Runtime build id 匹配固定 revision；原服务、数据库和旧二进制尚未切换。
- 远端只读核验 schema26，29 cleanup_pending 与 1 bound runtime claim 未闭合。现有隔离入口限 schema35/36 的精确 3–4 条选择，不能直接处理这批旧占用；不得删除记录、把 PID 不存在视为闭合证据或绕过升级门禁。发布部署保持待处理，需独立维护方案。

## 用户确认后追加的维护准备

- 用户明确只有 flymj 普通用户权限，执行进程继续使用该帐号。实际 Linux `/proc` 扫描被受保护的同 UID PAM／SSH 进程拒绝；未跳过未知进程，也未修改线上数据库，三个旧服务已恢复。
- 改用 Linux 内核写租约证据：固定 Bun 1.3.14，在任何 SQL 前取得 SQLite 现有 FD 租约，保留服务／worker 门禁与文件身份；提交后失效保留实际已提交撤权和审计，不宣称回滚。临时库在服务器 `/home`、`/tmp` 均验证事务、备份、冲突打开立即失效和 hot journal 构造不恢复；集成及新候选验证后再准备正式清单。
- 用户选择继续准备隔离迁移，再部署；真实 apply 仍待完整 manifest 的单独确认。
- 已支持精确 schema26 的30条混合占用，以及3条明确来源的未知定时投递退役、3条没有任何 admission 的原样跳过记录。原 claim/slot 不变；不重跑、不补发、不认定送达。
- 关联隔离与原 schedule 联合验证：168 pass、0 fail、781 assertions；server typecheck 通过。独立审查确认唯一批准的投递状态 delta、CAS/savepoint、备份和永久 receipt 校验。
- 审查发现的可执行审计 DDL 变体问题已经回归测试并修复：固定词法语义白名单用于审计对象，schema26 非 table 对象也完整核验；远端实际 schema 对象、列和规范化 SQL 均匹配支持矩阵。
- 默认本机 Bun 1.4.2 与发布包生成版本不同；发布验证固定 Bun 1.3.14，并刷新三份浏览器生成资源。干净 checkout 的 Python 默认为3.14，离线知识库测试使用已验证的 py312；E2E 手工工作流入口改用现有「高级：手动新建」，原断言保留。
- 完整 verify 的全量测试实际为 11782 pass、26 skip、5 todo、5 fail；未将其报告为全绿。修正普通进程夹具的过短 heartbeat 和两个复合测试的执行预算，并为另两项未复现失败保留诊断；最终相同五文件默认 runner 179 pass、0 fail，随后完整 typecheck、compile、compiled smoke、compile:all 通过。
- 2026-11-01 10:19 的只读维护准备因全局 worker 检查拒绝，未撤权、未迁移，三项主服务已恢复。最新完整占用为 33 条（32 cleanup_pending、1 bound），正式清单必须重新生成，不能沿用原先 30 条选择。
- 同一 flymj 帐号还运行独立的 pzone 部署：canonical 数据根与二进制 inode 均不同。主部署的 68 个 account worker 均属于主服务和主数据根。修正 Linux 检查的部署归属边界，未知归属仍拒绝；不停止 pzone，也不要求改用 root 启动执行进程。
