# Contracts

`voxloom-aerie-bridge.v1.json` is the machine-readable VoxLoom <-> Aerie bridge contract: MCP inbound path, server
name, protocol version, tool names, tool error codes, task payload keys, terminal statuses, long-poll and file-upload
limits; the stdio bridge error codes; and the chat path, error codes, session capability keys and agent row keys.

Consumers: Aerie mirrors the file as `contracts/voxloom-aerie-bridge.v1.json` and tests its adapters against it.

The file is generated from code by `src/contracts/aerie-bridge-contract.ts` (static source scans plus imported
constants). `tests/aerie-bridge-contract.test.ts` fails when the JSON drifts from the code.

Update after changing any error code, tool, capability key or limit:

```bash
bun -e 'import {buildAerieBridgeContract} from "./src/contracts/aerie-bridge-contract.ts"; console.log(JSON.stringify(await buildAerieBridgeContract(), null, 2))' > docs/contracts/voxloom-aerie-bridge.v1.json
```

Then copy the file into Aerie's `contracts/voxloom-aerie-bridge.v1.json`. Removing or renaming a code is a breaking
change and needs a `v2` file; adding codes is compatible.
