# VoxLoom live DingTalk Slice 4 gate

This interactive gate verifies the real direct-message lifecycle plus one
bound group's background coding flow: immediate knowledge answers, structured
task acknowledgement, same-group responsiveness, group completion summary,
direct completion detail, callback replay, and reconnect recovery. It writes a
redacted owner-only `voxloom.dingtalk-live.v4` receipt under
`docs/verification/`, ready for review and an explicit commit after
sensitive-field inspection.

The receipt keeps only SHA-256 identities, booleans, observations, and counts.
It never records Client ID, ClientSecret, Robot Code, access tokens, WebSocket
URLs, raw conversation/message IDs, task content, card content, or Runtime
answers.

## Prerequisites

1. Create and publish one DingTalk internal application robot with Stream mode
   enabled. Make sure the current operator can open a direct chat with it.
2. Import and publish the bundled AI card by following
   [the streaming-card setup](../operators/dingtalk-streaming-card.md). Keep the
   generated card template ID available.
3. Commit the intended VoxLoom changes and confirm the tracked VoxLoom and
   `flyclaw-runtime` sources are clean. Build with `bun run compile`. The gate
   rejects a stale binary, a binary built from tracked dirty source, or a binary
   whose embedded VoxLoom revision differs from Git `HEAD`.
4. Prepare a private directory containing valid Runtime
   `runtime-models.json` and `runtime-credentials.json`. The gate uses the first
   configured model ID in sorted order.
5. Prepare a disposable, pre-authorized repository and a specific change that
   can produce a real commit or pull request. Do not point the live gate at an
   unrelated production checkout.
6. Prepare a dedicated DingTalk test group. The same human operator who sends
   the coding request must be able to receive a proactive robot direct message.
7. Provide protected inputs. Do not put ClientSecret in a command argument or
   checked-in environment file:

   ```bash
   export VOXLOOM_DINGTALK_CLIENT_ID='...'
   read -s VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_ROBOT_CODE='...'
   export VOXLOOM_DINGTALK_CARD_TEMPLATE_ID='...'
   export VOXLOOM_RUNTIME_CONFIG_DIR='/private/path/to/runtime-config'
   export VOXLOOM_LIVE_CODING_WORKSPACE='/private/path/to/disposable-test-repository'
   export VOXLOOM_LIVE_CODING_REQUEST='完成约定的小改动，验证并提交；返回 commit 或 PR 标识'
   export VOXLOOM_LIVE_GATE_AUTHORIZED='yes'
   ```

   Set the authorization flag only after the operator has explicitly approved
   real DingTalk messages and repository changes for this run.

## Run

```bash
bun run gate:live
```

The runner creates a fresh owner-only data directory, copies Runtime
configuration into it, creates one assistant-and-coding Agent, registers the
disposable coding workspace, configures the Agent as the connection default,
and starts the compiled single process.

Follow the prompts:

1. Send the requested first direct message and wait for completion.
2. Record separately whether 👀 appeared, disappeared after first card content,
   output grew inside one card, and the final answer was correct.
3. Use DingTalk's Stream callback debugging/replay facility to replay the exact
   first callback with the same `msgId`. The runner requires the durable
   `inbox.duplicate_delivery` counter to increase while the inbox, Runtime run,
   and card stream identity remain unchanged. Operator observation that no
   second reply appeared is stored separately; it cannot make the automated
   check pass.
4. Let the runner restart the compiled process. It verifies that the first
   message's durable run and card state do not change and no Runtime run is
   added.
5. Send the requested second message in the same direct conversation. The
   runner verifies that the installation, workspace, and Runtime session are
   preserved while exactly one new run is created.
6. Add the robot to the dedicated group and send the discovery mention. The
   runner binds the discovered group to the same Agent definition and the
   authorized coding workspace, producing an independent installation.
7. Send the exact coding request shown by the runner. The runner requires a
   protocol-v2 background task whose installation, source inbox, actor,
   structured intention, steps, and request digest are present in that group's
   private workspace. Confirm that the group acknowledgement restates the
   intention, lists preliminary steps, and releases the conversation.
8. While that task is still running, send the requested normal group question.
   The runner compares durable completion times and requires the foreground
   reply to complete no later than the coding task.
9. Wait for the task to settle. The runner requires independently delivered
   group-summary and originator-direct effects. Confirm both visible messages,
   then paste the real commit SHA or PR URL from the detailed result; only its
   SHA-256 is stored in the receipt.
10. Replay the exact coding callback with the original `msgId`. The runner
    requires one unchanged task and unchanged delivery effects; confirm no
    acknowledgement or completion message was duplicated.
11. Let the runner reconnect once more. It verifies that the terminal task and
    all delivery receipts remain unchanged.

The gate passes only when every automated fact is true and every required
visible observation is `yes`. `skip` is recorded as `not_observed` and fails the
receipt rather than being silently treated as success.

## Evidence boundary

Automated fields prove durable application state. Operator fields prove visible
DingTalk behavior. Neither substitutes for the other. The compiled smoke gate
separately proves capability/authority separation, task isolation, foreground
lease recovery into proactive delivery, protocol-v1 compatibility, seeded
durable-run reconciliation in two executable invocations, and the absence of
Python or sidecars.

The organization-group proactive API used by VoxLoom has no documented native
at-user field. The permanent-direct-failure fallback currently contains
textual `@DisplayName` attribution only. The receipt records this fallback as
`not_run` unless a safe provider test is explicitly performed; it must not be
promoted to a native mention claim. The original two-real-group Slice 1
route/reconnect acceptance also remains separate.
