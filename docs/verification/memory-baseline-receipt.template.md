# 群记忆基线 receipt 模板（不是执行证据）

状态：NOT RUN。由所有者在受支持的 macOS 主机填写。此模板不授予任何失败豁免。

正式路径：`docs/verification/<实际执行日期>-memory-baseline-receipt.md`。
原始日志建议保存在同名目录中，receipt 引用日志相对路径和 SHA-256。

## 身份

- VoxLoom 基线：`8a6322a`（填写完整 SHA）
- 工作树：填写 `git status --short`，须说明是否纯净
- flyclaw-runtime SHA、工作树状态、agent-core 版本：待填
- `bun.lock` SHA-256、Bun 版本、macOS 版本、CPU 架构：待填
- 执行者、起止时间、时区：待填

不要在有实施改动的主目录 checkout 回基线。使用独立的基线 checkout，保持
`file:../flyclaw-runtime/agent-core` 的相邻目录布局，并记录实际使用的 Runtime
版本。不要声称当前主线或 Linux 的测试输出是这个基线的 macOS 证据。

## 命令与结果

按顺序分别执行，保留完整 stdout/stderr 和退出码。不要通过管道丢失原命令退出码。

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
```

| 命令 | 退出码 | 起止时间 | 完整日志及 SHA-256 |
|---|---|---|---|
| frozen install | NOT RUN | — | — |
| test | NOT RUN | — | — |
| typecheck | NOT RUN | — | — |

## 失败用例与所有者决定

逐个填写 `测试文件 :: describe/test 完整名称`，不要只记失败总数。

| 用例 ID | 原始错误及原因 | 与群记忆改动的关系 | 所有者是否豁免、日期 |
|---|---|---|---|
| 待执行后填写 | — | — | 未授权 |

没有失败时明确填写“无失败”，不能把空表视为通过。

## 门禁

- 基线 receipt：PENDING_OWNER
- 切片 macOS verify：NOT RUN（基线三条命令不替代切片 verify）
- 存在豁免时，每次发布重新签认失败 ID 集合，并分别运行 test、typecheck、compile、
  smoke:compiled；后三项全部成功、失败 ID 集合与豁免完全相同才满足计划门禁。
- M1 与 M1R 分开发布。agent-core 发布由所有者提交 Runtime 并升版本后，VoxLoom
  才更新相应 lockfile。本模板不是发版授权。
- M2 上线后若执行过遗忘，禁止从备份回退，只向前修复。
