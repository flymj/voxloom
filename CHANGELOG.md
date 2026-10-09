# Changelog

Family-channel notes for the `voxloom` executable. The shipped version is
`package.json` (stamped into the compiled binary as `VOXLOOM_VERSION`).
`bun run install:local` copies the latest section into `manifest.json`
when `--notes` is omitted.

## Unreleased

- Agent configuration assistant (Console → Agent workspace → 配置助手): describe a change in plain language and review the proposed patch as per-field diffs. Capability-widening fields (knowledge bases, packs, skills, PZone widening, A2A publishing, disclosure, model, higher effort or limits) each need an explicit tick, and the server re-checks on write (`confirmation_required`). Kind, QCA/A2A connection and auth, tokens and enable/disable stay editor-only. Every apply is a new revision; 版本记录 lists revisions and restores one as a new revision through the same rule; assistant and restore writes are audited with actor and source. 试运行对比 runs up to three sample questions before and after a change as personal tasks. The assistant uses the Agent's own model from the Console catalog. New routes under `/api/admin/v1/agents/:id/`: `assistant/message`, `assistant/apply`, `restore`, `revisions`, `revisions/:rev`; telemetry source `agent_assistant`. No schema change.
- DingTalk private tasks, multi-user stage (verified by tests only, not on a real multi-user host): settings `channelTaskAccess` (`allowlist` default, or `bound_users`) and the existing `localExecution`; `bound_users` admits any bound user only while every gate holds, with fixed reason codes `local_execution_enabled`, `console_not_isolated`, `ingress_not_isolated`, `dedicated_executor_required`, `dedicated_executor_unavailable`, `dedicated_executor_unverified`, `task_mode_not_approved` (honest Chinese text per code). Intake rows carry `ingress_isolated` (channel ledger schema 4, migrated from 1-3, first write wins; the serve root stamps it from its own resolved flag). Approvals for other accounts' Agents live in `control/task-mode-approvals.json` and pin the Agent revision. New CLI: `personal channel-access show|set`, `personal local-execution show|set`, `personal task-mode list|approve|revoke`; `doctor --deep` refuses when `localExecution` is disabled; `trial check` gains gate items in `bound_users` mode. Defaults leave behaviour unchanged.
- DingTalk private-task mode (installation `task_mode = private_task`) turns each message addressed to the Agent into the sender's own private task in the agent executor. Identity comes only from the verified DingTalk binding; admission is gated by `channelTaskUsers` in settings (the single-user-phase gate, empty means closed). Each conversation keeps a durable private session (`新会话` resets it); an answer to a question resumes the same task, `取消` cancels, and a failed or interrupted task is continued by sending another message. Results, questions and failures are delivered by the host with a host-decided audience (1:1 full text; in a group the full text only until the session used personal tools, otherwise a status in the group and the text 1:1). When the sender's own request asks for it (a named bound robot, or a push verb with a single bound robot), an untainted result is also pushed to that robot through the announcement path after public-content cleaning; a session that used personal tools is never pushed. Works for connections held by the serve root and by serve-kind account workers (over IPC; workers never open the ledger). Personal tasks whose Agent has knowledge bases no longer fail in the executor: the bindings are not sent and the trace says so. Steps are traced per task. Intake and deliveries live in `<data-dir>/control/channel-tasks.sqlite`. New read-only `voxloom personal intake [--limit N] [--json]`, `voxloom personal channel-users list|add|remove --user UUID`, a 「钉钉私有任务」 section in `voxloom trial check` (informational until set up), and a handbook section; end-to-end acceptance in `tests/channel-private-task-e2e.test.ts`.
- Registry schema 57 adds the installation task mode (`installations.task_mode`: `conversation` by default, or `private_task`), set by administrators only (`POST /api/admin/v1/installations/:id/task-mode`, Console installation editor). As with earlier schema bumps, stop every instance and back up before upgrading; older binaries refuse the migrated registry.
- Personal tasks keep a step trace, so a task that shows only 「已停止」 can be diagnosed:
  - Every task records, in order, what the Console did (admission, gate, dispatch, binding, confirmations, operations, the reason it ended), what the agent executor did, and the Agent's own run: each model turn, the model's text, every tool call with its arguments, tool results, and model or run errors with their messages. Each failure path now records a reason code (`runtime_failed`, `runtime_partial`, `executor_disconnected`, `personal_model_unavailable`, …) instead of only `failed`.
  - Web: task detail → 「执行过程」→「执行轨迹」 (follows a running task, 「只看异常」 filter); a stopped task offers 「查看原因」. API: `GET /api/auth/v1/personal-tasks/:id/trace?after=N&limit=M`, owner only.
  - Local file: `<data dir>/traces/personal/<userId>/<taskId>.jsonl`, one JSON step per line (0600), kept across restarts for 30 days, at most 5000 steps / 8 MiB per task. CLI: `voxloom personal trace [--task UUID] [--errors] [--json]` (read-only).
  - The executor reports its steps to the Console over a new link method `run.trace` (observation only; an older Console or executor simply yields a host-only trace). Update the executor's code copy together with the Console to get executor and Agent steps.
  - Step content is bounded and common credential shapes and the data directory path are masked before writing; a trace still contains the task's own request, model output and tool data.
