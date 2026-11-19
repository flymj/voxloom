# Skill 导入与群内安装

Console 的「Skill 库」提供「链接导入」与「上传压缩包」两个入口。运营者先选目标账号或平台库，普通用户管理自己的账号库。

链接支持 HTTPS/SSH Git 仓库、仓库 tree 链接和 HTTPS 压缩包；可选分支与子目录。例如 `https://code.alibaba-inc.com/ai-committee/skills/` 会规范化为仓库地址。阿里内部代码库网页链接使用对应的 `git@gitlab.alibaba-inc.com` SSH 仓库地址下载，保留原始链接作为来源记录。私有仓库使用服务器已配置的 Git 访问凭据；无法访问时可下载 ZIP 上传，不在链接中填写密码。

ZIP、TGZ、文件夹可包含一个或多个 Skill。每个 Skill 的目录包含 `SKILL.md`，资源文件保留。导入只保存文件，不运行安装脚本。上传上限 512 MiB；已有同名 Skill 默认报冲突，勾选覆盖后更新。结果分别显示成功与失败，部分成功不会回滚已导入项目。

共享 Skill 的群中，Agent 的 `host_skills.install` 安装到当前群有效共享授权的唯一来源账号技能库，不使用发起人的账号或修改 Agent 配置。多个来源账号或平台来源无法唯一确定账号时，工具明确拒绝并要求在 Console 选择目标账号。授权撤销、来源账号停用或群绑定变化都会使进行中的安装失效。

当前运行的技能范围保持不变，下一条消息重新加载。共享整个来源库的群可直接使用新增 Skill；仅共享指定 Skill 的群会明确提示新 Skill 尚未共享，需在 Console 加入共享范围。安装不会扩大其他工具或账号配置权限。

HTTP：`POST /api/admin/v1/skill-library/import?owner=account:<id>`，JSON `{ "source": "https://code.alibaba-inc.com/ai-committee/skills/", "force": false }`，可选 `ref` 和 `subdirectory`。全部成功返回 201，部分成功 207，响应包含 `entries` 与 `failures`；单个上传仍保留 `entry` 兼容字段。

升级前已经等待中的旧运行没有新的持久安装目标记录，会安全拒绝技能管理操作；发送新消息建立新运行即可。新版本的运行支持重启恢复与后续执行阶段保持安装目标。
