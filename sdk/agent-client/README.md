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
Failures throw `AgentApiError` with a `code` from the closed `ERROR_CODES` list (the SDK itself adds `unsupported`, see `CLIENT_ERROR_CODES`).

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

## Moving Agents to the same person's other engine (1.5.11)

`supportsTransfer(meta)` on both sides. The client reads from one engine and writes to the other, each with its own management-preset
key; the engines never talk to each other. For each owned local Agent:

```ts
const from = { accountId: agent.ownerAccountId, agentId: agent.agentId };
const file = await here.exportBundle!(agent, { memory: "agent+person", knowledge: "describe" });
const moved = await there.transferAgent!(file.bytes, { ...from, computer: "MacBook" });   // state: "created" | "existing"
for (let after: string | undefined; ;) {
  const page = await here.transferRuns!(agent.agentId, after === undefined ? {} : { after });   // oldest first, ended turns only
  const missing = new Set(await there.missingTransferRuns!(from, page.runs));
  for (const run of page.runs.filter(item => missing.has(item.runId))) {
    // upload run.files (transferRunFile) and run.artifacts (getRunArtifactContent) with uploadFile, then:
    await there.transferRun!(from, run, { files: uploadIds, artifacts: artifactUploadIds });
  }
  if (page.next === null) break;
  after = page.next;
}
```

The source is only read. Nothing there is replaced: a name that is taken gets the computer's name behind it, and every call can be repeated
(an interrupted transfer simply runs again), because Agents, turns and memories are recognised by where they came from. The Agent's long-term
conversation continues in the new Agent's long-term conversation, and the first new turn hands the model a bounded transcript of what came
before. Credentials, model keys, knowledge content, workspace files, schedules, groups and tool steps do not travel. `transferAgent` fails with
`toolCode: "model_missing"` when the account has neither the Agent's model nor a default one.

### Copies that go both ways (1.5.16)

`supportsTransferLinks(meta)`. After `there.transferAgent` made a copy of an Agent, `here.linkTransfer({ accountId, agentId } /* the copy, on its engine */, agentId /* the
Agent here */)` tells the first engine that the copy is its own Agent. Transferring the copy back then brings only its new turns and memories, each into the conversation it
continues. `transferLinks()` lists what an engine knows: `linked: false` for a copy that a transfer made, `true` for an Agent named this way. `transferAgent(…, { update: true })`
also brings a copy's definition up to date (`state: "updated"`); a copy that somebody changed keeps what it has.

### What an outside A2A caller may do (1.5.17)

`supportsA2aGrants(meta)`. An A2A caller may talk with your Agent and have it look things up (read-level MCP tools, knowledge bases, the web). `setA2aGrant(agent, caller, { full, servers })` opens more for one caller: `caller` is an A2A
key's `tokenId` or `contact:<contactId>`. `servers` ticks MCP tools of your own servers (`testMcpServer` lists them); they run with your connection and **without asking
you**. `only` holds a tool's text arguments to fixed values, for example one project. `full: true` gives the caller everything the Agent can do in your own private chat,
files and commands on your computer included. The call replaces the caller's whole grant; `{ full: false, servers: [] }` takes it back, also from a running task.

```ts
await client.setA2aGrant(agent, key.tokenId, { full: false, servers: [
  { serverId: "code-review", tools: [{ name: "get_diff" }, { name: "merge", only: { project: ["team/app"] } }] },
] });
```

### One key for chat, pictures and voice (1.5.18)

`supportsProviderKeyReuse(meta)`. An image provider can use the key of a configured model provider on the same server: the `update_imagegen_provider` Change takes
`keyProviderId`, and adds the provider when it does not exist, without asking for a key. A changed key counts for both. `providerRealtime(providerId, { model, protocol })`
gives the address and headers of a WebSocket on this server that VoxLoom connects to the provider's realtime endpoint with its key; frames pass unchanged. When the
provider refuses, the socket closes with `4000` plus the HTTP status, or `4000` alone when it could not be reached.

## Managing VoxLoom from a conversation (revision 4)

`management: true` on a run asks for the in-conversation control plane (`voxloom_admin`). It needs a management-preset key
(a usage key is refused with `scope_required`), an Agent you own or were granted, and the usual rules (not a delegated,
shared-group or rehearsal run). Without the flag a run never gets it. The A2A backend refuses the option (`unsupported`).

