/**
 * Small lexicon of common multi-character Chinese work-chat words (tools, roles, time, languages, dev terms).
 * Used only to add whole-word terms next to the Han bigrams, so "数据库" is one term as well as "数据" + "据库".
 * Lowercase, two to six characters, no stop words.
 */
const WORDS = `
数据库 服务器 客户端 前端 后端 接口 脚本 代码 仓库 分支 提交 合并 发布 部署 上线 回滚 测试 单测 集成 构建 编译 依赖 配置 环境 变量
日志 报错 异常 崩溃 性能 缓存 队列 线程 进程 容器 镜像 集群 节点 网关 路由 中间件 框架 插件 模块 组件 函数 类型 参数 返回 字段
文档 需求 方案 设计 评审 复盘 周报 日报 月报 会议 纪要 任务 工单 缺陷 迭代 版本 里程碑 排期 优先级 负责人 产品经理 项目经理 开发者 工程师
设计师 运维 研发 算法 架构师 管理员 组长 同事 老板 客户 用户 团队 部门 公司
钉钉 飞书 微信 邮件 邮箱 日历 表格 幻灯片 知识库 看板 工作台 机器人 智能体 助手 技能 工具 模型 提示词 向量 检索 记忆 偏好 习惯 密钥 令牌 密码
昨天 今天 明天 前天 后天 上周 本周 下周 上个月 这个月 下个月 去年 今年 明年 早上 上午 中午 下午 晚上 凌晨 周末 工作日 节假日 截止 到期 提醒 定时
中文 英文 日文 韩文 法文 德文 俄文 西班牙文 翻译 语言 编码 乱码 简体 繁体
命令行 终端 编辑器 浏览器 虚拟机 沙箱 权限 登录 注册 认证 授权 加密 备份 恢复 迁移 同步 导入 导出 下载 上传
运行 执行 启动 重启 停止 安装 卸载 升级 更新 修复 优化 重构 调试 排查 监控 告警 报表 统计 分析 汇总 总结 摘要 草稿 模板 格式 样式 图片 视频 音频
文件 目录 路径 链接 附件 截图 备注 标签 分类 归档 删除 新增 修改 查询 搜索 筛选 排序 对比 校验 检查 审批 审核 预算 报销 合同 发票 订单 账号 账户
喜欢 讨厌 偏好 习惯 常用 默认 经常 总是 从不 不要 必须 禁止 允许 重要 紧急 完成 未完成 进行中 待办 阻塞 延期 风险 问题 方案 结论 决定 决策
地址 电话 手机 生日 住址 公司名 项目名 姓名 昵称 职位 职级 时区 城市 办公室 出差 请假 休假 加班
`;

export const ZH_LEXICON: ReadonlySet<string> = new Set(
  WORDS.split(/\s+/u).map((word) => word.trim().toLowerCase()).filter((word) => /^\p{Script=Han}{2,6}$/u.test(word)),
);

export const ZH_LEXICON_MAX_LENGTH = 6;
