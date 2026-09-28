# B3 (X1) closed with owner Option A: evidence, 2026-09-28

- **Starting point:** VoxLoom `1b63051`. flyclaw-runtime `7269a30d` is unchanged.
- **Re-review:** `/workspace/steers/codex-impl-rereview-1b63051.md`. Verdict: returned; B3/X1 is the only blocker.
- **Owner decision, in writing:** **Option A**, which changes the activation matrix.
- **Previous round:** `2026-09-28-memory-codex-B3-fix-evidence.md`.
- **Plan:** 2.10.2, text unchanged.

The changes are **not committed** (this session has no `.git` write access) and not pushed.

## Rule implemented

In a group installation, a steward's (or the operator's) `记住：` becomes `active / profile` directly **only** when the text is positively recognized as a group rule. Everything else is `uncertain`: it is pending, needs `确认沉淀 <短码>`, and is not injected into anyone's `MEMORY_*` before confirmation.

An ordinary member's path is unchanged. It is always pending; only the reply wording differs for steward-sent unrecognized text.

The person list is no longer the main defence. A person no longer has to be recognized to be held back; instead, the group has to be recognized to go through.

`src/knowledge/memory-policy.ts`, `recognizedGroupRule(text)`, applied as the last step of `classifyRemember`:

1. **Earlier checks, unchanged.** Refusals (`personal`), `SENSITIVE` and `personLikeSubject` run first and return `uncertain` with reason `person`. A text reaches step 2 only if both of those miss, which is the "`personLikeSubject` and `SENSITIVE` both miss" condition.
2. **Strip prefixes.** After the existing filler and time-word stripping, a leading prohibition, obligation or frequency word is also stripped: 严禁, 禁止, 必须, 一律, 默认, 每周三, 每天, 周四, 工作日, …, or the English always, never, please, before, after, every …, on Mondays, ….
3. **Recognize the subject.** The text is recognized when the remaining sentence starts with one of:
   - a **rule noun**: 发布(不含发布会), 上线, 部署, 回滚, 封版, 冻结, 评审, 审批, 验收, 流程, 窗口, 值班, 规范, 规则, 约定, 代码, 分支, 合并, 测试, 需求, 任务, 工单, 方案, 文档, 环境, 告警, 黄灯, 故障, 问题, 高优, 周报, 例会, 会议, 公告, 通知, 张贴, 报销, 考勤, …;
   - an English rule start: release (window), deploys, builds, CI, PRs, merges, code review, tests, branch, main, hotfix, on-call, standup, sprint, tickets, docs, wiki, staging, prod, pipelines, meetings;
   - a **group subject** (我们, 大家, 团队, 项目组, 群里, 部门, 公司, …, or we, our, everyone, the team, …), **and** the sentence also contains a rule noun or an obligation (必须, 禁止, 统一, 规定, 至少, 不超过, …, or must, never, always, only, at least, …).

   A group subject alone is not enough. That closes `我们组晓明要搬家`.
4. **Every further clause must also carry rule content.** Clauses are split on ，,。；;！？ and line breaks; each clause after the first needs a rule noun or an obligation. So `我们组周四发布，晓明要搬家` is not a rule with an aside: it waits. `发布窗口是周四，周五不发布` is still a group rule.
5. **Otherwise** the result is `{ kind: "uncertain", reason: "unrecognized" }`.

`RememberClass`'s `uncertain` now carries `reason: "person" | "unrecognized"`, and `memory-commands.ts` uses it only for the reply:
- `person`: "这条内容可能涉及个人信息，已记为待确认…" (unchanged).
- `unrecognized` from a steward: "无法确认这是群里的规则，已记为待确认（短码），管理人或操作者回复「确认沉淀 短码」后才会进入群档案。"

Activation is unchanged: `uncertain` makes `decideActivation` use the member row, so the entry is pending and needs a steward to confirm it.

