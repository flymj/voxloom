import { API_MAJOR } from "./constants.ts";
import type { AccountEventMessage, AgentBackend, AgentRef, ConversationTurn, LoggedRunEvent, Meta, RunContextItem, RunFile, RunView, StartRunInput } from "./types.ts";

export interface RunHandle {
  run: RunView;
  /** Each iteration opens a fresh stream that replays the run's log from its first event. */
  events: AsyncIterable<LoggedRunEvent>;
  /** Drains the events and returns the final answer text. */
  text(): Promise<string>;
}

/** Starts a run, generating an idempotency key when the input has none. */
export async function run(backend: AgentBackend, input: StartRunInput, options: { signal?: AbortSignal } = {}): Promise<RunHandle> {
  const started = await backend.startRun({ ...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID() });
  const open = (): AsyncIterable<LoggedRunEvent> => backend.events(started.taskId, options.signal === undefined ? {} : { signal: options.signal });
  return {
    run: started,
    events: { [Symbol.asyncIterator]: () => open()[Symbol.asyncIterator]() },
    async text() {
      const committed = new Map<string, { text: string; progress: boolean }>();
      let resultOutputId: string | undefined;
      for await (const { event } of open()) {
        if (event.kind === "body.commit") committed.set(String(event.outputId), { text: String(event.text), progress: event.purpose === "progress" });
        else if (event.kind === "terminal" && typeof event.resultOutputId === "string") resultOutputId = event.resultOutputId;
      }
      const named = resultOutputId === undefined ? undefined : committed.get(resultOutputId);
      if (named !== undefined) return named.text;
      const last = [...committed.values()].reverse().find(body => !body.progress);
      if (last !== undefined) return last.text;
      return (await backend.getRun(started.taskId)).result?.text ?? "";
    },
  };
}

/** Major must match; the server's revision may be higher or lower, so read `meta.api.agent.revision` before using newer features. */
export function checkCompatible(meta: Meta): { ok: true } | { ok: false; reason: string } {
  if (meta?.backend === "a2a") return { ok: false, reason: "This peer speaks A2A, not the VoxLoom Agent API." };
  const major = meta?.api?.agent?.major;
  if (typeof major !== "number") return { ok: false, reason: "The server does not report an Agent API version." };
  if (major !== API_MAJOR) return { ok: false, reason: `The server speaks Agent API v${major}; this client speaks v${API_MAJOR}.` };
  return { ok: true };
}

/** True when the server offers conversations (API revision 2 or the `conversations` capability). */
export function supportsConversations(meta: Meta): boolean {
  return meta?.capabilities?.conversations === true || (meta?.api?.agent?.revision ?? 0) >= 2;
}

/** True when the server offers portable Agent bundles (API revision 3 or the `bundles` capability). */
export function supportsBundles(meta: Meta): boolean {
  return meta?.capabilities?.bundles === true || (meta?.api?.agent?.revision ?? 0) >= 3;
}

/** True when the server can hand over and take over Agents with their conversations between one person's own engines (`transfer`, SDK 1.5.11). */
export function supportsTransfer(meta: Meta): boolean {
  return meta?.capabilities?.transfer === true;
}

/** True when the server can be told which of its Agents is a copy of which one elsewhere, and keeps copies up to date (`transferLinks`, SDK 1.5.16). */
export function supportsTransferLinks(meta: Meta): boolean {
  return meta?.capabilities?.transferLinks === true;
}

/** True when the server accepts `management` on run creation (API revision 4 or the `management` capability). */
export function supportsManagement(meta: Meta): boolean {
  return meta?.capabilities?.management === true || (meta?.api?.agent?.revision ?? 0) >= 4;
}

/** True when the server offers Changes (the `changes` capability). */
export function supportsChanges(meta: Meta): boolean {
  return meta?.capabilities?.changes === true;
}

/** True when a Change can carry owner-supplied fields (an API key) and the server lists the tools an app may call as Changes (the `changeFields` capability). */
export function supportsChangeFields(meta: Meta): boolean {
  return meta?.capabilities?.changeFields === true;
}

/** True when a new-Agent proposal can carry a `placement` and a decision can override it with `placement: "here"` (the `agentPlacement` capability). */
export function supportsPlacement(meta: Meta): boolean {
  return meta?.capabilities?.agentPlacement === true;
}

/** True when the server answers what a run did: thinking, tool calls and calls to other Agents (the `activity` capability). */
export function supportsActivity(meta: Meta): boolean {
  return meta?.capabilities?.activity === true;
}

/** True when the server lists the models an Agent can be given (the `models` capability). */
export function supportsModels(meta: Meta): boolean {
  return meta?.capabilities?.models === true;
}

/** True when `GET /models` may say whether the executor has read the current model configuration (the `modelExecutorState` capability). */
export function supportsModelExecutorState(meta: Meta): boolean {
  return meta?.capabilities?.modelExecutorState === true;
}

