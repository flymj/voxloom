# VoxLoom live DingTalk direct-message gate

This interactive gate verifies the real direct-message lifecycle: automatic
binding, native 👀 reaction, one incrementally updated AI card, callback replay,
and process restart. It writes a redacted owner-only
`voxloom.dingtalk-live.v2` receipt under `docs/verification/`, ready for review
and an explicit commit after sensitive-field inspection.

The receipt keeps only SHA-256 identities, booleans, observations, and counts.
It never records Client ID, ClientSecret, Robot Code, access tokens, WebSocket
URLs, raw conversation/message IDs, card content, or the Runtime answer.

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
5. Provide protected inputs. Do not put ClientSecret in a command argument or
   checked-in environment file:

   ```bash
   export VOXLOOM_DINGTALK_CLIENT_ID='...'
   read -s VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_ROBOT_CODE='...'
   export VOXLOOM_DINGTALK_CARD_TEMPLATE_ID='...'
   export VOXLOOM_RUNTIME_CONFIG_DIR='/private/path/to/runtime-config'
   ```

## Run

```bash
bun run gate:live
```

The runner creates a fresh owner-only data directory, copies Runtime
configuration into it, creates one Agent, configures it as the connection's
default Agent, and starts the compiled single process.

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

The gate passes only when every automated fact is true and every required
visible observation is `yes`. `skip` is recorded as `not_observed` and fails the
receipt rather than being silently treated as success.

## Evidence boundary

Automated fields prove durable application state. Operator fields prove visible
DingTalk behavior. Neither is substituted for the other. The compiled smoke
gate separately proves two direct conversations receive isolated workspace and
Runtime session identities, an interrupted final card update resumes without a
second card or Runtime rerun, and no Python or sidecar process is started.

The original two-group live acceptance remains a separate historical Slice 1
gate. This direct gate does not claim that two real groups were exercised; any
unperformed group, reconnect, or passive-message observation must remain
explicitly `NOT RUN` in the verification receipt.