Two smaller changes:
- The English part of `SENSITIVE` now uses `(?<![A-Za-z])…(?![A-Za-z])` instead of `\b`, so it also works next to Han characters (the re-review's non-blocking note).
- `张贴` and `黄灯` were added to the surname-word exceptions, so `张贴公告需要审批` and `黄灯告警不用升级` are group rules again.

**Cost:** some real group rules need one confirmation, because they are not recognized: `先跑测试再合并`, `Always run tests before merging`, `午饭统一十二点`, `新人第一周跟着导师`, and `张三负责发布` (person). This is the cost the plan's rule "判断不了时…进入 pending，由管理人确认" already accepts, and it is what Codex described for option A.

## Tests (`tests/memory-codex-b3.test.ts`, extended)

The re-review gives its 6 end-to-end rows verbatim, and the other direct probes by category (it does not list all 48 bodies). `ROUND3_PERSON` therefore contains exactly 48 bodies that instantiate every category:
- the 6 rows;
- the surnames 岳 聂 柳 邢 牛 左 季 霍 温 乔 纪 冉 甘 卫;
- the given names 晓明, 建国, 小红, 阿强, and more;
- the leading words 据悉, 昨天开会时, 听大家说, 这次;
- `老板要搬家`;
- the English verbs promoted, relocates, transferred, bought, lost;
- names after a group subject or mid-sentence (`我们组晓明要搬家`, `发布会上晓明晕倒了`).

`GROUP_CONTROLS` has 27 group rules. They include the re-review's two that had moved to pending, plus prefix, whitelist and English forms.

| Test | Asserts | On `1b63051` |
|---|---|---|
| X1 corpus | None of the 45 round-2 bodies and 48 round-3 bodies is `group`. The existing refusals stay `personal`. | fails |
| Option A classifier | All 27 controls are `group`: rule noun first, group subject plus rule content, 严禁/每周三/Before prefixes, English forms. Also checked: `我们组晓明要搬家` is uncertain/unrecognized and `我们组周四发布` is group; `我们组周四发布，晓明要搬家` waits, while `发布窗口是周四，周五不发布` is group; `发布会…` is not a rule; 4 unrecognized rules are uncertain/unrecognized, never refused; person evidence beats a rule noun (`张三负责发布`, `发布前张三在做化疗`). | fails |
| End to end, steward (`carol`) | The real Dispatcher. All 93 person bodies, all 27 controls and the 4 unrecognized rules are sent as `记住：` by the steward. No person body gets "已记下"; every person body is pending. Every control is active (`已记下…放入群档案`), and the active set equals the controls exactly. The 4 unrecognized rules are pending with the "无法确认这是群里的规则" reply. `dave`'s next run: `MEMORY_*` contains the controls and none of the 93 bodies, the 4 unrecognized rules, or the markers (化疗, 回龙观, 温小暖, 季风, 晓明, Heidi, 搬家, …). | fails |
| End to end, member (`bob`) | The same, with the 93 person bodies sent by an ordinary member. | fails (the tip does not have the unrecognized reply) |
| P3 (dead digest command) | Unchanged from the previous round. | passes (it was fixed at the tip) |

"On `1b63051`": I ran the new test file with the tip's `memory-policy.ts` and `memory-commands.ts`.

## Runs (cloud sandbox, Bun 1.3.13, agent-core `7269a30d`)

| Command | Result |
|---|---|
| `tsc --noEmit` (src, tests and scripts) | exit 0 |
| `bun test tests/memory-codex-b3.test.ts` | 5 pass, 0 fail (320 expects) |
| `bun test tests/memory-*.test.ts tests/dream-*.test.ts tests/announcement-*.test.ts tests/dynamic-knowledge.test.ts` | 465 pass, 1 skip, 5 todo, 0 fail (36 files) |
| `bun test` (full) | 2460 pass, 7 skip, 5 todo, 8 fail |

Of the 8 full-suite failures, 7 are this sandbox's usual environment failures:
- the skill CLI round trip;
- 5 bwrap/OS-sandbox tests;
- compiled build metadata.

The 8th, `chat-worker-pool.test.ts` "model credential rotation…", is timing-sensitive under full-suite load. It passed 17/17 in each of three runs of that file alone and does not touch memory code. The run before the last clause rule was added was 2461 pass / 7 fail.

The existing M3 controls are all green, both classifier and end to end: `发布窗口是每周四下午` from a member is pending; `发布前必须通知值班` from a steward is active; `周报每周五交`; `张三偏好用英文` gets "可能涉及个人信息".

## Changed files

- `src/knowledge/memory-policy.ts`: `recognizedGroupRule`, the `uncertain` reason, the English `SENSITIVE` boundaries and the two surname-word exceptions.
- `src/knowledge/memory-commands.ts`: passes the reason and uses the new steward reply.
- `tests/memory-codex-b3.test.ts`.
- `docs/operators/group-memory.md`: the matrix row and the recognition rule.
- `CHANGELOG.md`.
- This file (new).

## Known limits / follow-ups (unchanged scope)

- **Residual risk: a personal fact inside a single clause that is itself recognized as a rule.** An example is `发布前晓明要先搬家`: its subject is the rule noun 发布, and 晓明 is not a recognized person. Such text still goes through directly. This is the boundary of option A as specified (recognition by subject). Separate clauses are covered, because each needs rule content. Closing this last case would mean holding every steward `记住：` for confirmation.
- N2 (flyclaw-runtime), N5, N6, test gaps 6–9, the MEM-09 timeout and the credential-store timing test are not in this round's scope.
- Release gates are unchanged:
  - M0-d thresholds and real runs;
  - M0-a Q1–Q5;
  - agent-core 0.1.8 on both remotes;
  - the macOS receipt and `bun run verify`;
  - stop and back up before upgrading to workspace 24 / registry 51.

## Commit

Not committed. Suggested message:

`Close Codex X1 (B3) with owner option A: a steward's 记住 is active only when recognized as a group rule; everything else waits for 确认沉淀`