/** True when the server lists the owner's skill library (the `librarySkills` capability). */
export function supportsLibrarySkills(meta: Meta): boolean {
  return meta?.capabilities?.librarySkills === true;
}

/** True when the server inspects individual skills in the owner's library (`skillInspect`). */
export function supportsSkillInspect(meta: Meta): boolean {
  return meta?.capabilities?.skillInspect === true;
}

/** True when the server lists an owned Agent's private and inherited skills (`agentSkills`). */
export function supportsAgentSkills(meta: Meta): boolean {
  return meta?.capabilities?.agentSkills === true;
}

/** True when the server lists and tests account MCP servers (`mcpManagement`). */
export function supportsMcpManagement(meta: Meta): boolean {
  return meta?.capabilities?.mcpManagement === true;
}

/** True when the owner's other computers can attach and a conversation can name the one the person is on (`computers`). */
export function supportsComputers(meta: Meta): boolean {
  return meta?.capabilities?.computers === true;
}

/** True when the server exposes allowed remote skill source hostnames (`skillSourceHosts`). */
export function supportsSkillSourceHosts(meta: Meta): boolean {
  return meta?.capabilities?.skillSourceHosts === true;
}

/** True when a management-preset key may decide the Agent's own configuration proposals and held MCP calls on the owner door (the `hostApprovals` capability). */
export function supportsHostApprovals(meta: Meta): boolean {
  return meta?.capabilities?.hostApprovals === true;
}

/** True when the server supports operator provider listing and model discovery (`capabilities.providers`). */
export function supportsProviders(meta: Meta): boolean {
  return meta?.capabilities?.providers === true;
}

/** True when the server supports image generation provider management (`capabilities.imagegen`). */
export function supportsImagegen(meta: Meta): boolean {
  return meta?.capabilities?.imagegen === true;
}

/** True when image generation and realtime voice can use the key a model provider already has (`providerKeyReuse`, SDK 1.5.18). */
export function supportsProviderKeyReuse(meta: Meta): boolean {
  return meta?.capabilities?.providerKeyReuse === true;
}

/** True when the server lists active personal schedules (`capabilities.schedules`). */
export function supportsSchedules(meta: Meta): boolean {
  return meta?.capabilities?.schedules === true;
}

/** True when the server supports generic background Watches (`capabilities.watches`). */
export function supportsWatches(meta: Meta): boolean {
  return meta?.capabilities?.watches === true;
}

/** True when the server supports A2A card preview & import (`capabilities.a2aImport`). */
export function supportsA2aImport(meta: Meta): boolean {
  return meta?.capabilities?.a2aImport === true;
}

/** True when the server lists and revokes A2A invites (`capabilities.a2aInvites`). */
export function supportsA2aInvites(meta: Meta): boolean {
  return meta?.capabilities?.a2aInvites === true;
}

/** True when the server offers the account event stream (the `accountEvents` capability). */
export function supportsAccountEvents(meta: Meta): boolean {
  return meta?.capabilities?.accountEvents === true;
}

/** True when the server can link groups with the same person's other engines (`groupLinks`: engine identity, person links, replicas). */
export function supportsGroupLinks(meta: Meta): boolean {
  return meta?.capabilities?.groupLinks === true && typeof meta.engine?.id === "string";
}

/** True when the server can move a group's home by itself (`groupTakeover`, SDK 1.4.23): terms, the lease, `settings.takeover`, `settings.retention`, identity-authenticated links. */
export function supportsGroupTakeover(meta: Meta): boolean {
  return meta?.capabilities?.groupTakeover === true && typeof meta.engine?.id === "string";
}

/**
 * True when the server offers the `open` routing policy (with its `unbounded` variant) and `@all` (`groupOpenRouting`, SDK 1.4.25). Older engines reject
 * the policy on create/update and ignore `@all` in text; see docs/group-open-routing-client-wiring.md.
 */
export function supportsGroupOpenRouting(meta: Meta): boolean {
  return meta?.capabilities?.groupOpenRouting === true;
}

/**
 * True when the server takes an Agent the person imported over A2A as a group member (`groupA2aMembers`, SDK 1.4.26): `agentKind: "a2a"` on the member, in
 * views, events and attestations. Older engines refuse such an Agent (`not_owner`, or `invalid_attestation` from an older home); see docs/group-a2a-members-client-wiring.md.
 */
export function supportsGroupA2aMembers(meta: Meta): boolean {
  return meta?.capabilities?.groupA2aMembers === true;
}

/**
 * True when the engine wakes a conversation's Agent when background work finishes (`conversationWake`, SDK 1.4.27): the `conversation.run_started` account event,
 * and history entries with `origin: "wake"` / `wake`. Older engines never start a turn by themselves.
 */
