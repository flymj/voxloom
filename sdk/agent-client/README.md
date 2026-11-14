# @voxloom/agent-client

Zero-dependency client for the VoxLoom Agent API (`/api/agent/v1`): run one of your Agents from your own application and
stream the answer. It uses only `fetch`, streams and `crypto.randomUUID`, so `@voxloom/agent-client` runs in Bun, Node 20+,
an Electron main process and browsers. `@voxloom/agent-client/node` adds local discovery and is Node/Bun only.

## Install

Not published. Copy this directory, or depend on it by path: `"@voxloom/agent-client": "file:../voxloom/sdk/agent-client"`.
It ships TypeScript source (erasable syntax only), which Bun and Node 22.6+ (`--experimental-strip-types`) load directly.

## Use

```ts
import { createAgentClient, checkCompatible, run, isKind } from "@voxloom/agent-client";
import { connect } from "@voxloom/agent-client/node"; // finds the local server and the saved login

const client = await connect();                     // or createAgentClient({ origin, token })
const [agent] = (await client.agents()).filter(a => a.callable.submitTask);
const handle = await run(client, {
  agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId },
  input: "Summarise the selection",
  context: [{ kind: "selection", label: "notes.md:1-9", text: selectedText }],
});
for await (const { event } of handle.events) {
  if (isKind(event, "body.delta")) process.stdout.write(event.delta);
  if (isKind(event, "question")) await client.reply(handle.run.taskId, { expectedRevision: (await client.getRun(handle.run.taskId)).revision, message: "yes" });
}
// or: const answer = await handle.text();
```

Events are the server's run-event log, in order and without duplicates; a dropped connection is resumed with
`Last-Event-ID`. Unknown event kinds are passed through, so test `event.kind` and ignore what you do not know.
Failures throw `AgentApiError` with a `code` from the closed `ERROR_CODES` list.

## Conversations

Runs that name the same conversation continue one Agent session (the Agent remembers earlier turns). The id is yours
(`[A-Za-z0-9._-]{1,64}`); a conversation belongs to one Agent and runs one turn at a time (`conversation_busy`).

```ts
import { conversation, supportsConversations } from "@voxloom/agent-client";
if (!supportsConversations(await client.meta())) throw new Error("update VoxLoom");
const chat = conversation(client, { ownerAccountId, agentId });   // pass an id to continue an earlier one
await (await chat.send("My name is Ada")).text();
await (await chat.send("What is my name?")).text();
const turns = await chat.history();                               // client.conversations() lists them all
```

## Portable Agent bundles (revision 3)

```ts
import { supportsBundles } from "@voxloom/agent-client";
if (supportsBundles(await client.meta())) {                       // needs a management-preset key; export needs you to own the Agent
  const file = await client.exportBundle!(agent, { memory: "agent", knowledge: "describe" });   // { bytes, bundleId, sha256, filename }
  const plan = await other.previewBundle!(file.bytes);             // what will be created / missing, plus plan.confirm
  const imported = await other.importBundle!(file.bytes, { confirm: plan.confirm });           // a NEW Agent in the caller's account
}
```

A bundle is integrity-checked (sha256-pinned) but not signed; it never contains credentials. See the VoxLoom README, "Moving an
Agent between machines".

## Versioning

The version is `<apiMajor>.<revision>.<patch>`. The major is the `v1` in the path; every additive server change bumps the
revision. Call `checkCompatible(await client.meta())` once: the major must match, and the server's revision
(`meta.api.agent.revision`) may be higher or lower than this SDK's `API_REVISION`, so do not rely on newer features
without checking it.

## Contract

`docs/contracts/voxloom-agent-api.v1.json` in the VoxLoom repository lists the routes, error codes, event kinds and
limits; `tests/agent-client-contract.test.ts` keeps this package's constants equal to it.
