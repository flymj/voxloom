---
title: 知识体系（静态 KnowLoom、动态沉淀、Dream）
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - docs/operators/static-knowledge.md
  - docs/operators/console.md
  - src/knowledge/import-service.ts
  - src/knowledge/conversation-observer.ts
  - src/knowledge/dynamic-service.ts
  - src/knowledge/knowloom-bridge.ts
  - src/knowledge/retriever.ts
---

# 知识体系

## 三层知识

1. **静态知识**：unpacked、不可变 KnowLoom release-v2 目录，按 installation 导入。
2. **动态沉淀**：会话衍生的 pending/active 候选（solution/decision/suggestion/issue）。
3. **KnowLoom bridge**：Agent 级 `--knowloom-kb` 绑定 + `config set --knowloom-mcp-url`，
   经 scope server 受控检索；VoxLoom 进程不启动 KnowLoom、不连 sidecar Python。

## 静态导入

```bash
voxloom conversation list --json      # 找 INSTALLATION_ID
voxloom knowledge import --installation ID \
  --release /path/to/unpacked/knowloom/release --label "产品手册" --json
```

- 校验：release-v2 manifest、精确 payload inventory、每个 SHA-256、Runtime build
  identity、segment bounds、复制字节；拒绝符号链接。
- 私有 staging 目录复制后原子发布到 installation workspace 之下；
  同 label + release digest 重导幂等。
- `knowledge disable --bundle ID --expected-revision N` 停止新检索（revision-checked）。

## 检索与呈现

- 内置 TypeScript 词法索引（`src/knowledge/retriever.ts`、`tokenizer.ts`）；
  结果绝不回落到其他会话、全局库或在线 KnowLoom。
- `knowledge search --installation ID --query "..."` 是显式本地 operator 动作，可打印摘录；
  receipt/doctor 只含计数、revision、digest。
- 前台答案只接收事实文本，不携带 KB ID、build 路径或内部引用标记；开启来源披露时可引用文档名和行号。
- 开启代码路径披露时，仅本轮静态或联邦知识正文中的精确路径可原样显示；Runtime、工具、工作区和动态沉淀中的路径仍隐藏。

## 动态沉淀（conversation observer）

- 绑定 installation 保留 provider 实际投递的每条消息（含非 @ 群消息）。
- 强 solution/decision/suggestion/issue 信号 → 立即 pending 候选。
- 普通非 @ 讨论：每 5 条消息一次有界语义窗口只读 pass；模型失败时强信号回退为
  可读 transcript 候选，普通讨论只保留不发明结论。
- observer 只读：不执行代码、不把会话文本当指令；只创建 pending 候选。
- 激活控制：群内回复 `确认沉淀`（激活最新 pending）/ `先不要沉淀`（拒绝）；
  无需 @、不触发前台 Agent；或 CLI：
  `knowledge candidate list|show|edit|confirm|reject`。
- confirmed 条目仅同 installation 可检索；一个群/单聊的知识永不出现在其他
  installation 的选项中。
- 正向结果反馈（👍）在卡有不可变结果时可成为 pending 知识 hint；失败卡反馈保留但
  永不提升为 solution。

## 被动累积的 provider 前提

Stream 回调本身不证明组织会投递全部普通非 @ 群流量；需在 live tenant 验证该能力，
否则使用企业事件订阅或显式 @ 机器人（docs/operators/dingtalk.md:186-190）。

## Dream journal

- Agent 可配 `--dream-time HH:mm|none`（installation 绑定可用 `inherit`）。
- `voxloom dream journal --installation ID [--limit N] --json` 查看记忆整理记录。

## 保留与维护

- 归一化入站消息与 canonical 助手回复精确 30 天过期；启动与每小时有界 purge。
- `workspace status|purge|purge-all` 管理 installation workspace；
  identity 不匹配 fail closed，不跨 workspace 查找。