export function supportsConversationWake(meta: Meta): boolean {
  return meta?.capabilities?.conversationWake === true;
}

/**
 * True when the engine shows another Agent's answer as that Agent's own message (`peerReplies`, SDK 1.4.28): `RunView.peerReplies`, the `peer.reply` run event, and a turn
 * that ends `outcomeKind: "silent"` when the asked Agent added nothing. Older engines never show a callee's answer except through the asked Agent's own text.
 */
export function supportsPeerReplies(meta: Meta): boolean {
  return meta?.capabilities?.peerReplies === true;
}

/** True when accounts on this server can find each other by username (`friends`, SDK 1.5.10). */
export function supportsFriends(meta: Meta): boolean {
  return meta?.capabilities?.friends === true;
}

/** True when this server, the person's own, can take the relay of an account server they are signed in to (`friendLink`, SDK 1.5.10). */
export function supportsFriendLink(meta: Meta): boolean {
  return meta?.capabilities?.friendLink === true;
}

/** True when this server hands what an Agent asks of its owner's friends to the owner's client (`friendAsks`, SDK 1.5.14). */
export function supportsFriendAsks(meta: Meta): boolean {
  return meta?.capabilities?.friendAsks === true;
}

/** True when accounts on this server can form teams and open their Agents to them (`teams`, SDK 1.5.8). */
export function supportsTeams(meta: Meta): boolean {
  return meta?.capabilities?.teams === true;
}

/** True when a team can use Agents of its members' own computers (`teamRemoteBots`, SDK 1.5.9). Both the team's server and the member's own need it. */
export function supportsTeamRemoteBots(meta: Meta): boolean {
  return meta?.capabilities?.teamRemoteBots === true;
}

/** True when the server holds contacts with people on other engines (`contacts`, SDK 1.5.1): contact cards, requests, accept, decline, remove. */
export function supportsContacts(meta: Meta): boolean {
  return meta?.capabilities?.contacts === true;
}

/** True when the server exposes inbound A2A exchanges ("Activity elsewhere") and invite labels/wake settings (`a2aInbox`, SDK 1.5.2). */
export function supportsA2aInbox(meta: Meta): boolean {
  return meta?.capabilities?.a2aInbox === true;
}

/** True when an owner can let one outside A2A caller use MCP tools or give it full access (`a2aGrants`, SDK 1.5.17). */
export function supportsA2aGrants(meta: Meta): boolean {
  return meta?.capabilities?.a2aGrants === true;
}

/** True when the server exposes global + per-Agent inbound A2A routing policy (`a2aInboundPolicy`, SDK 1.5.3). */
export function supportsA2aInboundPolicy(meta: Meta): boolean {
  return meta?.capabilities?.a2aInboundPolicy === true;
}

/** True when the server lets other people join groups (`groupInvitations`, SDK 1.4.22): invitations, roles, leaving, the owner's controls, presence. */
export function supportsGroupInvitations(meta: Meta): boolean {
  return meta?.capabilities?.groupInvitations === true && typeof meta.engine?.id === "string";
}

/** True when the server takes files and images in groups (`groupFiles`, SDK 1.4.21). */
export function supportsGroupFiles(meta: Meta): boolean {
  return meta?.capabilities?.groupFiles === true;
}

/** True when `POST /runs` takes `images` (`runImages`, SDK 1.4.21). */
export function supportsRunImages(meta: Meta): boolean {
  return meta?.capabilities?.runImages === true;
}

/** True when `POST /uploads` and `POST /runs` `fileRefs` are supported (`runUploads`). */
export function supportsRunUploads(meta: Meta): boolean {
  return meta?.capabilities?.runUploads === true;
}

/** True when runs expose published artifacts and `GET /runs/:id/artifacts/:revisionId/content` (`runArtifacts`). */
export function supportsRunArtifacts(meta: Meta): boolean {
  return meta?.capabilities?.runArtifacts === true;
}

/** True when the server keeps group learning apart from the Agent's memory and offers pins and the Dream report's group sections (`groupMemory`, SDK 1.4.20). */
export function supportsGroupMemory(meta: Meta): boolean {
  return meta?.capabilities?.groupMemory === true;
}

/** True when the server exposes owner-door personal memory inspection and management routes (`personalMemory`, SDK 1.4.24). */
export function supportsPersonalMemory(meta: Meta): boolean {
  return meta?.capabilities?.personalMemory === true;
}

/** True when the server offers group chat (the `groups` capability). */
export function supportsGroups(meta: Meta): boolean {
  return meta?.capabilities?.groups === true;
}

/**
 * Callback form of `backend.accountEvents`: calls `onEvent` for every frame in order until `stop()` or a final error. `done` settles when the
 * subscription ends (resolved after `stop()`, rejected with the error otherwise); a throwing `onEvent` ends it with that error.
 */
