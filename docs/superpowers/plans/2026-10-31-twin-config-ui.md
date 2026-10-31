# 数字分身统一配置页
用户已要求紧凑、整洁、同页完成配置，授权直接实施常规布局选择。

设计：独立个人资源“数字分身”视图，账号页保留明确入口。顶部紧凑Agent/开关/连接/状态；群卡按需展开编辑项，触发/回复/执行/共享在同一卡片内；长帮助和草稿折叠。Agent复用完整编辑器及CAS/技能/MCP确认，DWS复用授权面板置于受保护overlay，不离开本页。草稿、异步作用域、会话隔离保持；多行回复使用专用正文校验，状态读取原子提交，不再误显示准备中。

- [x] 修多行draft导致真实状态读失败，补回归。
- [x] 实现独立路由、紧凑布局、表单草稿保护与同页编辑器。
- [x] 运行相关Console测试、typecheck、console生成检查、compile；独立review通过并本地更新仅Console。
- [x] 真实桌面与Agent/DWS/共享编辑入口验收；窄屏工具未实际调整viewport，未声称真实窄屏验收。
- [x] 部署暴露的启动恢复边界：仅已证实关闭且授权有效的超时有界重试，撤权/清理/身份不符保持停止；独立review通过。
- [x] 最终runtime增量部署后冻结并完整运行 verify：11456pass/12fail/1error（非全绿）；typecheck/console:check/compile独立通过，详细报告 /tmp/voxloom-twin-ui-report.txt。
不改后端权限/执行/补收，不提交推送。AGENTS要求内嵌UI影响发货binary，最终冻结后仍运行verify。

真实API验收修正：auth /agents是个人摘要，仅用作归属校验；完整编辑器沿用相对 /agents、/models及原保存/CAS路径。共享技能3列有界滚动，插件并排，MCP按服务分组。
