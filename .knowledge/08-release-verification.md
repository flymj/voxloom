---
title: 构建、发布与验证
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - README.md
  - package.json
  - scripts/build.ts
  - scripts/install-local.ts
  - scripts/publish-ota.ts
  - scripts/smoke-compiled.ts
  - src/release/update.ts
---

# 构建、发布与验证

## 默认验证

```bash
bun install --frozen-lockfile
bun run test
bun run typecheck
bun run verify        # test + typecheck + compile + compiled smoke（影响 shipped binary 时）
```

## 编译与交叉编译

```bash
bun run compile                                  # dist/voxloom（本机自包含单二进制）
VOXLOOM_BUILD_TARGET=bun-linux-x64 bun run compile   # dist/voxloom-linux-x64
```

目标机无需 Bun；二进制内嵌 Runtime 与 console，不启动 Python/frontend server/sidecar/
云控制面。

## 本地安装与 family OTA

```bash
bun run install:local -- --notes "what changed"
# 复制 dist/voxloom → ~/.local/bin/voxloom
# 写 /ppusw/share/flymj_share/flyclaw-family/voxloom/manifest.json
bun run publish:family     # 交叉编译全平台后发布 family channel
```

- `--no-publish` 仅本机；`--family-root PATH`、`FLYCLAW_FAMILY_ROOT`、
  `VOXLOOM_FAMILY_ROOT` 可改发布根。
- 客户端：`voxloom version [--json]`、`voxloom update --check|--yes|--url URL|
  --family-root PATH|--set-url URL [--json]`；更新经 manifest + artifact 下载 +
  原子 replaceBinary（`src/release/update.ts`）。

## Compiled smoke

`bun run smoke:compiled`：从无源码工作目录启动 `dist/voxloom`，跑 deep doctor、
两阶段独立编译进程恢复、加载内嵌 admin console、执行 revision-checked Agent 变更、
对两棵进程树采样确认无 Python/sidecar。

## Live gates 与 receipts

| gate | 命令 | 证明内容 |
|---|---|---|
| coding live | `bun run gate:coding:live -- --provider dingtalk --data-dir DATA --installation ID` | 真实 provider 下原回复关系、标题/正文、无 loading 卡残留 |
| qca live | `bun run gate:qca:live` | QCA 委派链路 |
| dingtalk legacy | `bun run gate:dingtalk:legacy` | legacy 协议行为 |

- 源码测试与 SDK request-shape 测试 **不能** 替代 live Stream callback、可见卡片、
  reaction、主动单聊证据；真实验收以脱敏 receipt 记录于 `docs/verification/`。
- 当前 DingTalk live acceptance 保持 `NOT RUN` 直至记录脱敏 provider receipt
  （README.md:133-137）。

## 部署 hygiene

- systemd 覆盖示例（服务隔离）：`ReadWritePaths=/var/lib/voxloom`，受控写仓库单独加
  `ReadWritePaths=`；不广泛关闭文件系统硬化。
- 升级：备份数据目录 → 导入/投影校验 → 暂停 coding 准入部署 → doctor 全绿 →
  canary → staged rollout；在途任务 settle 前保留旧二进制。
- 仓库双 remote 提交约定见 AGENTS.md（alibaba/master 与 origin/main 两条不共享历史的
  线，cherry-pick 同步）。