```ts
import { supportsManagement } from "@voxloom/agent-client";
if (supportsManagement(await client.meta())) await run(client, { agent, input: "Which models do I have?", management: true });
```

## Changes: configuration writes you can show, confirm and undo (revision 4)

A **Change** is the host-held, frozen record of one configuration write. Everything in it is written by the host (never by a
model): `summary`, `items` (`label`, `action`, `before`, `after`, and `text` = the full value where `after` was clipped, such as an
Agent's instructions), `tier` (`direct` applied at once, `confirm` waits for you), `state`, `digest`, `expiresAt` (72 hours while
pending: as long as a parked question waits) and `undoable`. `fields` is reserved and always empty. Needs a management-preset key and your own account
(`supportsChanges(meta)`); a usage key gets `scope_required`.

```ts
import { supportsChanges } from "@voxloom/agent-client";
if (supportsChanges(await client.meta())) {
  // The app's own button: one catalog write tool (never task tools, never reads).
  const { result, change } = await client.createChange!({ tool: "update_agent", args: { ref: `${owner}/${agentId}`, expectedRevision: 3, name: "Scout" } });
  if (change.state === "pending") {
    // Show change.summary and change.items; the digest binds your decision to exactly what was shown.
    await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest }); // confirmation_mismatch if it changed
  } else if (change.undoable) {
    await client.undoChange!(change.changeId); // revision_conflict once the Agent has moved on
  }
  const waiting = await client.listChanges!({ state: "pending" });
}
```

`update_agent` through a Change takes the fields a conversation may change (name, model, instructions, serviceProfile,
thinkingEffort, knowloomKbs, mcpServers, enabled). Only an applied Agent definition change is undoable; others report
`undoable: false`. Changes are kept in the server's database, so a server restart keeps them: pending ones stay decidable
(by id, with their digest) for 72 hours and then end `expired`, never applied; ended ones stay listable and undoable for 24 hours
(your own app's) or 72 hours (those a run's model proposed). A Change can be decided after the run that proposed it has ended or
the server restarted: it is applied as frozen, with the same stale and digest checks, and its `outcome` says the run was not told.
A run that asked for `management` also reports the Changes its model proposed as
`run.changes` (the older `run.selfApprovals` is unchanged); the model never sees a Change id or digest.

**Instructions need you, skills need you.** A model's change to an Agent's `instructions` (in a conversation, or the Agent editing
itself) is never applied by the model: it becomes a pending Change whose item carries the full proposed text (`item.text`), and the
digest you send binds your approval to exactly that text. The same call from your own app (`createChange` with `update_agent`)
is your click, so it applies at once and stays undoable. Tools that cannot be undone (deleting an Agent, forgetting a memory,
withdrawing a share, unbinding a conversation, ...) are pending Changes too, and a direct write a model made in a run appears in
`run.changes` as an applied receipt, with `undoable` where the write has an inverse (restoring the Agent revision, or
pausing and resuming, enabling and disabling, retiring and restoring a memory).

**Choosing a model.** `client.listModels!()` (`supportsModels(meta)`) lists the models an Agent can be given as
`{ modelId, label, default }`; never an endpoint or a key. Pass a `modelId` as `model` to `create_agent` or `update_agent`; leave
`model` out and the Agent follows the default (the row marked `default`), also after the default changes.

**Attaching library skills.** `client.listLibrarySkills!()` (`supportsLibrarySkills(meta)`) lists the owner's installed library
skills as `{ name, description, level }`; there is never a path. Attaching them is a Change that waits for you:

```ts
const { change } = await client.createChange!({ tool: "attach_agent_skills", args: { ref: `${owner}/${agentId}`, expectedRevision: 3, skills: ["pdf-reader"] } });
// change.state === "pending"; change.items name each skill with its access level; approve with the digest.
await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest }); // stale if the Agent or the skill moved
```

