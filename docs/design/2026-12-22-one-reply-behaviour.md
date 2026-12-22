# One reply behaviour for channel robots

Status: accepted design, 2026-12-22. Package V3 of the "one voice, one conversation shape" work
(flymj/aerie `docs/design/agent-voice-and-steps.md`). Owner decision: whether an answer gets a detail page is the
Agent's choice, not a host rule.

## Problem

What a person sees in a DingTalk conversation depends on host rules they cannot know:

- An answer over a fixed length is replaced by a digest of at most 250 characters, written by a separate model
  request without the Agent's persona, plus an "open the full report" link.
- When a report artifact exists, a lower threshold replaces the answer with its first 1,000 characters.
- Every finished group card carries "view the full execution process", and every unreferenced artifact is appended as
  a "产物报告" list.
- A plain-message fallback starts with a "【要点】" digest.
- Prompts tell the Agent to write its first ~1,000 characters as a key answer because the card will cut it.
- Knowledge answers, private tasks, group tasks and coding tasks each have their own wording and layout.

## Rules

1. **The answer is the Agent's text.** The host never summarises, rewrites, shortens, prefixes or labels it.
   It may only redact secrets, make Markdown safe for the channel, resolve links and add the mention and quote.
2. **Length is a transport matter.** Text over a channel limit continues in the following messages, in order and
   complete, split at paragraph boundaries. No threshold turns it into something else.
3. **A detail page is the Agent's choice.** The Agent has one tool that publishes a page (Markdown or HTML it wrote)
   and returns a link that opens for this conversation's audience. The Agent puts the link in its reply where it
   wants it. No tool call, no page. The tool description says what it is for (long evidence, tables, reports people
   will reopen) and that short answers do not need one; it sets no length rule.
4. **What the Agent does not mention, the reply does not show.** The host does not append artifact lists. The publish
   result tells the Agent that a deliverable is visible only if the reply links it.
5. **The process link is not part of an answer.** The host shows a way to the task page only when it has something to
   say itself: a failure, an interruption, or a wait that needs the person.
6. **One presentation for every kind of run.** Knowledge answer, private task, group task, coding task, routine and
   twin use the same presenter: live status line while working, then the answer. Host-written text exists only for
   facts the Agent cannot state (failed, stopped, waiting for approval, result visible only to the requester).
7. **Routing stays, unseen.** Internal routing decides authority, repository access and isolation. It must not
   change tone, layout, headings or whether a page appears.

## What does not change

Audience checks, taint and visibility rules, approvals, secret redaction, signed-link verification, delivery
receipts, idempotency, resume after restart, and `NO_REPLY`. A page never widens the audience of the answer it belongs to:
where the answer is restricted to the requester, so is the page.

## Configuration

Long-reply threshold settings keep parsing and are ignored, with one startup log line naming them. Old signed report
links keep opening.

## How it is built

- **Transport.** `src/channels/delivery-limits.ts` holds the only lengths: what one card (10,000 characters), one
  message (3,000) and one robot message (12,000 bytes) can carry. A card keeps the first part; the rest goes through
  the durable path the delivery already has (stream tail chunks, outbox rows, announcements `id`, `id~002`, …), in
  order, resumed after a restart, with a quiet `（n/m）` when there is more than one. A later part is never sent
  before an earlier one. A split closes and reopens code fences and repeats a table header.
- **Page link.** `agent_artifacts.publish` returns a stable `artifact://<revision_id>` reference for text and JSON
  media, not a signed URL: the Agent never holds a capability it could paste into another conversation, and the link
  is signed only for the reader of this reply. The host resolves it when it renders (`src/admin/page-links.ts`): the
  revision must be granted to this request and still available, otherwise only the link's label stays. References in
  code are left as written. An HTML page is served in a sandbox that runs no script and loads nothing remote.
- **Failure and waiting.** `src/presentation/task-outcome-text.ts` words the host's lead for coding outcomes.

## Host-written text on a channel: inventory

| Text (where) | Decision | Why |
|---|---|---|
| Summary model digest, 【要点】 lead, "open the full report" link, 1,000-character replacement (`answer-summary`, stream pump) | removed | rewrote or cut the answer |
| "产物报告" list appended to answers | removed | what the Agent does not mention is not shown |
| 查看完整执行过程 / Console「我的任务」 on completed answers | removed | not part of an answer |
| Same link on failed, interrupted, suspended, blocked states | kept | the host has something to say itself |
| （接上文）, （完整回答）, 后续内容见下方消息, 内容超过卡片显示长度 | removed; `（n/m）` only | labels on the answer |
| 结构化摘要 in the plain-text partial fallback (`run-text-fallback`) | removed; full draft and every gap | shortened the answer |
| 以上为摘要, 计划时间, 运行记录, routine result heading (`automation/effects`) | removed | labels around the Agent's text |
| 定时任务「name」本次执行失败：… / 本次执行未返回正文。 | reworded | facts the Agent cannot state |
| Coding completion: "name 发起的编程任务已完成", 闭环/集成状态, quality, evidence and artifact lists, ## headings (`coding/notification-service`, `delivery-presentation`) | removed; `@name` plus the Agent's summary and unfinished items | per-run-kind layout |
| Coding failed / cancelled / waiting / conflict leads and 还没完成的部分 | reworded (one wording) | state the person must know |
| Card titles 编程任务结果, plain-fallback `## 任务回复` heading | 任务回复 as a card title only | one presentation |
| Card titles 编程任务未完成 / 已取消; outbox titles 任务未完成, 等待回复, 等待确认, 等待连接账号, 任务进度 | kept | state, not decoration |
| Robot message preview titles `定时任务 · name`, `Agent · 任务结果` | kept | an unsolicited push must say where it comes from |
| Legacy group fallback "你发起的编程任务已经结束，请查看单聊或联系管理员" | kept | deliberately content-free for privacy |
| Coding start acknowledgements (好，我去处理… 已转入后台…), private task 已接收… | kept | say what is happening before there is an answer |
| Refusals, clarifications, binding and configuration notices (`intake-router`, `dispatcher`, `private-task-intake`) | kept | routing decisions and facts only the host knows |
| Approval and shared-write confirmation prompts | kept | security; wording carries the exact operation |
| 正在整理答案…, 思考中, 等你回复, status and continuing-task lines, progress narration | kept | live status while working |
| Safe failure texts, 以下为未完成的部分回复…, 以下为暂存回复… | kept | the person must know the text is unverified |
| 结果仅向发起人提供…, 请在 Console 查看执行轨迹 (no visible body) | kept | visibility rule |
| Ops robot lifecycle notices (`ops/robot-outbox`) | kept | not an answer |
| "执行结果摘要" in task context and coding projection; Console traces and admin views | kept | model context and operator data, not channel replies |

## Limits

- Coding results are the one place a bound remains: the task record keeps 6,000 characters of the Agent's result and a
  completion message fits one card (10,000). Both cuts now end with a plain sentence saying the text was cut, that the
  rest was not kept with the task result, and that the person can ask for it in parts. The full text is not stored, so
  there is nothing to continue from; lifting this means widening the coding result contract and splitting the coding
  delivery, which is left as follow-up work.
- The twin draft path is approval-bound and is not split.
- A robot part that dead-letters holds the later parts until it is retried.