- Knowledge base sharing across accounts, admin to account only:
  - KnowLoom MCP supports per-token KB allowlists (`endpoint.tokens.json`, supervisor token API in the knowloom repo); a revoked token gets 401.
  - Platform user groups with member management (`/api/admin/v1/groups`).
  - Admin knowledge provisions assign KBs of a source account to user groups. The root process issues each member account a token restricted to those KB ids and writes it to the account's `provisions.json` `knowledge` section; leaving the group, changing the KB set, deleting the provision or disabling the account revokes it at the source and removes the entry.
  - Users can add their own KnowLoom KB MCP sources (`voxloom knowledge source add|remove|list`, `/api/admin/v1/knowledge/sources`); tokens stay in the credential store.
  - The scope proxy routes across the account's own tenant, provisioned and user sources, and `GET /api/admin/v1/knowledge/visible` lists what an account can bind.
  - KB ref grammar: `kbId`, `p:<knowledgeId>/<kbId>`, `u:<sourceId>/<kbId>`. Binding an unknown source is rejected with `kb_source_unknown`.
  - Admin console pages for user groups and the knowledge section of shared resources.
  - Values starting with `p:` or `u:` must be well-formed refs; other legacy values (names, paths) are still accepted but, as before, never reach the run scope.
- DingTalk group robots are announcement delivery targets. Register them with `voxloom robot add`, bind them to Agents, and send operator announcements to them. Webhook credentials stay in the 0600 credential store.
- Agents with a bound robot can push to it when a member asks, through the `robot_push` tool. The requester confirms with `确认推送 CODE` unless their own message named the robot or asked for a push. Sends are rate-limited per robot, and DingTalk bans and rejections are handled. Requires `@aerie/agent-core` 0.1.7.
- Host Skill management and robot pushes are granted only to runs a person triggered. Dream, observer, team and routine runs no longer receive them.
- Registry schema 53 (51 for group memory M6, 52 for robot push via Chat, 53 retires the push-initiate token scope) and workspace schema 24 (group memory M1–M6 below). Stop every instance and back up before upgrading; older binaries refuse the migrated registry. Never roll back from a backup after a forget: it would restore forgotten text.
- Aerie can ask a connected Agent to push to a group robot. Aerie posts the person's own message to the Agent's Chat room with a `voxloom.push_intent.v3` envelope; ingest checks the envelope's shape only, with no scope, owner or room-kind gate, and any `vlu_` token or web session of the sender works. That turn runs with `robot_push` only and its sends go straight out: the person's own words are the intent, so there is no confirmation round-trip. Status reaches the sender only as a Chat host notice. Pushes a DingTalk member asks for keep the binding's confirmation policy. Registry schema 53 retires the `robot_push:initiate` token scope: stop every instance and back up before upgrading.
- `robot_push` refusals are explicit: each keeps its stable code and now says which gate failed (no grant, another Agent's grant, stale binding, Agent unavailable, robot not bound or disabled, ambiguous name, suspended, quota, content check) and what to do next. `robot_push.list` explains why a robot is unavailable. The packaged `voxloom` skill documents the robot push contract for Agents and hosts such as Aerie.
- Robot push hardening:
  - A robot name or alias that could match more than one robot is refused. Names must be unique across robots, and an exact robot id always wins.
  - A push-verb request goes out without confirmation only when the Agent has a single robot.
  - Button titles and URLs, the confirmation preview and the requester's nickname get the same public-content cleaning as the body. A button URL that carries a credential or a local path is refused.
  - Unusual image and link syntax is stripped.
  - Non-object webhook answers and unexpected send errors are treated as outcome_unknown and never resent.
  - A confirmation prompt that failed to send is retried with backoff.
  - The scheduler rereads the clock before it claims a send.
  - Lost-lease dead letters notify the requester.
  - Plan→Build successors keep the requester's push grant. This requires `@aerie/agent-core` with `origin_client_request_id`.
- Group memory fixes (M1):
  - Automatic proposals (Dream, the observer, periodic and 👍 proposals) no longer recreate an entry whose normalized body is already pending, active or rejected. A person's `沉淀一下` still may.
  - Pending entries carry a persistent six-character short code. `确认沉淀 CODE` and `先不要沉淀 CODE` act on exactly that entry; without a code and with several pending entries, VoxLoom lists them and changes nothing.
  - Memory control commands and observer triggers accept only human senders.
  - Rebinding an installation advances its binding epoch and invalidates its foreground Runtime sessions, including after A→B→A. Old pending questions become unreachable from new messages; they are fenced locally, not cancelled inside Runtime. Each inbox submission is frozen before it reaches Runtime, so crash recovery neither submits twice nor switches Agents mid-run.
  - Dream processes fixed segments. A failed segment stops later ones and is retried with a new attempt; the journal can be `partial`. Inspect or rebuild it with `voxloom dream journal [rebuild] --installation ID`.
- Group memory lifecycle (M2). All memory writes go through one lifecycle service with an audit trail and a per-action authorization matrix (before M3 only the operator has steward rights).
  - Behavior change: Dream no longer creates permanent entries. Its entries are retrieval-only observations that expire with the earliest message of their segment; if every human source was one member, the entry waits for the operator instead. Existing Dream entries become `legacy_auto`, never expire, and can be retired in bulk with `voxloom knowledge candidate retire --tier legacy_auto`.
  - Behavior change: unconfirmed entries expire with their earliest source (30 days without sources); expired entries disappear from retrieval at once and are forgotten by the hourly cleanup, which now also covers paused and unbound installations and clears Dream journal summaries after 30 days.
  - Tombstones: rejected, retired, superseded, edited and forgotten text stops automatic re-proposals, exact or near. A person's `沉淀一下` of withdrawn text asks for `恢复记忆 CODE`.
  - Group commands `查看群记忆`, `撤销记忆 CODE`, `恢复记忆 CODE`, `设置我的回复语言 中文|英文`, `清除我的设置`; `记住：` about the sender is kept only as a reply-language setting. Group rooms never store member-scoped or preference entries.
  - CLI: `knowledge candidate retire|supersede|edit|restore|forget`, `knowledge forget [--cascade | --cascade-from FORGET_ID | --subject ACTOR]`, `knowledge forget-report`, `knowledge member-setting`, and list filters.
  - `knowledge forget` removes an entry and every copy that belongs to it, including Dream summaries and uncommitted output, quoting prompts and their registry copies, and writes a related-entry report. It excludes the entry's source messages from all later model input and starts new Runtime sessions for foreground conversations, Dream and the observer. Output of runs that started before a forget no longer feeds learning.
  - Foreground sessions are replaced before reuse when a group entry was retired, expired, edited or forgotten after the session started.
  - See `docs/operators/group-memory.md`.
- Group memory write policy (M3).
  - Stewards per installation: `voxloom conversation memory-steward add|remove|list` (audited). In a direct chat the one human is the steward; a group without stewards leaves steward operations to the operator.
  - Behavior change: confirmation now sets `use`. An ordinary member's `确认沉淀` gives `retrieval` only; stewards and the operator can choose `群档案` (profile) or `仅检索`. `记住：…` from a member, Dream conventions and single-member Dream facts need a steward or the operator.
  - `记住：<群里的事>` stores a group entry (active profile when a steward says it). Content about the sender or another person is refused and not stored; content that might be personal waits for a steward.
  - Behavior change: Dream sees messages with host numbers and must cite them. Entries without valid numbers, with member scope or preference in a group, or resting only on sent events and assistant replies are dropped and audited. Sent events now appear in the Dream transcript as `[发送事件]`. Dream output prepared by an older binary is dropped at commit.
  - `确认沉淀 CODE` from a steward, or `voxloom knowledge candidate promote`, promotes an observation or `legacy_auto` row. `knowledge candidate confirm --use profile|retrieval`.
  - Dream stays off by default.
- Group memory use contract (M4).
  - Behavior change: every ordinary conversation run gets `MEMORY_PROFILE` (the group's profile entries, up to 2,000 characters, stewards' first, plus the sender's own setting), and questions get a separate `MEMORY_RETRIEVAL` section with unconfirmed observations marked and ranked lower. Group entries no longer appear in the static knowledge section.
  - The entries of each run are frozen with its admission and checked again just before submission; an entry changed or withdrawn in between is left out. Retries reuse the frozen list; crash recovery binds only what was actually submitted.
  - Behavior change: a foreground Runtime session is reused only while the entries it was given are unchanged. On upgrade every existing foreground session is invalidated once (conversation continuity breaks once); `voxloom doctor` reports if that step has not completed.
  - Memory never authorizes tools: `robot_push` still anchors only on the requester's own message.
- Group memory proposals, feedback, prompt settings and cost (M5).
  - Operation proposals: members without authority who send `撤销记忆`, `恢复记忆` or the new `取代记忆 OLD NEW` now leave a proposal (`查看记忆提议`, `确认提议 CODE`, `驳回提议 CODE`; CLI `knowledge action`). Confirming executes it only if the confirmer may act on every target; a target changed since the proposal makes it stale.
  - 👎 on an answer proposes retiring the entries that answer used, and retires them at once when the person may. The reply lists short codes only. Repeated callbacks are idempotent.
  - `voxloom conversation memory-prompts --mode immediate|digest|off` per installation. Every installation stays `immediate`. `digest` replaces immediate confirmation prompts with one daily digest, checked again right before sending; `off` sends no proactive memory prompts.
  - A forget also rewrites every digest announcement that listed the entry, events included.
  - `agent add|update --memory-model MODEL|none`: the observer and Dream use it instead of the Agent's model.
- Agent memory tool (M6). Runs a person triggered get `group_memory.recall`, `group_memory.propose` (pending entries only) and `group_memory.request_retire` (a retire proposal), with or without robots. The authority is its own grant, frozen with the run and revoked by a rebind; every call re-checks the installation, its binding epoch and Agent, and acts in the requester's name only. A run admitted before a forget cannot propose. 👎 now also covers entries the answer read through the tool.
- Group memory review fixes: a digest whose send overlapped a forget is no longer written back to the conversation history; a digest the sender claimed before the workspace recorded it is delivered instead of cancelled, and cancelled once that record has failed for good; `记住：` refuses personal details behind time words or mid-sentence names and holds unclear personal details, and any statement whose subject is a person, as pending (even from a steward); a steward's `记住：` goes into the group profile directly only when it is recognized as a group rule (a rule noun such as 发布/部署/值班/CI/PR, or a group subject with rule content), everything else waits for `确认沉淀`; confirmations keep the confirmer's role at the time; a coding task's memory tool uses the binding epoch from task admission.
- Runtime memory isolation (M1R). Requires `@aerie/agent-core` 0.1.8; startup refuses a Runtime that does not acknowledge the isolation options.
  - VoxLoom runs no longer see Runtime-native `memory.*` tools and no longer receive Experience lessons or failed-tool guidance. They write no Experience run or hit records.
  - `voxloom doctor --json` reports existing Runtime-native memory rows as `runtimeNativeMemory` counts. It never shows content and never deletes anything; see `docs/operators/dingtalk.md` for manual cleanup.

- Console V2 replaces the old web console. Every management page moved to the new client: Agents and their configuration, connections, conversation installations, push robots and bindings, scheduled routines, run records, telemetry, announcements, personal knowledge, coding workspaces, skills, settings, accounts and platform provisioning. The client is bundled into the executable at build time — no CDN, no runtime framework, same-origin only, and the served document carries a `default-src 'self'` policy.
- Console login survives a restart on that browser profile. A personal account stays signed in until logout; an operator restores the saved token only by choosing to. A saved login is bound to the account, epoch and credential fingerprint that created it, so a rotated credential or another account's session cannot be replayed, and logout purges it.
- Telemetry shows retained facts with per-Run drill-down: model usage, tool calls, delivery evidence and coverage, with explicit gap reasons (`sequence_gap`, `not_found`, `source_history_lost`, `pruned_before_<time>`) instead of silent absence. Facts are metadata only — prompts, completions and attachments are never stored. Retention keeps 30 days and at least the newest 64 rows of every stream, and records each pruned range as a gap.
- Personal knowledge bases are self-service: create a KB, upload documents or a ZIP in chunks, review what the parser produced, build a candidate, then activate and associate it with an Agent as separate explicit steps. Nothing is activated, associated or sent to a model implicitly, and a disabled source stops retrieval while its controlled history stays readable.
- Coding and conversation Runs now get a per-Run knowledge scope: a Run sees only the knowledge its own frozen Agent authorization allows, served through a loopback proxy with a per-Run bearer, and the returned Run scope is verified before the result is accepted. The legacy account-wide `knowloom` MCP credential is retired from both executor stores on the first scoped Run of a repository.
- Observability no longer blocks the product: a telemetry ledger that cannot be written leaves the message, run or completion proceeding and reports it as unattributed, and permanent diagnostics are rate-limited to one line per hour per code.
- Requires `@aerie/agent-core` 0.1.8 for `runtime.mcp-scope.v1` and the complete-prompt observation ledger.
- Not in this release: DWS directory sources and scheduled synchronization, KB export/restore with stable original links, and the retention contract for deleted sources versus revoked permissions. The extension centre remains a reserved surface; current Skill installation is unchanged.

## 0.1.3

- Name shared agents as `voxloom:username:agent` so public agents stay distinct.

## 0.1.2

- Ship a host-neutral chat plugin so PZone and Aerie can talk to VoxLoom agents.
- Stream isolated chat tokens as they arrive, and replay the same delta sequence after restart.

## 0.1.1

- Maintenance patch: align package, source fallback, and MCP client version metadata at `0.1.1`.
- Fix DingTalk image downloads, image-only failure replies, and image retention for queued coding tasks and retries. Aerie image execution requires a CLI build supporting `run --input-format json`.

## 0.1.0 - 2026-09-02

- First family-channel release: `bun run compile` then `bun run install:local`
- Publish and update from `/ppusw/share/flymj_share/flyclaw-family/voxloom/`
- Agents can bind multiple KnowLoom knowledge bases
- In-process coding is the default executor; Aerie remains an optional rollback
- Local workbench can run as `voxloom app` and reconnects reload conversation history
- Access tokens persist across restarts after the first successful sign-in
