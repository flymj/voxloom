# Explicit robot_push refusals and the voxloom skill contract: evidence, 2026-09-28

- **Starting point:** VoxLoom `1ffb84d`. The files this slice touches were identical on disk to the working copy used here. flyclaw-runtime `7269a30d` is unchanged.
- **Scope:** the robot_push refusal path and the packaged `skills/voxloom` skill. Grant eligibility, anchors, confirmation and quotas are unchanged.
- **Not in scope:** memory M0–M6 work and the frontend.

## Finding: "webhook / websocket push"

The only outbound path from an Agent to a DingTalk group it is not talking in is the bound custom robot. It is the `robot_push` host capability: an HTTPS POST to `oapi.dingtalk.com/robot/send`, in `src/notify/dingtalk-robot.ts`.

"WebSocket" in this code base is the **inbound** DingTalk Stream connection (`dingtalk-stream` in `src/channels/dingtalk/adapter.ts`). The Workbench and Chat event feeds are SSE, not WebSocket. None of them is an Agent push path. I found no other push channel the owner could have meant, so this slice changes nothing outside `robot_push`.

One related fact is recorded in the skill: a Workbench HTTP post is the **operator** (the owner surface). A named-robot push from there is direct, so a host must not post through it on another person's behalf.

## Refusals (`src/notify/robot-push-broker.ts`)

The Runtime passes a host capability error's `code` and message (capped at 1000 characters) to the model. `flyclaw-runtime` `in-process/host-capabilities.ts` does this: only codes that fail validation become `host_capability_failed`. So the broker's messages are what the model sees.

Every refusal keeps its code and now reads:

`robot_push 已拒绝（<code>）：<the gate that failed and why> 下一步：<what to do>`

| Code | Old message | Now distinguishes |
|---|---|---|
| `run_not_eligible` | "This run is not allowed to push to robots." | No grant (not human-triggered, or pruned after 14 days), versus a grant that belongs to another Agent. Relayed text, skills and memory are not authority. |
| `stale_binding` | "…binding is no longer current." | The conversation was disabled, unbound or rebound; ask again in the current conversation. |
| `agent_unavailable` | "The Agent is not available…" | The Agent was deleted, disabled, or is not local. |
| `robot_not_bound` | "No bound robot named X. Available: names" | An unknown name (lists names **with ids**), a known robot whose binding or robot is disabled (new detail, still refused), or nothing bound (`robot bind`). |
| `robot_ambiguous` | English | Lists every candidate with its id; says to use the `robot_id`. |
| `robot_suspended` | English | The credential was rejected. The raw DingTalk error is not exposed. Names `voxloom robot rotate --robot ID`. |
| `requester_quota_exceeded`, `daily_cap_reached` | English, no numbers | The requester, the limit and the operator knob (`--hourly` / `--daily`). |
| `link_invalid`, `link_sensitive`, `title_invalid`, `text_invalid`, `text_too_long` | The content error only | "没有通过公开群消息的检查：<detail>", plus a per-code fix. |

**Bug fixed on the way.** A whitespace-only `text` passed the dry run (the size headroom made the body non-empty). The announcement store then rejected it with an opaque error, which would have reached the model as `host_capability_failed`. The broker now renders once without headroom, so this is refused as `text_invalid`.

Additive changes:
- `robot_push.list` adds `unavailable_reason` for a suspended robot.
- The tool instruction and the `send` description tell the model to relay refusals, not to retry under another name, and that memory or skills never authorize a push.

Eligibility is unchanged. Every gate still refuses. The only new branch looks up disabled bindings so that the refusal can say why; it still throws `robot_not_bound`.

## Skill

- **`skills/voxloom/SKILL.md`.** A new section, "Group robot push (`robot_push`)", covers:
  - operator setup;
  - when the tool is offered;
  - list/send;
  - host-owned confirmation (`确认推送 CODE`);
  - the refusal form;
  - that memory and skills are never authority;
  - the host (Aerie) contract.

  The description now covers robot pushes.
- **`skills/voxloom/references/robot-push.md`** (new): arguments, results, the direct-versus-confirm rules, the full refusal code table, and the Agent-loop contract for hosts.
- **`skills/voxloom/references/cli.md`:** a "Group robots" command block (it was missing).
- **Validation:**
  - `quick_validate.py skills/voxloom` reports "Skill is valid!".
  - `voxloom --data-dir <tmp> init|robot list|robot bindings --json` run cleanly.

## Owner clarification: push intent inside the Agent loop

- **Implemented:** the skill and the tool instruction state the contract. A push must come from a human-triggered turn that VoxLoom admits. VoxLoom records the grant and computes the anchor itself. A host must not:
  - build a parallel delivery channel;
  - call the webhook itself;
  - answer or skip confirmation;
  - use the Workbench operator surface for someone else;
  - treat skill or memory text as authority.
- **Deferred (not wired):** the structured envelope `voxloom.push_intent.v1`.
  - Fields: `requested_by`, `source_text`, `destination`, `confirm: host_default|always`.
  - Semantics: it can only narrow; it never grants, anchors or confirms.
  - It is specified in `docs/superpowers/specs/2026-09-28-aerie-robot-push-intent-protocol.md`.
  - No inbound event or loop message has a field for it yet (`ChannelEvent` and `WorkbenchIngestInput` carry text and sender only), so I did not add a partial transport.

## Tests

`tests/notify-robot-push.test.ts` gains the block "robot_push refusals are explicit (code + gate + next step)", with 9 tests. Each asserts:
- the stable `code`;
- the `robot_push 已拒绝（code）` prefix;
- a gate-specific phrase and a `下一步：` next step;
- a length between 40 and 1000 characters;
- that none of the old one-liners appears.

Codes covered: `run_not_eligible` (no grant, pruned grant, another subject), `stale_binding` (unbind), `agent_unavailable` (disabled), `robot_not_bound` (unknown, disabled binding, none bound), `robot_ambiguous`, `robot_suspended` (and list `unavailable_reason`; the raw errcode is not exposed), `requester_quota_exceeded`, `daily_cap_reached`, `link_invalid` (URL, and too many links), `link_sensitive`, `title_invalid`, `text_invalid`, `text_too_long`.

The provider test checks that the code and message pass through unchanged, and that the instruction mentions refusals and memory. Three existing assertions that matched the English text were updated.

With the old broker, 12 of the 49 tests in the file fail: the 9 new ones and the 3 updated ones.

| Command | Result |
|---|---|
| `bunx tsc --noEmit` | exit 0 |
| `bun test tests/notify-robot-push.test.ts tests/notify-robot-push-runtime.test.ts tests/routine-control-runtime.test.ts tests/memory-host-authority-runtime.test.ts tests/announcement-*.test.ts` | 67 pass, 0 fail |
| `bun test` (full, cloud sandbox) | 2470 pass, 7 skip, 5 todo, 7 fail |

The 7 full-suite failures are the sandbox's known environment set:
- the skill CLI round trip;
- 5 bwrap/OS-sandbox tests;
- compiled build metadata.