**Machine-readable Changes.** Match on stable fields, never on Chinese labels: each `change.items[]` carries `key` and `field` next to
`label` (`key: "skills+:pdf"`, `field: "skills"` for an attached skill; `field: "instructions"` for an instructions change), and
`change.agent` is `{ ownerAccountId, agentId }` when the change targets an Agent (absent for platform tools). A refused
`createChange` keeps the message as is and adds `error.toolCode` (the body's `details.toolCode`), for example `default_model_unavailable`
on `create_agent` without a default model, although the `code` stays inside the closed set (`invalid_request`).

**Secret fields: adding a model provider.** Some Changes need a value only you can type, such as the API key of a model provider
(`add_model_provider`, an operator tool). With `supportsChangeFields(meta)` the Change lists them as `change.fields`
(`{ name, label, secret: true }`): a model in a chat, or your app through `createChange`, never carries the key (a call that
does is refused), and the Change is always pending. You supply the values when you approve, and only there:

```ts
const tools = await client.listChangeTools!(); // name, description, area, tier, inputSchema, fields: build the dialog from these
const { change } = await client.createChange!({ tool: "add_model_provider",
  args: { providerId: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o"] } });
// change.fields === [{ name: "apiKey", label: "API 密钥", secret: true }]; change.items never show a value.
await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest, fields: { apiKey } });
```

All declared fields are required on approve, unknown names are refused, a value is a string of 1-8192 characters, and a rejection
carries none. The value reaches the executor once and is never stored on the Change, listed, logged or echoed in an error. The run
approval route, a DingTalk confirm code, the Workbench card and the Console task page cannot approve such a Change
(`confirmation_required`: finish it in the app or Console). The digest covers the arguments and the field declarations, not the values.

**Host approvals.** With `supportsHostApprovals(meta)` a management-preset key may decide `run.selfApprovals` and
`run.mcpApprovals` with `client.approve(runId, approvalId, { expectedRevision: item.revision, decision })`. A usage key, or any
decision at all from remote MCP `approve_task`, is still refused with `confirmation_required`.

## What a run did: thinking, tools and calls to other Agents

With `supportsActivity(meta)` (the `activity` capability) a management-preset key can read what one of its own runs did, while it runs
and afterwards:

```ts
let after = 0;
const { items, nextAfter, agentCalls } = await client.runActivity!(runId, { after });
after = nextAfter; // poll again with it while the run is going
```

`items` are ordered by `seq`: `thinking` (the model's reasoning text of one turn), `tool` (`phase: "called"` with the `input`, then
`completed` / `failed` / `cancelled` / `waiting_approval` with `summary`, `output` or `errorCode`; pair them by `callId`) and `notice`
(`model_failover`, `model_retry`). `agentCalls` is the whole current list of calls the run made to other Agents: who, the state, what
was asked and answered, and `childRunId`, the other Agent's own run, whose activity is read the same way. Text is bounded and was
masked for credentials when it was recorded; it is the owner's own record and is not shown to anyone else. A usage key gets
`scope_required`, somebody else's run `not_found`. The A2A backend has no `runActivity`.

## Talking to an A2A agent

`@voxloom/agent-client/a2a` is a second backend behind the same `AgentBackend` interface, so `run()`, `conversation()` and
`isKind()` work unchanged. It is a hand-written JSON-RPC + SSE client for A2A 1.0 (no `@a2a-js/sdk`, no dependencies, browser-safe).

```ts
import { run } from "@voxloom/agent-client";
import { createA2aBackend } from "@voxloom/agent-client/a2a";

// agentUrl is the Agent's A2A endpoint; its card is read from <agentUrl>/.well-known/agent-card.json
const peer = createA2aBackend({ agentUrl: "https://host/a2a/agents/ID", token: "vlu_…" });
const meta = await peer.meta();                       // { backend: "a2a", product: <card name>, api: { a2a: { protocolVersion } }, … }
const [agent] = await peer.agents();                  // one entry, built from the card
const handle = await run(peer, { agent, input: "Summarise the selection", context: [{ kind: "note", label: "n", text: "…" }] });
for await (const { event } of handle.events) {
  if (event.kind === "body.commit") console.log(event.text);               // committed bodies only
  if (event.kind === "question") await peer.reply(handle.run.taskId, { expectedRevision: 0, message: "yes" });
}
// or: const answer = await handle.text();
```

`createA2aBackend({ agentUrl, token?, fetch?, card?, pollIntervalMs?, retryDelayMs? })`. The token is sent only to
`agentUrl`'s origin: if the card names a different origin for its JSON-RPC interface it is ignored and `agentUrl` is used.

| | Agent API (`createAgentClient`) | A2A (`createA2aBackend`) |
|---|---|---|
| Token deltas | `body.delta` events | no: only committed bodies (`body.commit`) |
| Questions | `question` event, `reply` | `INPUT_REQUIRED` becomes a `question` event; `reply` sends a message to the task |
| Approvals | `approve` | no: `approve()` throws `unsupported` (VoxLoom's A2A door reports `AUTH_REQUIRED`, shown as `waiting_for_approval`; the owner decides in the Console) |
| Context items | structured, rendered by the server | no field in A2A: the SDK renders them into the message text with the same renderer (`renderRunInput`) |
| Files | `files` on `startRun` | not in v1: `startRun` with `files` throws `unsupported` |
| Conversations | shared Agent session, `conversations()` | `conversation` is the A2A `contextId`: it groups tasks (`conversationRuns` uses `ListTasks`); whether the peer remembers earlier turns is up to the peer (VoxLoom's A2A door does not: each task is a fresh run); `conversations()` throws `unsupported` |
| Bundles | `exportBundle` / `previewBundle` / `importBundle` | absent |
| Transfer | `transferAgent` / `transferRuns` / `transferRunFile` / `missingTransferRuns` / `transferRun` | absent |
| Events | SSE, resumable with `Last-Event-ID` | SSE via `SubscribeToTask`, re-subscribed after a drop and de-duplicated; polls `GetTask` when the card does not advertise streaming |

Notes: `readSeq` is assigned by the client (A2A has no event log), so `after` is best effort across processes. `revision`
of a run is synthetic (it counts the changes this backend instance has seen) and `expectedRevision` is accepted and
ignored. `idempotencyKey` becomes the message id. A rejected task is a failed run whose terminal event has code
`not_started`. Failures throw `AgentApiError`: HTTP 401 `unauthorized`, 403 `not_granted`, JSON-RPC task-not-found
`not_found`, unsupported operations `unsupported`, transport trouble and 5xx `unavailable` (status 0 when no answer arrived).
`unsupported` is a client-side code (`CLIENT_ERROR_CODES`), not part of the server contract. `checkCompatible(meta)` is
for the Agent API; for an A2A peer read `meta.backend` and `meta.api.a2a`.

## Group chat: imported A2A Agents as members (1.4.26)

`supportsGroupA2aMembers(meta)` (`capabilities.groupA2aMembers`): a person can add an Agent they imported over A2A to a group. It takes turns like any member, called by
the importer's own engine with the importer's key. The member carries `agentKind: "a2a"` (`GroupMember`, `member.joined`, `AgentAttestation.body.kind`), a turn that
cannot run ends `unavailable` / `failed` with a `GROUP_A2A_TURN_REASONS` code and a `detail` in words. The group's transcript window is sent to the Agent's provider on
every turn it takes. Wiring: `docs/group-a2a-members-client-wiring.md` in the VoxLoom repository.

## Waking the conversation's Agent (1.4.27)

`supportsConversationWake(meta)` (`capabilities.conversationWake`): when background work the Agent started in a conversation (`run_in_background`, a Watch) finishes, the engine
gives the conversation's own Agent a real turn (same session as the user's turns), once the conversation is free, and the Agent's reply is that run. The turn is
announced by the account event `conversation.run_started { conversationId, ownerAccountId, agentId, runId, origin: "wake" }` (management preset): attach to `runId`
like to a run you started. In `history()` such a turn has `origin: "wake"`, an empty `input` and `wake: { kind: "background" | "watch", title }` (also on the `RunView`);
draw a muted line instead of a user bubble. While it runs the conversation is `busy`; a wake that cannot be admitted waits (at most 24 h) and is never dropped for a busy conversation.

## Other Agents answer in their own voice (1.4.28)

`supportsPeerReplies(meta)` (`capabilities.peerReplies`): when the user asks the Agent of a turn to ask or talk to another Agent (`agent_call` with `reply: "direct"`, the default in app
conversations), that Agent's full answer is its own message in the turn. It arrives live as the run event `peer.reply { callId, agent: { ownerAccountId, agentId, name }, remote, text, at }`
(replayable from the event log like any event) and is listed in `RunView.peerReplies` (also on every `history()` turn's `run`), oldest first; de-duplicate by `callId`. Draw each one as a message
authored by `agent` (`remote`: an imported A2A / Qoder Agent), before the asked Agent's own text. The asked Agent does not repeat it: a turn that showed a reply and wrote nothing of its own ends
`outcomeKind: "silent"` with no `resultText`, which here must not hide the turn.

## Public drafts (1.4.29)

`draftPublicReply({ agent, message }, { signal })` drafts text for a public audience with an owned local Agent's model, effort, public service profile and visible skills. Only a management credential can call it. The draft has no tools, history, memory or delivery. Skill authors can put public instructions of up to 2,048 characters in the string field `metadata.voxloom-public-guidance` of a bound SKILL.md. The host verifies the selected package digest before reading that excerpt. A caller with permission to publish must validate the returned text and recheck that permission before sending.

## Progress prose filter (1.5.5)

What an Agent says while working is filtered before it is shown, by one implementation shared by VoxLoom and its clients
(pure, no server call). `acceptMonologueLine(text, { redact? })` returns one line of 1 to 3 sentences clipped to 140 code
points, or `null` for a draft or plumbing: code fences, tables, headings, URLs, host paths, several list items, internal
tool identifiers or secrets (pass `redact` to apply your own redaction first). `rollingMonologue(lines)` keeps the newest
4; `sanitizeWireMonologue(raw)` bounds lines that crossed a process boundary; `monologueFromActivityItems(items)` reads
the titles and notes of a run's plan from `runActivity` items (`thinking` items only with `includeThinking`);
`selectA2aMonologueStages(stages)` hides generic stage markers once a remote Agent has said something concrete.
These lines are live status: do not store them as conversation history.

## Versioning

The version is `<apiMajor>.<revision>.<patch>`. The major is the `v1` in the path; every additive server change bumps the
revision. Call `checkCompatible(await client.meta())` once: the major must match, and the server's revision
(`meta.api.agent.revision`) may be higher or lower than this SDK's `API_REVISION`, so do not rely on newer features
without checking it.

## Contract

`docs/contracts/voxloom-agent-api.v1.json` in the VoxLoom repository lists the routes, error codes, event kinds and
limits; `tests/agent-client-contract.test.ts` keeps this package's constants equal to it.


For clients that render a private Agent conversation, use `steerDelivery` when
`meta.capabilities.deliverySteer` is true. An ordinary steer returns
`accepted`. During final answer delivery, a `continued` response contains
the settled previous run and the newly admitted run in the same conversation.
Render the previous result before the new user message, then follow the new
run's events. Reusing the input ID with the same message replays the receipt.

### DingTalk group duties

When `supportsDingTalkDuties(await client.meta())` is true, a management key can call
`client.dingTalkDuties(agent, action)` for its owner's local Agent. List returns the digital twins
assigned to that Agent and each twin's DingTalk group settings. Search returns expiring candidates.
Bind the candidate the owner selected, then configure its role. A mutation returns
`{kind: "changed"}` after the host applies it. Read the list again for the authoritative revision.
To pause a group, configure just `{enabled: false}` with its current revision. This preserves
its instructions, permissions and reply policy. The account's DWS identity and credentials remain
in VoxLoom.

Engines advertising `dingTalkDutyProfiles` include a `profiles` array in the duty list and a
`profileId` and `profileLabel` on each twin. Pass the selected opaque `profileId` to
`create`. Omission is allowed with a single connected identity. A new authorization
invalidates its previous selection. Search, bind and configure continue to take the twin ID.
Use an exact profile label or an exact, unique entry from its optional verified `aliases` for a named search.
If a label or alias matches multiple accounts, ask the owner to choose.

With `dingTalkDutyOrganizations`, a duty profile label is the DWS organization name.
Clients can present that label without exposing the signed-in person's name.
The returned profile ID is opaque and selects the organization for the lifetime of a binding.

An incomplete organization list can include `unavailableOrganizations`. Each entry contains
only the organization's display label and a classified reason. These entries have no handle
and cannot be used to create or execute a duty. A locally usable profile does not certify that
a subsequent network request will be accepted by DingTalk.

## Contacts with people on other engines (1.5.1)

`supportsContacts(meta)` says whether the engine holds contacts. A person asks their own engine for a contact card and hands it to one
other person; that person's client previews it and connects; the card's owner accepts or declines. A contact grants nothing yet.

```ts
const card = await ada.createContactInvite!({ note: "IPD pilot" });       // card.code: one-time, show once
const preview = await bo.previewContactCard!(card.code);                  // name, fingerprint, privateAddress; nothing is sent
await bo.connectContact!(card.code, { allowPrivate: preview.privateAddress });
const [request] = (await ada.listContacts!()).filter(c => c.state === "pending_in");
await ada.acceptContact!(request!.contactId);                             // both sides: active
```

`contact.changed` on the account event stream says when to re-read `listContacts()`. See `docs/contacts-client-wiring.md`.
