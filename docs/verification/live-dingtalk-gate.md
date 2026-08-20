# VoxLoom Live DingTalk Gate

This gate is intentionally interactive because it verifies a real internal
DingTalk robot, two real groups, network recovery, and restart behavior. It
writes a redacted `0600` receipt under `receipts/`; it never records ClientID,
ClientSecret, access tokens, WebSocket endpoints, session webhooks, or raw
conversation IDs.

## Prerequisites

1. Create one DingTalk internal application, enable its robot in Stream mode,
   publish it, and add the robot to two test groups.
2. Commit the intended VoxLoom changes, confirm VoxLoom and the tracked
   Flyclaw Runtime source are clean, then build with `bun run compile`. The
   runner rejects a binary whose embedded VoxLoom revision differs from the
   current Git `HEAD`, or which was built from tracked dirty source.
3. Prepare a private directory containing valid Flyclaw
   `runtime-models.json` and `runtime-credentials.json`. The gate selects the
   first configured model ID in sorted order for both test Agents.
4. Export the protected inputs. Never put ClientSecret in a VoxLoom command
   line or shell history:

   ```bash
   export VOXLOOM_DINGTALK_CLIENT_ID='...'
   read -s VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_CLIENT_SECRET
   export VOXLOOM_DINGTALK_ROBOT_CODE='...'
   export VOXLOOM_RUNTIME_CONFIG_DIR='/private/path/to/runtime-config'
   ```

## Run the gate

Start:

```bash
bun scripts/live-dingtalk-gate.ts
```

Then follow the prompts in this exact order:

1. Mention the robot in group A. Confirm that the group appears under
   discovery before it is bound, then bind it to Agent A when prompted.
2. Mention again and confirm that the response reflects Agent A's distinct
   instruction.
3. Repeat discovery and binding in group B with Agent B; confirm the two
   responses reflect different instructions.
4. In DingTalk's Stream callback debugging/replay facility, replay the exact
   captured group A callback with the same `msgId`. Confirm DingTalk reports a
   successful callback ACK. The gate then verifies the real
   normalize → durable accept → ACK path incremented the durable duplicate
   delivery counter without creating another inbox/run.
5. Interrupt network access, wait for connection health to leave `ready`,
   restore access, and wait for health to return to `ready`.
6. Let the gate restart the compiled binary. Mention in group A again without
   rebinding and confirm the response.
7. Send one non-mentioned group message and record `yes`, `no`, or `skip`.
   This observation does not determine Slice 1 success because DingTalk Stream
   may not deliver passive group traffic to the robot.

The gate copies Runtime configuration into a fresh owner-only data directory,
uses one Stream connection for both groups, and deletes that temporary data at
the end. The surviving receipt contains only hashes of the two conversation
IDs and minimal run/outbound identities.