export function subscribeAccountEvents(backend: AgentBackend, onEvent: (message: AccountEventMessage) => void | Promise<void>, options: { after?: number; signal?: AbortSignal } = {}): { stop(): void; done: Promise<void> } {
  if (backend.accountEvents === undefined) return { stop() {}, done: Promise.reject(Object.assign(new Error("This backend has no account event stream."), { code: "unsupported" })) };
  const control = new AbortController();
  const outer = options.signal;
  const forward = (): void => control.abort(outer?.reason);
  if (outer?.aborted) control.abort(outer.reason); else outer?.addEventListener("abort", forward, { once: true });
  const events = backend.accountEvents({ ...(options.after === undefined ? {} : { after: options.after }), signal: control.signal });
  const done = (async () => {
    try { for await (const message of events) await onEvent(message); }
    catch (error) { if (!control.signal.aborted) throw error; }
    finally { outer?.removeEventListener("abort", forward); }
  })();
  return { stop: () => control.abort(), done };
}

/** True when the server supports starting/polling loopback OAuth flows for personal MCP servers (`capabilities.mcpOAuth`). */
export function supportsMcpOAuth(meta: Meta): boolean {
  return meta?.capabilities?.mcpOAuth === true;
}

export interface Conversation {
  id: string;
  /** Sends the next turn. The server runs one turn at a time: a send while the previous run is unfinished throws `conversation_busy`. */
  send(input: string, options?: { context?: RunContextItem[]; files?: RunFile[]; idempotencyKey?: string; signal?: AbortSignal }): Promise<RunHandle>;
  /** The turns so far, oldest first (empty before the first send). */
  history(options?: { limit?: number }): Promise<ConversationTurn[]>;
}

/** A conversation with one Agent. Without an id a UUID is generated; keep it to continue the conversation later. */
export function conversation(backend: AgentBackend, agent: AgentRef, id: string = crypto.randomUUID()): Conversation {
  return {
    id,
    send: (input, options = {}) => {
      const { signal, ...rest } = options;
      return run(backend, { agent, input, conversation: id, ...rest }, signal === undefined ? {} : { signal });
    },
    async history(options) {
      try { return (await backend.conversationRuns(id, options)).runs; }
      catch (error) { if ((error as { code?: unknown } | null)?.code === "not_found") return []; throw error; }
    },
  };
}

/** True when the server configured a Vivarium skill marketplace. */
export function supportsMarketplaceSkills(meta: Meta): boolean {
  return meta?.capabilities?.marketplaceSkills === true;
}

/** The engine runs DingTalk conversation robots and shows their chats to the owner (`dingTalkRobots`, SDK 1.5.13). */
export function supportsDingTalkRobots(meta: Meta): boolean {
  return meta?.capabilities?.dingTalkRobots === true;
}

/** External DingTalk groups managed through the owner's DWS digital twins. */
export function supportsDingTalkDuties(meta: Meta): boolean {
  return meta?.capabilities?.dingTalkDuties === true;
}

/** An Agent can bind duties to concurrent managed DWS identities. */
export function supportsDingTalkDutyProfiles(meta: Meta): boolean {
  return supportsDingTalkDuties(meta) && meta.capabilities?.dingTalkDutyProfiles === true;
}

/** Duty labels describe DWS organizations and contain no personal account display name. */
export function supportsDingTalkDutyOrganizations(meta: Meta): boolean {
  return supportsDingTalkDutyProfiles(meta) && meta.capabilities?.dingTalkDutyOrganizations === true;
}

/** True when the server exposes owner-scoped Digital Twin reply draft approvals (`GET /twin-drafts`). */
export function supportsTwinDrafts(meta: Meta): boolean {
  return meta?.capabilities?.twinDrafts === true;
}

/** True when the server supports 1-click direct chat with active contacts (`POST /contacts/:id/chat`). */
export function supportsContactChat(meta: Meta): boolean {
  return meta?.capabilities?.contactChat === true;
}

/** True when the server supports C2 per-contact Agent grants and A2A over the signed contact link. */
export function supportsContactGrants(meta: Meta): boolean {
  return meta?.capabilities?.contactGrants === true;
}

/** True when the server supports C4 group invitations over the contact link. */
export function supportsContactGroups(meta: Meta): boolean {
  return meta?.capabilities?.contactGroups === true;
}

/** True when the server can ask a person of an account server by username, with only its address (`requestContact`, SDK 1.5.12). */
export function supportsContactRequests(meta: Meta): boolean {
  return meta?.capabilities?.contactRequests === true;
}

/** True when the server supports C3 end-to-end encrypted P2P relay transport. */
export function supportsP2pRelay(meta: Meta): boolean {
  return meta?.capabilities?.p2pRelay === true;
}
