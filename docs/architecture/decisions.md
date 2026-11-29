# 架构决策记录

[系统地图](current-system.md)给出运行和持久化边界，[治理清单](governance-inventory.md)保留候选项的真实调用方、兼容条件与决策前提。[验证记录](progress.md)给出本轮的环境和结果。

| 决策 | 比较过的做法 | 当前选择与依据 | 验证入口 |
| --- | --- | --- | --- |
| 导入方向 | 允许已知环、将静态导入改为延迟导入、迁移共享规则和配置写协调器 | worker 使用自己的父进程事件连接口。路径、群链路参数和字段脱敏由各自的所有者提供。provisions 读模块与加锁的写协调器分离。静态和字面量动态运行时依赖都进入环检查，SDK 单向独立。类型引用单列以供设计审查。 | `bun run architecture:check` 和 `tests/architecture.test.ts` |
| UI 的所有权 | 共享旧编辑器生命周期、恢复旧入口、删除无宿主实现 | 资源页拥有连接和绑定表单，当前分身页拥有分身编辑。移除历史页面及其专属草稿仓，将多群原子保存测试迁到当前入口。Workbench 的分享、授权和群成员编辑器共享异步加载和过期响应判定；成功提交后的全局刷新由业务调用方负责。 | `tests/console-client/twin-instances.test.ts`、`tests/workbench-client/*dialog.test.tsx` |
| 管理命令 | 将所有管理工具交给一个通用执行器、复用相同的参数与 Change 路由规则 | 工具 schema 定义 Agent 配置字段和顺序，保留历史配置形态及幂等摘要。提交、审批与撤销共享 Change 的租户或本地路由。凭据、审批边界和各自的错误返回保留在有权限判断的入口。 | `tests/mcp-agent-idempotency.test.ts`、`tests/personal-admin-port.test.ts`、Change 路由测试 |
| 存储与派生量 | 统一 SQLite 基类、移动 schema、由状态所有者封装查询和原子写入 | Chat 模型声明运行状态，ChatStore 判断活跃和关闭确认。V2 coding admission 共享事务内冻结数据与排期写入，首次投递和续接各自保留原有的去重、时钟与重放约束。缓存报告在同一条事实判定路径累计比率分子和分母。 | `tests/chat-plugin-lifecycle.test.ts`、`tests/coding-task-v2-store.test.ts`、`tests/cache-report.test.ts` |
| 网络适配和重试 | 全局统一所有重试和 HTTP 客户端、按调用语义共享稳定规则 | 持久化渠道投递共享退避时间；各消费者决定重试资格和最终状态。付费搜索共享网络和响应错误映射；各 provider 解读自己的负载。模型代理统一环境变量、转发响应头和响应体；凭据读取时机与主体检查由原边界控制。 | `tests/web-search.test.ts`、`tests/model-response-body.test.ts`、投递和恢复测试 |
| 构建来源 | 接受多个输出、放松资产字节检查、固定生产构建器 | VoxLoom 的 `package.json#packageManager` 给出生成三个浏览器资产的 Bun 版本。部署读取此默认，并核对本地验证版本。构建保留三个逐字节检查。Aerie 的构建约束归 Aerie 自己管理。 | `tests/deploy-script.test.ts`、`console:check`、`workbench-ime:check`、`workbench-client:check` |
| Coding 恢复请求重放 | 根据当前 dead-letter 状态重投、按墙钟推断事件先后、使用已有事件序号标记已处理恢复 | 启动在调度器领取前重放 outbox。Registry 在重新排队的同一 SQLite 事务中写入对应 delivery 的恢复事件序号，并核对所有者及领取次数。旧发送开始事件为升级前的重放提供依据。相同恢复保留后来的租约和终态，更新的显式恢复仍可生效。 | `tests/coding-task-outbox.test.ts`、`tests/coding-delivery-command-service.test.ts`、`tests/coding-task.test.ts` |
| Coding 首次准入与历史授权 | 原样重放兼容行、依当前安装配置重建、按原始持久证据决定 | Workspace 事务一次提交兼容行与首个 attempt 的冻结数据。Registry 在提交后通过既有 outbox 协调。若旧 V3 决策明确要求仓库范围，缺失原始权限的任务由用户重新确认后提交。兼容行不具备重建仓库绑定、revision 和根目录摘要的事实。 | `tests/coding-task.test.ts`、`tests/coding-task-delegated.test.ts`、`tests/coding-scoped-admission-recovery.test.ts` |
