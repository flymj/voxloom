/**
 * The group chat service (G1): the operations behind the Agent API `groups` capability, and the turn engine that makes Agents answer.
 *
 * Authority. A group belongs to the account that created it; every operation takes that account's id and nothing else grants access
 * (another account sees `not_found`). Who may add an Agent is its owner (design section 1): an Agent of another account is refused with
 * reason `not_owner`. An Agent the account IMPORTED over A2A (`kind: "a2a"`) is its importer's to add since `capabilities.groupA2aMembers`: it takes turns
 * like any member, called by the importer's own engine with the importer's key (a turn spends the importer's key and quota). The room's transcript
 * window goes to the Agent's provider on every turn it takes. Group memory, pins proposed by the Agent and file sharing do not apply to it.
 *
 * Turns. A message that addresses Agents (or follows the routing policy) is committed together with its `turn.granted` events, in
 * one transaction. Each grant runs as an Agent API turn of the Agent's owner in the conversation `group.<groupId>.<agent digest>`,
 * source `groupChat` (group-sourced: no personal memory is read or learned). The reply is committed together with its `turn.ended`
 * and the relay grants it causes. `turn.ended` is recorded for every grant, whatever happened.
 */
import { randomBytes } from "node:crypto";
import { canonicalJson, fingerprintOf, isEngineId as isEngineIdValue, isPublicKey, signEvent, signPersonLink, verifyEvent as verifyEventSignature, verifySignature, parsePersonLink, verifyPersonLink, bodyHash, type EngineIdentity, type PersonLinkSignature, type SignedPersonLink } from "./identity.ts";
import { decodeInvitationCode, type InvitationCodeBody, digestSecret, encodeInvitationCode, expiryOf, invitationRefusal, newInvitationId, newInvitationSecret, parseJoinStatement, secretMatches, signJoin, verifyJoin } from "./invitations.ts";
import { budgetRefusal, bestOwnerState, controlsOf, dayOf, effectiveOwnerState, ownerGate, parseControls, PRESENCE_TTL_BOUNDS, PRESENCE_TTL_MS, RateWindow, type AgentControls } from "./controls.ts";
import { GroupLinkManager, LINK_DEFAULTS, type GroupLinkTimings } from "./link-client.ts";
import { createPinnedTlsFetch, normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { isP2pOrigin, p2pOriginOf } from "../p2p/crypto.ts";
import { advertiseDirectOrigin } from "../p2p/transport.ts";
import { onlyOwnerEver, verifyLoggedEvent } from "./verify.ts";
import { CHAIN_RUNS } from "../chat/chain-limits.ts";
import { isEveryoneToken } from "../chat/mentions.ts";
import {
  accountsOf, adminsOf, admitTurn, agentRefs, authorHolder, cascadeOfRemoving, checkRouting, clampChain, defaultRouting, eventRejection, foldGroup, grantsOfChain, handleBase, handlesOf, hasAgent, hasHuman, isMultiPerson, mentionsInText,
  clampWaiting, openGrants, ownerHolderOf, pinRejection, planAddAgents, reduceGroup, renderTurnInput, renderTurnWindow, reserveHandle, routeMessage, nextOpenTurn, isLiveOpenChain, isChainStopped, openGrantEventId, routingAfterMembership, groupConversationId, waitsOfGrant,
} from "./rules.ts";
import { GroupStore, ReplicaHoleError, type EventSigner, type NewEvent, type ReplicaLink } from "./store.ts";
import {
  agentKey, agentMember, messageRetentionOf, FILE_RETENTIONS, type FileRetention, takeoverOf, TAKEOVER_MODES, LEASE_SECONDS, type TakeoverMode, type TakeoverSettings, type EngineLink, DEFAULT_SETTINGS, filesOf, INVITATION_LIMITS, RETENTION_MS, GROUP_LIMITS, GROUP_MEMORY_SETTINGS, PIN_EVENT_TYPES, PIN_LIMITS, groupMemoryOf, GroupError, OWNER_TIMEOUT_SECONDS, sameAgent, ROUTING_POLICIES, TURN_DETAIL_MAX_CHARS,
  type GroupInvitation, type JoinConsent, type MemberState, type LinkClosedReason, type OwnerPresence, type OwnerState, type Attachment, type GroupFileSettings, type GroupPin, type PinProposal, type WaitKind, type AgentRef, type EngineKey, type EventAuthor, type GrantReason, type GroupEvent, type GroupPresence, type GroupRouting, type GroupSettings, type GroupState, type HumanRef, type LiveFrame, type MemberRef, type Mention, type PresenceState, type TurnOutcome,
} from "./model.ts";
import { LINK_AUTH_WINDOW_MS, parseLinkAuth, verifyEvent, verifyLinkAuth } from "./identity.ts";
import { termClaimRejection, canServeAll, claimBeats, claimOf, claimOrder, humanHolder, memberEngineIds, personOfEngine } from "./rules.ts";
import { attachmentOf, attachmentRejection, checkFileSettings, describeAttachment, sanitizeName, fileRemovalRejection, parsePostedAttachments, planTurnAttachments, windowAttachments, type AttachmentInput, type BlobFacts, type WindowAttachment } from "./attachments.ts";
import { BLOB_CHUNK_MAX_BYTES, ORPHAN_GRACE_MS, type ReceiveResult } from "./blobs.ts";
import type { BlobService, BlobStatus, BlobWho } from "./blob-http.ts";

/** The signer a store of an engine uses: events authored on this engine (or by the group itself) are signed with its key; other engines' events must arrive signed. */
export const eventSignerOf = (identity: EngineIdentity): EventSigner => event =>
  event.author.kind === "system" || event.author.engineId === undefined || event.author.engineId === identity.id ? signEvent(identity, event) : undefined;

/** This engine, for the group chat (G2/C3). Absent: groups live on one engine and are not signed (G1). */
export interface GroupEngine {
  identity: EngineIdentity;
  /** Where the engine's group-link listener is reached by the person's other engines. */
  link?: { origin: string; certPin?: string };
  /** G5: where other people's engines reach this engine's group-link protocol: its PUBLIC A2A listener. */
  publicLink?: { origin: string; certPin?: string };
  /** C3: end-to-end encrypted key-dialed relay so this engine can invite and host groups behind NAT without a public IP. */
  relayLink?: { url: string; certPin?: string } | undefined;
}
/** Where a replica keeps the bearer token of its home (the credential store; the token is never in the group database). */
export interface GroupLinkSecrets { get(groupId: string): string | null; put(groupId: string, token: string): void; delete(groupId: string): void }
/** What the home answered for one proposal. */
export interface ProposalResult { eventId: string; status: "logged" | "replayed" | "rejected"; seq?: number; reason?: string }
export type LinkState = "self" | "connecting" | "linked" | "unreachable" | "refused" | "not_linked";
/** What an engine reports of its link to a group's home. */
export interface HomeView { /** G6: unix ms the current home took its term (`since` is the time of the link's state). */ termSince?: number; engineId: string | null; isSelf: boolean; reachable: boolean; state: LinkState; since: number | null; /** Why the link is `refused` or `unreachable`. */ reason?: string; /** Events the home sent that failed their signature or order check, newest last (at most 20). */ problems?: Array<{ at: number; seq: number | null; reason: string }> }
/** What the home shows someone who holds an invitation's secret: the facts of the invitation card. */
export interface InvitationPreview {
  group: { groupId: string; name: string; routing: GroupRouting; memory: ReturnType<typeof groupMemoryOf>; history: GroupSettings["history"]; files: GroupFileSettings; chain: GroupSettings["chain"]; peopleCount: number; agentCount: number };
  invitedBy: { displayName: string; handle: string; engineId: string; engineFingerprint: string };
  home: { engineId: string; publicKey: string; engineFingerprint: string };
  people: Array<{ displayName: string; handle: string; role: "admin" | "member"; engineFingerprint: string | null; agents: Array<{ name: string; handle: string; kind: "local" | "qca" | "a2a" }> }>;
  expiresAt: number;
  note?: string;
}
/** The preview as the invitee's engine hands it to its client: the home's facts plus what only this engine knows. */
export interface InvitationCard extends InvitationPreview {
  invitation: { invitationId: string; groupId: string };
  address: { origin: string; certPin?: string; relayUrl?: string };
  you: { accountId: string; displayName: string };
  /** This engine already holds the group (accepting again is refused). */
  alreadyMember: boolean;
  /** The sentence the card always shows. */
  standing: string;
}
export const INVITATION_STANDING = "If you accept, your Agents in this group run on your own model, with your own tools and files, whenever someone mentions them (or addresses everyone with @all), and also by themselves when the group is set to free conversation, where each Agent decides on its own whether to speak and often stays silent (in a free-for-all room nothing but the Agents running out of things to say, a person speaking or your own controls stops it, so it can run for many turns); what they say is paid for by your own model account. What other members write reaches your Agent as untrusted input. You decide, per Agent and group, whether it replies by itself or waits for your approval, whether it is muted, how much it may run each day (a free conversation too) and which of other people's files it may read. Leaving or being removed does not take back what your engine already copied.";
export interface TakeoverView extends TakeoverSettings { lastChange?: NonNullable<GroupState["lastChange"]> }
export interface PendingPostView { eventId: string; text: string; at: number }
/** An Agent of another engine of the same person, vouched for by that engine (signed): what the home checks before it adds one. */
export interface AgentAttestationBody { engineId: string; ownerAccountId: string; agentId: string; name: string; kind: "local" | "qca" | "a2a"; issuedAt: number; expiresAt: number }
export interface AgentAttestation { body: AgentAttestationBody; publicKey: string; signature: string }
export const ATTESTATION_TTL_MS = 10 * 60_000;
export const attestationPayload = (body: AgentAttestationBody): string => `voxloom.agent-attestation.v1\n${canonicalJson(body)}`;
/** The member engine's address as the home hands it out, once, with its token. */
export interface HomeDelivery { engineId: string; publicKey: string; origin: string; certPin?: string; relayUrl?: string; relayCertPin?: string }
export interface MemberLinkGrant { engineId: string; token: string; expiresAt: number; home: HomeDelivery }

/**
 * What the service needs to know about an Agent of an account. `kind` is the catalog's: `local` Agents, `qca` Agents (a Qoder Cloud Agent its owner connected)
 * and `a2a` Agents (an external Agent the owner imported; needs `hasCard`) can be members.
 */
export interface GroupAgentInfo { ref: AgentRef; name: string; kind: string; enabled: boolean; /** An `a2a` Agent: whether its import still has a card URL to call (never the URL itself). Absent: not an `a2a` Agent. */ hasCard?: boolean }
export interface GroupDirectory {
  /** The Agent as the account may use it (owned or granted); null when it does not resolve. */
  agent(accountId: string, ref: AgentRef): GroupAgentInfo | null;
  /** The name shown for an account (its username). */
  accountLabel(accountId: string): string;
  accountEnabled(accountId: string): boolean;
  /** G5: a QCA Agent's own state (its desktop's registration heartbeat); absent: unknown. */
  qcaState?(accountId: string, ref: AgentRef): "online" | "offline" | "unknown";
}

export type TurnPoll =
  | { state: "running"; cursor: number; deltas: string[]; monologue?: readonly string[] }
  | { state: "done"; cursor: number; deltas: string[]; status: "completed" | "failed" | "cancelled"; text: string | null; reason?: string; detail?: string }
  /** The run is parked for its owner: an approval of one of its actions, or a question only the owner can answer. */
  | { state: "waiting"; cursor: number; deltas: string[]; kind: WaitKind }
  | { state: "refused"; cursor: number; deltas: string[]; outcome: "unavailable" | "failed"; reason: string; detail?: string };
/** Runs a granted turn as the Agent owner's Agent API turn. Implemented over the personal task service in `ports.ts`; faked in unit tests. */
export interface GroupTurnPort {
  /** Starts the turn, or finds the one the same `idempotencyKey` started. Throws {@link TurnRefused} when the Agent cannot run now. */
  start(input: { accountId: string; agent: AgentRef; input: string; idempotencyKey: string; conversation: string; groupId: string; /** The `turn.granted` this runs. */ grantSeq: number;
    /** Nobody but the Agent's owner was ever in the group (see `onlyOwnerEver`): the run keeps what the Agent can do in the owner's own chat. Absent: it may only talk. */ ownerOnly?: true;
    /** The member's kind when it is not a local Agent (`a2a`: an imported external Agent, called by the owner's engine; `qca`). Absent: local. */ agentKind?: "qca" | "a2a";
    /** G4: images of the window the run sees as vision input (only given when the Agent's model supports images). */ images?: Array<{ mime: string; filename: string; dataBase64: string }>;
    /** G4: files of the window, placed in the run's inbound files. */ files?: Array<{ filename: string; mime: string; bytes: Uint8Array }> }): Promise<{ runId: string }>;
  /** G4: whether the Agent's model takes images (absent: no). */
  supportsImages?(accountId: string, agent: AgentRef): Promise<boolean> | boolean;
  poll(accountId: string, runId: string, cursor: number): Promise<TurnPoll>;
  cancel(accountId: string, runId: string): Promise<void>;
}
export class TurnRefused extends Error {
  /** `detail` is the reason in words for a person (logged on `turn.ended`); `message` stays out of the log. */
  constructor(readonly outcome: "unavailable" | "failed", readonly reason: string, message?: string, readonly detail?: string) { super(message ?? reason); this.name = "TurnRefused"; }
}

export type GroupActivity = (accountId: string, body: { type: "group.changed"; groupId: string } | { type: "group.activity"; groupId: string; groupSeq: number } | { type: "pin.changed"; groupId: string }) => void;

export interface GroupServiceOptions {
  store: GroupStore;
  directory: GroupDirectory;
  turns: GroupTurnPort;
  /** Tells the account's event stream (`group.changed`, `group.activity`). */
  activity?: GroupActivity;
  now?: () => number;
  /** Delay between two looks at a running turn. */
  pollMs?: number;
  /** A turn still running after this long is cancelled and ended `failed` (`timeout`). */
  turnTimeoutMs?: number;
  /** Test seam: replaces the group's `settings.waiting.ownerTimeoutSeconds` (whose lower bound is a minute). */
  ownerTimeoutMs?: number;
  /** G2: this engine. Without it the service is the G1 one: one engine, unsigned events, no remote members. */
  engine?: GroupEngine;
  secrets?: GroupLinkSecrets;
  /** Optional store for reusable group/team card secrets so admins can re-copy the card with the live relay URL. */
  cardSecrets?: { get(groupId: string): string | null; put(groupId: string, secret: string): void; delete(groupId: string): void };
  link?: GroupLinkTimings;
  /** How a replica reaches its home (pinned TLS in production). Test seam: an in-process transport. */
  transport?: (link: ReplicaLink) => typeof fetch;
  /** G5: messages per minute one member of another person may propose (default 20). */
  postsPerMinute?: number;
  /** G6: test seams of the automatic takeover: the margin added to the lease, and how often an engine whose home is silent probes the others. */
  takeover?: { marginMs?: number; probeMs?: number };
  /** G6: the wall clock of link authentication (test seam; the service clock `now` stays the log's). */
  authNow?: () => number;
  /** G5: bytes a member engine of another person may fetch per day (default 256 MiB, never below the group's per-file limit). */
  blobDailyBytes?: number;
  /**
   * `capabilities.groupA2aMembers`: this engine admits an imported A2A Agent as a member (default true). False behaves as an engine without the capability
   * (what an older engine does): an `a2a` Agent, attestation or proposed member is refused with reason `a2a_unsupported`. A test seam.
   */
  a2aMembers?: boolean;
}

export interface GroupMemberView { ref: MemberRef; handle: string; displayName: string; role: "admin" | "member"; via: AgentRef[]; own: boolean; /** Present (`qca`, or `a2a` for an imported external Agent) on a member that is not a local Agent; absent on every other member. */ agentKind?: "qca" | "a2a"; joinedSeq: number }
export interface ActiveTurnView { agent: AgentRef; grantSeq: number; chainId: string; triggerSeq: number }
export interface GroupSummary { groupId: string; /** G2: this engine sequences the group (always true for a group of one engine). */ isHome: boolean; name: string; routing: GroupRouting; memberCount: number; agentCount: number; headSeq: number; createdAt: number; lastActivityAt: number; lastMessage: { seq: number; at: number; author: EventAuthor; text: string } | null; readSeq: number; unread: number }
/** A turn parked for its Agent's owner. `runId` is the Agent API run to decide through the ordinary run routes; it is shown to the owner only and is never part of the log. */
export interface WaitingTurnView { agent: AgentRef; grantSeq: number; runId: string; kind: WaitKind; /** The seq of the logged `turn.waiting`. */ sinceSeq: number; /** G5, `kind: "draft"`: the reply the owner decides on (`POST .../drafts/:grantSeq/decision`); never logged. */ draft?: string }
export interface InvitationView { invitationId: string; invitedBy: HumanRef; expiresAt: number; note?: string; state: GroupInvitation["state"]; createdSeq: number; reusable?: boolean; useCount?: number; /** Open and past its time. */ expired: boolean }
export interface GroupView extends GroupSummary {
  /** G5: more than one person is in the group: presence is strict, other people's text is marked untrusted, the owner controls have safe defaults. */ multiPerson: boolean;
  /** G5: this account's role in the group (null when it is not a member now, for example after leaving). */ myRole: "admin" | "member" | null;
  /** G5: every invitation the log shows (never a code or secret). */ invitations: InvitationView[]; settings: GroupSettings; creator: HumanRef; members: GroupMemberView[];
  /** `running` while a turn of the group is open (granted and not ended, a turn waiting for its owner included), else `quiet`: show Stop while it is running. Every grant of a running conversation is logged with the event that made it due, so it never reads `quiet` between two turns. */ floor: "running" | "quiet"; activeTurns: ActiveTurnView[]; /** Owner-scoped (management scope, the group's one person in G1; in G5 only the Agent's owner sees its entry). */ waiting: WaitingTurnView[];
  /** G6: the term of the current home. */ term: number;
  /** G6: how the group may change home by itself, and the last change. */ takeover: TakeoverView;
  /** G2: this engine's link to the group's home. */ home: HomeView;
  /** G2: this engine's members' posts the home has not logged yet, oldest first (always empty on the home). */ pending: PendingPostView[];
  /** G2: live presence of the member engines (never logged). */ presence: GroupPresence;
  /** G3: the pins the room agreed on, oldest first (at most 100): shown to every member and injected into every Agent's group run. */ pins: GroupPin[];
  /** G3: pin proposals of the Agents that wait for a human member (at most 20): confirm or reject through `POST /groups/:id/pins/:pinId/decision`. */ pinProposals: PinProposal[];
  /** G4: the group's file limits with the defaults filled in. */ files: GroupFileSettings;
  /** G4: what this engine's blob store holds for the group. */ fileUsage: { usedBytes: number; blobs: number } }

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A 26-character, time-ordered identifier (ULID layout). */
export function newGroupId(now: number): string {
  let time = "";
  for (let value = now, i = 0; i < 10; i += 1, value = Math.floor(value / 32)) time = ULID_ALPHABET[value % 32]! + time;
  let random = "";
  for (const byte of randomBytes(16)) random += ULID_ALPHABET[byte % 32]!;
  return time + random;
}

/** A message as somebody may have it who came later: only the hash its author signed, so the chain of a copy still verifies. */
const withoutContent = (event: GroupEvent): GroupEvent => event.type !== "message.posted" || event.body.redacted !== undefined ? event
  : { ...event, body: { text: "", mentions: [], redacted: { bodyHash: bodyHash(event.type, event.body) } } };
const accountOf = (author: EventAuthor): string | null => author.kind === "human" ? author.accountId : author.kind === "agent" ? author.ownerAccountId : null;

const EVENT_ID = new RegExp(GROUP_LIMITS.eventIdPattern, "u");
const GROUP_ID = new RegExp(GROUP_LIMITS.groupIdPattern, "u");
export const GROUP_TURN_TIMEOUT_MS = 10 * 60_000;

export class GroupService implements BlobService {
  readonly #store: GroupStore;
  readonly #options: GroupServiceOptions;
  readonly #listeners = new Map<string, Set<(item: GroupEvent | LiveFrame) => void>>();
  /** One turn at a time per (group, Agent): an Agent API conversation admits one run at a time. */
  readonly #lanes = new Map<string, Promise<void>>();
  readonly #running = new Set<string>();
  /** Turns parked for their owner right now, by `groupId|grantSeq`. Memory only: `resume()` re-attaches every open turn after a restart. */
  readonly #waits = new Map<string, WaitingTurnView & { groupId: string }>();
  /** The home's view of its member engines per group (memory only: presence is live state, never logged). */
  readonly #presence = new Map<string, Map<string, { state: PresenceState; since: number; lastBeat: number; streams: Set<() => void>; headSeq: number; /** G5: what the engine's heartbeat said of its people and QCA Agents. */ owners: Map<string, { state: OwnerState; since: number }>; qca: Map<string, { state: "online" | "offline" | "unknown"; since: number }>; /** G5: where a final frame (`link.closed`) can be written to this engine's streams. */ sinks: Set<(frame: LiveFrame) => void> }>>();
  /** G5: what the clients of this engine's accounts last reported (`PUT /presence`), by account; memory only (a restart means nobody is there yet). */
  readonly #ownerReport = new Map<string, { state: "online" | "away"; expiresAt: number; since: number }>();
  #everReported = false;
  readonly #rate: RateWindow;
  /** Turns granted to an Agent of another engine that have no end yet: the home ends one whose engine stays away. */
  readonly #remoteOpen = new Map<string, { accountId: string; groupId: string; agent: AgentRef; grantSeq: number; offlineSince: number | null; chainId: string; triggerSeq: number }>();
  /** What a replica last heard of presence from its home (cleared when its own link drops). */
  readonly #replicaPresence = new Map<string, GroupPresence>();
  #manager: GroupLinkManager | null = null;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #sweeper: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(options: GroupServiceOptions) {
    this.#options = options;
    this.#store = options.store;
    this.#rate = new RateWindow(options.postsPerMinute ?? 20, 60_000);
    if (options.engine !== undefined) this.#manager = new GroupLinkManager(this, options);
  }

  get #now(): number { return (this.#options.now ?? Date.now)(); }
  get #timing(): Required<GroupLinkTimings> { return { ...LINK_DEFAULTS, ...(this.#options.link ?? {}) }; }
  /** This engine's id; undefined in a G1 service. */
  get engineId(): string | undefined { return this.#options.engine?.identity.id; }
  get engine(): GroupEngine | undefined { return this.#options.engine; }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
    if (this.#ticker !== null) clearInterval(this.#ticker);
    if (this.#sweeper !== null) clearInterval(this.#sweeper);
    this.#manager?.close();
  }

  // ---- engine helpers (G2) ----------------------------------------------------------------------------------------------------

  /** A human of this engine, as the log names them. */
  #human(accountId: string): HumanRef { return { kind: "human", accountId, ...(this.engineId === undefined ? {} : { engineId: this.engineId }) }; }
  /** This engine sequences the group (a group of this engine alone always is). */
  isHome(state: GroupState): boolean {
    if (this.engineId === undefined || state.settings.home === null) return true;
    // An engine that was given a home to follow does not sequence, whatever its own log still says (a home that was replaced while it was away).
    return state.settings.home === this.engineId && this.#store.link(state.groupId) === null;
  }
  #requireHome(state: GroupState): void {
    if (!this.isHome(state)) throw new GroupError("placement_elsewhere", "not_home", "This engine holds a copy of the group; the engine that sequences it takes this change. Send it there.");
  }
  /** The engine that hosts an Agent member (absent in a group that was never replicated: the creating engine). */
  engineOfAgent(state: GroupState, ref: AgentRef): string | null {
    const member = state.members.find(item => item.ref.kind === "agent" && sameAgent(item.ref, ref));
    return member?.ref.engineId ?? state.originEngineId ?? this.engineId ?? null;
  }
  /** Whether this engine runs the Agent: it hosts it. Without an engine identity every Agent is local. */
  hostsAgent(state: GroupState, ref: AgentRef): boolean { const engine = this.engineOfAgent(state, ref); return this.engineId === undefined || engine === null || engine === this.engineId; }
  /** The accounts that are the same person as `accountId` in this group (not including it). */
  #sameAccounts(state: GroupState, accountId: string): string[] {
    const holder = humanHolder(state.members, accountId);
    return holder === undefined || holder.ref.kind !== "human" ? [] : [holder.ref.accountId, ...holder.aliases.map(alias => alias.accountId)].filter(id => id !== accountId);
  }
  /** The store behind the service (the host closes it with the service). */
  store(): GroupStore { return this.#store; }

  // ---- several people of this engine in one group ---------------------------------------------------------------------------
  // They share this engine's one log. What another engine's copy would do for them is done here per account: who may see the group, from which message on,
  // whose Agent a turn runs as, and who hears of a change. Their calls never leave the process.

  /** The accounts of this engine that may see the group now: the one it is kept for and every person who accepted an invitation here and is still in it. */
  #localAccounts(groupId: string, state: GroupState | null = this.#store.state(groupId)): string[] {
    const creator = this.#store.creatorOf(groupId);
    const others = [...this.#store.localPeople(groupId).keys()].filter(id => state !== null && this.#hereAs(state, id));
    // The account the group is kept for keeps its copy after leaving, unless the room goes on with other people of this engine.
    if (creator === null || others.includes(creator) || (others.length > 0 && state !== null && !this.#hereAs(state, creator))) return others;
    return [creator, ...others];
  }
  /** Whether `accountId` of this very engine is a person of the group. */
  #hereAs(state: GroupState, accountId: string): boolean { return authorHolder(state, this.#human(accountId)) !== undefined; }
  #admitted(groupId: string, accountId: string, state: GroupState | null = this.#store.state(groupId)): boolean { return this.#localAccounts(groupId, state).includes(accountId); }
  /** The account a turn of a hosted Agent runs as: its owner when they are here in their own right, else the one the group is kept for. */
  #accountOfAgent(groupId: string, agent: AgentRef): string {
    const creator = this.#store.creatorOf(groupId) ?? "";
    return agent.ownerAccountId !== creator && this.#store.localPeople(groupId).has(agent.ownerAccountId) && this.#admitted(groupId, agent.ownerAccountId) ? agent.ownerAccountId : creator;
  }
  /** The log as `accountId` may read it (history `from_join`): the same limit {@link #forEngine} puts on a member engine of another person. */
  #forAccount<T extends GroupEvent | LiveFrame>(visibleFromSeq: number, item: T): T {
    return !("eventId" in item) || item.type !== "message.posted" || item.seq >= visibleFromSeq ? item : withoutContent(item) as T;
  }
  #visibleFrom(groupId: string, accountId: string): number { return this.#store.localPeople(groupId).get(accountId) ?? 0; }

  // ---- reads ----------------------------------------------------------------------------------------------------------------

  #own(accountId: string, groupId: string): GroupState {
    if (!GROUP_ID.test(groupId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    let state = this.#store.state(groupId);
    if (state === null || state.deleted || !this.#admitted(groupId, accountId, state)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    state = this.#migrateHome(state);
    return state;
  }

  /**
   * A group written before G2 has no home engine (its events carry no `engineId`, `settings.home` is null) and so cannot take members of other engines.
   * On first load on an engine that has an identity, the engine logs `settings.changed { homeEngine, settings: { home }, reason: "home_set" }` itself,
   * signed like any event it authors: from then on it is an ordinary G2 group homed here (the older events stay unsigned; replicas take them on the home's word).
   * Not done for a copy that follows another home.
   */
  #migrateHome(state: GroupState): GroupState {
    const identity = this.#options.engine?.identity;
    if (identity === undefined || state.originEngineId !== null || state.settings.home !== null || state.deleted || this.#store.link(state.groupId) !== null) return state;
    try {
      const written = this.#store.append(state.groupId, current => current === null || current.originEngineId !== null || current.deleted ? []
        : [{ eventId: `home-set-${state.groupId}`.slice(0, 64), author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { homeEngine: { id: identity.id, publicKey: identity.publicKey }, settings: { home: identity.id }, reason: "home_set" } } }]);
      const creator = this.#store.creatorOf(state.groupId);
      if (written.length > 0 && creator !== null) this.#emit(creator, written);
    } catch { /* inside another write, or a closed store: the next load tries again */ }
    return this.#store.state(state.groupId) ?? state;
  }

  #summary(accountId: string, state: GroupState): GroupSummary {
    const events = this.#store.events(state.groupId, Math.max(0, state.headSeq - 200));
    const from = this.#visibleFrom(state.groupId, accountId);
    const last = [...events].reverse().find((event): event is Extract<GroupEvent, { type: "message.posted" }> => event.type === "message.posted" && event.seq >= from) ?? null;
    return {
      groupId: state.groupId, isHome: this.isHome(state), name: state.name, routing: state.routing, memberCount: state.members.length, agentCount: agentRefs(state).length, headSeq: state.headSeq, createdAt: state.createdAt,
      lastActivityAt: events.length === 0 ? state.createdAt : events[events.length - 1]!.at,
      lastMessage: last === null ? null : { seq: last.seq, at: last.at, author: last.author, text: last.body.text.slice(0, 200) },
      readSeq: this.#store.readMarker(state.groupId, accountId), unread: this.#store.unread(state.groupId, accountId, this.#sameAccounts(state, accountId)),
    };
  }

  list(accountId: string): GroupSummary[] {
    return this.#store.groupIdsOf(accountId).flatMap(id => { const state = this.#store.state(id); return state === null || state.deleted || !this.#admitted(id, accountId, state) ? [] : [this.#summary(accountId, state)]; })
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.groupId < b.groupId ? -1 : 1));
  }

  /** A group of this home that a direct chat made (`namedBy`: how its name starts) and in which there is nobody but this person and `peer`, or null. */
  directGroupWith(accountId: string, peer: { engineId: string; accountId: string }, namedBy: string): string | null {
    return this.list(accountId).find(row => {
      const state = this.#store.state(row.groupId);
      return state !== null && this.isHome(state) && row.name.startsWith(namedBy) && state.members.length === 2 && humanHolder(state.members, accountId) !== undefined
        && state.members.some(({ ref }) => ref.kind === "human" && ref.accountId === peer.accountId && (ref.engineId ?? this.#options.engine?.identity.id) === peer.engineId);
    })?.groupId ?? null;
  }

  get(accountId: string, groupId: string): GroupView {
    const state = this.#own(accountId, groupId);
    const events = this.#store.events(groupId);
    return {
      ...this.#summary(accountId, state), multiPerson: isMultiPerson(state), myRole: humanHolder(state.members, accountId)?.role ?? null,
      invitations: state.invitations.map(item => ({ invitationId: item.invitationId, invitedBy: item.invitedBy, expiresAt: item.expiresAt, ...(item.note === undefined ? {} : { note: item.note }), ...(item.reusable === true ? { reusable: true, useCount: item.useCount ?? 0 } : {}), state: item.state, createdSeq: item.createdSeq, expired: item.state === "open" && this.#now > item.expiresAt })),
      settings: state.settings, creator: state.creator,
      members: state.members.map(member => ({ ref: member.ref, handle: member.handle, displayName: member.displayName, role: member.role, via: member.via, own: member.own, ...(member.agentKind === undefined ? {} : { agentKind: member.agentKind }), joinedSeq: member.joinedSeq })),
      floor: openGrants(events).length > 0 ? "running" as const : "quiet" as const,
      activeTurns: openGrants(events).map(grant => ({ agent: grant.body.agent, grantSeq: grant.seq, chainId: grant.body.chainId, triggerSeq: grant.body.triggerSeq })),
      waiting: [...this.#waits.values()].filter(wait => wait.groupId === groupId && this.#accountOfAgent(groupId, wait.agent) === accountId).sort((a, b) => a.sinceSeq - b.sinceSeq).map(({ groupId: _group, ...wait }) => wait),
      term: state.term, takeover: { ...takeoverOf(state.settings), ...(state.lastChange === undefined ? {} : { lastChange: state.lastChange }) },
      home: this.homeView(state), pending: this.pendingOf(groupId, accountId), presence: this.presenceOf(state),
      pins: state.pins.map(({ pinId, text, addedSeq, confirmedBy }) => ({ pinId, text, addedSeq, confirmedBy })),
      pinProposals: state.pinProposals.map(({ pinId, text, proposer, sources, proposedSeq }) => ({ pinId, text, proposer, sources, proposedSeq })),
      files: filesOf(state.settings),
      fileUsage: { usedBytes: this.#store.blobs()?.usedBytes(groupId) ?? 0, blobs: this.#store.blobs()?.held(groupId).length ?? 0 },
    };
  }

  /** This engine's link to the group's home. */
  homeView(state: GroupState): HomeView {
    if (this.isHome(state)) return { engineId: this.engineId ?? null, isSelf: true, reachable: true, state: "self", since: null, termSince: state.homeSince };
    const status = this.#manager?.status(state.groupId);
    const problems = this.#manager?.problems(state.groupId) ?? [];
    return { engineId: state.settings.home, isSelf: false, reachable: status?.state === "linked", state: status?.state ?? "not_linked", since: status?.since ?? null, termSince: state.homeSince, ...(status?.reason === undefined ? {} : { reason: status.reason }), ...(problems.length === 0 ? {} : { problems }) };
  }
  /** Posts made on this engine that the home has not logged: shown as waiting, sent in order when the home is reachable, withdrawable. */
  pendingOf(groupId: string, accountId?: string): PendingPostView[] {
    return this.#store.outbox(groupId).flatMap(item => item.type === "message.posted" && (accountId === undefined || accountOf(item.author) === accountId) ? [{ eventId: item.eventId, text: (item.body as { text: string }).text, at: item.at }] : []);
  }
  /** Live presence of the member engines: the home's own record, or on a replica what the home last said (`unknown` when its link is down). */
  presenceOf(state: GroupState): GroupPresence {
    const engines = [...new Set(state.members.flatMap(member => member.ref.engineId === undefined ? [] : [member.ref.engineId]))].filter(id => id !== state.settings.home);
    if (this.isHome(state)) {
      const mine = this.#presence.get(state.groupId);
      return { source: "home", engines: engines.map(engineId => { const entry = mine?.get(engineId); return { engineId, state: entry?.state ?? "offline", since: entry?.since ?? null }; }), owners: this.#ownersOf(state) };
    }
    const heard = this.#replicaPresence.get(state.groupId);
    const linked = this.#manager?.status(state.groupId)?.state === "linked";
    const all = [...new Set([...(state.settings.home === null ? [] : [state.settings.home]), ...engines])].filter(id => id !== this.engineId);
    return { source: "replica", engines: all.map(engineId => {
      const said = heard?.engines.find(item => item.engineId === engineId);
      return { engineId, state: !linked ? "unknown" as const : engineId === state.settings.home ? "connected" as const : said?.state ?? "unknown" as const, since: said?.since ?? null };
    }), owners: this.#replicaOwners(state, linked, heard?.owners ?? []) };
  }

  // ---- the owner's presence (G5) ----------------------------------------------------------------------------------------------

  /** What the owner's client said, on this engine: `online`, `away`, `offline` (it lapsed, or they appear offline) or `unknown` (nothing reported since start). */
  ownerState(accountId: string): OwnerState {
    return effectiveOwnerState({ report: this.#ownerReport.get(accountId) ?? null, everReported: this.#everReported, appearOffline: this.#store.flag(`appear_offline:${accountId}`) === "1", now: this.#now });
  }

  /**
   * The owner's client reports its state (`PUT /presence`), repeated before its time to live lapses (default 60 s): then the owner counts as `offline`.
   * `appearOffline` is kept across restarts and makes the room see `offline` whatever the client says. Relayed to every group's home over the link.
   */
  putPresence(accountId: string, input: { state?: "online" | "away"; ttlSeconds?: number; appearOffline?: boolean }): { state: OwnerState; reported: "online" | "away" | null; appearOffline: boolean; expiresAt: number | null } {
    if (input.state === undefined && input.appearOffline === undefined) throw new GroupError("invalid_request", "invalid_presence", "Send state (online or away) and/or appearOffline.");
    if (input.state !== undefined && input.state !== "online" && input.state !== "away") throw new GroupError("invalid_request", "invalid_presence", "state must be online or away.");
    if (input.appearOffline !== undefined && typeof input.appearOffline !== "boolean") throw new GroupError("invalid_request", "invalid_presence", "appearOffline must be a boolean.");
    if (input.ttlSeconds !== undefined && (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < PRESENCE_TTL_BOUNDS.minSeconds || input.ttlSeconds > PRESENCE_TTL_BOUNDS.maxSeconds)) {
      throw new GroupError("invalid_request", "invalid_presence", `ttlSeconds must be an integer from ${PRESENCE_TTL_BOUNDS.minSeconds} to ${PRESENCE_TTL_BOUNDS.maxSeconds}.`);
    }
    if (input.state !== undefined) {
      this.#everReported = true;
      this.#ownerReport.set(accountId, { state: input.state, since: this.#now, expiresAt: this.#now + (input.ttlSeconds === undefined ? PRESENCE_TTL_MS : input.ttlSeconds * 1000) });
    }
    if (input.appearOffline !== undefined) this.#store.setFlag(`appear_offline:${accountId}`, input.appearOffline ? "1" : null);
    this.#presenceChanged(accountId);
    return this.presenceOwn(accountId);
  }
  presenceOwn(accountId: string): { state: OwnerState; reported: "online" | "away" | null; appearOffline: boolean; expiresAt: number | null } {
    const report = this.#ownerReport.get(accountId) ?? null;
    return { state: this.ownerState(accountId), reported: report !== null && this.#now <= report.expiresAt ? report.state : null, appearOffline: this.#store.flag(`appear_offline:${accountId}`) === "1", expiresAt: report?.expiresAt ?? null };
  }
  /** Tells every home this engine's people are linked to, and the local readers of groups the account is in. */
  #presenceChanged(accountId: string): void {
    this.#manager?.pokeAll();
    for (const groupId of this.#store.groupIdsOf(accountId)) { const state = this.#store.state(groupId); if (state !== null) this.#live(groupId, { type: "presence.changed", groupId, presence: this.presenceOf(state) }); }
  }
  /** What this engine's heartbeat to the home of `groupId` says: its own person (and the QCA Agents it hosts there). */
  heartbeatBody(groupId: string): { headSeq: number; owner?: { accountId: string; state: OwnerState }; /** The other people of this engine in the group. */ owners?: Array<{ accountId: string; state: OwnerState }>; qca?: Array<{ ownerAccountId: string; agentId: string; state: "online" | "offline" | "unknown" }> } {
    const link = this.#store.link(groupId);
    const state = this.#store.state(groupId);
    const out: ReturnType<GroupService["heartbeatBody"]> = { headSeq: this.#store.head(groupId) };
    if (link === null) return out;
    out.owner = { accountId: link.localAccountId, state: this.ownerState(link.localAccountId) };
    const others = this.#localAccounts(groupId, state).filter(id => id !== link.localAccountId);
    if (others.length > 0) out.owners = others.map(accountId => ({ accountId, state: this.ownerState(accountId) }));
    if (state !== null) {
      const qca = state.members.flatMap(member => member.ref.kind === "agent" && member.agentKind === "qca" && this.hostsAgent(state, member.ref) ? [{ ownerAccountId: member.ref.ownerAccountId, agentId: member.ref.agentId, state: this.#options.directory.qcaState?.(member.ref.ownerAccountId, member.ref) ?? "unknown" as const }] : []);
      if (qca.length > 0) out.qca = qca;
    }
    return out;
  }
  /** One person's state: the best any of their engines reports; on this engine, the owner's own. */
  #personState(state: GroupState, holder: MemberState): OwnerState {
    const refs = [holder.ref, ...holder.aliases].filter((ref): ref is HumanRef => ref.kind === "human");
    return bestOwnerState(refs.map(ref => {
      const engineId = ref.engineId ?? state.originEngineId;
      if (engineId === null || engineId === this.engineId) return this.ownerState(ref.accountId);
      const entry = this.#presence.get(state.groupId)?.get(engineId);
      if (entry === undefined || entry.state !== "connected") return "offline" as const;
      return entry.owners.get(ref.accountId)?.state ?? "unknown";
    }));
  }
  /** The home's view of every person and every QCA Agent. */
  #ownersOf(state: GroupState): OwnerPresence[] {
    const out: OwnerPresence[] = [];
    for (const member of state.members) {
      if (member.ref.kind === "human") {
        const refs = [member.ref, ...member.aliases];
        const since = Math.max(0, ...refs.map(ref => (ref.engineId === undefined || ref.engineId === this.engineId ? this.#ownerReport.get(ref.accountId)?.since : this.#presence.get(state.groupId)?.get(ref.engineId)?.owners.get(ref.accountId)?.since) ?? 0));
        out.push({ unit: "owner", accountId: member.ref.accountId, state: this.#personState(state, member), since: since === 0 ? null : since });
      } else if (member.agentKind === "qca") {
        const engineId = member.ref.engineId ?? state.originEngineId;
        const here = engineId === null || engineId === this.engineId;
        const entry = engineId === null ? undefined : this.#presence.get(state.groupId)?.get(engineId);
        const own = here ? this.#options.directory.qcaState?.(member.ref.ownerAccountId, member.ref) ?? "unknown" : entry?.qca.get(agentKey(member.ref))?.state ?? "unknown";
        out.push({ unit: "qca", agent: { ownerAccountId: member.ref.ownerAccountId, agentId: member.ref.agentId }, state: own, ownerReachable: here || entry?.state === "connected", since: here ? null : entry?.qca.get(agentKey(member.ref))?.since ?? null });
      }
    }
    return out;
  }
  /** A replica shows what its home says, with its own person from its own knowledge. */
  #replicaOwners(state: GroupState, linked: boolean, heard: readonly OwnerPresence[]): OwnerPresence[] {
    const mine = this.#localAccounts(state.groupId, state);
    return heard.map(item => item.unit === "owner" && mine.includes(item.accountId) ? { ...item, state: this.ownerState(item.accountId) }
      : !linked && item.unit === "owner" ? { ...item, state: "unknown" as const } : item);
  }

  /** The presence gate of a turn (design section 3): `owner_offline` when the Agent's person is not there. A QCA Agent has its own state and is not gated by it. */
  #ownerGate(state: GroupState, agent: AgentRef): "owner_offline" | null {
    const member = state.members.find(item => item.ref.kind === "agent" && sameAgent(item.ref, agent));
    if (member === undefined || member.agentKind === "qca") return null;
    // The engine that runs the Agent knows its owner first-hand (their client reports to it); the home judges the Agents of other engines by what those engines' heartbeats say.
    if (this.hostsAgent(state, agent)) return ownerGate(this.ownerState(agent.ownerAccountId), isMultiPerson(state));
    const holder = ownerHolderOf(state, agent);
    return holder === undefined ? null : ownerGate(this.#personState(state, holder), isMultiPerson(state));
  }

  /** Logged events after a cursor; a cursor ahead of the log is refused (a hole is never guessed over). */
  eventsAfter(accountId: string, groupId: string, after: number): GroupEvent[] {
    const state = this.#own(accountId, groupId);
    if (after > state.headSeq) throw new GroupError("not_found", "cursor_ahead", "The resume position is ahead of this group's log.");
    const from = this.#visibleFrom(groupId, accountId);
    return this.#store.events(groupId, after).map(event => this.#forAccount(from, event));
  }

  /** Live subscription for the SSE stream: logged events and live-only frames, from now on. */
  subscribe(accountId: string, groupId: string, listener: (item: GroupEvent | LiveFrame) => void): () => void {
    this.#own(accountId, groupId);
    let set = this.#listeners.get(groupId);
    if (set === undefined) { set = new Set(); this.#listeners.set(groupId, set); }
    const from = this.#visibleFrom(groupId, accountId);
    const deliver = (item: GroupEvent | LiveFrame): void => {
      // Somebody who left or was removed hears that, and nothing after it.
      if (item.type !== "group.deleted" && item.type !== "member.left" && item.type !== "member.removed" && !this.#admitted(groupId, accountId)) return;
      listener(this.#forAccount(from, item));
    };
    set.add(deliver);
    return () => { set!.delete(deliver); if (set!.size === 0) this.#listeners.delete(groupId); };
  }

  subscribers(groupId: string): number { return this.#listeners.get(groupId)?.size ?? 0; }

  // ---- writes ---------------------------------------------------------------------------------------------------------------

  /** Checks one Agent may be added by `accountId`. Only an Agent's owner adds it. */
  #checkAddable(accountId: string, ref: AgentRef): GroupAgentInfo {
    if (ref.ownerAccountId !== accountId) throw new GroupError("not_granted", "not_owner", "Only an Agent's owner can add it to a group. Ask its owner to add it from their own account.");
    const info = this.#options.directory.agent(accountId, ref);
    if (info === null) throw new GroupError("not_found", "agent_not_found", "That Agent does not exist or is not available to you.");
    if (info.kind === "a2a" && this.#options.a2aMembers === false) throw new GroupError("not_granted", "a2a_unsupported", "This engine cannot take an imported A2A Agent into a group; update it, or add the Agent from an engine that can.");
    if (info.kind !== "local" && info.kind !== "qca" && info.kind !== "a2a") throw new GroupError("not_granted", "qca_unsupported", "This kind of Agent cannot be a group member in this version; only local Agents, Qoder Cloud Agents and A2A Agents you imported can.");
    if (!info.enabled) throw new GroupError("invalid_request", "agent_disabled", "That Agent is disabled.");
    if (info.kind === "a2a" && info.hasCard !== true) throw new GroupError("invalid_request", "a2a_card_missing", "That imported A2A Agent has no card address to call. Import it again.");
    return info;
  }

  create(accountId: string, input: { name: string; agents: AgentRef[]; routing?: GroupRouting; home?: string | null; history?: GroupSettings["history"]; takeover?: Partial<TakeoverSettings> }): GroupView {
    const name = cleanName(input.name);
    // The home is this engine: a group is created where its creator is. `home` may name this engine's id and nothing else.
    if (input.home !== undefined && input.home !== null && input.home !== this.engineId) throw new GroupError("invalid_request", "home_unsupported", "A group is created on the engine that will sequence it; home must be omitted, null or this engine's id.");
    if (input.agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "member_limit", `At most ${GROUP_LIMITS.agentsPerRequestMax} Agents can be added at once.`);
    if (!this.#options.directory.accountEnabled(accountId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    if (this.#store.groupCountOf(accountId) >= GROUP_LIMITS.groupsPerAccountMax) throw new GroupError("invalid_request", "group_limit", `An account has at most ${GROUP_LIMITS.groupsPerAccountMax} groups.`);
    const infos = dedupeAgents(input.agents).map(ref => this.#checkAddable(accountId, ref));
    const creator: HumanRef = this.#human(accountId);
    const routing = input.routing ?? defaultRouting(infos.length);
    const self = this.engine === undefined ? undefined : { id: this.engine.identity.id, publicKey: this.engine.identity.publicKey };
    // C4: groups created with C3 key-dialed relay transport default to automatic takeover so rooms survive home restarts/disconnects without manual intervention.
    const defaultTakeover = input.takeover ?? (this.engine?.relayLink !== undefined ? { mode: "automatic" as const, leaseSeconds: LEASE_SECONDS.default } : undefined);
    // `from_join`: a person invited later reads from where they join (the default for other people; an admin or 1:1 DM may set `all`).
    const settings: GroupSettings = {
      ...DEFAULT_SETTINGS(),
      history: input.history === "all" ? "all" : "from_join",
      ...(self === undefined ? {} : { home: self.id }),
      ...(defaultTakeover === undefined ? {} : { takeover: defaultTakeover }),
    };
    checkRouting(routing, infos.map(info => info.ref));
    const groupId = newGroupId(this.#now);
    const label = this.#options.directory.accountLabel(accountId);
    const written = this.#store.append(groupId, () => {
      const at = this.#now;
      const body = { name, routing, settings, creator, ...(self === undefined ? {} : { engine: self }) };
      const empty = foldGroup([{ groupId, seq: 1, eventId: "-", author: creator, at, type: "group.created", body }])!;
      const creatorHandle = reserveHandle(new Set(), handleBase(label, "Me"));
      const plans = planAddAgents({ ...empty, members: [{ ref: creator, handle: creatorHandle, displayName: label, role: "admin", via: [], aliases: [], own: true, joinedSeq: 2 }] }, new Set([creatorHandle]),
        infos.map(info => ({ ref: info.ref, name: info.name, ownerLabel: label, kind: info.kind, ...(this.engineId === undefined ? {} : { engineId: this.engineId }) })));
      return [
        { eventId: `create-${groupId}`, author: creator, at, event: { type: "group.created", body } },
        { eventId: `join-${groupId}-creator`, author: creator, at, event: { type: "member.joined", body: { member: creator, role: "admin", handle: creatorHandle, displayName: label, own: true } } },
        ...plans.map((plan, index): NewEvent => ({ eventId: `join-${groupId}-${index}`, author: creator, at, event: { type: "member.joined", body: { member: agentMember(plan.member, plan.engineId), role: "member", handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: plan.ownerOf } } })),
      ];
    }, accountId);
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  patch(accountId: string, groupId: string, input: { name?: string; routing?: GroupRouting; settings?: { chain?: Partial<GroupSettings["chain"]>; waiting?: Partial<GroupSettings["waiting"]>; home?: string | null; history?: GroupSettings["history"]; memory?: GroupSettings["memory"]; files?: unknown; /** G6 */ takeover?: unknown; retention?: unknown } }): GroupView {
    let viaHome: Extract<GroupEvent, { type: "settings.changed" }>["body"] | null = null;
    const written = this.#store.append(groupId, (state, head) => {
      const current = this.#own(accountId, groupId);
      if (state === null) throw new GroupError("not_found", "group_not_found", "Group not found.");
      // G6: an admin on a member engine proposes the change to the home like a post; the home judges it by the same rule.
      this.#requireAdmin(current, accountId); // the home refuses what every replica's fold would refuse (a non-admin's change used to be logged and then stall the copies)
      const body: Extract<GroupEvent, { type: "settings.changed" }>["body"] = {};
      if (input.name !== undefined) { const name = cleanName(input.name); if (name !== current.name) body.name = name; }
      if (input.routing !== undefined) { checkRouting(input.routing, agentRefs(current)); if (JSON.stringify(input.routing) !== JSON.stringify(current.routing)) body.routing = input.routing; }
      if (input.settings !== undefined) {
        const next: Partial<GroupSettings> = {};
        if (input.settings.home !== undefined && input.settings.home !== current.settings.home && input.settings.home !== null) throw new GroupError("invalid_request", "home_unsupported", "The home changes only by moving it (POST /groups/:id/home/handoff or /home/takeover).");
        if (input.settings.history !== undefined && input.settings.history !== current.settings.history) {
          if (input.settings.history !== "all" && input.settings.history !== "from_join") throw new GroupError("invalid_request", "invalid_history", "history must be all or from_join.");
          next.history = input.settings.history;
        }
        if (input.settings.memory !== undefined && input.settings.memory !== groupMemoryOf(current.settings)) {
          if (!(GROUP_MEMORY_SETTINGS as readonly string[]).includes(input.settings.memory)) throw new GroupError("invalid_request", "invalid_memory", "settings.memory must be may_be_learnt or stays_here.");
          next.memory = input.settings.memory;
        }
        if (input.settings.takeover !== undefined) {
          const merged = this.#checkTakeover(current, input.settings.takeover);
          if (JSON.stringify(merged) !== JSON.stringify(takeoverOf(current.settings))) next.takeover = merged;
        }
        if (input.settings.retention !== undefined && input.settings.retention !== messageRetentionOf(current.settings)) {
          if (!(FILE_RETENTIONS as readonly unknown[]).includes(input.settings.retention)) throw new GroupError("invalid_request", "invalid_retention", "settings.retention must be forever, 90d or 30d.");
          next.retention = input.settings.retention as FileRetention;
        }
        if (input.settings.files !== undefined) {
          const changes = checkFileSettings(input.settings.files);
          const merged = { ...filesOf(current.settings), ...changes };
          if (JSON.stringify(merged) !== JSON.stringify(filesOf(current.settings))) next.files = merged;
        }
        if (input.settings.waiting !== undefined) {
          const given = input.settings.waiting.ownerTimeoutSeconds;
          if (given !== undefined && (!Number.isSafeInteger(given) || given < OWNER_TIMEOUT_SECONDS.min || given > OWNER_TIMEOUT_SECONDS.max)) {
            throw new GroupError("invalid_request", "invalid_waiting", `settings.waiting.ownerTimeoutSeconds must be an integer from ${OWNER_TIMEOUT_SECONDS.min} to ${OWNER_TIMEOUT_SECONDS.max}.`);
          }
          const waiting = clampWaiting({ ...current.settings.waiting, ...input.settings.waiting });
          if (JSON.stringify(waiting) !== JSON.stringify(current.settings.waiting)) next.waiting = waiting;
        }
        if (input.settings.chain !== undefined) {
          const chain = clampChain({ ...current.settings.chain, ...input.settings.chain });
          for (const key of ["maxRuns", "maxRunsPerAgent"] as const) {
            const given = input.settings.chain[key];
            if (given !== undefined && (!Number.isSafeInteger(given) || given < 1 || given > (key === "maxRuns" ? CHAIN_RUNS : 3))) throw new GroupError("invalid_request", "invalid_chain", `settings.chain.${key} must be an integer from 1 to ${key === "maxRuns" ? CHAIN_RUNS : 3}.`);
          }
          if (JSON.stringify(chain) !== JSON.stringify(current.settings.chain)) next.chain = chain;
        }
        if (Object.keys(next).length > 0) body.settings = next;
      }
      if (Object.keys(body).length === 0) return [];
      if (!this.isHome(current)) { viaHome = body; return []; }
      const changed: NewEvent = { eventId: `set-${newGroupId(this.#now)}`, author: this.#human(accountId), at: this.#now, event: { type: "settings.changed", body } };
      return [changed, ...this.#kickoff(current, groupId, changed, head)];
    });
    this.#emit(accountId, written);
    this.#startGrants(accountId, written);
    if (viaHome !== null) this.#proposeAdmin(accountId, groupId, "settings.changed", viaHome, "set");
    return this.get(accountId, groupId);
  }

  /**
   * Switching a group TO `open` (from any other policy; not at creation, and not a change of `unbounded` alone) kicks the discussion off: the newest message becomes
   * the floor as if it had just been posted, the chain is the settings change's own event, and the grant is written in the same batch as the change (so a restart
   * cannot lose it, and its event id makes a replay harmless). A group with no message yet starts nothing.
   */
  #kickoff(before: GroupState, groupId: string, changed: NewEvent, head: number): NewEvent[] {
    if (changed.event.type !== "settings.changed" || changed.event.body.routing?.policy !== "open" || before.routing.policy === "open") return [];
    return this.#floorPlan(before, groupId, changed.eventId, [changed], head);
  }

  /**
   * Stop (`POST /groups/:id/stop`): any person who is a member says "enough". Logs `floor.stopped`: every chain begun before it grants nothing further, the turns
   * still open are cancelled (this engine's end themselves at their next look; the home ends the ones of other engines at once, and those engines cancel their
   * runs when the event reaches them). The routing is untouched: the next message of a person starts chains as usual. On the home a quiet room (no open turn) is
   * answered `stopped: false` and nothing is written; from a replica engine the event is always queued for the home (one harmless event if the room was quiet).
   */
  stop(accountId: string, groupId: string): { stopped: boolean; seq: number | null; floor: "running" | "quiet"; pending?: true } {
    const state = this.#own(accountId, groupId);
    if (!hasHuman(state, accountId)) throw new GroupError("not_granted", "not_member", "You are not a member of this group.");
    if (!this.isHome(state)) {
      const body = { upToSeq: state.headSeq };
      const identity = this.#options.engine?.identity;
      if (identity === undefined || this.#store.link(groupId) === null) throw new GroupError("unavailable", "no_link", "This engine has no link to the group's home.");
      const author = this.#human(accountId);
      const eventId = `stop-${newGroupId(this.#now)}`;
      this.#store.enqueue({ groupId, eventId, type: "floor.stopped", author, body, sig: signEvent(identity, { groupId, eventId, type: "floor.stopped", body, author }), at: this.#now });
      this.#manager?.kick(groupId);
      return { stopped: true, seq: null, floor: this.#floorOf(groupId), pending: true };
    }
    if (openGrants(this.#store.events(groupId)).length === 0) return { stopped: false, seq: null, floor: "quiet" };
    const written = this.#store.append(groupId, (current, head) => current === null || current.deleted ? [] : [{ eventId: `stop-${newGroupId(this.#now)}`, author: this.#human(accountId), at: this.#now, event: { type: "floor.stopped", body: { upToSeq: head } } }]);
    this.#emit(accountId, written);
    this.#afterStop(accountId, groupId);
    return { stopped: written.length > 0, seq: written[0]?.seq ?? null, floor: this.#floorOf(groupId) };
  }
  /** `running` while any turn of the group is open (granted, not ended; a turn waiting for its owner included), else `quiet`. Every grant is written with the event that makes it due, so a running conversation never shows a gap. */
  #floorOf(groupId: string): "running" | "quiet" { return openGrants(this.#store.events(groupId)).length > 0 ? "running" : "quiet"; }
  /** After a stop reached the home's log: the turns of Agents on other engines end at once (the engine may be slow or away); local ones end in their own loop. */
  #afterStop(accountId: string, groupId: string): void {
    for (const [, open] of [...this.#remoteOpen]) if (open.groupId === groupId) { this.#endRemote(open, "cancelled", "stopped"); this.#remoteOpen.delete(`${open.groupId}|${open.grantSeq}`); }
    void accountId;
  }
  /** Whether a person stopped the group after this grant was written. */
  #stoppedSince(groupId: string, grantSeq: number): boolean { return this.#store.lastStopSeq(groupId) > grantSeq; }

  /** G6: an admin's change made on a member engine: signed by this engine, queued like a post, sequenced (or refused, and reported) by the home. */
  #proposeAdmin(accountId: string, groupId: string, type: "settings.changed" | "role.changed", body: unknown, prefix: string): { eventId: string } {
    const identity = this.#options.engine?.identity;
    if (identity === undefined || this.#store.link(groupId) === null) throw new GroupError("unavailable", "no_link", "This engine has no link to the group's home.");
    const author = this.#human(accountId);
    const eventId = `${prefix}-${newGroupId(this.#now)}`;
    this.#store.enqueue({ groupId, eventId, type, author, body, sig: signEvent(identity, { groupId, eventId, type, body, author }), at: this.#now });
    this.#manager?.kick(groupId);
    return { eventId };
  }

  /** G6: the takeover setting as an admin may change it: a known mode, a lease from a minute to a day, a priority list of member engines; `automatic` needs two engines that advertised and a candidate that can serve the others. */
  #checkTakeover(current: GroupState, given: unknown): TakeoverSettings {
    const bad = (reason: string, message: string): never => { throw new GroupError("invalid_request", reason, message); };
    if (typeof given !== "object" || given === null || Array.isArray(given) || Object.keys(given).some(key => !["mode", "leaseSeconds", "eligible"].includes(key))) return bad("invalid_takeover", "settings.takeover must be {mode, leaseSeconds, eligible?}.");
    const input = given as { mode?: unknown; leaseSeconds?: unknown; eligible?: unknown };
    const old = takeoverOf(current.settings);
    if (input.mode !== undefined && !(TAKEOVER_MODES as readonly unknown[]).includes(input.mode)) return bad("invalid_takeover", "takeover.mode must be manual or automatic.");
    if (input.leaseSeconds !== undefined && (!Number.isSafeInteger(input.leaseSeconds) || (input.leaseSeconds as number) < LEASE_SECONDS.min || (input.leaseSeconds as number) > LEASE_SECONDS.max)) return bad("invalid_takeover", `takeover.leaseSeconds must be an integer from ${LEASE_SECONDS.min} to ${LEASE_SECONDS.max}.`);
    const engines = memberEngineIds(current);
    if (input.eligible !== undefined && (!Array.isArray(input.eligible) || input.eligible.length > 16 || input.eligible.some(id => typeof id !== "string" || !engines.includes(id)) || new Set(input.eligible).size !== input.eligible.length)) return bad("invalid_takeover", "takeover.eligible must list engines that have a member in the group, once each.");
    const merged: TakeoverSettings = takeoverOf({ takeover: { ...old, ...(input.mode === undefined ? {} : { mode: input.mode as TakeoverMode }), ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds as number }), ...(input.eligible === undefined ? {} : { eligible: input.eligible as string[] }) } });
    if (merged.mode === "automatic") {
      if (engines.length < 2) return bad("takeover_needs_two_engines", "Automatic takeover needs at least two engines with a member in the group.");
      if (engines.some(id => current.engineLinks?.[id] === undefined)) return bad("takeover_unadvertised", "A member engine has not yet said where it can be reached; try again once every member engine is connected.");
      if (claimOrder({ ...current, settings: { ...current.settings, takeover: merged } }).length === 0) return bad("takeover_no_candidate", "No engine other than the home can serve every member engine (it needs a public address, or to be the same person's engine), so no engine could take the group over.");
    }
    return merged;
  }

  /** Leaving as the group's one person ends the group: the log is kept, the group is no longer listed or served, and its running turns are cancelled. */
  remove(accountId: string, groupId: string): void {
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      this.#requireHome(current);
      return [{ eventId: `del-${newGroupId(this.#now)}`, author: this.#human(accountId), at: this.#now, event: { type: "group.deleted", body: { by: this.#human(accountId) } } }];
    });
    this.#emit(accountId, written);
    this.#closeAllEngines(groupId, "group_deleted");
  }

  addMembers(accountId: string, groupId: string, agents: AgentRef[]): GroupView {
    this.#requireHome(this.#own(accountId, groupId)); // another account's group is not found, whatever is being added
    if (agents.length === 0 || agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "invalid_agents", `agents must list 1 to ${GROUP_LIMITS.agentsPerRequestMax} Agents.`);
    const infos = dedupeAgents(agents).map(ref => this.#checkAddable(accountId, ref));
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      const taken = new Set(handlesOf(this.#store.events(groupId)).values());
      const plans = planAddAgents(current, taken, infos.map(info => ({ ref: info.ref, name: info.name, ownerLabel: this.#options.directory.accountLabel(info.ref.ownerAccountId), kind: info.kind, ...(this.engineId === undefined ? {} : { engineId: this.engineId }) })));
      const out: NewEvent[] = plans.map(plan => ({ eventId: `join-${newGroupId(this.#now)}`, author: this.#human(accountId) as EventAuthor, at: this.#now, event: { type: "member.joined" as const,
        body: { member: agentMember(plan.member, plan.engineId), role: "member" as const, handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: plan.ownerOf, ...(plan.ownerHandle === undefined ? {} : { ownerHandle: plan.ownerHandle, ownerDisplayName: plan.ownerDisplayName! }) } } }));
      const after = [...agentRefs(current), ...plans.map(plan => plan.member)];
      const changed = routingAfterMembership(current.routing, after);
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
      return out;
    });
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  removeAgent(accountId: string, groupId: string, ref: AgentRef): GroupView {
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      this.#requireHome(current);
      if (!hasAgent(current, ref)) throw new GroupError("not_found", "member_not_found", "That Agent is not in the group.");
      const cascade = cascadeOfRemoving(current, ref);
      const out: NewEvent[] = [{ eventId: `rm-${newGroupId(this.#now)}`, author: this.#human(accountId), at: this.#now, event: { type: "member.removed", body: { member: agentMember(ref, current.members.find(member => member.ref.kind === "agent" && sameAgent(member.ref, ref))?.ref.engineId), by: this.#human(accountId), cascade } } }];
      const changed = routingAfterMembership(current.routing, agentRefs(current).filter(agent => !sameAgent(agent, ref)));
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: "facilitator_removed" } } });
      return out;
    });
    this.#emit(accountId, written);
    this.#revokeVanishedEngines(groupId);
    return this.get(accountId, groupId);
  }

  /**
   * A member engine with no member left in the group loses its link token and its open streams (it keeps what it already replicated). It is told once,
   * as the last thing on its stream (`link.closed`, after the event that removed it), why its link ends. `reasons` says whether a person left or was removed.
   */
  #revokeVanishedEngines(groupId: string, reasons: ReadonlyMap<string, LinkClosedReason> = new Map()): void {
    const state = this.#store.state(groupId);
    if (state === null || this.engineId === undefined) return;
    const present = new Set(state.members.flatMap(member => member.ref.engineId === undefined ? [] : [member.ref.engineId]));
    for (const [engineId, entry] of this.#presence.get(groupId) ?? []) {
      if (present.has(engineId)) continue;
      this.#store.revokeLinkTokens(groupId, engineId, this.#now);
      for (const sink of [...entry.sinks]) { try { sink({ type: "link.closed", groupId, reason: reasons.get(engineId) ?? "removed" }); } catch { /* the stream is already gone */ } }
      for (const close of [...entry.streams]) close();
      entry.owners.clear();
      this.#setPresence(groupId, engineId, "offline");
    }
    for (const engineId of this.#tokenEngines(groupId)) if (!present.has(engineId)) this.#store.revokeLinkTokens(groupId, engineId, this.#now);
    this.#reapRemote();
  }
  /** The group ended: every member engine is told and cut off. */
  #closeAllEngines(groupId: string, reason: LinkClosedReason): void {
    for (const [, entry] of this.#presence.get(groupId) ?? []) {
      for (const sink of [...entry.sinks]) { try { sink({ type: "link.closed", groupId, reason }); } catch { /* gone */ } }
      for (const close of [...entry.streams]) close();
    }
    this.#store.revokeLinkTokens(groupId, null, this.#now);
  }
  #tokenEngines(groupId: string): string[] { return this.#store.tokenEngines(groupId, this.#now); }

  /** Posts the person's message. Idempotent on `eventId`: the same submission again answers the event already logged (`replayed`); a different one under that id is a conflict. */
  post(accountId: string, groupId: string, input: { eventId: string; text: string; mentions?: Mention[]; replyTo?: string; /** G4: files the person uploaded to this engine: `{sha256, name, thumb?, private?}` each (see {@link parsePostedAttachments}; anything else is refused). */ attachments?: unknown }): { event: Extract<GroupEvent, { type: "message.posted" }>; replayed: boolean; /** G2: set when this engine is not the home and the home has not logged the post yet; `event.seq` is then 0. */ pending?: PendingPostView } {
    if (typeof input.eventId !== "string" || !EVENT_ID.test(input.eventId)) throw new GroupError("invalid_request", "invalid_event_id", "eventId must be 8-64 characters from A-Z a-z 0-9 . _ -.");
    const text = input.text;
    const attachmentInputs = parsePostedAttachments(input.attachments);
    if (typeof text !== "string" || (text.trim() === "" && attachmentInputs.length === 0) || !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw new GroupError("invalid_request", "invalid_text", "text must be a non-empty string without control characters.");
    if (text.length > GROUP_LIMITS.messageMaxChars) throw new GroupError("payload_too_large", "text_too_long", `A message has at most ${GROUP_LIMITS.messageMaxChars} characters.`);
    const explicit = input.mentions ?? [];
    if (explicit.length > GROUP_LIMITS.mentionsMax) throw new GroupError("invalid_request", "invalid_mentions", `At most ${GROUP_LIMITS.mentionsMax} mentions.`);
    const state = this.#own(accountId, groupId);
    const existing = this.#store.byEventId(groupId, input.eventId);
    if (existing !== null) {
      if (existing.type === "message.posted" && existing.author.kind === "human" && existing.author.accountId === accountId && existing.body.text === text && existing.body.replyTo === input.replyTo
        && sameShas(existing.body.attachments, attachmentInputs) && explicit.every(mention => existing.body.mentions.some(stored => sameAgent(stored, mention)))) return { event: existing, replayed: true };
      throw new GroupError("idempotency_conflict", "event_id_reused", "This eventId was already used for a different event.");
    }
    const queued = this.#store.outbox(groupId).find(item => item.eventId === input.eventId);
    if (queued !== undefined) {
      const body = queued.body as { text: string; replyTo?: string; mentions: Mention[] };
      if (queued.type === "message.posted" && body.text === text && body.replyTo === input.replyTo && sameShas((queued.body as { attachments?: Attachment[] }).attachments, attachmentInputs) && explicit.every(mention => body.mentions.some(stored => sameAgent(stored, mention)))) return { event: this.#pendingEvent(groupId, queued), replayed: true, pending: { eventId: queued.eventId, text, at: queued.at } };
      throw new GroupError("idempotency_conflict", "event_id_reused", "This eventId was already used for a different event.");
    }
    if (!hasHuman(state, accountId)) throw new GroupError("not_granted", "not_member", "You are not a member of this group.");
    for (const mention of explicit) if (!hasAgent(state, mention)) throw new GroupError("invalid_request", "unknown_mention", "A mentioned Agent is not in the group.");
    if (input.replyTo !== undefined) {
      const target = typeof input.replyTo === "string" ? this.#store.byEventId(groupId, input.replyTo) : null;
      if (target === null || target.type !== "message.posted") throw new GroupError("invalid_request", "unknown_reply_target", "replyTo must be the eventId of a message in this group.");
    }
    const author: MemberRef = this.#human(accountId);
    const attached = this.#resolveAttachments(groupId, attachmentInputs);
    if (!this.isHome(state)) return this.#postFromReplica(accountId, groupId, state, author, { eventId: input.eventId, text, explicit, attachments: attached, ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }) });
    const written = this.#store.append(groupId, (current, head) => {
      const live = current ?? state;
      const merged = dedupeAgents([...mentionsInText(live, text), ...explicit]).map(ref => ({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }));
      const posted: NewEvent = { eventId: input.eventId, author, at: this.#now, event: { type: "message.posted", body: { text, mentions: merged, ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }), ...(attached.length === 0 ? {} : { attachments: attached }) } } };
      const planned = [posted, ...this.#planTurns(live, groupId, head + 1, input.eventId, author, merged, input.eventId, head + 1, text)];
      return [...planned, ...this.#floorPlan(live, groupId, input.eventId, planned, head)];
    });
    this.#emit(accountId, written);
    this.#startGrants(accountId, written);
    return { event: written[0] as Extract<GroupEvent, { type: "message.posted" }>, replayed: false };
  }

  /**
   * A post of a person on an engine that is not the home: signed by this engine, kept in the outbox, shown as pending and sent to the home in
   * order. The logged event comes back on the replica stream and replaces it (same eventId).
   */
  #postFromReplica(accountId: string, groupId: string, state: GroupState, author: MemberRef, input: { eventId: string; text: string; explicit: Mention[]; replyTo?: string; attachments: Attachment[] }): { event: Extract<GroupEvent, { type: "message.posted" }>; replayed: boolean; pending: PendingPostView } {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
    const mentions = dedupeAgents([...mentionsInText(state, input.text), ...input.explicit]).map(ref => ({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }));
    const body = { text: input.text, mentions, ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }), ...(input.attachments.length === 0 ? {} : { attachments: input.attachments }) };
    const at = this.#now;
    const item = { groupId, eventId: input.eventId, type: "message.posted", author, body, at, sig: signEvent(identity, { groupId, eventId: input.eventId, type: "message.posted", body, author }) };
    this.#store.enqueue(item);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    this.#manager?.kick(groupId);
    return { event: this.#pendingEvent(groupId, item), replayed: false, pending: { eventId: input.eventId, text: input.text, at } };
  }
  #pendingEvent(groupId: string, item: { eventId: string; author: EventAuthor; body: unknown; at: number; sig: string }): Extract<GroupEvent, { type: "message.posted" }> {
    return { groupId, seq: 0, eventId: item.eventId, author: item.author, at: item.at, type: "message.posted", body: item.body as Extract<GroupEvent, { type: "message.posted" }>["body"], sig: item.sig };
  }

  /** Withdraws a post that has not been delivered to the home. A post the home already has (or is receiving now) cannot be withdrawn. */
  withdraw(accountId: string, groupId: string, eventId: string): { withdrawn: true } {
    this.#own(accountId, groupId);
    const item = this.#store.outbox(groupId).find(entry => entry.eventId === eventId && entry.type === "message.posted" && accountOf(entry.author) === accountId);
    if (item === undefined) {
      if (this.#store.byEventId(groupId, eventId) !== null) throw new GroupError("revision_conflict", "already_delivered", "The home has already logged this post.");
      throw new GroupError("not_found", "pending_not_found", "There is no pending post with that eventId.");
    }
    if (item.inFlight) throw new GroupError("revision_conflict", "in_flight", "This post is being delivered to the home right now; it can no longer be withdrawn.");
    this.#store.removeOutbox(groupId, eventId);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    return { withdrawn: true };
  }

  // ---- pins (G3) ----------------------------------------------------------------------------------------------------------------

  /**
   * An Agent of this engine proposes a fact for the room's pinboard (`pin.proposed`). Nothing is pinned until a human member confirms
   * ({@link decidePin}). The proposal is the Agent's own event: signed by this engine, logged by the home like any other. Idempotent on
   * (turn, text). Returns a machine reason when the room's rules refuse it (a full board, a bad text).
   */
  proposePin(groupId: string, agent: AgentRef, input: { text: string; sources: readonly number[]; grantSeq: number | null }): { status: "proposed"; pinId: string } | { status: "rejected"; reason: string } {
    const state = this.#store.state(groupId);
    if (state === null || state.deleted || !hasAgent(state, agent) || !this.hostsAgent(state, agent)) return { status: "rejected", reason: "not_member" };
    // An imported A2A Agent has no group memory: it cannot propose to the pinboard.
    if (this.#isA2aMember(state, agent)) return { status: "rejected", reason: "a2a_no_memory" };
    const text = input.text.normalize("NFKC").trim();
    const sources = [...new Set(input.sources.filter(seq => Number.isSafeInteger(seq) && seq >= 1 && seq <= state.headSeq))].slice(0, PIN_LIMITS.sourcesMax).sort((a, b) => a - b);
    const pinId = `pinp-${input.grantSeq ?? 0}-${new Bun.CryptoHasher("sha256").update(`${agentKey(agent)}\n${text}`).digest("hex").slice(0, 12)}`;
    if (state.pinProposals.some(item => item.pinId === pinId) || state.pins.some(item => item.pinId === pinId)) return { status: "proposed", pinId };
    const body = { pinId, text, proposer: agentMember(agent, this.engineId), sources };
    const refusal = pinRejection(state, { type: "pin.proposed", body, author: agentMember(agent, this.engineId) });
    if (refusal !== null) return { status: "rejected", reason: refusal };
    if (!this.isHome(state)) { this.#propose(groupId, [{ eventId: pinId, type: "pin.proposed", body }], agent); return { status: "proposed", pinId }; }
    const accountId = this.#store.creatorOf(groupId) ?? "";
    try {
      const written = this.#store.append(groupId, current => current === null || current.deleted || pinRejection(current, { type: "pin.proposed", body, author: agentMember(agent, this.engineId) }) !== null ? []
        : [{ eventId: pinId, author: agentMember(agent, this.engineId), at: this.#now, event: { type: "pin.proposed", body } }]);
      this.#emit(accountId, written);
    } catch { /* a repeated proposal (the eventId is unique): the first record stands */ }
    return { status: "proposed", pinId };
  }

  /** A human member confirms or declines a waiting pin proposal. Idempotent: deciding again the way it was decided answers the same. */
  decidePin(accountId: string, groupId: string, pinId: string, decision: "confirm" | "reject"): { pinId: string; state: "added" | "rejected" | "pending"; pin?: GroupPin } {
    if (decision !== "confirm" && decision !== "reject") throw new GroupError("invalid_request", "invalid_decision", "decision must be confirm or reject.");
    const state = this.#own(accountId, groupId);
    const proposal = state.pinProposals.find(item => item.pinId === pinId);
    const pinned = state.pins.find(item => item.pinId === pinId);
    if (proposal === undefined) {
      if (pinned !== undefined && decision === "confirm") return { pinId, state: "added", pin: pinned };
      const queued = this.#store.outbox(groupId).find(item => item.eventId === `pind-${pinId}`);
      if (queued !== undefined) return { pinId, state: "pending" };
      if (decision === "reject" && this.#store.byEventId(groupId, `pind-${pinId}`)?.type === "pin.rejected") return { pinId, state: "rejected" };
      throw new GroupError("not_found", "pin_not_found", "There is no pin proposal with that id.");
    }
    const author = this.#human(accountId);
    const type = decision === "confirm" ? "pin.added" as const : "pin.rejected" as const;
    const body = decision === "confirm" ? { pinId, text: proposal.text, confirmedBy: author } : { pinId, rejectedBy: author };
    const refusal = pinRejection(state, { type, body, author });
    if (refusal !== null) throw new GroupError(refusal === "pin_limit" ? "revision_conflict" : "invalid_request", refusal, refusal === "pin_limit" ? `A group has at most ${PIN_LIMITS.activeMax} pins; remove one first.` : "The proposal cannot be decided now.");
    return this.#humanPinEvent(accountId, groupId, state, `pind-${pinId}`, type, body, author, () => decision === "confirm" ? "added" : "rejected", pinId) as { pinId: string; state: "added" | "rejected" | "pending"; pin?: GroupPin };
  }

  /** A human member removes a pin. Idempotent. */
  removePin(accountId: string, groupId: string, pinId: string): { pinId: string; state: "removed" | "pending" } {
    const state = this.#own(accountId, groupId);
    if (!state.pins.some(item => item.pinId === pinId)) {
      if (this.#store.byEventId(groupId, `pinr-${pinId}`) !== null) return { pinId, state: "removed" };
      if (this.#store.outbox(groupId).some(item => item.eventId === `pinr-${pinId}`)) return { pinId, state: "pending" };
      throw new GroupError("not_found", "pin_not_found", "There is no pin with that id.");
    }
    const author = this.#human(accountId);
    return this.#humanPinEvent(accountId, groupId, state, `pinr-${pinId}`, "pin.removed", { pinId, removedBy: author }, author, () => "removed", pinId) as { pinId: string; state: "removed" | "pending" };
  }

  #humanPinEvent(accountId: string, groupId: string, state: GroupState, eventId: string, type: "pin.added" | "pin.rejected" | "pin.removed", body: Record<string, unknown>, author: HumanRef, done: () => "added" | "rejected" | "removed", pinId: string): { pinId: string; state: "added" | "rejected" | "removed" | "pending"; pin?: GroupPin } {
    if (!this.isHome(state)) {
      const identity = this.#options.engine?.identity;
      if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
      if (this.#store.byEventId(groupId, eventId) === null && !this.#store.outbox(groupId).some(item => item.eventId === eventId)) {
        this.#store.enqueue({ groupId, eventId, type, author, body, at: this.#now, sig: signEvent(identity, { groupId, eventId, type, body, author }) });
        this.#options.activity?.(accountId, { type: "group.changed", groupId });
        this.#manager?.kick(groupId);
      }
      return { pinId, state: "pending" };
    }
    const written = this.#store.append(groupId, current => current === null || current.deleted || pinRejection(current, { type, body, author } as never) !== null ? []
      : [{ eventId, author, at: this.#now, event: { type, body } as never }]);
    this.#emit(accountId, written);
    const pin = this.#store.state(groupId)?.pins.find(item => item.pinId === pinId);
    return { pinId, state: done(), ...(pin === undefined ? {} : { pin }) };
  }

  /** The pins of a group (the memory of a run reads them; `GET /groups/:id` shows them). */
  pinsOf(groupId: string): GroupPin[] { return this.#store.state(groupId)?.pins ?? []; }

  /** Moves the read marker of the caller forward (never back, never past the head). */
  read(accountId: string, groupId: string, seq: number): { readSeq: number; unread: number } {
    const state = this.#own(accountId, groupId);
    if (!Number.isSafeInteger(seq) || seq < 0) throw new GroupError("invalid_request", "invalid_seq", "seq must be a non-negative integer.");
    const readSeq = this.#store.markRead(groupId, accountId, Math.min(seq, state.headSeq));
    return { readSeq, unread: this.#store.unread(groupId, accountId) };
  }

  // ---- turns ----------------------------------------------------------------------------------------------------------------

  /**
   * The events a posted message causes: one `turn.granted` per Agent that gets the turn, or a `turn.ended` that says why it did not
   * (chain caps); the grants planned so far in the same call count against the chain.
   */
  #planTurns(state: GroupState, groupId: string, triggerSeq: number, triggerEventId: string, author: MemberRef, mentions: AgentRef[], chainId: string, upToSeq: number, text?: string): NewEvent[] {
    const out: NewEvent[] = [];
    const chainLog = this.#chainEvents(groupId, chainId);
    // A person pressed stop after this chain began: nothing it causes (a relay) is granted.
    if (isChainStopped(chainLog, chainId)) return out;
    const chain = grantsOfChain(chainLog, chainId);
    // "Free for all": inside a live open chain the relays an Agent's reply starts are not capped either (mention and @all chains keep the caps).
    const uncapped = state.routing.unbounded === true && isLiveOpenChain(state, chainLog, chainId);
    for (const target of routeMessage(state, author, mentions, text)) {
      const eventId = `grant-${triggerEventId}-${agentKey(target.agent)}`.slice(0, 200);
      if (this.#store.byEventId(groupId, eventId) !== null) continue;
      const verdict = uncapped ? "ok" : admitTurn(state.settings, chain, target.agent);
      const here = this.hostsAgent(state, target.agent);
      // An Agent of another engine takes a turn only while that engine is connected: an offline one is told at once, not after a wait.
      const hostEngine = here ? null : this.engineOfAgent(state, target.agent);
      const refused = verdict !== "ok" ? verdict : hostEngine !== null && !this.#engineConnected(groupId, hostEngine) ? "engine_offline" : this.#ownerGate(state, target.agent);
      if (refused === null) {
        chain.push(target.agent);
        out.push({ eventId, author: { kind: "system" }, at: this.#now, event: { type: "turn.granted", body: { agent: target.agent, upToSeq, chainId, triggerSeq, reason: target.reason } } });
      } else {
        // Written by the home about an Agent it does not host: the group speaks (the Agent's engine did not sign it).
        out.push({ eventId: `end-${eventId}`, author: here ? agentMember(target.agent, this.engineId) : { kind: "system" }, at: this.#now, event: { type: "turn.ended", body: { agent: target.agent, outcome: "unavailable", chainId, grantSeq: null, triggerSeq, reason: refused } } });
      }
    }
    return out;
  }

  #startGrants(accountId: string, events: readonly GroupEvent[]): void {
    for (const event of events) if (event.type === "turn.granted") this.#enqueueTurn(accountId, event);
  }

  /**
   * Why an Agent cannot take an open turn right now, or null (policy `open`). The same gates as a mention (its engine is connected, its owner is there), and,
   * for an Agent of this engine, its owner's mute and day budget, which the engine would otherwise answer with a `turn.ended` on every message. A refusal here
   * writes nothing: in a free conversation that would be noise on each message. (An Agent of another engine is checked on its own engine when the turn starts.)
   */
  #openRefusal(state: GroupState, groupId: string, agent: AgentRef, trigger: GroupEvent | undefined): string | null {
    if (this.hostsAgent(state, agent)) {
      const controls = this.controlsFor(groupId, agent, state);
      if (controls.muted) return "muted";
      return this.#ownerGate(state, agent) ?? budgetRefusal(controls, this.#store.budgetOf(dayOf(this.#now), groupId, agentKey(agent)), trigger === undefined ? false : this.#startedByAuthor(state, agent, trigger.author));
    }
    const hostEngine = this.engineOfAgent(state, agent);
    return hostEngine !== null && !this.#engineConnected(groupId, hostEngine) ? "engine_offline" : this.#ownerGate(state, agent);
  }

  /** The events as `planned` will have logged them after `head` (for the pure rules to read what a batch is about to write). */
  #materialise(groupId: string, head: number, planned: readonly NewEvent[]): GroupEvent[] {
    return planned.map((item, index) => ({ groupId, seq: head + 1 + index, eventId: item.eventId, author: item.author, at: item.at, ...item.event }) as GroupEvent);
  }

  /** The log from a chain's root on (the chain's eventId is its root event's); a switch to `open` also needs the message before it. Empty for a chain whose root is not logged yet. */
  #chainEvents(groupId: string, chainId: string): GroupEvent[] {
    const root = this.#store.byEventId(groupId, chainId);
    if (root === null) return [];
    const base = root.type === "settings.changed" ? this.#store.latestMessageBefore(groupId, root.seq) : null;
    return this.#store.events(groupId, (base ?? root.seq) - 1);
  }

  /**
   * The open floor of one chain (see {@link nextOpenTurn}), as the event to write in the SAME batch as `planned` (what the caller is about to log: a post, the
   * end of a turn, a switch to `open`): the next Agent that has not heard the newest message and fits the chain's caps and availability, or nothing. Writing the
   * grant with the event that makes it due leaves no moment in the log where a running conversation has no open turn. Home only. Idempotent: the grant's event id
   * names the chain, the message and the Agent. `routing.unbounded` lifts the chain caps; the owners' own controls always apply. A candidate that does not fit is
   * skipped and nothing is written about it.
   */
  #floorPlan(state: GroupState, groupId: string, chainId: string, planned: readonly NewEvent[], head: number): NewEvent[] {
    let next: GroupState = state;
    const batch = this.#materialise(groupId, head, planned);
    try { for (const event of batch) next = reduceGroup(next, event); } catch { return []; }
    if (next.deleted || next.routing.policy !== "open" || !this.isHome(next)) return [];
    // Only the chain's own part of the log matters (it starts at its root), so a long conversation's per-turn cost does not grow with the room's whole history.
    let stored = this.#chainEvents(groupId, chainId);
    if (stored.length === 0 && batch.some(event => event.eventId === chainId && event.type === "settings.changed")) {
      const base = this.#store.latestMessageBefore(groupId, head + 1);
      stored = base === null ? [] : this.#store.events(groupId, base - 1);
    }
    const events = [...stored, ...batch];
    const floor = nextOpenTurn(next, events, chainId);
    if (floor === null) return [];
    const chain = grantsOfChain(events, chainId);
    const trigger = events.find(event => event.seq === floor.triggerSeq);
    for (const agent of floor.candidates) {
      const eventId = openGrantEventId(chainId, floor.triggerSeq, agent);
      if (this.#store.byEventId(groupId, eventId) !== null) return [];
      if ((next.routing.unbounded !== true && admitTurn(next.settings, chain, agent) !== "ok") || this.#openRefusal(next, groupId, agent, trigger) !== null) continue;
      return [{ eventId, author: { kind: "system" }, at: this.#now, event: { type: "turn.granted", body: { agent, upToSeq: head + planned.length, chainId, triggerSeq: floor.triggerSeq, reason: "routing.open" } } }];
    }
    return [];
  }

  /** Evaluates the open floor of a chain on its own (a restart picks a chain up again). */
  #advanceOpen(accountId: string, groupId: string, chainId: string): void {
    if (this.#closed) return;
    const group = this.#store.state(groupId);
    if (group === null || group.deleted || group.routing.policy !== "open" || !this.isHome(group)) return;
    let written: GroupEvent[] = [];
    try { written = this.#store.append(groupId, (state, head) => state === null || state.deleted ? [] : this.#floorPlan(state, groupId, chainId, [], head)); } catch { return; }
    this.#emit(accountId, written);
    this.#startGrants(accountId, written);
  }

  /**
   * After a restart (or this engine becoming the home): the chain of the newest `routing.open` grant, when the group is open, is evaluated again (every
   * grant is written with the event that makes it due, so this is insurance for a log written between two steps). Only a chain that actually held the open
   * floor is picked up: a person's old message from before the group was switched to `open` is not.
   */
  #resumeOpen(accountId: string, groupId: string): void {
    const group = this.#store.state(groupId);
    if (group === null || group.deleted || group.routing.policy !== "open" || !this.isHome(group)) return;
    const events = this.#store.events(groupId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.type === "turn.granted" && event.body.reason === "routing.open") { this.#advanceOpen(accountId, groupId, event.body.chainId); return; }
    }
  }

  /** Resumes the turns a restart interrupted (grants without an end). Call once after the ports are wired. */
  resume(): void {
    // G2 migration of groups written before the engine had an identity.
    for (const groupId of this.#store.allOpenGroupIds()) { const state = this.#store.state(groupId); if (state !== null) this.#migrateHome(state); }
    // G4: the retention sweeper runs now and then hourly.
    if (this.#store.blobs() !== null && this.#sweeper === null) {
      const sweep = (): void => { try { this.sweepMessages(); this.sweepFiles(); } catch { /* tried again next hour */ } };
      sweep();
      this.#sweeper = setInterval(sweep, 3_600_000);
      (this.#sweeper as { unref?: () => void }).unref?.();
    }
    for (const groupId of this.#store.allOpenGroupIds()) {
      const accountId = this.#store.creatorOf(groupId);
      if (accountId === null) continue;
      for (const grant of openGrants(this.#store.events(groupId))) this.#enqueueTurn(accountId, grant);
      this.#resumeOpen(accountId, groupId);
    }
    if (this.engine !== undefined) {
      this.#manager?.startAll();
      // Presence, the replica links' own timers and the turns of Agents of other engines are looked at on one tick.
      const tick = this.#timing.tickMs;
      this.#ticker = setInterval(() => { try { this.#tick(); } catch { /* a bad tick is tried again */ } }, tick);
      (this.#ticker as { unref?: () => void }).unref?.();
    }
  }

  #enqueueTurn(by: string, grant: Extract<GroupEvent, { type: "turn.granted" }>): void {
    const hosted = this.#store.state(grant.groupId);
    if (hosted !== null && !this.hostsAgent(hosted, grant.body.agent)) { this.#trackRemote(by, grant); return; }
    const accountId = this.#accountOfAgent(grant.groupId, grant.body.agent);
    const lane = `${grant.groupId}|${agentKey(grant.body.agent)}`;
    const key = `${lane}|${grant.seq}`;
    if (this.#running.has(key)) return;
    this.#running.add(key);
    const previous = this.#lanes.get(lane) ?? Promise.resolve();
    const next = previous.then(() => this.#runTurn(accountId, grant)).catch(() => {}).finally(() => { this.#running.delete(key); if (this.#lanes.get(lane) === next) this.#lanes.delete(lane); });
    this.#lanes.set(lane, next);
  }

  /** Resolves when no turn is running (tests, shutdown). */
  async idle(): Promise<void> { while (this.#lanes.size > 0) await Promise.allSettled([...this.#lanes.values()]); }

  #live(groupId: string, frame: LiveFrame): void {
    for (const listener of [...(this.#listeners.get(groupId) ?? [])]) { try { listener(frame); } catch { /* one reader never blocks the turn */ } }
  }

  /** A frame of an Agent this engine runs: shown to this engine's readers, and on a replica sent to the home to relay (never logged). */
  #liveOwn(groupId: string, frame: LiveFrame): void {
    this.#live(groupId, frame);
    const state = this.#store.state(groupId);
    if (state !== null && !this.isHome(state)) this.#manager?.sendLive(groupId, frame);
  }

  /** Whether `agent` is a member that is an imported external A2A Agent (no group memory, no file sharing, no tool approvals). */
  #isA2aMember(state: GroupState, agent: AgentRef): boolean {
    return state.members.some(member => member.ref.kind === "agent" && sameAgent(member.ref, agent) && member.agentKind === "a2a");
  }

  /** Whether nobody but `accountId`'s person, with Agents of their own, was ever in the group, by the log up to `upToSeq` (absent: all of it). */
  #onlyOwner(groupId: string, accountId: string, upToSeq = Number.MAX_SAFE_INTEGER): boolean {
    const state = this.#store.state(groupId);
    if (state === null) return false;
    const events = this.#store.events(groupId).filter(event => event.seq <= upToSeq);
    // A log that was not read whole says nothing about who was in it.
    if (events[0]?.seq !== 1 || events.at(-1)!.seq < Math.min(upToSeq, state.headSeq)) return false;
    const identity = this.#options.engine?.identity;
    return onlyOwnerEver(state, events, { accountId, ...(identity === undefined ? {} : { engine: { id: identity.id, publicKey: identity.publicKey } }) });
  }

  #gone(groupId: string, agent: AgentRef): boolean {
    const state = this.#store.state(groupId);
    return this.#closed || state === null || state.deleted || !hasAgent(state, agent);
  }

  async #runTurn(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>): Promise<void> {
    const { groupId } = grant;
    const { agent, chainId, triggerSeq } = grant.body;
    const end = (outcome: TurnOutcome, reason?: string, detail?: string): void => { this.#commitEnd(accountId, grant, outcome, reason, detail); };
    if (this.#closed) return;
    if (this.#store.events(groupId, grant.seq).some(event => event.type === "turn.ended" && event.body.grantSeq === grant.seq)) return;
    let state = this.#store.state(groupId);
    if (state === null || state.deleted) return;
    if (!hasAgent(state, agent)) { end("cancelled", "not_member"); return; }
    // A person pressed stop after this turn was granted (it was still queued behind another): it does not start.
    if (this.#stoppedSince(groupId, grant.seq)) { end("cancelled", "stopped"); return; }
    // G5: the owner's own say, checked on the engine that runs the Agent before anything runs on their model: the owner is not there (presence), the
    // Agent is muted here, or its day budget is used up. The reasons are words in the log; the settings themselves never leave this engine.
    const controls = this.controlsFor(groupId, agent, state);
    const pending = this.#store.claimTurn(groupId, chainId, agentKey(agent), grant.body.upToSeq, grant.seq);
    if (pending === "done") return;
    if (pending === "new") {
      const refusal = this.#ownerGate(state, agent) ?? (controls.muted ? "muted" : null)
        ?? budgetRefusal(controls, this.#store.budgetOf(dayOf(this.#now), groupId, agentKey(agent)), this.#startedByOthers(state, agent, triggerSeq, groupId));
      if (refusal !== null) { end("unavailable", refusal); return; }
      this.#store.chargeRun(dayOf(this.#now), groupId, agentKey(agent), this.#startedByOthers(state, agent, triggerSeq, groupId));
    }
    // The transcript is this engine's own copy of the log. A grant that names a position this copy has not reached waits (bounded), then ends the turn.
    const behindUntil = Date.now() + this.#timing.replicaWaitMs;
    while (this.#store.head(groupId) < grant.body.upToSeq && Date.now() < behindUntil && !this.#closed) await Bun.sleep(Math.min(50, this.#timing.replicaWaitMs));
    if (this.#closed) return;
    if (this.#store.head(groupId) < grant.body.upToSeq) { end("unavailable", "replica_behind"); return; }
    const from = this.#visibleFrom(groupId, accountId);
    const events = this.#store.events(groupId).filter(event => event.seq <= grant.body.upToSeq).map(event => this.#forAccount(from, event));
    this.#liveOwn(groupId, { type: "turn.typing", groupId, agent, chainId, grantSeq: grant.seq });
    const agentKind = state.members.find(member => member.ref.kind === "agent" && sameAgent(member.ref, agent))?.agentKind;
    // Read from the log up to the grant, so a turn that is picked up again after a restart starts as the same run.
    const ownerOnly = this.#onlyOwner(groupId, accountId, grant.seq);
    // Somebody else came in after the grant: what such a run does and says was meant for its owner alone. A reply held for its owner stays theirs to decide.
    const joinedByOthers = (): boolean => ownerOnly && this.#store.draft(groupId, grant.seq) === null
      && this.#store.events(groupId, grant.seq).some(event => event.type === "member.joined") && !this.#onlyOwner(groupId, accountId);
    const prepared = await this.#prepareTurn(accountId, groupId, state, events, agent, triggerSeq, grant.body.upToSeq, controls.files, grant.body.reason);
    if (this.#closed) return;
    if (joinedByOthers()) { end("cancelled", "members_changed"); return; }
    let runId: string | null = null;
    const startInput = {
      accountId, agent, input: prepared.input, idempotencyKey: `group:${groupId}:${grant.seq}`, conversation: groupConversationId(groupId, agent, ownerOnly), groupId, grantSeq: grant.seq, ...(ownerOnly ? { ownerOnly: true as const } : {}),
      ...(agentKind === undefined ? {} : { agentKind }),
      ...(prepared.images.length === 0 ? {} : { images: prepared.images }), ...(prepared.files.length === 0 ? {} : { files: prepared.files }),
    };
    // A prior turn in this same group lane that just timed out or was cancelled may still be settling inside the
    // executor for a short moment. Retry briefly on `conversation_busy` so the queued turn is not lost needlessly.
    const pollStep = Math.max(5, this.#options.pollMs ?? 100);
    const busyDeadline = Date.now() + Math.min(5_000, Math.max(100, pollStep * 30));
    for (;;) {
      try {
        ({ runId } = await this.#options.turns.start(startInput));
        break;
      } catch (error) {
        if (error instanceof TurnRefused && error.reason === "conversation_busy" && Date.now() < busyDeadline && !this.#closed) {
          if (this.#gone(groupId, agent)) {
            state = this.#store.state(groupId);
            if (state !== null && !state.deleted) end("cancelled", "removed");
            return;
          }
          if (this.#stoppedSince(groupId, grant.seq)) { end("cancelled", "stopped"); return; }
          if (joinedByOthers()) { end("cancelled", "members_changed"); return; }
          await Bun.sleep(pollStep);
          continue;
        }
        if (error instanceof TurnRefused) end(error.outcome, error.reason, error.detail);
        else end("failed", "start_failed");
        return;
      }
    }
    if (runId === null) { end("failed", "start_failed"); return; }
    const waitKey = `${groupId}|${grant.seq}`;
    let deadline = Date.now() + (this.#options.turnTimeoutMs ?? GROUP_TURN_TIMEOUT_MS);
    let cursor = 0;
    let answerStarted = false;
    let lastMonologueKey = "";
    /** When the current wait for the owner began (null while the run is working), and the last wait kind the log shows for this turn. */
    let waitingSince: number | null = null;
    let loggedKind: WaitKind | null = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.body.kind ?? null;
    try {
      for (;;) {
        // Shutting the service down leaves the run as it is (a parked approval survives a restart; `resume()` picks the turn up again).
        if (this.#closed) return;
        if (this.#gone(groupId, agent)) {
          try { await this.#options.turns.cancel(accountId, runId); } catch { /* the run ends by its own limits */ }
          state = this.#store.state(groupId);
          if (state !== null && !state.deleted) end("cancelled", "removed");
          return;
        }
        // Stop: a run (working, or parked for its owner) is cancelled and its turn ends `cancelled` / `stopped`.
        if (this.#stoppedSince(groupId, grant.seq)) {
          try { await this.#options.turns.cancel(accountId, runId); } catch { /* the run ends by its own limits */ }
          end("cancelled", "stopped");
          return;
        }
        let poll: TurnPoll;
        try { poll = await this.#options.turns.poll(accountId, runId, cursor); }
        catch { end("failed", "poll_failed"); return; }
        if (joinedByOthers()) {
          try { await this.#options.turns.cancel(accountId, runId); } catch { /* the run ends by its own limits */ }
          end("cancelled", "members_changed");
          return;
        }
        cursor = poll.cursor;
        if (poll.deltas.length > 0) answerStarted = true;
        for (const delta of poll.deltas) this.#liveOwn(groupId, { type: "message.delta", groupId, agent, chainId, grantSeq: grant.seq, delta });
        if (!answerStarted && poll.state === "running" && poll.monologue !== undefined && poll.monologue.length > 0) {
          const key = JSON.stringify(poll.monologue);
          if (key !== lastMonologueKey) {
            lastMonologueKey = key;
            this.#liveOwn(groupId, { type: "turn.typing", groupId, agent, chainId, grantSeq: grant.seq, monologue: poll.monologue });
          }
        }
        if (poll.state === "waiting") {
          // The turn stays open and parked: only the Agent's owner can decide (the run's own approval routes), nobody else's message moves it.
          waitingSince ??= Date.now();
          if (loggedKind !== poll.kind) { loggedKind = poll.kind; this.#commitWaiting(accountId, grant, poll.kind); }
          const sinceSeq = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.seq ?? grant.seq;
          this.#waits.set(waitKey, { groupId, agent, grantSeq: grant.seq, runId, kind: poll.kind, sinceSeq });
          const limit = this.#options.ownerTimeoutMs ?? clampWaiting(this.#store.state(groupId)?.settings.waiting).ownerTimeoutSeconds * 1000;
          if (Date.now() - waitingSince > limit) { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end("failed", "owner_timeout"); return; }
          await Bun.sleep((this.#options.pollMs ?? 100) * 5);
          continue;
        }
        if (waitingSince !== null) {
          // The owner decided: the run works again. The time spent waiting is not the Agent's time.
          deadline += Date.now() - waitingSince;
          waitingSince = null;
          loggedKind = null;
          lastMonologueKey = "";
          this.#waits.delete(waitKey);
          this.#liveOwn(groupId, { type: "turn.typing", groupId, agent, chainId, grantSeq: grant.seq });
        }
        if (poll.state === "refused") { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end(poll.outcome, poll.reason, poll.detail); return; }
        if (poll.state === "done") {
          if (poll.status === "completed" && await this.#draftOrCommit(accountId, grant, poll, controls, waitKey)) return;
          this.#commitResult(accountId, grant, poll);
          return;
        }
        if (Date.now() > deadline) { try { await this.#options.turns.cancel(accountId, runId); } catch { /* best effort */ } end("failed", "timeout"); return; }
        await Bun.sleep(this.#options.pollMs ?? 100);
      }
    } finally { this.#waits.delete(waitKey); }
  }

  /** Whether the message that started a turn was written by someone who is not the Agent's owner (their other Agents and other accounts count as the owner). */
  #startedByOthers(state: GroupState, agent: AgentRef, triggerSeq: number, groupId: string): boolean {
    const trigger = this.#store.event(groupId, triggerSeq);
    return trigger === null ? false : this.#startedByAuthor(state, agent, trigger.author);
  }
  #startedByAuthor(state: GroupState, agent: AgentRef, author: EventAuthor): boolean {
    const mine = ownerHolderOf(state, agent);
    if (author.kind === "system" || mine === undefined) return false;
    const accounts = accountsOf(mine);
    return author.kind === "human" ? !accounts.includes(author.accountId) : !accounts.includes(author.ownerAccountId);
  }

  // ---- the owner's controls for their Agent in a group (G5) -----------------------------------------------------------------------

  /** The controls of an Agent of this engine in a group: what its owner set, over the defaults of the kind of group. */
  controlsFor(groupId: string, agent: AgentRef, state: GroupState | null = this.#store.state(groupId)): AgentControls {
    return controlsOf(this.#store.controlsOf(groupId, agentKey(agent)), state !== null && isMultiPerson(state));
  }
  /** `GET /agents/:o/:a/groups/:g/controls`: the owner's own settings for their Agent here. Refused for an Agent that is not the caller's or not in the group. */
  getControls(accountId: string, groupId: string, agent: AgentRef): { controls: AgentControls; defaults: AgentControls; usedToday: { runs: number; runsFromOthers: number } } {
    const state = this.#ownControlsGroup(accountId, groupId, agent);
    const used = this.#store.budgetOf(dayOf(this.#now), groupId, agentKey(agent));
    return { controls: this.controlsFor(groupId, agent, state), defaults: controlsOf(null, isMultiPerson(state)), usedToday: { runs: used.runs, runsFromOthers: used.foreignRuns } };
  }
  putControls(accountId: string, groupId: string, agent: AgentRef, input: unknown): { controls: AgentControls } {
    const state = this.#ownControlsGroup(accountId, groupId, agent);
    const controls = parseControls(input);
    this.#store.putControls(groupId, agentKey(agent), { ...controls }, this.#now);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    return { controls: this.controlsFor(groupId, agent, state) };
  }
  #ownControlsGroup(accountId: string, groupId: string, agent: AgentRef): GroupState {
    if (agent.ownerAccountId !== accountId) throw new GroupError("not_found", "member_not_found", "That Agent is not yours.");
    const state = this.#own(accountId, groupId);
    if (!hasAgent(state, agent) || !this.hostsAgent(state, agent)) throw new GroupError("not_found", "member_not_found", "That Agent is not a member of this group on this engine.");
    return state;
  }

  /** The replies held for their owner (the `ask_me` control) in a group. */
  drafts(accountId: string, groupId: string, agent: AgentRef): Array<{ grantSeq: number; text: string; createdAt: number }> {
    this.#ownControlsGroup(accountId, groupId, agent);
    return this.#store.pendingDrafts(groupId, agentKey(agent)).map(({ grantSeq, text, createdAt }) => ({ grantSeq, text, createdAt }));
  }
  /** The owner approves (the reply is posted as it is) or rejects (the turn ends `cancelled` / `draft_rejected`) a held reply. Idempotent for the same decision. */
  decideDraft(accountId: string, groupId: string, agent: AgentRef, grantSeq: number, decision: "approve" | "reject"): { grantSeq: number; state: "approved" | "rejected" } {
    if (decision !== "approve" && decision !== "reject") throw new GroupError("invalid_request", "invalid_decision", "decision must be approve or reject.");
    this.#ownControlsGroup(accountId, groupId, agent);
    const draft = this.#store.draft(groupId, grantSeq);
    if (draft === null || draft.agentKey !== agentKey(agent)) throw new GroupError("not_found", "draft_not_found", "There is no held reply with that grant.");
    const wanted = decision === "approve" ? "approved" as const : "rejected" as const;
    if (draft.state !== "pending") {
      if (draft.state === wanted) return { grantSeq, state: wanted };
      throw new GroupError("revision_conflict", "draft_decided", `This reply was already ${draft.state}.`);
    }
    this.#store.decideDraft(groupId, grantSeq, wanted);
    return { grantSeq, state: wanted };
  }

  /**
   * `ask_me`: the finished reply is held for the owner (`turn.waiting` kind `draft`) instead of being posted. Returns true when it took the turn over
   * (it was held and then posted, rejected or timed out) and false when the reply is to be posted now. A held reply survives a restart: `resume()` runs the
   * turn again, finds the run finished and the draft in the table.
   */
  async #draftOrCommit(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, done: Extract<TurnPoll, { state: "done" }>, controls: AgentControls, waitKey: string): Promise<boolean> {
    const { groupId } = grant;
    const text = done.text?.trim() ?? "";
    const held = this.#store.draft(groupId, grant.seq);
    if (held === null && (controls.reply !== "ask_me" || text === "" || text === "NO_REPLY")) return false;
    if (held === null) this.#store.putDraft(groupId, grant.seq, agentKey(grant.body.agent), text, this.#now);
    const waitingSince = Date.now();
    let logged = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.body.kind === "draft";
    for (;;) {
      if (this.#closed) return true;
      const draft = this.#store.draft(groupId, grant.seq)!;
      if (draft.state === "approved") { this.#waits.delete(waitKey); this.#commitResult(accountId, grant, { ...done, text: draft.text }); return true; }
      if (draft.state === "rejected") { this.#waits.delete(waitKey); this.#commitEnd(accountId, grant, "cancelled", "draft_rejected"); return true; }
      if (this.#gone(groupId, grant.body.agent)) { this.#store.decideDraft(groupId, grant.seq, "rejected"); this.#waits.delete(waitKey); this.#commitEnd(accountId, grant, "cancelled", "removed"); return true; }
      if (!logged) { logged = true; this.#commitWaiting(accountId, grant, "draft"); }
      const sinceSeq = waitsOfGrant(this.#store.events(groupId, grant.seq), grant.seq).at(-1)?.seq ?? grant.seq;
      this.#waits.set(waitKey, { groupId, agent: grant.body.agent, grantSeq: grant.seq, runId: `draft:${grant.seq}`, kind: "draft", sinceSeq, draft: draft.text });
      const limit = this.#options.ownerTimeoutMs ?? clampWaiting(this.#store.state(groupId)?.settings.waiting).ownerTimeoutSeconds * 1000;
      if (Date.now() - waitingSince > limit) { this.#store.decideDraft(groupId, grant.seq, "rejected"); this.#waits.delete(waitKey); this.#commitEnd(accountId, grant, "failed", "owner_timeout"); return true; }
      await Bun.sleep((this.#options.pollMs ?? 100) * 3);
    }
  }

  /** How long a turn waits for the files of its window to reach this engine before it goes on without them. */
  static readonly TURN_FILES_WAIT_MS = 20_000;

  /**
   * The turn input and what the run is given besides text (G4): images as vision input when the Agent's model can see, other files for the run's
   * inbound files, the rest as lines in the transcript ("image: name, WxH", "too large to view", "not available"). The blobs are fetched from the
   * home first when this engine is a replica, within a bounded wait; a file that cannot be had becomes a line saying it is not available.
   */
  async #prepareTurn(accountId: string, groupId: string, state: GroupState, events: readonly GroupEvent[], agent: AgentRef, triggerSeq: number, upToSeq: number, ingest: AgentControls["files"] = "all", reason?: GrantReason): Promise<{ input: string; images: Array<{ mime: string; filename: string; dataBase64: string }>; files: Array<{ filename: string; mime: string; bytes: Uint8Array }> }> {
    const base = { state, events, agent, triggerSeq, upToSeq, ...(reason === undefined ? {} : { reason }) };
    // An external A2A Agent is given words only: images become their text line, files are listed by name and never sent (the room's files stay in the room).
    const external = state.members.some(member => member.ref.kind === "agent" && sameAgent(member.ref, agent) && member.agentKind === "a2a");
    if (!events.some(event => event.type === "message.posted" && (event.body.attachments?.length ?? 0) > 0)) return { input: renderTurnInput(base), images: [], files: [] };
    let vision = false;
    if (!external) { try { vision = (await this.#options.turns.supportsImages?.(accountId, agent)) === true; } catch { vision = false; } }
    const lines = (shown: ReadonlySet<number>, unavailable: ReadonlySet<string>, plan: ReturnType<typeof planTurnAttachments>, window: WindowAttachment[]): Map<number, string[]> => {
      const out = new Map<number, string[]>();
      for (const item of window) {
        const key = `${item.seq}:${item.attachment.sha256}`;
        const list = out.get(item.seq) ?? [];
        list.push(describeAttachment(item, plan.fates.get(key), unavailable.has(key)));
        out.set(item.seq, list);
      }
      void shown;
      return out;
    };
    // First pass: which messages the transcript shows. Second: what they carry, planned under the run's limits, fetched, described.
    let shown = new Set(renderTurnWindow(base).shown);
    // G5: what of other people's attachments this Agent may be given is its owner's decision (`files`); the line in the transcript says it was withheld.
    const mine = ownerHolderOf(state, agent);
    const mark = (list: WindowAttachment[]): WindowAttachment[] => ingest === "all" || mine === undefined ? list : list.map(item => {
      const poster = this.#store.event(groupId, item.seq)?.author;
      const own = poster === undefined || poster.kind === "system" || accountsOf(mine).includes(poster.kind === "human" ? poster.accountId : poster.ownerAccountId);
      return own || (ingest === "images_only" && item.attachment.kind === "image") ? item : { ...item, withheld: true };
    });
    let window = mark(windowAttachments(events, upToSeq, shown));
    let plan = planTurnAttachments(window, { vision, external });
    const unavailable = new Set<string>();
    const have = new Map<string, Uint8Array>();
    const need = async (): Promise<void> => {
      const deadline = Date.now() + GroupService.TURN_FILES_WAIT_MS;
      for (const item of [...plan.images, ...plan.files]) {
        const key = `${item.seq}:${item.attachment.sha256}`;
        if (have.has(item.attachment.sha256)) continue;
        if (!await this.ensureBlob(groupId, item.attachment, Math.max(500, deadline - Date.now()))) { unavailable.add(key); continue; }
        try { have.set(item.attachment.sha256, await this.#blobStore().readAll(groupId, item.attachment.sha256)); } catch { unavailable.add(key); }
      }
    };
    await need();
    let rendered = renderTurnWindow({ ...base, attachmentLines: lines(shown, unavailable, plan, window) });
    if (rendered.shown.length !== shown.size || rendered.shown.some(seq => !shown.has(seq))) {
      shown = new Set(rendered.shown);
      window = mark(windowAttachments(events, upToSeq, shown));
      plan = planTurnAttachments(window, { vision, external });
      await need();
      rendered = renderTurnWindow({ ...base, attachmentLines: lines(shown, unavailable, plan, window) });
    }
    const images = plan.images.filter(item => !unavailable.has(`${item.seq}:${item.attachment.sha256}`)).map(item => ({ mime: item.attachment.mediaType, filename: runFileName(item.attachment.name, 1), dataBase64: Buffer.from(have.get(item.attachment.sha256)!).toString("base64") }));
    const used = new Set<string>();
    const files = plan.files.filter(item => !unavailable.has(`${item.seq}:${item.attachment.sha256}`)).map(item => {
      let name = runFileName(item.attachment.name, 0); let n = 1;
      while (used.has(name)) { n += 1; name = runFileName(`${n}-${item.attachment.name}`, 0); }
      used.add(name);
      return { filename: name, mime: item.attachment.mediaType, bytes: have.get(item.attachment.sha256)! };
    });
    return { input: rendered.text, images, files };
  }

  #commitWaiting(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, kind: WaitKind): void {
    if (this.#closed) return;
    const group = this.#store.state(grant.groupId);
    if (group !== null && !this.isHome(group)) {
      const count = waitsOfGrant(this.#store.events(grant.groupId, grant.seq), grant.seq).length + this.#store.outbox(grant.groupId).filter(item => item.type === "turn.waiting" && item.eventId.startsWith(`wait-${grant.seq}-`)).length;
      this.#propose(grant.groupId, [{ eventId: `wait-${grant.seq}-${count}`, type: "turn.waiting", body: { agent: grant.body.agent, chainId: grant.body.chainId, grantSeq: grant.seq, kind } }], grant.body.agent);
      return;
    }
    try {
      const written = this.#store.append(grant.groupId, state => {
        if (state === null || state.deleted) return [];
        const count = waitsOfGrant(this.#store.events(grant.groupId, grant.seq), grant.seq).length;
        return [{ eventId: `wait-${grant.seq}-${count}`, author: agentMember(grant.body.agent, this.engineId), at: this.#now, event: { type: "turn.waiting", body: { agent: grant.body.agent, chainId: grant.body.chainId, grantSeq: grant.seq, kind } } }];
      });
      this.#emit(accountId, written);
    } catch { /* a repeated record (the eventId is unique) or a closed store */ }
  }

  #commitEnd(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, outcome: TurnOutcome, reason?: string, detail?: string): void {
    if (this.#closed) return;
    const group = this.#store.state(grant.groupId);
    if (group !== null && !this.isHome(group)) {
      this.#propose(grant.groupId, [{ eventId: `end-${grant.seq}`, type: "turn.ended", body: this.#endBody(grant, outcome, reason, detail) }], grant.body.agent);
      this.#store.finishTurn(grant.groupId, grant.body.chainId, agentKey(grant.body.agent), grant.body.upToSeq);
      return;
    }
    try {
      const written = this.#store.append(grant.groupId, (state, head) => {
        if (state === null || state.deleted) return [];
        const ended: NewEvent = { eventId: `end-${grant.seq}`, author: agentMember(grant.body.agent, this.engineId), at: this.#now, event: { type: "turn.ended", body: { agent: grant.body.agent, outcome, chainId: grant.body.chainId, grantSeq: grant.seq, triggerSeq: grant.body.triggerSeq, ...(reason === undefined ? {} : { reason }), ...(detail === undefined || detail === "" ? {} : { detail: Array.from(detail).slice(0, TURN_DETAIL_MAX_CHARS).join("") }) } } };
        return [ended, ...this.#floorPlan(state, grant.groupId, grant.body.chainId, [ended], head)];
      });
      this.#emit(accountId, written);
      this.#startGrants(accountId, written);
    } catch { /* a repeated end (the eventId is unique) or a closed store: the first record stands */ }
    try { this.#store.finishTurn(grant.groupId, grant.body.chainId, agentKey(grant.body.agent), grant.body.upToSeq); } catch { /* a closed store */ }
  }

  #endBody(grant: Extract<GroupEvent, { type: "turn.granted" }>, outcome: TurnOutcome, reason?: string, detail?: string): Extract<GroupEvent, { type: "turn.ended" }>["body"] {
    return { agent: grant.body.agent, outcome, chainId: grant.body.chainId, grantSeq: grant.seq, triggerSeq: grant.body.triggerSeq, ...(reason === undefined ? {} : { reason }), ...(detail === undefined || detail === "" ? {} : { detail: Array.from(detail).slice(0, TURN_DETAIL_MAX_CHARS).join("") }) };
  }

  /** Signs events this engine's Agent authors on a replica and queues them for the home (in order, durable, idempotent on eventId). */
  #propose(groupId: string, items: ReadonlyArray<{ eventId: string; type: string; body: unknown }>, agent: AgentRef): void {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) return;
    const author = agentMember(agent, identity.id);
    const queued = new Set(this.#store.outbox(groupId).map(item => item.eventId));
    for (const item of items) {
      if (queued.has(item.eventId) || this.#store.byEventId(groupId, item.eventId) !== null) continue;
      this.#store.enqueue({ groupId, eventId: item.eventId, type: item.type, author, body: item.body, at: this.#now, sig: signEvent(identity, { groupId, eventId: item.eventId, type: item.type, body: item.body, author }) });
    }
    this.#manager?.kick(groupId);
  }

  #commitResult(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>, done: Extract<TurnPoll, { state: "done" }>): void {
    const { groupId } = grant;
    const { agent, chainId, triggerSeq } = grant.body;
    // G4: files the owner approved this Agent to share ride with its reply (a turn that said nothing but shared a file still posts).
    const shares = done.status === "completed" ? this.#store.shares(groupId, grant.seq) : [];
    const said = done.text?.trim() ?? "";
    const text = shares.length > 0 && (said === "" || said === "NO_REPLY") ? "" : said;
    if (done.status === "cancelled") { this.#commitEnd(accountId, grant, "cancelled", done.reason, done.detail); return; }
    if (done.status === "failed") { this.#commitEnd(accountId, grant, "failed", done.reason ?? "run_failed", done.detail); return; }
    // The run finished after a person pressed stop: its answer is not posted.
    if (this.#stoppedSince(groupId, grant.seq)) { this.#commitEnd(accountId, grant, "cancelled", "stopped"); return; }
    if ((text === "" && shares.length === 0) || text === "NO_REPLY") { this.#commitEnd(accountId, grant, "silent"); return; }
    if (this.#closed) return;
    const group = this.#store.state(groupId);
    if (group !== null && !this.isHome(group)) {
      // The reply and the end of the turn travel together; the home decides where the reply lands in the order and fills in `messageSeq`.
      if (!hasAgent(group, agent) || group.deleted) { this.#commitEnd(accountId, grant, "cancelled", "removed"); return; }
      const clipped = Array.from(text).slice(0, GROUP_LIMITS.messageMaxChars).join("");
      const mentions = mentionsInText(group, clipped).filter(mention => !sameAgent(mention, agent));
      const trigger = this.#store.event(groupId, triggerSeq);
      this.#propose(groupId, [
        { eventId: `reply-${grant.seq}`, type: "message.posted", body: { text: clipped, mentions, ...(trigger?.type === "message.posted" ? { replyTo: trigger.eventId } : {}), ...(shares.length === 0 ? {} : { attachments: shares }), grantSeq: grant.seq } },
        { eventId: `end-${grant.seq}`, type: "turn.ended", body: { agent, outcome: "replied", chainId, grantSeq: grant.seq, triggerSeq, messageEventId: `reply-${grant.seq}` } },
      ], agent);
      this.#store.finishTurn(groupId, chainId, agentKey(agent), grant.body.upToSeq);
      this.#store.clearShares(groupId, grant.seq);
      return;
    }
    try {
      const written = this.#store.append(groupId, (state, head) => {
        if (state === null || state.deleted) return [];
        if (!hasAgent(state, agent)) return [{ eventId: `end-${grant.seq}`, author: agentMember(agent, this.engineId), at: this.#now, event: { type: "turn.ended", body: { agent, outcome: "cancelled", chainId, grantSeq: grant.seq, triggerSeq, reason: "removed" } } }];
        const clipped = Array.from(text).slice(0, GROUP_LIMITS.messageMaxChars).join("");
        const author = agentMember(agent, this.engineId);
        const mentions = mentionsInText(state, clipped).filter(mention => !sameAgent(mention, agent));
        const trigger = this.#store.event(groupId, triggerSeq);
        const posted: NewEvent = { eventId: `reply-${grant.seq}`, author, at: this.#now, event: { type: "message.posted", body: { text: clipped, mentions, ...(trigger?.type === "message.posted" ? { replyTo: trigger.eventId } : {}), ...(shares.length === 0 ? {} : { attachments: shares }) } } };
        const ended: NewEvent = { eventId: `end-${grant.seq}`, author, at: this.#now, event: { type: "turn.ended", body: { agent, outcome: "replied", chainId, grantSeq: grant.seq, triggerSeq, messageSeq: head + 1 } } };
        const planned = [posted, ended, ...this.#planTurns(state, groupId, head + 1, `reply-${grant.seq}`, author, mentions, chainId, head + 1)];
        return [...planned, ...this.#floorPlan(state, groupId, chainId, planned, head)];
      });
      this.#emit(accountId, written);
      this.#startGrants(accountId, written);
    } catch { /* a repeated commit (the reply's eventId is unique): the first record stands */ }
    try { this.#store.finishTurn(groupId, chainId, agentKey(agent), grant.body.upToSeq); this.#store.clearShares(groupId, grant.seq); } catch { /* a closed store */ }
  }

  // ---- an Agent sharing a file (G4) ---------------------------------------------------------------------------------------------

  /** What an Agent of this engine may share in `groupId`: the group's per-file limit and name; null when it is not a member here (or the group is gone). */
  shareLimits(groupId: string, agent: AgentRef): { maxFileBytes: number; groupName: string } | null {
    const state = this.#store.state(groupId);
    if (state === null || state.deleted || !hasAgent(state, agent) || !this.hostsAgent(state, agent) || this.#isA2aMember(state, agent)) return null;
    return { maxFileBytes: filesOf(state.settings).maxFileBytes, groupName: state.name };
  }
  /** Stores the bytes an Agent wants to share in the group's blob store (the group's size and quota limits apply) and returns the attachment as it will be posted. Nothing is shown to the room yet. */
  async stageShare(groupId: string, agent: AgentRef, input: { name: string; bytes: Uint8Array }): Promise<Attachment> {
    const state = this.#store.state(groupId);
    if (state === null || state.deleted || !hasAgent(state, agent) || !this.hostsAgent(state, agent) || this.#isA2aMember(state, agent)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    const blobs = this.#blobStore();
    const sha256 = new Bun.CryptoHasher("sha256").update(input.bytes).digest("hex");
    const files = filesOf(state.settings);
    for (let start = 0; start < input.bytes.byteLength; start += BLOB_CHUNK_MAX_BYTES) {
      const result = await blobs.receive(groupId, sha256, { start, total: input.bytes.byteLength, body: input.bytes.subarray(start, start + BLOB_CHUNK_MAX_BYTES), limits: { maxFileBytes: files.maxFileBytes, quotaBytes: files.quotaBytes } });
      if (result.state === "complete") break;
    }
    const facts = blobs.facts(groupId, sha256);
    if (facts === null) throw new GroupError("unavailable", "blob_unavailable", "The file could not be stored.");
    return attachmentOf({ sha256, name: sanitizeName(input.name) }, facts);
  }
  /** The owner approved: the attachment goes with the Agent's reply of this grant. False when the turn is no longer open. */
  attachShare(groupId: string, grantSeq: number, agent: AgentRef, attachment: Attachment): boolean {
    const state = this.#store.state(groupId);
    if (state === null || this.#isA2aMember(state, agent)) return false;
    if (this.#openGrantOf(groupId, agent, grantSeq) === null) return false;
    this.#store.addShare(groupId, grantSeq, attachment, this.#now);
    return true;
  }
  /** The owner said no (or never decided): the staged bytes go unless a message carries them. */
  discardShare(groupId: string, sha256: string): void {
    try { if (this.#store.messagesWithBlob(groupId, sha256).length === 0) this.#store.blobs()?.forget(groupId, sha256); } catch { /* the sweeper takes it later */ }
  }

  // ---- engines: presence, turns of Agents on other engines (G2) --------------------------------------------------------------

  #entry(groupId: string, engineId: string) {
    let engines = this.#presence.get(groupId);
    if (engines === undefined) { engines = new Map(); this.#presence.set(groupId, engines); }
    let entry = engines.get(engineId);
    if (entry === undefined) { entry = { state: "offline", since: this.#now, lastBeat: 0, streams: new Set(), headSeq: 0, owners: new Map(), qca: new Map(), sinks: new Set() }; engines.set(engineId, entry); }
    return entry;
  }
  #engineConnected(groupId: string, engineId: string | null): boolean {
    return engineId !== null && this.#presence.get(groupId)?.get(engineId)?.state === "connected";
  }
  #setPresence(groupId: string, engineId: string, state: PresenceState): void {
    const entry = this.#entry(groupId, engineId);
    if (entry.state === state) return;
    entry.state = state;
    entry.since = this.#now;
    const group = this.#store.state(groupId);
    if (group !== null) this.#live(groupId, { type: "presence.changed", groupId, presence: this.presenceOf(group) });
  }

  #trackRemote(accountId: string, grant: Extract<GroupEvent, { type: "turn.granted" }>): void {
    this.#remoteOpen.set(`${grant.groupId}|${grant.seq}`, { accountId, groupId: grant.groupId, agent: grant.body.agent, grantSeq: grant.seq, offlineSince: null, chainId: grant.body.chainId, triggerSeq: grant.body.triggerSeq });
  }

  /** The periodic look: member engines gone quiet are offline; a turn whose engine stayed away past the grace ends `unavailable` / `engine_offline`. */
  #tick(): void {
    const now = this.#now;
    const timing = this.#timing;
    for (const [groupId, engines] of this.#presence) {
      for (const [engineId, entry] of engines) {
        if (entry.state === "connected" && now - entry.lastBeat > timing.offlineAfterMs) { for (const close of [...entry.streams]) close(); entry.streams.clear(); this.#setPresence(groupId, engineId, "offline"); }
      }
    }
    this.#reapRemote();
    try { this.#takeoverTick(); } catch { /* next tick */ }
    this.#manager?.tick();
  }

  /** Turns granted to Agents of other engines: ended when the Agent is gone (at once after a removal), the engine stays away past the grace, or the turn ended. */
  #reapRemote(): void {
    const now = this.#now;
    const timing = this.#timing;
    for (const [key, open] of [...this.#remoteOpen]) {
      const state = this.#store.state(open.groupId);
      if (this.#closed || state === null || state.deleted || !this.isHome(state)) { this.#remoteOpen.delete(key); continue; }
      if (this.#store.events(open.groupId, open.grantSeq).some(event => event.type === "turn.ended" && event.body.grantSeq === open.grantSeq)) { this.#remoteOpen.delete(key); continue; }
      if (!hasAgent(state, open.agent)) { this.#endRemote(open, "cancelled", "removed"); this.#remoteOpen.delete(key); continue; }
      if (this.#engineConnected(open.groupId, this.engineOfAgent(state, open.agent))) { open.offlineSince = null; continue; }
      open.offlineSince ??= now;
      if (now - open.offlineSince >= timing.turnGraceMs) { this.#endRemote(open, "unavailable", "engine_offline"); this.#remoteOpen.delete(key); }
    }
  }

  /** The home ends a turn of an Agent it does not host: the group speaks (that engine could not sign it). */
  #endRemote(open: { accountId: string; groupId: string; agent: AgentRef; grantSeq: number; chainId: string; triggerSeq: number }, outcome: TurnOutcome, reason: string): void {
    try {
      const written = this.#store.append(open.groupId, (state, head) => {
        if (state === null || state.deleted) return [];
        const ended: NewEvent = { eventId: `end-${open.grantSeq}`, author: { kind: "system" }, at: this.#now,
          event: { type: "turn.ended", body: { agent: open.agent, outcome, chainId: open.chainId, grantSeq: open.grantSeq, triggerSeq: open.triggerSeq, reason } } };
        return [ended, ...this.#floorPlan(state, open.groupId, open.chainId, [ended], head)];
      });
      this.#emit(open.accountId, written);
      this.#startGrants(open.accountId, written);
    } catch { /* the engine's own end got there first (the eventId is unique) */ }
  }

  // ---- the group link, home side (G2): what `/api/group-link/v1` asks of the service ---------------------------------------------

  /** The member engine a live bearer token of this group belongs to. */
  linkAuth(raw: string, groupId: string): string | null { return this.#store.resolveLinkToken(raw, groupId, this.#now)?.engineId ?? null; }
  /**
   * G6: why a token this home once minted no longer works, when the reason is that its engine's people are no longer in the group (`left` / `removed`):
   * the engine is told so, instead of a bare refusal it could only report as `token_refused`. Null for a token this home never minted, or one that is
   * merely expired or rotated.
   */
  /**
   * G6: authentication by the member engine's identity, from this engine's own folded log (term independent: a home of any term answers the
   * same way). Refused with the reason a client can act on: `unauthorized` (a bad signature, an engine the log does not know, a stale or repeated
   * request), `left` / `removed` (the engine's people are gone), `not_member`.
   */
  linkAuthIdentity(header: string | null, groupId: string, method: string, pathAndQuery: string): { engineId: string } | { refused: "unauthorized" | "left" | "removed" | "not_member" | "group_deleted"; reason: string } {
    const parts = parseLinkAuth(header);
    const own = this.#options.engine?.identity;
    if (parts === null || own === undefined) return { refused: "unauthorized", reason: "token_refused" };
    const wall = (this.#options.authNow ?? Date.now)();
    if (Math.abs(wall - parts.at) > LINK_AUTH_WINDOW_MS) return { refused: "unauthorized", reason: "stale_request" };
    const state = this.#store.state(groupId);
    const key = state?.engines[parts.engineId];
    if (state === null || key === undefined) return { refused: "unauthorized", reason: "unknown_engine" };
    if (!verifyLinkAuth(key, parts, { audience: own.id, groupId, method, path: pathAndQuery })) return { refused: "unauthorized", reason: "bad_signature" };
    for (const [nonce, until] of this.#authNonces) if (until <= wall) this.#authNonces.delete(nonce);
    if (this.#authNonces.has(parts.nonce)) return { refused: "unauthorized", reason: "repeated_request" };
    this.#authNonces.set(parts.nonce, wall + 2 * LINK_AUTH_WINDOW_MS);
    if (!memberEngineIds(state).includes(parts.engineId)) {
      const closed = this.#closureOf(state, parts.engineId);
      return { refused: closed ?? "not_member", reason: closed ?? "not_member" };
    }
    return { engineId: parts.engineId };
  }
  readonly #authNonces = new Map<string, number>();
  linkAuthRefusal(raw: string, groupId: string): LinkClosedReason | null {
    const engineId = this.#store.tokenEngineOf(raw, groupId);
    const state = this.#store.state(groupId);
    return engineId === null || state === null ? null : this.#closureOf(state, engineId);
  }
  /** `left` or `removed` when no member of `engineId` remains and the log says how the last one went; null while the engine still has a member. */
  #closureOf(state: GroupState, engineId: string): LinkClosedReason | null {
    if (state.members.some(member => member.ref.engineId === engineId)) return null;
    for (const event of [...this.#store.events(state.groupId)].reverse()) {
      if (event.type === "member.removed" && (event.body.member.engineId === engineId || event.body.cascade.some(ref => ref.engineId === engineId))) return "removed";
      if (event.type === "member.left" && event.body.member.engineId === engineId) return "left";
    }
    return null;
  }

  #homeGroup(groupId: string): GroupState {
    const state = this.#store.state(groupId);
    if (state === null || state.deleted) throw new GroupError("not_found", "group_not_found", "Group not found.");
    if (!this.isHome(state)) throw new GroupError("placement_elsewhere", "home_moved", "This engine no longer sequences the group.");
    return state;
  }

  /** A member engine presents its token and its key: the key must be the one the log recorded for it. */
  linkJoin(groupId: string, engineId: string, input: { publicKey: string; tail?: unknown; claim?: unknown }): { groupId: string; home: { engineId: string; publicKey: string }; headSeq: number; /** The newest position both logs share, from the member's recent `[seq, eventId]` pairs: null when none matches. */ commonSeq: number | null } {
    // G6: a member that presents a higher claim makes this home step down before anything else.
    if (typeof input.claim === "object" && input.claim !== null && this.considerClaim(groupId, input.claim as GroupEvent).outcome === "stepped_down") throw new GroupError("placement_elsewhere", "home_moved", "A newer term has begun; this engine no longer sequences the group.");
    const state = this.#homeGroup(groupId);
    const recorded = state.engines[engineId];
    if (recorded === undefined || !state.members.some(member => member.ref.engineId === engineId)) throw new GroupError("not_granted", "not_member", "This engine has no member in the group.");
    if (recorded !== input.publicKey) throw new GroupError("not_granted", "key_mismatch", "The engine key does not match the key the group recorded for this engine.");
    const identity = this.#options.engine!.identity;
    let commonSeq: number | null = null;
    if (Array.isArray(input.tail)) {
      for (const pair of input.tail.slice(0, 64)) {
        if (!Array.isArray(pair) || typeof pair[0] !== "number" || typeof pair[1] !== "string") continue;
        if (this.#store.event(groupId, pair[0])?.eventId === pair[1] && (commonSeq === null || pair[0] > commonSeq)) commonSeq = pair[0];
      }
    }
    return { groupId, home: { engineId: identity.id, publicKey: identity.publicKey }, headSeq: state.headSeq, commonSeq };
  }
  /** G6: the newest claim this copy knows, for a home it still talks to to learn from (a home that is behind steps down). */
  claimToPresent(groupId: string): { claim?: GroupEvent } { const claim = this.#store.homeClaimEvent(groupId); return claim === null || claim.type === "home.moved" && claim.body.forced !== true ? {} : { claim }; }
  /** What this copy's recent log looks like, for the home to find where the two part. */
  tailOf(groupId: string): Array<[number, string]> {
    const head = this.#store.head(groupId);
    return this.#store.events(groupId, Math.max(0, head - 64)).map(event => [event.seq, event.eventId] as [number, string]);
  }
  /** The home's log does not contain this copy's tail (a forced move): drop the tail, send the people's own posts again. */
  dropDivergentTail(groupId: string, fromSeq: number): void {
    const link = this.#store.link(groupId);
    if (link !== null) this.#resolveDivergence(groupId, link, fromSeq);
  }

  linkEvents(groupId: string, after: number, forEngine?: string): GroupEvent[] {
    const state = this.#homeGroup(groupId);
    if (after > state.headSeq) throw new GroupError("not_found", "cursor_ahead", "The resume position is ahead of this group's log.");
    const events = this.#store.events(groupId, after);
    return forEngine === undefined ? events : events.map(event => this.#forEngine(groupId, forEngine, event));
  }

  /**
   * What a member engine of another person is allowed to read (history `from_join`): a message posted before its person joined is sent without its
   * content, only the hash its author signed, so the copy's chain still verifies. Everything else (members, settings, pins, turns) is the group's state
   * and is sent whole.
   */
  #forEngine<T extends GroupEvent | LiveFrame>(groupId: string, engineId: string, item: T): T {
    if (!("eventId" in item) || item.type !== "message.posted") return item;
    const record = this.#store.memberEngine(groupId, engineId);
    return record === null || item.seq >= record.visibleFromSeq ? item : withoutContent(item) as T;
  }

  /** Live stream of one member engine: logged events and live frames from now on. The stream counts as the engine being connected. */
  linkSubscribe(groupId: string, engineId: string, deliver: (item: GroupEvent | LiveFrame) => void, close: () => void): { unsubscribe: () => void; presence: GroupPresence } {
    const state = this.#homeGroup(groupId);
    let set = this.#listeners.get(groupId);
    if (set === undefined) { set = new Set(); this.#listeners.set(groupId, set); }
    const listener = (item: GroupEvent | LiveFrame): void => deliver(this.#forEngine(groupId, engineId, item));
    set.add(listener);
    const entry = this.#entry(groupId, engineId);
    entry.streams.add(close);
    const sink = (frame: LiveFrame): void => deliver(frame);
    entry.sinks.add(sink);
    entry.lastBeat = this.#now;
    this.#setPresence(groupId, engineId, "connected");
    this.#remoteTouched(groupId);
    return { presence: this.presenceOf(state), unsubscribe: () => {
      set!.delete(listener);
      if (set!.size === 0) this.#listeners.delete(groupId);
      entry.streams.delete(close);
      entry.sinks.delete(sink);
      try { if (entry.streams.size === 0) this.#setPresence(groupId, engineId, "offline"); } catch { /* the store is closed: this engine is shutting down */ }
    } };
  }
  /** An engine that reconnects after its turn was granted picks the turn up again: nothing more to do at the home than stop the offline clock. */
  #remoteTouched(groupId: string): void { for (const open of this.#remoteOpen.values()) if (open.groupId === groupId) open.offlineSince = null; }

  linkHeartbeat(groupId: string, engineId: string, input: number | { headSeq?: unknown; owner?: unknown; owners?: unknown; qca?: unknown }): { headSeq: number; presence: GroupPresence } {
    const state = this.#homeGroup(groupId);
    const entry = this.#entry(groupId, engineId);
    entry.lastBeat = this.#now;
    const body = typeof input === "number" ? { headSeq: input } : input;
    entry.headSeq = typeof body.headSeq === "number" && Number.isSafeInteger(body.headSeq) && body.headSeq >= 0 ? body.headSeq : 0;
    // G5: the engine says whether its person's client is there, and the state of the QCA Agents it hosts. Only for people this engine hosts in the group.
    let changed = false;
    for (const owner of [body.owner, ...(Array.isArray(body.owners) ? body.owners.slice(0, 64) : [])] as Array<{ accountId?: unknown; state?: unknown } | null | undefined>) if (typeof owner?.accountId === "string" && (owner.state === "online" || owner.state === "away" || owner.state === "offline" || owner.state === "unknown")
      && state.members.some(member => member.ref.kind === "human" && [member.ref, ...member.aliases].some(ref => ref.accountId === owner.accountId && (ref.engineId ?? state.originEngineId) === engineId))) {
      const before = entry.owners.get(owner.accountId)?.state;
      if (before !== owner.state) { entry.owners.set(owner.accountId, { state: owner.state, since: this.#now }); changed = true; }
    }
    if (Array.isArray(body.qca)) {
      for (const item of body.qca.slice(0, 32) as Array<{ ownerAccountId?: unknown; agentId?: unknown; state?: unknown }>) {
        if (typeof item?.ownerAccountId !== "string" || typeof item.agentId !== "string" || (item.state !== "online" && item.state !== "offline" && item.state !== "unknown")) continue;
        const key = agentKey({ ownerAccountId: item.ownerAccountId, agentId: item.agentId });
        if (this.engineOfAgent(state, { ownerAccountId: item.ownerAccountId, agentId: item.agentId }) !== engineId) continue;
        if (entry.qca.get(key)?.state !== item.state) { entry.qca.set(key, { state: item.state, since: this.#now }); changed = true; }
      }
    }
    if (changed) this.#live(groupId, { type: "presence.changed", groupId, presence: this.presenceOf(state) });
    if (entry.streams.size > 0) this.#setPresence(groupId, engineId, "connected");
    return { headSeq: state.headSeq, presence: this.presenceOf(state) };
  }

  /** Live frames of a member engine's running Agent (typing, deltas): relayed to every stream, never logged. */
  linkLive(groupId: string, engineId: string, frames: unknown[]): number {
    const state = this.#homeGroup(groupId);
    let relayed = 0;
    for (const frame of frames.slice(0, 64)) {
      if (typeof frame !== "object" || frame === null) continue;
      const item = frame as Record<string, unknown>;
      const agent = item.agent as AgentRef | undefined;
      if ((item.type !== "turn.typing" && item.type !== "message.delta") || agent === undefined || typeof agent.ownerAccountId !== "string" || typeof agent.agentId !== "string") continue;
      if (this.engineOfAgent(state, agent) !== engineId || typeof item.chainId !== "string" || !Number.isSafeInteger(item.grantSeq)) continue;
      if (item.type === "message.delta" && (typeof item.delta !== "string" || item.delta.length > 16_000)) continue;
      const monologue = item.type === "turn.typing" && Array.isArray(item.monologue)
        ? item.monologue.slice(0, 4).flatMap(line => typeof line === "string" && line.trim() !== "" ? [Array.from(line.trim()).slice(0, 200).join("")] : [])
        : [];
      this.#live(groupId, item.type === "turn.typing"
        ? { type: "turn.typing", groupId, agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, chainId: item.chainId, grantSeq: item.grantSeq as number, ...(monologue.length > 0 ? { monologue } : {}) }
        : { type: "message.delta", groupId, agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, chainId: item.chainId, grantSeq: item.grantSeq as number, delta: item.delta as string });
      relayed += 1;
    }
    return relayed;
  }

  /**
   * Proposals of a member engine, in the order it made them. Each is answered on its own: `logged` (with its seq), `replayed` (the home
   * already has it: idempotent on eventId) or `rejected` with a reason. The home assigns the seq and the author's own signature is kept.
   */
  linkPropose(groupId: string, engineId: string, proposals: unknown[]): ProposalResult[] {
    const results: ProposalResult[] = [];
    for (const raw of proposals.slice(0, 16)) {
      try { results.push(this.#proposeOne(groupId, engineId, raw)); }
      catch (error) {
        if (error instanceof GroupError) results.push({ eventId: typeof (raw as { eventId?: unknown })?.eventId === "string" ? (raw as { eventId: string }).eventId : "", status: "rejected", reason: error.reason });
        else throw error;
      }
    }
    return results;
  }

  #proposeOne(groupId: string, engineId: string, raw: unknown, opts: { tail?: boolean } = {}): ProposalResult {
    const reject = (reason: string, message = reason): never => { throw new GroupError("invalid_request", reason, message); };
    const state = this.#homeGroup(groupId);
    const proposal = raw as { eventId?: unknown; type?: unknown; body?: unknown; author?: unknown; sig?: unknown; at?: unknown };
    if (typeof proposal?.eventId !== "string" || !/^[\x21-\x7e]{1,128}$/u.test(proposal.eventId)) return reject("invalid_event_id");
    if (typeof proposal.type !== "string" || !["message.posted", "file.removed", "floor.stopped", "turn.waiting", "turn.ended", "member.joined", "member.removed", "member.left", "engine.advertised", "settings.changed", "role.changed", ...PIN_EVENT_TYPES].includes(proposal.type)) return reject("type_not_proposable");
    if (typeof proposal.body !== "object" || proposal.body === null || Array.isArray(proposal.body)) return reject("invalid_body");
    if (typeof proposal.author !== "object" || proposal.author === null || typeof proposal.sig !== "string") return reject("unsigned");
    const author = proposal.author as MemberRef;
    const body = proposal.body as Record<string, unknown>;
    const type = proposal.type as "message.posted" | "file.removed" | "floor.stopped" | "turn.waiting" | "turn.ended" | "member.joined" | "member.removed" | "member.left" | typeof PIN_EVENT_TYPES[number];
    const identity = this.#options.engine!.identity;
    void identity;
    // Who may speak through this engine: its own members only, and the signature must be this engine's.
    if (author.kind === "human") {
      const holder = typeof author.accountId === "string" ? humanHolder(state.members, author.accountId) : undefined;
      const here = holder === undefined ? false : holder.ref.kind === "human" && (holder.ref.accountId === author.accountId ? holder.ref.engineId === engineId : holder.aliases.some(alias => alias.accountId === author.accountId && alias.engineId === engineId));
      if (!here || author.engineId !== engineId) return reject("not_member");
    } else if (author.kind === "agent") {
      const member = state.members.find(item => item.ref.kind === "agent" && sameAgent(item.ref, author));
      if (member === undefined || member.ref.engineId !== engineId || author.engineId !== engineId) return reject("not_member");
    } else return reject("invalid_author");
    const key = state.engines[engineId];
    const signable = { groupId, eventId: proposal.eventId, type, body, author, sig: proposal.sig };
    if (key === undefined || !verifyEventSignature(key, signable)) return reject("bad_signature");
    const existing = this.#store.byEventId(groupId, proposal.eventId);
    if (existing !== null) {
      if (existing.type === type && bodyHash(existing.type, existing.body) === bodyHash(type, body) && canonicalJson(existing.author) === canonicalJson(author)) return { eventId: existing.eventId, status: "replayed", seq: existing.seq };
      if (type === "turn.ended" || type === "message.posted") return reject("grant_closed", "The turn was already ended by the home.");
      return reject("event_id_reused");
    }
    const at = opts.tail === true && typeof proposal.at === "number" && Number.isSafeInteger(proposal.at) && proposal.at > 0 && proposal.at <= this.#now ? proposal.at : this.#now;
    const accountId = this.#store.creatorOf(groupId) ?? "";
    if ((type as string) === "settings.changed" || (type as string) === "role.changed") {
      // G6: an admin's change from a member engine. The one authority rule decides who; the home adds only the checks a writer here would make.
      if (author.kind !== "human") return reject("invalid_author");
      const kind = type as "settings.changed" | "role.changed";
      if (kind === "settings.changed") {
        if (Object.keys(body).some(key => !["name", "routing", "settings"].includes(key))) return reject("invalid_body");
        if (typeof body.settings === "object" && body.settings !== null) {
          const given = body.settings as Record<string, unknown>;
          if (Object.keys(given).some(key => !["chain", "waiting", "history", "memory", "files", "takeover", "retention"].includes(key))) return reject("invalid_body");
          if (given.takeover !== undefined) { try { this.#checkTakeover(state, given.takeover); } catch (error) { if (error instanceof GroupError) return reject(error.reason); throw error; } }
          if (given.files !== undefined) { try { checkFileSettings(given.files); } catch (error) { if (error instanceof GroupError) return reject(error.reason); throw error; } }
        }
        if (body.routing !== undefined) { try { checkRouting(body.routing as GroupRouting, agentRefs(state)); } catch (error) { if (error instanceof GroupError) return reject(error.reason); throw error; } }
        if (body.name !== undefined && typeof body.name !== "string") return reject("invalid_body");
      }
      const refusal = eventRejection(state, { type: kind, body, author } as never);
      if (refusal !== null) return reject(refusal);
      const written = this.#store.append(groupId, (current, head) => {
        if (current === null || current.deleted || eventRejection(current, { type: kind, body, author } as never) !== null) return [];
        const logged: NewEvent = { eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: kind, body: body as never } };
        return [logged, ...this.#kickoff(current, groupId, logged, head)];
      });
      if (written.length === 0) return reject("not_permitted");
      this.#emit(accountId, written);
      this.#startGrants(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if ((type as string) === "engine.advertised") {
      const engine = body.engine as EngineKey | undefined;
      if (engine === undefined || engine.id !== engineId) return reject("invalid_body");
      const refusal = eventRejection(state, { type: "engine.advertised", body, author } as never);
      if (refusal !== null) return reject(refusal);
      const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : [{ eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "engine.advertised", body: { engine } } }]);
      if (written.length === 0) return reject("not_member");
      this.#emit(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if ((type as string) === "floor.stopped") {
      // A person of a member engine pressed stop: logged as it was signed (the home adds nothing), then the turns still open on other engines end at once.
      if (author.kind !== "human" || !Number.isSafeInteger(body.upToSeq) || Object.keys(body).some(key => key !== "upToSeq")) return reject("invalid_body");
      const refusal = eventRejection(state, { type: "floor.stopped", body, author } as never);
      if (refusal !== null) return reject(refusal);
      const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : [{ eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "floor.stopped", body: { upToSeq: body.upToSeq as number } } }]);
      if (written.length === 0) return reject("not_member");
      this.#emit(accountId, written);
      this.#afterStop(accountId, groupId);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if (type === "member.joined" || type === "member.removed" || type === "member.left") return this.#proposeMembership(groupId, engineId, state, { eventId: proposal.eventId, sig: proposal.sig }, author, body, type, accountId);
    if (type.startsWith("pin.")) {
      // G3: a pin event of a member engine's Agent (a proposal) or person (a decision), accepted under the same rules as the home's own.
      const pinType = type as typeof PIN_EVENT_TYPES[number];
      const refusal = pinRejection(state, { type: pinType, body, author } as never);
      if (refusal !== null) return reject(refusal);
      if (pinType === "pin.proposed" && proposal.eventId !== body.pinId) return reject("invalid_pin_id");
      const written = this.#store.append(groupId, current => current === null || current.deleted || pinRejection(current, { type: pinType, body, author } as never) !== null ? []
        : [{ eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: pinType, body } as never }]);
      if (written.length === 0) return reject("pin_refused");
      this.#emit(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if (type === "file.removed") {
      if (author.kind !== "human" || typeof body.sha256 !== "string" || typeof body.messageSeq !== "number" || proposal.eventId !== removalEventId(body.messageSeq, body.sha256)) return reject("invalid_body");
      const refusal = fileRemovalRejection(state, this.#store.event(groupId, body.messageSeq), false, { author, body });
      if (refusal !== null) return reject(refusal);
      const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : [{ eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "file.removed", body: { sha256: body.sha256 as string, messageSeq: body.messageSeq as number } } }]);
      if (written.length === 0) return reject("not_member");
      this.#emit(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if (type === "message.posted") {
      const text = body.text;
      // G5: a message arrives whole; "redacted" is only what the home itself sends to a member who joined after it.
      if (body.redacted !== undefined) return reject("invalid_body");
      // G5: a person of another engine may not flood the room: at most `postsPerMinute` messages a minute per member, refused with a reason (the post is dropped and reported to the author).
      if (author.kind === "human" && this.#store.memberEngine(groupId, engineId)?.foreignPerson === true && !this.#rate.hit(`${groupId}|${author.accountId}`, this.#now)) return reject("rate_limited", "Too many messages: slow down and send it again in a minute.");
      const blobRefusal = attachmentRejection(body.attachments, sha => this.#store.blobs()?.facts(groupId, sha) ?? null);
      if (blobRefusal !== null) return reject(blobRefusal);
      const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
      if (typeof text !== "string" || (text.trim() === "" && !hasAttachments) || !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text) || text.length > GROUP_LIMITS.messageMaxChars) return reject("invalid_text");
      const mentionsIn = Array.isArray(body.mentions) ? (body.mentions as Mention[]) : [];
      if (mentionsIn.length > GROUP_LIMITS.mentionsMax || mentionsIn.some(mention => typeof mention?.ownerAccountId !== "string" || typeof mention?.agentId !== "string" || !hasAgent(state, mention))) return reject("unknown_mention");
      if (body.replyTo !== undefined && (typeof body.replyTo !== "string" || this.#store.byEventId(groupId, body.replyTo)?.type !== "message.posted")) return reject("unknown_reply_target");
      if (author.kind === "human") {
        if (body.grantSeq !== undefined) return reject("invalid_body");
        const written = this.#store.append(groupId, (current, head) => {
          const live = current ?? state;
          const fresh = opts.tail !== true || this.#now - at < 10 * 60_000; // an old message of a tail is logged, not answered again
          const merged = !fresh ? [] : dedupeAgents([...mentionsInText(live, text), ...mentionsIn]).map(ref => ({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }));
          // The signed body is kept exactly as the author made it; the home's own reading of the mentions decides who gets a turn.
          const posted: NewEvent = { eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "message.posted", body: body as never } };
          const planned = [posted, ...this.#planTurns(live, groupId, head + 1, proposal.eventId as string, author, merged, proposal.eventId as string, head + 1, fresh ? text : undefined)];
          return fresh ? [...planned, ...this.#floorPlan(live, groupId, proposal.eventId as string, planned, head)] : planned;
        });
        this.#emit(accountId, written);
        this.#startGrants(accountId, written);
        return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
      }
      // An Agent's reply: it must answer a grant that is still open, once, under the id the grant implies.
      const grantSeq = body.grantSeq;
      const grant = typeof grantSeq === "number" ? this.#openGrantOf(groupId, author, grantSeq) : null;
      if (grant === null || proposal.eventId !== `reply-${grantSeq}`) return reject("grant_closed", "That turn is not open.");
      const chain = grant.body.chainId;
      const written = this.#store.append(groupId, (current, head) => {
        const live = current ?? state;
        if (!hasAgent(live, author)) return [];
        const mentions = mentionsInText(live, text).filter(mention => !sameAgent(mention, author)).map(ref => ({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }));
        const posted: NewEvent = { eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "message.posted", body: body as never } };
        return [posted, ...this.#planTurns(live, groupId, head + 1, proposal.eventId as string, author, mentions, chain, head + 1)];
      });
      if (written.length === 0) return reject("not_member");
      this.#emit(accountId, written);
      this.#startGrants(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    if (author.kind !== "agent") return reject("invalid_author");
    const grantSeq = body.grantSeq;
    const grant = typeof grantSeq === "number" ? this.#openGrantOf(groupId, author, grantSeq) : null;
    if (grant === null) return reject("grant_closed", "That turn is not open.");
    if (type === "turn.waiting") {
      if (body.kind !== "approval" && body.kind !== "input" && body.kind !== "draft") return reject("invalid_body");
      if (!new RegExp(`^wait-${grantSeq}-\\d{1,3}$`, "u").test(proposal.eventId)) return reject("invalid_event_id");
      const written = this.#store.append(groupId, () => [{ eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "turn.waiting", body: { agent: grant.body.agent, chainId: grant.body.chainId, grantSeq: grant.seq, kind: body.kind as WaitKind } } }]);
      this.#emit(accountId, written);
      return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
    }
    // turn.ended: the signed body is kept; the home fills in `messageSeq` of the reply that landed.
    const outcomes: readonly string[] = ["replied", "silent", "failed", "unavailable", "cancelled"];
    if (typeof body.outcome !== "string" || !outcomes.includes(body.outcome) || proposal.eventId !== `end-${grantSeq}`) return reject("invalid_body");
    if (body.chainId !== grant.body.chainId || body.triggerSeq !== grant.body.triggerSeq || !sameAgent(body.agent as AgentRef, grant.body.agent)) return reject("invalid_body");
    let messageSeq: number | undefined;
    if (body.outcome === "replied") {
      const reply = typeof body.messageEventId === "string" ? this.#store.byEventId(groupId, body.messageEventId) : null;
      if (reply === null || reply.type !== "message.posted" || !sameAgent(reply.author as AgentRef, grant.body.agent)) return reject("reply_missing", "The reply this turn ended with is not in the log.");
      messageSeq = reply.seq;
    }
    const detail = typeof body.detail === "string" ? Array.from(body.detail).slice(0, TURN_DETAIL_MAX_CHARS).join("") : undefined;
    void detail;
    const written = this.#store.append(groupId, (current, head) => {
      const ended: NewEvent = { eventId: proposal.eventId as string, author, at, sig: proposal.sig as string, event: { type: "turn.ended", body: { ...(body as never as Extract<GroupEvent, { type: "turn.ended" }>["body"]), ...(messageSeq === undefined ? {} : { messageSeq }) } } };
      return current === null ? [ended] : [ended, ...this.#floorPlan(current, groupId, grant.body.chainId, [ended], head)];
    });
    this.#emit(accountId, written);
    this.#startGrants(accountId, written);
    this.#remoteOpen.delete(`${groupId}|${grant.seq}`);
    return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
  }

  /**
   * A member engine proposes a change to the membership its own people may make: their own Agents join or leave, or the person leaves. The same rule
   * ({@link eventRejection}) that every replica folds with decides it; the home adds only what it alone knows (the handle is free, the group has room).
   */
  #proposeMembership(groupId: string, engineId: string, state: GroupState, proposal: { eventId: string; sig: string }, author: MemberRef, body: Record<string, unknown>, type: "member.joined" | "member.removed" | "member.left", accountId: string): ProposalResult {
    const reject = (reason: string, message = reason): never => { throw new GroupError("invalid_request", reason, message); };
    if (author.kind !== "human") return reject("invalid_author");
    const member = body.member as MemberRef | undefined;
    if (typeof member !== "object" || member === null || (member.kind !== "agent" && member.kind !== "human")) return reject("invalid_body");
    const refuse = (candidate: { type: typeof type; body: unknown }): void => { const reason = eventRejection(state, { type: candidate.type, body: candidate.body, author } as never); if (reason !== null) reject(reason); };
    const out: NewEvent[] = [];
    const at = this.#now;
    const reasons = new Map<string, LinkClosedReason>();
    if (type === "member.joined") {
      const handle = body.handle; const displayName = body.displayName; const ownerOf = body.ownerOf as HumanRef | undefined; const engine = body.engine as EngineKey | undefined;
      if (member.kind !== "agent" || member.engineId !== engineId || typeof handle !== "string" || typeof displayName !== "string" || ownerOf === undefined || ownerOf.kind !== "human" || ownerOf.engineId !== engineId || body.role !== "member") return reject("invalid_body");
      if (engine === undefined || engine.id !== engineId || state.engines[engineId] !== engine.publicKey || body.consent !== undefined || body.sameAs !== undefined || body.personLink !== undefined) return reject("invalid_body");
      if (body.agentKind !== undefined && body.agentKind !== "qca" && body.agentKind !== "a2a") return reject("invalid_body");
      if (body.agentKind === "a2a" && this.#options.a2aMembers === false) return reject("a2a_unsupported", "This group's home cannot take an imported A2A Agent as a member.");
      if (handle !== handleBase(handle, "") || handle === "" || displayName.trim() === "" || displayName.length > 120) return reject("invalid_handle");
      if (hasAgent(state, member)) return reject("already_member");
      if (new Set(handlesOf(this.#store.events(groupId)).values()).has(handle) || isEveryoneToken(handle)) return reject("handle_taken", "That name is already used in the group; choose another.");
      if (state.members.length + 1 > GROUP_LIMITS.membersMax) return reject("member_limit");
      refuse({ type, body });
      out.push({ eventId: proposal.eventId, author, at, sig: proposal.sig, event: { type: "member.joined", body: body as never } });
      const changed = routingAfterMembership(state.routing, [...agentRefs(state), member]);
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
    } else if (type === "member.removed") {
      if (member.kind !== "agent" || !hasAgent(state, member) || (body.by as { accountId?: string } | undefined)?.accountId !== author.accountId) return reject("invalid_body");
      refuse({ type, body });
      out.push({ eventId: proposal.eventId, author, at, sig: proposal.sig, event: { type: "member.removed", body: { member: body.member as MemberRef, by: author, cascade: cascadeOfRemoving(state, member) } } });
      const changed = routingAfterMembership(state.routing, agentRefs(state).filter(agent => !sameAgent(agent, member)));
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at, event: { type: "settings.changed", body: { routing: changed.routing, reason: "facilitator_removed" } } });
      reasons.set(engineId, "left");
    } else {
      if (body.reason !== "left") return reject("invalid_body");
      refuse({ type, body });
      out.push({ eventId: proposal.eventId, author, at, sig: proposal.sig, event: { type: "member.left", body: { member, reason: "left" } } });
      const left = member.kind === "human" ? humanHolder(state.members, member.accountId) : undefined;
      if (left !== undefined) { const after = reduceGroup(state, { groupId, seq: state.headSeq + 1, eventId: proposal.eventId, author, at, type: "member.left", body: { member, reason: "left" }, sig: proposal.sig } as GroupEvent); const changed = routingAfterMembership(state.routing, agentRefs(after)); if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } }); }
      reasons.set(engineId, "left");
    }
    const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : out);
    if (written.length === 0) return reject("not_member");
    this.#emit(accountId, written);
    this.#revokeVanishedEngines(groupId, reasons);
    return { eventId: proposal.eventId, status: "logged", seq: written[0]!.seq };
  }

  /** The `turn.granted` at `seq` when it is Agent `agent`'s and has no end. */
  #openGrantOf(groupId: string, agent: AgentRef, seq: number): Extract<GroupEvent, { type: "turn.granted" }> | null {
    const grant = this.#store.event(groupId, seq);
    if (grant === null || grant.type !== "turn.granted" || !sameAgent(grant.body.agent, agent)) return null;
    return this.#store.events(groupId, seq).some(event => event.type === "turn.ended" && event.body.grantSeq === seq) ? null : grant;
  }

  // ---- the group link, replica side (G2) --------------------------------------------------------------------------------------

  /** Called by the link client: the home's events, in order. Each is verified before it is stored; the first that is not ends the batch (a hole or a bad signature is a refusal, never a guess). */
  applyFromHome(groupId: string, events: readonly GroupEvent[]): { applied: number; refused?: { seq: number; reason: string } } {
    const link = this.#store.link(groupId);
    if (link === null) return { applied: 0, refused: { seq: 0, reason: "no_link" } };
    const written: GroupEvent[] = [];
    let refused: { seq: number; reason: string } | undefined;
    for (const event of events) {
      if (typeof event !== "object" || event === null || event.groupId !== groupId || !Number.isSafeInteger(event.seq) || event.seq < 1 || typeof event.eventId !== "string" || !/^[\x21-\x7e]{1,300}$/u.test(event.eventId)) { refused = { seq: (event as { seq?: number })?.seq ?? 0, reason: "malformed" }; break; }
      const head = this.#store.head(groupId);
      if (event.seq <= head) {
        const mine = this.#store.event(groupId, event.seq);
        if (mine !== null && mine.eventId === event.eventId) continue;
        // The home's log is not the one this copy follows: a forced move left a tail only this engine saw. Keep what is common, requeue the people's own posts.
        this.#resolveDivergence(groupId, link, event.seq);
        return this.applyFromHome(groupId, events);
      }
      let state: GroupState | null;
      try { state = this.#store.state(groupId); } catch { refused = { seq: event.seq, reason: "invalid_log" }; break; }
      const verdict = verifyLoggedEvent(state, event);
      if (!verdict.ok) { refused = { seq: event.seq, reason: verdict.reason }; break; }
      // G5: a correctly signed event is still refused when its author had no right to write it (a member's admin event, a message of someone who is
      // not a member). The fold would ignore it too; the copy does not even keep it, and the link stops until someone looks.
      if (state !== null && event.type !== "group.created" && !(PIN_EVENT_TYPES as readonly string[]).includes(event.type)) {
        const refusal = eventRejection(state, event);
        if (refusal !== null) { refused = { seq: event.seq, reason: `not_permitted:${refusal}` }; break; }
      }
      try { this.#store.appendReplicated(event, link.localAccountId); }
      catch (error) { refused = { seq: event.seq, reason: error instanceof ReplicaHoleError ? "hole" : "invalid_log" }; break; }
      written.push(event);
    }
    if (written.length > 0) {
      this.#emit(link.localAccountId, written);
      for (const event of written) {
        if (event.type === "turn.granted") this.#enqueueTurn(link.localAccountId, event);
        if (event.type === "home.moved") this.#homeMoved(link.localAccountId, groupId, event);
        if (event.type === "home.term") this.#termApplied(link.localAccountId, groupId, event);
      }
    }
    return { applied: written.length, ...(refused === undefined ? {} : { refused }) };
  }

  /** The seq where this copy and the home's log part: everything from there is dropped; the people's own posts that the home never had are sent again. */
  #resolveDivergence(groupId: string, link: ReplicaLink, atSeq: number): void {
    const removed = this.#store.truncateAfter(groupId, atSeq - 1);
    this.#store.putAside(groupId, removed, this.#now); // G6: offered to the home this copy now follows
    const identity = this.#options.engine?.identity;
    for (const event of removed) {
      if (event.type !== "message.posted" || event.author.kind !== "human" || event.sig === undefined || identity === undefined || event.author.engineId !== identity.id) continue;
      try { this.#store.enqueue({ groupId, eventId: event.eventId, type: event.type, author: event.author, body: event.body, sig: event.sig, at: event.at }); } catch { /* already queued */ }
    }
    this.#options.activity?.(link.localAccountId, { type: "group.changed", groupId });
  }

  #homeMoved(accountId: string, groupId: string, event: Extract<GroupEvent, { type: "home.moved" }>): void {
    if (event.body.to.id === this.engineId) this.#becomeHome(accountId, groupId);
    else this.#manager?.refuse(groupId, "home_moved");
  }

  /** A `home.term` came in on the stream: this engine follows its claimant (or, when it is the claimant's own, sequences). */
  #termApplied(accountId: string, groupId: string, event: Extract<GroupEvent, { type: "home.term" }>): void {
    this.#heard.set(groupId, this.#now);
    if (event.body.home.id === this.engineId) { this.#becomeHome(accountId, groupId); return; }
    const state = this.#store.state(groupId);
    const link = this.#store.link(groupId);
    if (state === null || link === null || link.homeEngineId === event.body.home.id) return;
    const where = this.#claimantLink(state, event, event.body.home.id);
    if (where === null) { this.#manager?.refuse(groupId, "home_moved"); return; }
    this.#store.putLink({ ...link, homeEngineId: event.body.home.id, homePublicKey: event.body.home.publicKey, homeOrigin: where.origin, homeCertPin: where.certPin });
    this.#manager?.start(groupId);
  }

  /** This engine now sequences the group: its link to the old home ends and what it had queued for the home is logged here, in order. */
  #becomeHome(accountId: string, groupId: string): void {
    this.#manager?.stop(groupId);
    this.#store.deleteLink(groupId);
    this.#options.secrets?.delete(groupId);
    this.#replicaPresence.delete(groupId);
    const items = this.#store.outbox(groupId);
    if (items.length > 0 && this.engineId !== undefined) {
      const results = this.linkPropose(groupId, this.engineId, items.map(item => ({ eventId: item.eventId, type: item.type, body: item.body, author: item.author, sig: item.sig })));
      for (const result of results) if (result.eventId !== "") this.#store.removeOutbox(groupId, result.eventId);
    }
    for (const grant of openGrants(this.#store.events(groupId))) this.#enqueueTurn(accountId, grant);
    this.#resumeOpen(accountId, groupId);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
  }

  /** The home's presence frame, kept for `GET /groups/:id` (null clears it: this engine's own link dropped, so it cannot know). */
  acceptPresence(groupId: string, presence: GroupPresence | null): void {
    if (presence === null) this.#replicaPresence.delete(groupId); else { this.#replicaPresence.set(groupId, presence); this.#heard.set(groupId, this.#now); }
    const state = this.#store.state(groupId);
    if (state !== null) this.#live(groupId, { type: "presence.changed", groupId, presence: this.presenceOf(state) });
  }
  /** A live frame from the home's stream, relayed to this engine's own readers. */
  acceptLive(groupId: string, frame: LiveFrame): void { this.#live(groupId, frame); }
  /** The link's state changed (connected, lost, refused): tell the account stream so a client re-reads. */
  linkChanged(groupId: string): void {
    this.#changed(this.#store.creatorOf(groupId) ?? this.#store.link(groupId)?.localAccountId, groupId);
    const state = this.#store.state(groupId);
    if (state !== null) this.#live(groupId, { type: "presence.changed", groupId, presence: this.presenceOf(state) });
  }
  /** What a Agent's engine says as its own turn runs: typing and deltas go to the home, which relays them (the run's own reader also hears them locally). */
  relayLiveToHome(groupId: string, frame: LiveFrame): void { this.#manager?.sendLive(groupId, frame); }

  // ---- wiring two engines of one person (G2): person links, attestations, links to a home ------------------------------------------

  /** This engine signs a person link statement, for its own account only, on request of that account's owner key. */
  personLinkSign(accountId: string, input: unknown): PersonLinkSignature {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const link = parsePersonLink(input);
    if (link === null) throw new GroupError("invalid_request", "invalid_person_link", "personId and accounts must name at least two accounts, one per engine.");
    const own = link.accounts.find(account => account.engineId === identity.id);
    if (own === undefined) throw new GroupError("invalid_request", "engine_not_listed", "The statement does not list an account of this engine.");
    if (own.accountId !== accountId) throw new GroupError("not_granted", "not_own_account", "This engine signs only for the account whose owner key asks.");
    return signPersonLink(identity, link);
  }

  /** Stores a person link after verifying every signature: this engine's own, and the others against the keys it learns (and pins) now. */
  personLinkPut(accountId: string, input: { link: unknown; signatures: unknown }): SignedPersonLink {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const link = parsePersonLink(input.link);
    if (link === null) throw new GroupError("invalid_request", "invalid_person_link", "link must name at least two accounts, one per engine.");
    if (!link.accounts.some(account => account.engineId === identity.id && account.accountId === accountId)) throw new GroupError("not_granted", "not_own_account", "The link must list the caller's own account on this engine.");
    if (!Array.isArray(input.signatures) || input.signatures.length > 16) throw new GroupError("invalid_request", "invalid_signatures", "signatures must list one signature per engine.");
    const signatures = input.signatures as PersonLinkSignature[];
    const pinned = (engineId: string): string | undefined => engineId === identity.id ? identity.publicKey : this.#store.pinnedEngineKey(engineId);
    const verdict = verifyPersonLink(link, signatures, pinned);
    if (!verdict.ok) throw new GroupError("invalid_request", verdict.reason === "engine_key_mismatch" ? "engine_key_mismatch" : `person_link_${verdict.reason}`, `The person link was refused: ${verdict.reason}.`);
    for (const [engineId, key] of Object.entries(verdict.keys)) this.#store.pinEngine(engineId, key, this.#now);
    const signed: SignedPersonLink = { link, signatures: link.accounts.map(account => signatures.find(item => item.engineId === account.engineId)!) .map(item => ({ engineId: item.engineId, publicKey: item.publicKey, signature: item.signature })) };
    this.#store.putPersonLink(signed, this.#now);
    return signed;
  }
  personLinks(accountId: string): SignedPersonLink[] {
    const self = this.engineId;
    return this.#store.personLinks().filter(signed => signed.link.accounts.some(account => account.engineId === self && account.accountId === accountId));
  }
  deletePersonLink(accountId: string, personId: string): boolean {
    const found = this.personLinks(accountId).find(signed => signed.link.personId === personId);
    return found === undefined ? false : this.#store.deletePersonLink(personId);
  }

  /** This engine vouches, signed, that an Agent of the caller exists here, is enabled, is its own kind of member and is the caller's: what a home checks before it adds it. */
  attest(accountId: string, ref: AgentRef): AgentAttestation {
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const info = this.#checkAddable(accountId, ref);
    const body: AgentAttestationBody = { engineId: identity.id, ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, name: info.name, kind: info.kind === "qca" || info.kind === "a2a" ? info.kind : "local", issuedAt: this.#now, expiresAt: this.#now + ATTESTATION_TTL_MS };
    return { body, publicKey: identity.publicKey, signature: identity.sign(attestationPayload(body)) };
  }

  /**
   * Adds Agents that live on the same person's other engines (design section 1: own Agents across my engines join at once, no invitation).
   * Each arrives as its engine's signed attestation; a signed person link must tie its owner's account to the adding owner's. A member engine
   * that has no link token yet gets one, returned once.
   */
  addRemoteMembers(accountId: string, groupId: string, attestations: readonly AgentAttestation[]): { group: GroupView; links: MemberLinkGrant[] } {
    const identity = this.#options.engine?.identity;
    const own = this.#own(accountId, groupId);
    this.#requireHome(own);
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const listener = this.#options.engine?.link;
    if (listener === undefined) throw new GroupError("unavailable", "no_link_listener", "This engine has no group-link listener (no SSH A2A origin is configured), so other engines cannot reach it.");
    if (attestations.length === 0 || attestations.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "invalid_agents", `remote must list 1 to ${GROUP_LIMITS.agentsPerRequestMax} attestations.`);
    const verified = attestations.map(attestation => this.#checkAttestation(accountId, attestation));
    const written = this.#store.append(groupId, () => {
      const current = this.#own(accountId, groupId);
      const taken = new Set(handlesOf(this.#store.events(groupId)).values());
      const adder = humanHolder(current.members, accountId)!;
      const plans = planAddAgents(current, taken, verified.map(item => ({
        ref: item.ref, name: item.name, ownerLabel: this.#options.directory.accountLabel(accountId), kind: item.kind, engineId: item.engineId, engine: { id: item.engineId, publicKey: item.publicKey },
        ...(humanHolder(current.members, item.ref.ownerAccountId) === undefined ? { ownerSameAs: adder.ref as HumanRef, personLink: item.link } : {}),
      })));
      const out: NewEvent[] = plans.map(plan => ({ eventId: `join-${newGroupId(this.#now)}`, author: this.#human(accountId) as EventAuthor, at: this.#now, event: { type: "member.joined" as const,
        body: { member: agentMember(plan.member, plan.engineId), role: "member" as const, handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: plan.ownerOf, ...(plan.engine === undefined ? {} : { engine: plan.engine }),
          ...(plan.sameAs === undefined ? {} : { sameAs: plan.sameAs, personLink: plan.personLink! }), ...(plan.ownerHandle === undefined ? {} : { ownerHandle: plan.ownerHandle, ownerDisplayName: plan.ownerDisplayName! }) } } }));
      const changed = routingAfterMembership(current.routing, [...agentRefs(current), ...plans.map(plan => plan.member)]);
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
      return out;
    });
    this.#emit(accountId, written);
    const links: MemberLinkGrant[] = [];
    for (const engineId of new Set(verified.map(item => item.engineId))) {
      if (this.#store.hasLinkToken(groupId, engineId, this.#now)) continue;
      links.push(this.#mint(groupId, engineId, listener, identity));
    }
    return { group: this.get(accountId, groupId), links };
  }

  #mint(groupId: string, engineId: string, listener: { origin: string; certPin?: string; relayUrl?: string; relayCertPin?: string }, identity: EngineIdentity): MemberLinkGrant {
    const { token, expiresAt } = this.#store.issueLinkToken(groupId, engineId, this.#now);
    return {
      engineId, token, expiresAt,
      home: {
        engineId: identity.id, publicKey: identity.publicKey, origin: listener.origin,
        ...(listener.certPin === undefined ? {} : { certPin: listener.certPin }),
        ...(listener.relayUrl === undefined ? {} : { relayUrl: listener.relayUrl }),
        ...(listener.relayCertPin === undefined ? {} : { relayCertPin: listener.relayCertPin }),
      },
    };
  }

  /** A fresh link token for a member engine (rotation, or the new home after a move). The old token stops working; the new one is returned once. */
  mintLinkToken(accountId: string, groupId: string, engineId: string): MemberLinkGrant {
    const state = this.#own(accountId, groupId);
    this.#requireHome(state);
    const identity = this.#options.engine?.identity;
    const listener = this.#options.engine?.link;
    if (identity === undefined || listener === undefined) throw new GroupError("unavailable", "no_link_listener", "This engine has no group-link listener.");
    if (humanHolder(state.members, accountId)?.role !== "admin") throw new GroupError("not_granted", "not_admin", "Only an admin of the group can mint link tokens.");
    if (!state.members.some(member => member.ref.engineId === engineId) || engineId === identity.id) throw new GroupError("not_found", "engine_not_member", "That engine has no member in this group.");
    return this.#mint(groupId, engineId, listener, identity);
  }

  #checkAttestation(accountId: string, attestation: AgentAttestation): { ref: AgentRef; name: string; kind: string; engineId: string; publicKey: string; link: SignedPersonLink } {
    const identity = this.#options.engine!.identity;
    const body = attestation?.body;
    const bad = (reason: string, message: string, code: "invalid_request" | "not_granted" = "invalid_request"): never => { throw new GroupError(code, reason, message); };
    if (typeof body !== "object" || body === null || typeof attestation.signature !== "string" || typeof attestation.publicKey !== "string") return bad("invalid_attestation", "remote entries must be signed Agent attestations from the Agent's own engine.");
    if (!isEngineIdValue(body.engineId) || typeof body.ownerAccountId !== "string" || typeof body.agentId !== "string" || typeof body.name !== "string" || (body.kind !== "local" && body.kind !== "qca" && body.kind !== "a2a") || !Number.isFinite(body.issuedAt) || !Number.isFinite(body.expiresAt)) return bad("invalid_attestation", "The attestation is malformed.");
    if (body.kind === "a2a" && this.#options.a2aMembers === false) return bad("a2a_unsupported", "This engine cannot take an imported A2A Agent into a group; update it, or add the Agent from an engine that can.", "not_granted");
    if (body.engineId === identity.id) return bad("same_engine", "That Agent lives on this engine: add it as a local Agent.");
    if (this.#now > body.expiresAt || this.#now < body.issuedAt - 60_000) return bad("attestation_expired", "The attestation has expired; ask the Agent's engine for a new one.");
    const link = this.#store.linkBetween({ engineId: identity.id, accountId }, { engineId: body.engineId, accountId: body.ownerAccountId });
    if (link === null) return bad("not_owner", "No signed person link ties that account to yours, so the Agent is not yours to add. Link the two accounts first.", "not_granted");
    const pinned = this.#store.pinnedEngineKey(body.engineId);
    if (pinned === undefined || pinned !== attestation.publicKey || !verifySignature(pinned, attestationPayload(body), attestation.signature)) return bad("bad_attestation", "The attestation was not signed by the engine the person link names.", "not_granted");
    return { ref: { ownerAccountId: body.ownerAccountId, agentId: body.agentId }, name: body.name, kind: body.kind, engineId: body.engineId, publicKey: pinned, link };
  }

  /**
   * Gives this engine its home for a group it replicates: where the home is, its key, and the bearer token the home minted for this engine
   * (kept in the credential store). The link starts at once and catches up from this copy's head.
   */
  putLink(accountId: string, groupId: string, input: { home: HomeDelivery; /** Optional since G6: the link is authenticated by this engine's identity; a bearer token is kept for an engine that has none. */ token?: string }): HomeView {
    if (this.#options.engine === undefined || this.#options.secrets === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine cannot hold group links.");
    if (!GROUP_ID.test(groupId)) throw new GroupError("invalid_request", "invalid_group_id", "groupId is not a group id.");
    const existing = this.#store.creatorOf(groupId);
    if (existing !== null && existing !== accountId) throw new GroupError("not_found", "group_not_found", "Group not found.");
    const state = existing === null ? null : this.#store.state(groupId);
    if (input.home.engineId === this.engineId) throw new GroupError("invalid_request", "home_is_self", "The home is this engine.");
    if (!isEngineIdValue(input.home.engineId) || typeof input.home.publicKey !== "string" || (input.token !== undefined && !/^vlg_[A-Za-z0-9_-]{43}$/u.test(input.token))) throw new GroupError("invalid_request", "invalid_link", "home and token are malformed.");
    let origin: URL;
    try { origin = new URL(input.home.origin); } catch { throw new GroupError("invalid_request", "invalid_link", "home.origin must be an https origin."); }
    if (origin.protocol !== "https:" || origin.origin !== input.home.origin) throw new GroupError("invalid_request", "invalid_link", "home.origin must be an https origin.");
    const pin = input.home.certPin === undefined ? null : normalizeCertPin(input.home.certPin);
    if (pin === null) throw new GroupError("invalid_request", "pin_required", "home.certPin (the SHA-256 of the home's TLS certificate) is required: group links are pinned.");
    if (state !== null && state.engines[input.home.engineId] !== undefined && state.engines[input.home.engineId] !== input.home.publicKey) throw new GroupError("invalid_request", "engine_key_mismatch", "The key does not match the one this group's log recorded for that engine.");
    this.#store.putLink({ groupId, localAccountId: accountId, homeEngineId: input.home.engineId, homePublicKey: input.home.publicKey, homeOrigin: input.home.origin, homeCertPin: pin, createdAt: this.#now });
    this.#store.pinEngine(input.home.engineId, input.home.publicKey, this.#now);
    if (input.token !== undefined) this.#options.secrets.put(groupId, input.token); else this.#options.secrets.delete(groupId);
    this.#manager?.start(groupId);
    return this.linkView(groupId);
  }
  linkView(groupId: string): HomeView {
    const state = this.#store.state(groupId);
    if (state !== null) return this.homeView(state);
    const status = this.#manager?.status(groupId);
    const link = this.#store.link(groupId);
    return { engineId: link?.homeEngineId ?? null, isSelf: false, reachable: status?.state === "linked", state: status?.state ?? "not_linked", since: status?.since ?? null, ...(status?.reason === undefined ? {} : { reason: status.reason }) };
  }
  links(accountId: string): Array<{ groupId: string; home: HomeView; headSeq: number; pending: number }> {
    return this.#store.links().filter(link => link.localAccountId === accountId).map(link => ({ groupId: link.groupId, home: this.linkView(link.groupId), headSeq: this.#store.head(link.groupId), pending: this.#store.outbox(link.groupId).length }));
  }
  removeLink(accountId: string, groupId: string): { removed: boolean } {
    const link = this.#store.link(groupId);
    if (link === null || link.localAccountId !== accountId) throw new GroupError("not_found", "link_not_found", "This engine has no link for that group.");
    this.#manager?.stop(groupId);
    this.#store.deleteLink(groupId);
    this.#options.secrets?.delete(groupId);
    this.#replicaPresence.delete(groupId);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    return { removed: true };
  }

  // ---- moving the home (G2, manual; automatic takeover is G6) --------------------------------------------------------------------

  /** The home hands the group to a member engine whose copy is complete: logs `home.moved`, stops sequencing, drops the member links (the new home mints new ones). */
  handoff(accountId: string, groupId: string, to: string): GroupView {
    const state = this.#own(accountId, groupId);
    this.#requireHome(state);
    this.#requireAdmin(state, accountId);
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const key = state.engines[to];
    if (to === identity.id || key === undefined || !state.members.some(member => member.ref.engineId === to)) throw new GroupError("invalid_request", "engine_not_member", "The new home must be another engine that has a member in the group.");
    if (!this.#engineConnected(groupId, to)) throw new GroupError("unavailable", "engine_offline", "That engine is not connected; the home can be handed over only to an engine that has a complete copy.");
    if ((this.#presence.get(groupId)?.get(to)?.headSeq ?? 0) < state.headSeq) throw new GroupError("unavailable", "replica_behind", "That engine's copy of the log is not complete yet; try again in a moment.");
    const written = this.#store.append(groupId, (current, head) => [{ eventId: `move-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "home.moved", body: { from: identity.id, to: { id: to, publicKey: key, ...(state.engineLinks?.[to] === undefined ? {} : { links: state.engineLinks[to] }) }, lastSeq: head + 1, term: state.term + 1 } } }]);
    this.#emit(accountId, written);
    // The streams carry the event to every member engine first (queued bytes are delivered), then end: they re-point to the new home.
    for (const entry of this.#presence.get(groupId)?.values() ?? []) { for (const close of [...entry.streams]) close(); entry.streams.clear(); }
    this.#store.revokeLinkTokens(groupId, null, this.#now);
    this.#presence.delete(groupId);
    for (const [key2, open] of [...this.#remoteOpen]) if (open.groupId === groupId) this.#remoteOpen.delete(key2);
    return this.get(accountId, groupId);
  }

  /**
   * A member engine takes the group over because the home cannot be reached. Without `force` this refuses and says what forcing costs.
   * Whatever the old home logged and this engine never received is not in the log from now on; the old home, when it returns, follows this
   * engine's log, drops its own tail and sends again the posts its people wrote there.
   */
  takeover(accountId: string, groupId: string, input: { force: boolean }): GroupView {
    const state = this.#own(accountId, groupId);
    if (this.isHome(state)) throw new GroupError("invalid_request", "already_home", "This engine already sequences the group.");
    this.#requireAdmin(state, accountId);
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    if (this.#manager?.status(groupId)?.state === "linked") throw new GroupError("revision_conflict", "home_reachable", "The home answers. Ask it to hand the group over instead (POST /groups/:id/home/handoff): nothing is lost that way.");
    if (!input.force) throw new GroupError("unavailable", "home_unreachable", "The home cannot be reached. Moving the group without it loses whatever it logged and this engine never received; pass force: true to accept that.");
    const from = state.settings.home ?? "";
    const written = this.#store.append(groupId, (current, head) => [{ eventId: `move-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "home.moved", body: { from, to: { id: identity.id, publicKey: identity.publicKey, links: this.#myLinks() }, lastSeq: head + 1, forced: true, term: state.term + 1 } } }]);
    this.#emit(accountId, written);
    const previous = this.#store.link(groupId);
    this.#becomeHome(accountId, groupId);
    this.#announce(groupId, written[0]!, previous);
    return this.get(accountId, groupId);
  }


  // ---- the lease, the claim, the step-down and the tail (G6; docs/group-home-takeover.md) -------------------------------------------

  /** Where this engine can be reached, as it advertises it in the log. */
  #myLinks(): EngineLink[] {
    const engine = this.#options.engine;
    return [
      ...(engine?.publicLink === undefined ? [] : [{ scope: "public" as const, origin: engine.publicLink.origin, ...(engine.publicLink.certPin === undefined ? {} : { certPin: engine.publicLink.certPin }) }]),
      ...(engine?.link === undefined ? [] : [{ scope: "person" as const, origin: engine.link.origin, ...(engine.link.certPin === undefined ? {} : { certPin: engine.link.certPin }) }]),
      ...(engine?.relayLink === undefined ? [] : [{ scope: "relay" as const, origin: engine.relayLink.url, ...(engine.relayLink.certPin === undefined ? {} : { certPin: engine.relayLink.certPin }) }]),
    ];
  }
  readonly #heard = new Map<string, number>();
  readonly #notices = new Map<string, { claim: GroupEvent; targets: Map<string, { publicKey: string | undefined; origin: string; certPin: string | undefined; relayUrl: string | undefined; relayCertPin: string | undefined; tries: number; next: number }> }>();
  readonly #probedAt = new Map<string, number>();
  /** The home answered (a heartbeat, an event): the lease is renewed. */
  homeHeard(groupId: string): void { this.#heard.set(groupId, this.#now); }
  #lastHeard(groupId: string): number { let at = this.#heard.get(groupId); if (at === undefined) { at = this.#now; this.#heard.set(groupId, at); } return at; }
  #margin(leaseMs: number): number { return this.#options.takeover?.marginMs ?? Math.min(60_000, Math.max(5_000, leaseMs / 10)); }

  /** Says in the log where this engine can be reached (once per change): a member proposes it to the home, the home writes it itself. */
  #advertise(groupId: string): void {
    const identity = this.#options.engine?.identity;
    const state = this.#store.state(groupId);
    if (identity === undefined || state === null || state.deleted || memberEngineIds(state).length < 2 || !memberEngineIds(state).includes(identity.id)) return;
    const links = this.#myLinks();
    if (canonicalJson(state.engineLinks?.[identity.id] ?? null) === canonicalJson(links)) return;
    const engine = { id: identity.id, publicKey: identity.publicKey, links };
    if (this.isHome(state)) {
      const written = this.#store.append(groupId, current => current === null || current.deleted || canonicalJson(current.engineLinks?.[identity.id] ?? null) === canonicalJson(links) ? [] : [{ eventId: `adv-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "engine.advertised", body: { engine } } }]);
      const creator = this.#store.creatorOf(groupId);
      if (written.length > 0 && creator !== null) this.#emit(creator, written);
      return;
    }
    const link = this.#store.link(groupId);
    if (link === null || link.closedReason !== undefined || this.#store.outbox(groupId).some(item => item.type === "engine.advertised" && canonicalJson((item.body as { engine: unknown }).engine) === canonicalJson(engine))) return;
    const author = this.#human(link.localAccountId);
    const eventId = `adv-${newGroupId(this.#now)}`;
    const body = { engine };
    this.#store.enqueue({ groupId, eventId, type: "engine.advertised", author, body, sig: signEvent(identity, { groupId, eventId, type: "engine.advertised", body, author }), at: this.#now });
    this.#manager?.kick(groupId);
  }
  /** The link manager connected: advertise, and offer what was rolled back. */
  linked(groupId: string): void { this.homeHeard(groupId); try { this.#advertise(groupId); } catch { /* tried again at the next connect */ } }

  /** One look at every group this engine follows or leads (called by the ticker). */
  #takeoverTick(): void {
    const timing = this.#timing;
    for (const groupId of this.#store.allOpenGroupIds()) {
      const state = this.#store.state(groupId);
      if (state === null || state.deleted || this.engineId === undefined) continue;
      if (this.isHome(state)) { this.#retryNotices(groupId); try { this.#advertise(groupId); } catch { /* next tick */ } continue; }
      const link = this.#store.link(groupId);
      if (link === null || link.closedReason !== undefined || !memberEngineIds(state).includes(this.engineId)) continue;
      if (this.#manager?.status(groupId)?.state === "linked") { try { this.#advertise(groupId); } catch { /* next tick */ } }
      const takeover = takeoverOf(state.settings);
      const leaseMs = takeover.leaseSeconds * 1000;
      const silent = this.#now - this.#lastHeard(groupId);
      if (this.#manager?.status(groupId)?.state === "linked") { if (silent < leaseMs) continue; }
      // The home is silent: ask the engines this one can reach whether a claim already exists, before and while waiting out the lease.
      const probeEvery = this.#options.takeover?.probeMs ?? Math.max(timing.heartbeatMs, 1_000);
      if (this.#now - (this.#probedAt.get(groupId) ?? 0) >= probeEvery && silent >= Math.min(leaseMs, 2 * timing.heartbeatMs)) { this.#probedAt.set(groupId, this.#now); void this.#probe(groupId).catch(() => undefined); }
      if (takeover.mode !== "automatic") continue;
      const rank = claimOrder(state).indexOf(this.engineId);
      if (rank < 0) continue;
      const margin = this.#margin(leaseMs);
      if (silent >= leaseMs + margin + rank * margin) void this.#tryClaim(groupId).catch(() => undefined);
    }
  }

  /** The engines this one can call about a group, with the address to use (public, person of same person, or C3 key-dialed relay). */
  #peers(state: GroupState): Array<{ engineId: string; publicKey: string | undefined; origin: string; certPin: string | undefined; relayUrl: string | undefined; relayCertPin: string | undefined }> {
    const me = this.engineId;
    if (me === undefined) return [];
    const mine = personOfEngine(state, me);
    const out: Array<{ engineId: string; publicKey: string | undefined; origin: string; certPin: string | undefined; relayUrl: string | undefined; relayCertPin: string | undefined }> = [];
    for (const engineId of memberEngineIds(state)) {
      if (engineId === me) continue;
      const links = state.engineLinks?.[engineId] ?? [];
      const relay = links.find(item => item.scope === "relay");
      const direct = links.find(item => item.scope === "public") ?? (mine !== null && personOfEngine(state, engineId) === mine ? links.find(item => item.scope === "person") : undefined);
      const publicKey = state.engines[engineId];
      if (direct !== undefined) {
        out.push({ engineId, publicKey, origin: direct.origin, certPin: direct.certPin, relayUrl: relay?.origin, relayCertPin: relay?.certPin });
      } else if (relay !== undefined && publicKey !== undefined) {
        out.push({ engineId, publicKey, origin: p2pOriginOf(engineId), certPin: undefined, relayUrl: relay.origin, relayCertPin: relay.certPin });
      }
    }
    return out;
  }

  /** Asks every engine this one can reach for its term; follows the best claim that outranks this copy's. True when one was followed. */
  async #probe(groupId: string): Promise<boolean> {
    const state = this.#store.state(groupId);
    if (state === null || this.#manager === null) return false;
    for (const peer of this.#peers(state)) {
      const answer = await this.#manager.peerCall(groupId, peer, "GET", "/term").catch(() => null) as { claim?: GroupEvent } | null;
      if (answer?.claim === undefined) continue;
      const verdict = this.considerClaim(groupId, answer.claim);
      if (verdict.outcome === "followed" || verdict.outcome === "stepped_down") return true;
    }
    return false;
  }

  /** The lease ran out for this engine and it is first in line: claim the next term (after asking the others once more). */
  async #tryClaim(groupId: string): Promise<void> {
    const identity = this.#options.engine?.identity;
    if (identity === undefined || this.#claiming.has(groupId)) return;
    this.#claiming.add(groupId);
    try {
      if (await this.#probe(groupId)) return;
      const state = this.#store.state(groupId);
      const link = this.#store.link(groupId);
      if (state === null || state.deleted || link === null || link.closedReason !== undefined || this.isHome(state)) return;
      const takeover = takeoverOf(state.settings);
      if (takeover.mode !== "automatic" || !claimOrder(state).includes(identity.id)) return;
      if (this.#now - this.#lastHeard(groupId) < takeover.leaseSeconds * 1000 + this.#margin(takeover.leaseSeconds * 1000)) return;
      const accountId = link.localAccountId;
      const written = this.#store.append(groupId, (current, head) => current === null || current.deleted || current.term !== state.term || head !== state.headSeq ? [] : [{
        eventId: `term-${state.term + 1}-${identity.id.slice(4, 16)}`, author: { kind: "system" }, at: this.#now,
        event: { type: "home.term", body: { term: state.term + 1, home: { id: identity.id, publicKey: identity.publicKey, links: this.#myLinks() }, previous: state.settings.home ?? "", basedOn: { seq: head, eventId: current.headEventId }, lease: { seconds: takeover.leaseSeconds }, reason: "lease_expired" } } }]);
      if (written.length === 0) return;
      if (eventRejection(state, written[0]!) !== null) { this.#store.truncateAfter(groupId, state.headSeq); return; }
      this.#emit(accountId, written);
      this.#becomeHome(accountId, groupId);
      this.#announce(groupId, written[0]!, link);
    } finally { this.#claiming.delete(groupId); }
  }
  readonly #claiming = new Set<string>();

  /** Tells the old home and every engine this one can reach that a new term began; repeated until each answered or connected. */
  #announce(groupId: string, claim: GroupEvent, previous: ReplicaLink | null): void {
    const state = this.#store.state(groupId);
    if (state === null) return;
    const targets = new Map<string, { publicKey: string | undefined; origin: string; certPin: string | undefined; relayUrl: string | undefined; relayCertPin: string | undefined; tries: number; next: number }>();
    for (const peer of this.#peers(state)) targets.set(peer.engineId, { publicKey: peer.publicKey, origin: peer.origin, certPin: peer.certPin, relayUrl: peer.relayUrl, relayCertPin: peer.relayCertPin, tries: 0, next: 0 });
    if (previous !== null && previous.homeEngineId !== this.engineId) {
      targets.set(previous.homeEngineId, { publicKey: previous.homePublicKey, origin: previous.homeOrigin, certPin: previous.homeCertPin ?? undefined, relayUrl: previous.homeRelayUrl ?? undefined, relayCertPin: previous.homeRelayCertPin ?? undefined, tries: 0, next: 0 });
    }
    this.#notices.set(groupId, { claim, targets });
    this.#retryNotices(groupId);
  }
  #retryNotices(groupId: string): void {
    const pending = this.#notices.get(groupId);
    if (pending === undefined || this.#manager === null) return;
    for (const [engineId, target] of [...pending.targets]) {
      if (this.#engineConnected(groupId, engineId) || target.tries >= 200) { pending.targets.delete(engineId); continue; }
      if (target.next > Date.now()) continue; // retry pacing is wall time: the lease clock may be injected
      target.tries += 1;
      target.next = Date.now() + Math.max(this.#timing.heartbeatMs, 250);
      void this.#manager.peerCall(groupId, {
        engineId,
        ...(target.publicKey === undefined ? {} : { publicKey: target.publicKey }),
        origin: target.origin,
        certPin: target.certPin,
        ...(target.relayUrl === undefined ? {} : { relayUrl: target.relayUrl }),
        ...(target.relayCertPin === undefined ? {} : { relayCertPin: target.relayCertPin }),
      }, "POST", "/claim-notice", { claim: pending.claim })
        .then(answer => { if (answer !== null) pending.targets.delete(engineId); }).catch(() => undefined);
    }
    if (pending.targets.size === 0) this.#notices.delete(groupId);
  }

  /** The home this copy follows says it no longer sequences the group: look for the claim that replaced it (a manual move is re-wired by a client instead). */
  async homeMovedAway(groupId: string): Promise<void> { try { await this.#probe(groupId); } catch { /* the link stays refused: a client re-wires */ } }

  /** `GET /groups/:id/term` (any engine holding the group): the term this copy follows and the claim that made it. */
  linkTerm(groupId: string): { term: number; home: string | null; headSeq: number; claim?: GroupEvent } {
    const state = this.#store.state(groupId);
    if (state === null || state.deleted) throw new GroupError("not_found", "group_not_found", "Group not found.");
    const claim = this.#store.homeClaimEvent(groupId);
    return { term: state.term, home: state.settings.home, headSeq: state.headSeq, ...(claim === null ? {} : { claim }) };
  }
  /** `POST /groups/:id/claim-notice`: a member engine presents a claim. The answer says what this engine did with it. */
  linkClaimNotice(groupId: string, input: { claim?: unknown }): { outcome: string; reason?: string } {
    if (typeof input.claim !== "object" || input.claim === null) throw new GroupError("invalid_request", "invalid_body", "claim must be an event.");
    return this.considerClaim(groupId, input.claim as GroupEvent);
  }

  /**
   * A higher claim reached this engine (a notice, a probe, a stream frame, a join). Verified against the keys in this engine's own log; then
   * followed (a replica) or obeyed (a home steps down). `stale`: this copy already follows that term or a better one.
   */
  considerClaim(groupId: string, claim: GroupEvent): { outcome: "followed" | "stepped_down" | "stale" | "refused"; reason?: string } {
    const refuse = (reason: string): { outcome: "refused"; reason: string } => ({ outcome: "refused", reason });
    const state = this.#store.state(groupId);
    if (state === null || state.deleted || this.engineId === undefined) return refuse("group_not_found");
    if (typeof claim !== "object" || claim === null || claim.groupId !== groupId || (claim.type !== "home.term" && !(claim.type === "home.moved" && claim.body.forced === true && claim.body.term !== undefined))) return refuse("not_a_claim");
    const c = claimOf(claim);
    if (c === null || typeof claim.sig !== "string" || claim.author.kind !== "system") return refuse("not_a_claim");
    const signer = claim.type === "home.term" ? claim.body.home.id : claim.body.to.id;
    const key = state.engines[signer];
    if (key === undefined || !verifyEvent(key, claim)) return refuse("bad_signature");
    if (!claimBeats(c, { term: state.term, basedOnSeq: state.termBasedOnSeq, home: state.settings.home ?? "" })) return { outcome: "stale" };
    if (c.home === this.engineId) return { outcome: "stale" };
    // The claim must continue a log this copy shares, and be valid as the next event of it.
    const b = c.basedOnSeq;
    const events = this.#store.events(groupId, 0);
    if (b <= state.headSeq) {
      const mine = events.find(event => event.seq === b);
      const expected = claim.type === "home.term" ? claim.body.basedOn.eventId : mine?.eventId;
      if (mine === undefined || mine.eventId !== expected) return refuse("diverged");
    }
    if (claim.type === "home.term") {
      const at = b <= state.headSeq ? foldGroup(events.filter(event => event.seq <= b)) : state;
      const why = at === null ? "group_not_found" : termClaimRejection(at, claim.body);
      if (why !== null && !(b > state.headSeq && (why === "not_log_head" || why === "invalid_term"))) return refuse(why);
    }
    const now = this.#now;
    if (this.isHome(state)) {
      // A connected engine cannot honestly claim: this home heard it within the lease.
      const beat = this.#presence.get(groupId)?.get(c.home)?.lastBeat;
      if (beat !== undefined && now - beat < takeoverOf(state.settings).leaseSeconds * 1000 && claim.type === "home.term") return refuse("lease_live");
      return this.#stepDown(groupId, state, claim, c) ? { outcome: "stepped_down" } : refuse("no_origin");
    }
    return this.#follow(groupId, state, claim, c) ? { outcome: "followed" } : refuse("no_origin");
  }

  /** The address and pin (and optional C3 relay) of a claimant, from its claim or the log. */
  #claimantLink(state: GroupState, claim: GroupEvent, id: string): { origin: string; certPin: string | null; relayUrl?: string; relayCertPin?: string } | null {
    const fromClaim = claim.type === "home.term" ? claim.body.home.links : claim.type === "home.moved" ? claim.body.to.links : undefined;
    const links = fromClaim ?? state.engineLinks?.[id] ?? [];
    const mine = this.engineId === undefined ? null : personOfEngine(state, this.engineId);
    const relay = links.find(item => item.scope === "relay");
    const direct = links.find(item => item.scope === "public") ?? (mine !== null && personOfEngine(state, id) === mine ? links.find(item => item.scope === "person") : undefined);
    if (direct !== undefined) {
      const pin = direct.certPin === undefined ? null : normalizeCertPin(direct.certPin);
      if (pin !== null) {
        return {
          origin: direct.origin, certPin: pin,
          ...(relay === undefined ? {} : { relayUrl: relay.origin, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) }),
        };
      }
    }
    if (relay !== undefined) {
      return { origin: p2pOriginOf(id), certPin: null, relayUrl: relay.origin, ...(relay.certPin === undefined ? {} : { relayCertPin: relay.certPin }) };
    }
    return null;
  }

  /** A replica follows a better claim: its link now points at the claimant; the join exchange rolls back what the claim's log does not contain. */
  #follow(groupId: string, state: GroupState, claim: GroupEvent, c: { home: string }): boolean {
    const link = this.#store.link(groupId);
    const where = this.#claimantLink(state, claim, c.home);
    if (link === null || where === null) return false;
    const keyOf = state.engines[c.home]!;
    if (link.homeEngineId !== c.home) {
      // The old home, if this engine still reaches it, learns of the claim from here too.
      this.#store.putLink({
        ...link, homeEngineId: c.home, homePublicKey: keyOf, homeOrigin: where.origin, homeCertPin: where.certPin,
        homeRelayUrl: where.relayUrl ?? null, homeRelayCertPin: where.relayCertPin ?? null,
      });
      void this.#manager?.peerCall(groupId, {
        engineId: link.homeEngineId, publicKey: link.homePublicKey, origin: link.homeOrigin, certPin: link.homeCertPin ?? undefined,
        ...(link.homeRelayUrl ? { relayUrl: link.homeRelayUrl } : {}),
        ...(link.homeRelayCertPin ? { relayCertPin: link.homeRelayCertPin } : {}),
      }, "POST", "/claim-notice", { claim }).catch(() => undefined);
    }
    this.#heard.set(groupId, this.#now);
    this.#manager?.start(groupId);
    this.#options.activity?.(link.localAccountId, { type: "group.changed", groupId });
    return true;
  }

  /** The home stops sequencing: the group moves on without it. Nothing it logged is dropped here; its tail is offered when it connects to the claimant. */
  #stepDown(groupId: string, state: GroupState, claim: GroupEvent, c: { home: string }): boolean {
    const accountId = this.#store.creatorOf(groupId);
    const where = this.#claimantLink(state, claim, c.home);
    if (accountId === null || where === null) return false;
    this.#live(groupId, { type: "term.changed", groupId, claim });
    for (const entry of this.#presence.get(groupId)?.values() ?? []) { for (const close of [...entry.streams]) close(); entry.streams.clear(); }
    this.#store.revokeLinkTokens(groupId, null, this.#now);
    this.#presence.delete(groupId);
    for (const [key, open] of [...this.#remoteOpen]) if (open.groupId === groupId) this.#remoteOpen.delete(key);
    this.#notices.delete(groupId);
    this.#store.putLink({
      groupId, localAccountId: accountId, homeEngineId: c.home, homePublicKey: state.engines[c.home]!, homeOrigin: where.origin, homeCertPin: where.certPin,
      homeRelayUrl: where.relayUrl ?? null, homeRelayCertPin: where.relayCertPin ?? null, createdAt: this.#now,
    });
    this.#heard.set(groupId, this.#now);
    this.#manager?.start(groupId);
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    return true;
  }

  /** Events held aside by a rollback, for the link manager to offer to the new home. */
  asideOf(groupId: string): GroupEvent[] {
    // Own posts the rollback put back in the outbox are in here too: offered first, so the home records them as a re-sequenced tail (the outbox then gets `replayed`).
    return this.#store.aside(groupId);
  }
  asideAnswered(groupId: string, results: ReadonlyArray<{ eventId: string; status: string }>): void { this.#store.dropAside(groupId, results.map(result => result.eventId)); this.linkChanged(groupId); }

  /**
   * `POST /groups/:id/tail`: events of an earlier term, offered by any member engine (the old home, or a replica that rolled them back). Each is judged exactly as
   * a proposal of its author's engine would be (signature, authority against the group as it is now, body, idempotency on eventId) and sequenced here
   * keeping its eventId, or dropped with a reason. The outcome is one `tail.resolved` event.
   */
  linkTail(groupId: string, engineId: string, raw: unknown[]): ProposalResult[] {
    const state = this.#homeGroup(groupId);
    const items = raw.slice(0, 64).filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null).sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
    const results: ProposalResult[] = [];
    for (const item of items) {
      const author = item.author as { engineId?: string } | undefined;
      const authorEngine = author?.engineId ?? this.#store.state(groupId)?.originEngineId ?? "";
      try { results.push(this.#proposeOne(groupId, authorEngine, item, { tail: true })); }
      catch (error) {
        if (!(error instanceof GroupError)) throw error;
        results.push({ eventId: typeof item.eventId === "string" ? item.eventId : "", status: "rejected", reason: error.reason });
      }
    }
    const dropped = results.filter(result => result.status === "rejected");
    const resequenced = results.filter(result => result.status === "logged").length;
    const accountId = this.#store.creatorOf(groupId);
    if (results.length > 0 && (resequenced > 0 || dropped.length > 0)) {
      const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : [{ eventId: `tail-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now,
        event: { type: "tail.resolved", body: { term: current.term, from: engineId, resequenced, dropped: dropped.slice(0, 50).map(result => ({ eventId: result.eventId, reason: result.reason ?? "rejected" })), droppedCount: dropped.length } } }]);
      if (accountId !== null) this.#emit(accountId, written);
    }
    void state;
    return results;
  }

  #requireAdmin(state: GroupState, accountId: string): void {
    if (humanHolder(state.members, accountId)?.role !== "admin") throw new GroupError("not_granted", "not_admin", "Only an admin of the group can do this.");
  }

  // ---- files (G4) -------------------------------------------------------------------------------------------------------------

  #blobStore(): import("./blobs.ts").GroupBlobs {
    const blobs = this.#store.blobs();
    if (blobs === null) throw new GroupError("unavailable", "blobs_unavailable", "This engine has no place to keep group files.");
    return blobs;
  }

  /** The group a blob request is about, when the caller may see it: a human member (account door) or a member engine holding the group's link token (engine door). Anyone else gets `not_found`. */
  #blobGroup(who: BlobWho, groupId: string): GroupState {
    if (who.kind === "account") {
      const state = this.#own(who.accountId, groupId);
      if (!hasHuman(state, who.accountId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
      return state;
    }
    const state = GROUP_ID.test(groupId) ? this.#store.state(groupId) : null;
    if (state === null || state.deleted) throw new GroupError("not_found", "group_not_found", "Group not found.");
    return state;
  }

  /** What the log says of a blob: the attachment as a message carries it, whether every message that carried it had it removed, and the newest `at` of a live message. */
  #reference(groupId: string, sha256: string): { facts: BlobFacts; removed: boolean; latestAt: number } | null {
    const messages = this.#store.messagesWithBlob(groupId, sha256);
    const last = messages[messages.length - 1];
    if (last === undefined) return null;
    const attachment = last.body.attachments!.find(item => item.sha256 === sha256)!;
    const live = messages.filter(message => this.#store.byEventId(groupId, removalEventId(message.seq, sha256)) === null);
    return { facts: { sha256, size: attachment.size, mediaType: attachment.mediaType, kind: attachment.kind, ...(attachment.width === undefined ? {} : { width: attachment.width }), ...(attachment.height === undefined ? {} : { height: attachment.height }) },
      removed: live.length === 0, latestAt: Math.max(...(live.length === 0 ? messages : live).map(message => message.at)) };
  }

  /**
   * G5: what a member engine of another person may take. A blob only messages from before that person joined carry (history `from_join`) is not theirs;
   * each blob counts once a day against the engine's daily bytes, so a member cannot drain the home.
   */
  #engineBlobCheck(who: BlobWho, state: GroupState, groupId: string, sha256: string, charge: number | null): void {
    const record = who.kind === "engine" ? this.#store.memberEngine(groupId, who.engineId) : { foreignPerson: true, visibleFromSeq: this.#visibleFrom(groupId, who.accountId) };
    if (record === null || !record.foreignPerson) return;
    const messages = this.#store.messagesWithBlob(groupId, sha256);
    if (messages.length > 0 && !messages.some(message => message.seq >= record.visibleFromSeq)) throw new GroupError("not_found", "blob_not_found", "No such blob in this group.");
    if (charge !== null && who.kind === "engine") {
      const limit = Math.max(this.#options.blobDailyBytes ?? 256 * 1024 * 1024, filesOf(state.settings).maxFileBytes);
      if (!this.#store.chargeBlob(dayOf(this.#now), groupId, who.engineId, sha256, charge, limit)) throw new GroupError("unavailable", "blob_quota_exceeded", "This engine has fetched as much as it may from this group today; the rest can be fetched tomorrow.");
    }
  }

  blobStatus(who: BlobWho, groupId: string, sha256: string): BlobStatus {
    this.#engineBlobCheck(who, this.#blobGroup(who, groupId), groupId, sha256, null);
    const blobs = this.#blobStore();
    const facts = blobs.facts(groupId, sha256);
    if (facts !== null) return { sha256, state: "held", facts };
    const row = blobs.row(groupId, sha256);
    if (row !== null && row.state !== "held") return { sha256, state: row.state };
    const received = blobs.partial(groupId, sha256);
    if (received > 0) return { sha256, state: "partial", received };
    const known = this.#reference(groupId, sha256);
    if (known === null) return { sha256, state: "absent" };
    return known.removed ? { sha256, state: "removed" } : { sha256, state: "remote", facts: known.facts };
  }

  /** One range of an upload (see blob-http.ts). Size, quota, offset and hash refusals are {@link GroupError}s with their own reasons. */
  async blobReceive(who: BlobWho, groupId: string, sha256: string, input: { start: number; total: number; body: ReadableStream<Uint8Array> | null }): Promise<ReceiveResult> {
    const state = this.#blobGroup(who, groupId);
    const files = filesOf(state.settings);
    return await this.#blobStore().receive(groupId, sha256, { ...input, limits: { maxFileBytes: files.maxFileBytes, quotaBytes: files.quotaBytes } });
  }

  /** The held blob, fetched from the home first when this engine only knows its metadata (a replica caches on first read). */
  async blobFile(who: BlobWho, groupId: string, sha256: string): Promise<{ facts: BlobFacts; path: string }> {
    const state = this.#blobGroup(who, groupId);
    const blobs = this.#blobStore();
    const held = blobs.facts(groupId, sha256);
    this.#engineBlobCheck(who, state, groupId, sha256, held?.size ?? null);
    if (held !== null) return { facts: held, path: blobs.path(groupId, sha256) };
    const row = blobs.row(groupId, sha256);
    if (row !== null && row.state === "removed") throw new GroupError("not_found", "blob_removed", "This file was removed.");
    if (row !== null && row.state === "expired") throw new GroupError("not_found", "blob_expired", "This file expired under the group's retention setting.");
    const known = this.#reference(groupId, sha256);
    if (known === null) throw new GroupError("not_found", "blob_not_found", "No such blob in this group.");
    if (known.removed) throw new GroupError("not_found", "blob_removed", "This file was removed.");
    // A replica fetches from the home on first read; an engine asked by another engine, or a home that lost it, has nothing to fetch from.
    if (who.kind === "engine" || this.isHome(state) || this.#manager === null) throw new GroupError("not_found", "blob_unavailable", "This engine does not hold the file and cannot get it.");
    await this.#fetchFromHome(groupId, sha256, known.facts.size);
    const fetched = blobs.facts(groupId, sha256);
    if (fetched === null) throw new GroupError("unavailable", "blob_unavailable", "The file could not be fetched from the group's home right now; try again when it is reachable.");
    return { facts: fetched, path: blobs.path(groupId, sha256) };
  }

  readonly #fetching = new Map<string, Promise<void>>();
  async #fetchFromHome(groupId: string, sha256: string, size: number): Promise<void> {
    const key = `${groupId}/${sha256}`;
    let task = this.#fetching.get(key);
    if (task === undefined) {
      task = (async () => {
        try { await this.#manager!.fetchBlob(groupId, sha256, size); }
        catch (error) { throw error instanceof GroupError ? error : new GroupError("unavailable", "blob_unavailable", "The file could not be fetched from the group's home right now; try again when it is reachable."); }
      })().finally(() => { this.#fetching.delete(key); });
      this.#fetching.set(key, task);
    }
    await task;
  }

  /** Makes sure this engine holds the blob of an attachment, waiting at most `waitMs` for a replica's fetch. False when it does not (the caller says the file is not available). */
  async ensureBlob(groupId: string, attachment: Attachment, waitMs: number): Promise<boolean> {
    const blobs = this.#store.blobs();
    if (blobs === null) return false;
    if (blobs.facts(groupId, attachment.sha256) !== null) return true;
    const state = this.#store.state(groupId);
    if (state === null || this.isHome(state) || this.#manager === null) return false;
    try {
      await Promise.race([this.#fetchFromHome(groupId, attachment.sha256, attachment.size), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("timeout")), waitMs); (timer as { unref?: () => void }).unref?.(); })]);
    } catch { return false; }
    return blobs.facts(groupId, attachment.sha256) !== null;
  }

  /** The blobs a post names, read from this engine's store (the engine's own sniffing is what the event records). */
  #resolveAttachments(groupId: string, inputs: readonly AttachmentInput[]): Attachment[] {
    if (inputs.length === 0) return [];
    const blobs = this.#blobStore();
    return inputs.map(input => {
      const facts = blobs.facts(groupId, input.sha256);
      if (facts === null) throw new GroupError("invalid_request", "blob_missing", `Upload the file to this engine first: PUT /groups/${groupId}/blobs/${input.sha256}.`);
      return attachmentOf(input, facts);
    });
  }

  /** Parses the `attachments` of a post request body. */
  static parseAttachments(value: unknown): AttachmentInput[] { return parsePostedAttachments(value); }

  /** G6: a `message.expired` checkpoint folded here (home or replica): the bodies are tombstoned in this engine's log and the blobs only they named are deleted. */
  #onExpired(event: Extract<GroupEvent, { type: "message.expired" }>): void {
    const group = this.#store.state(event.groupId);
    if (group === null || eventRejection({ ...group, headSeq: event.seq - 1, settings: group.settings }, event) !== null) return;
    const { blobs } = this.#store.expireMessages(event.groupId, event.body.upToSeq);
    for (const sha of blobs) { try { if (!this.#stillCarried(event.groupId, sha)) this.#store.blobs()?.remove(event.groupId, sha, "expired"); } catch { /* best effort */ } }
  }

  /**
   * G6: the home checkpoints message retention: every message older than the group's retention is tombstoned on every replica with ONE signed
   * `message.expired { upToSeq }` (bodies and inline thumbs gone, hashes kept). A file's retention is the stricter of the file setting and this one (`sweepFiles`).
   */
  sweepMessages(now: number = this.#now): { checkpoints: number } {
    let checkpoints = 0;
    for (const groupId of this.#store.allOpenGroupIds()) {
      const state = this.#store.state(groupId);
      if (state === null || state.deleted || !this.isHome(state)) continue;
      const retention = messageRetentionOf(state.settings);
      const ms = RETENTION_MS[retention];
      if (ms === null) continue;
      const upToSeq = this.#store.maxMessageSeqBefore(groupId, now - ms);
      if (upToSeq <= state.expiredUpTo) continue;
      const written = this.#store.append(groupId, current => current === null || current.deleted || upToSeq <= current.expiredUpTo ? [] : [{ eventId: `exp-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "message.expired", body: { upToSeq, cutoff: now - ms, retention } } }]);
      const creator = this.#store.creatorOf(groupId);
      if (written.length > 0 && creator !== null) { this.#emit(creator, written); checkpoints += 1; }
    }
    return { checkpoints };
  }

  /** Whether any message that is not removed still carries the blob. */
  #stillCarried(groupId: string, sha256: string): boolean {
    const known = this.#reference(groupId, sha256);
    return known !== null && !known.removed;
  }
  #onFileRemoved(event: Extract<GroupEvent, { type: "file.removed" }>): void {
    // G5: a replica deletes a blob only for a removal its author had the right to make (the poster, the poster's owner or an admin).
    const group = this.#store.state(event.groupId);
    if (group !== null && fileRemovalRejection(group, this.#store.event(event.groupId, event.body.messageSeq), false, event) !== null) return;
    try { if (!this.#stillCarried(event.groupId, event.body.sha256)) this.#store.blobs()?.remove(event.groupId, event.body.sha256, "removed"); } catch { /* best effort across engines */ }
  }

  /**
   * Removes an attachment from a message (`file.removed`): by its poster (for an Agent's message, the Agent's owner) or an admin. The home logs it
   * and every replica deletes the blob when it folds the event. On a member engine the removal is a signed proposal to the home (`pending`).
   */
  removeFile(accountId: string, groupId: string, messageSeq: number, sha256: string): { eventId: string; state: "removed" | "pending"; replayed: boolean } {
    const state = this.#own(accountId, groupId);
    if (!Number.isSafeInteger(messageSeq) || messageSeq < 1 || !/^[0-9a-f]{64}$/u.test(sha256)) throw new GroupError("invalid_request", "invalid_body", "messageSeq and sha256 name the attachment to remove.");
    const eventId = removalEventId(messageSeq, sha256);
    if (this.#store.byEventId(groupId, eventId) !== null) return { eventId, state: "removed", replayed: true };
    if (this.#store.outbox(groupId).some(item => item.eventId === eventId)) return { eventId, state: "pending", replayed: true };
    const author = this.#human(accountId);
    const body = { sha256, messageSeq };
    const refusal = fileRemovalRejection(state, this.#store.event(groupId, messageSeq), false, { author, body });
    if (refusal !== null) {
      throw new GroupError(refusal === "not_member" || refusal === "not_poster" ? "not_granted" : refusal === "attachment_not_found" ? "not_found" : "invalid_request", refusal,
        refusal === "not_poster" ? "Only the person who posted the file, its Agent's owner, or an admin can remove it." : refusal === "attachment_not_found" ? "That message has no such attachment." : refusal === "not_member" ? "You are not a member of this group." : "The removal was refused.");
    }
    if (!this.isHome(state)) {
      const identity = this.#options.engine?.identity;
      if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
      this.#store.enqueue({ groupId, eventId, type: "file.removed", author, body, at: this.#now, sig: signEvent(identity, { groupId, eventId, type: "file.removed", body, author }) });
      this.#options.activity?.(accountId, { type: "group.changed", groupId });
      this.#manager?.kick(groupId);
      return { eventId, state: "pending", replayed: false };
    }
    const written = this.#store.append(groupId, current => current === null || current.deleted ? [] : [{ eventId, author, at: this.#now, event: { type: "file.removed", body } }]);
    this.#emit(accountId, written);
    return { eventId, state: "removed", replayed: false };
  }

  /**
   * The retention sweeper. A blob expires (its bytes go, a tombstone stays) when the newest message that still carries it is older than the group's
   * retention; an upload no message ever referenced goes after a day; partial uploads nobody continued go after a day.
   */
  sweepFiles(now: number = this.#now): { expired: number; orphans: number; partials: number } {
    const blobs = this.#store.blobs();
    const out = { expired: 0, orphans: 0, partials: 0 };
    if (blobs === null) return out;
    for (const groupId of this.#store.allOpenGroupIds()) {
      const state = this.#store.state(groupId);
      if (state === null || state.deleted) continue;
      // A file lives no longer than the stricter of the file retention and the message retention.
      const limits = [RETENTION_MS[filesOf(state.settings).retention], RETENTION_MS[messageRetentionOf(state.settings)]].filter((ms): ms is number => ms !== null);
      const retention = limits.length === 0 ? null : Math.min(...limits);
      for (const blob of blobs.held(groupId)) {
        const known = this.#reference(groupId, blob.sha256);
        if (known === null) { if (now - blob.storedAt > ORPHAN_GRACE_MS) { blobs.forget(groupId, blob.sha256); out.orphans += 1; } continue; }
        if (known.removed) { blobs.remove(groupId, blob.sha256, "removed"); continue; }
        if (retention !== null && now - known.latestAt > retention) { blobs.remove(groupId, blob.sha256, "expired"); out.expired += 1; }
      }
      out.partials += blobs.sweepPartials(groupId, ORPHAN_GRACE_MS);
    }
    return out;
  }

  // ---- other people: invitations (G5) ------------------------------------------------------------------------------------------------

  /** The home, for an admin of the group. */
  #adminHome(accountId: string, groupId: string): GroupState {
    const state = this.#own(accountId, groupId);
    this.#requireHome(state);
    this.#requireAdmin(state, accountId);
    return state;
  }

  /**
   * An admin invites a person: the home logs `member.invited` (no secret) and answers ONE copyable code that carries its public address, certificate
   * pin, engine key, the group, the invitation and a one-time secret. `viaRelay`: a relay the invited engine reaches this one through, when it has none itself. Refused when this home has no public address other people can reach.
   */
  createInvitation(accountId: string, groupId: string, input: { note?: unknown; expiresInDays?: unknown; reusable?: unknown; rotate?: unknown }, viaRelay?: string): { invitationId: string; code: string; expiresAt: number } {
    const state = this.#adminHome(accountId, groupId);
    const identity = this.#options.engine?.identity;
    const relayLink = this.#options.engine?.relayLink ?? (viaRelay === undefined ? undefined : { url: viaRelay });
    const listener = this.#options.engine?.publicLink;
    const publicLink = listener !== undefined && advertiseDirectOrigin(listener.origin, relayLink !== undefined) ? listener : undefined;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity.");
    const hasPublic = publicLink !== undefined && publicLink.certPin !== undefined;
    if (!hasPublic && relayLink === undefined) {
      throw new GroupError("unavailable", "no_public_origin", "This group's home has no public address or P2P relay that other people's engines can reach, so it cannot invite other people. Turn on A2A sharing or configure a P2P relay first.");
    }
    if (input.reusable !== undefined && typeof input.reusable !== "boolean") throw new GroupError("invalid_request", "invalid_reusable", "reusable must be a boolean.");
    if (input.rotate !== undefined && typeof input.rotate !== "boolean") throw new GroupError("invalid_request", "invalid_rotate", "rotate must be a boolean.");
    const reusable = input.reusable === true;
    const rotate = input.rotate === true;
    let note: string | undefined;
    if (input.note !== undefined) {
      if (typeof input.note !== "string") throw new GroupError("invalid_request", "invalid_note", "note must be a string.");
      note = input.note.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
      if (Array.from(note).length > INVITATION_LIMITS.noteMaxChars) throw new GroupError("invalid_request", "invalid_note", `note has at most ${INVITATION_LIMITS.noteMaxChars} characters.`);
      if (note === "") note = undefined;
    }
    const by = this.#human(accountId);
    if (reusable && rotate) {
      const toRevoke = state.invitations.filter(item => item.reusable === true && item.state === "open");
      if (toRevoke.length > 0) {
        const written = this.#store.append(groupId, () => toRevoke.map(item => ({
          eventId: `revoke-${item.invitationId}`, author: by, at: this.#now, event: { type: "invitation.revoked" as const, body: { invitationId: item.invitationId, by } },
        })));
        this.#emit(accountId, written);
      }
      this.#options.cardSecrets?.delete(groupId);
    } else if (reusable && !rotate) {
      const storedSecret = this.#options.cardSecrets?.get(groupId) ?? null;
      const existing = storedSecret === null ? undefined : state.invitations.find(item => {
        if (item.reusable !== true || item.state !== "open" || this.#now > item.expiresAt) return false;
        const stored = this.#store.invitationSecret(item.invitationId, groupId);
        return stored !== null && secretMatches(storedSecret, stored.digest);
      });
      if (existing !== undefined && storedSecret !== null) {
        const code = encodeInvitationCode({
          origin: hasPublic ? publicLink!.origin : p2pOriginOf(identity.id),
          ...(hasPublic ? { certPin: publicLink!.certPin! } : {}),
          ...(relayLink === undefined ? {} : { relayUrl: relayLink.url, ...(relayLink.certPin === undefined ? {} : { relayCertPin: relayLink.certPin }) }),
          engineId: identity.id, publicKey: identity.publicKey, groupId, invitationId: existing.invitationId, secret: storedSecret,
        });
        return { invitationId: existing.invitationId, code, expiresAt: existing.expiresAt };
      }
    }
    const expiresAt = expiryOf(this.#now, input.expiresInDays, reusable);
    const invitationId = newInvitationId();
    const secret = newInvitationSecret();
    const written = this.#store.append(groupId, current => {
      const live = current ?? state;
      const body = { invitationId, invitedBy: by, expiresAt, ...(note === undefined ? {} : { note }), ...(reusable ? { reusable: true } : {}) };
      const refusal = eventRejection(live, { type: "member.invited", body, author: by });
      if (refusal !== null) throw new GroupError(refusal === "invitation_limit" ? "revision_conflict" : "not_granted", refusal, refusal === "invitation_limit" ? `At most ${INVITATION_LIMITS.openMax} invitations can be open at once; revoke one first.` : "You cannot invite people to this group.");
      return [{ eventId: `invite-${invitationId}`, author: by, at: this.#now, event: { type: "member.invited", body } }];
    });
    this.#store.putInvitationSecret(invitationId, groupId, digestSecret(secret), this.#now);
    if (reusable) this.#options.cardSecrets?.put(groupId, secret);
    this.#emit(accountId, written);
    const code = encodeInvitationCode({
      origin: hasPublic ? publicLink!.origin : p2pOriginOf(identity.id),
      ...(hasPublic ? { certPin: publicLink!.certPin! } : {}),
      ...(relayLink === undefined ? {} : { relayUrl: relayLink.url, ...(relayLink.certPin === undefined ? {} : { relayCertPin: relayLink.certPin }) }),
      engineId: identity.id, publicKey: identity.publicKey, groupId, invitationId, secret,
    });
    return { invitationId, code, expiresAt };
  }

  revokeInvitation(accountId: string, groupId: string, invitationId: string): { invitationId: string; state: "revoked" } {
    const state = this.#adminHome(accountId, groupId);
    const found = state.invitations.find(item => item.invitationId === invitationId);
    if (found === undefined) throw new GroupError("not_found", "invitation_not_found", "There is no such invitation in this group.");
    if (found.state === "revoked") return { invitationId, state: "revoked" };
    if (found.state !== "open") throw new GroupError("revision_conflict", `invitation_${found.state}`, `This invitation was already ${found.state}.`);
    const by = this.#human(accountId);
    const written = this.#store.append(groupId, () => [{ eventId: `revoke-${invitationId}`, author: by, at: this.#now, event: { type: "invitation.revoked", body: { invitationId, by } } }]);
    this.#emit(accountId, written);
    return { invitationId, state: "revoked" };
  }

  /** The invitation the presented secret opens (home side, no account): a wrong secret is `invitation_invalid` and counts; ten wrong ones lock it. */
  #invitationFor(groupId: string, input: { invitationId?: unknown; secret?: unknown }): { state: GroupState; invitation: GroupInvitation } {
    const state = this.#homeGroup(groupId);
    if (typeof input.invitationId !== "string" || !new RegExp(INVITATION_LIMITS.idPattern, "u").test(input.invitationId) || typeof input.secret !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(input.secret)) throw new GroupError("invalid_request", "invitation_invalid", "The invitation is not valid.");
    const stored = this.#store.invitationSecret(input.invitationId, groupId);
    const invitation = state.invitations.find(item => item.invitationId === input.invitationId);
    if (stored === null || invitation === undefined) throw new GroupError("not_granted", "invitation_invalid", "The invitation is not valid.");
    if (stored.failures >= INVITATION_LIMITS.failuresMax) throw new GroupError("not_granted", "invitation_locked", "Too many wrong attempts: this invitation is locked. Ask the group's admin for a new one.");
    if (!secretMatches(input.secret, stored.digest)) { this.#store.bumpInvitationFailures(input.invitationId); throw new GroupError("not_granted", "invitation_invalid", "The invitation is not valid."); }
    return { state, invitation };
  }
  #usableInvitation(groupId: string, input: { invitationId?: unknown; secret?: unknown }): { state: GroupState; invitation: GroupInvitation } {
    const found = this.#invitationFor(groupId, input);
    const refusal = invitationRefusal(found.invitation, this.#now);
    if (refusal !== null) throw new GroupError("not_granted", refusal.reason, refusal.message);
    return found;
  }

  /** What the invitation card shows, from the home, to someone who holds the secret. Nothing is joined. */
  invitationPreview(groupId: string, input: { invitationId?: unknown; secret?: unknown }): InvitationPreview {
    const { state, invitation } = this.#usableInvitation(groupId, input);
    const identity = this.#options.engine!.identity;
    const fingerprintOfEngine = (engineId: string | null | undefined): string | null => { const key = engineId === null || engineId === undefined ? undefined : engineId === identity.id ? identity.publicKey : state.engines[engineId]; return key === undefined ? null : fingerprintOf(key); };
    const inviter = humanHolder(state.members, invitation.invitedBy.accountId);
    const people = state.members.filter(member => member.ref.kind === "human").map(member => ({
      displayName: member.displayName, handle: member.handle, role: member.role, engineFingerprint: fingerprintOfEngine(member.ref.engineId ?? state.originEngineId),
      agents: state.members.filter(other => other.ref.kind === "agent" && accountsOf(member).includes(other.ref.ownerAccountId)).map(other => ({ name: other.displayName, handle: other.handle, kind: other.agentKind ?? "local" as const })),
    }));
    return {
      group: { groupId: state.groupId, name: state.name, routing: state.routing, memory: groupMemoryOf(state.settings), history: state.settings.history, files: filesOf(state.settings), chain: clampChain(state.settings.chain), peopleCount: people.length, agentCount: agentRefs(state).length },
      invitedBy: { displayName: inviter?.displayName ?? "the group's admin", handle: inviter?.handle ?? "", engineId: identity.id, engineFingerprint: identity.fingerprint },
      home: { engineId: identity.id, publicKey: identity.publicKey, engineFingerprint: identity.fingerprint },
      people, expiresAt: invitation.expiresAt, ...(invitation.note === undefined ? {} : { note: invitation.note }),
    };
  }

  /** The invitee declines: logged as `member.declined` unless the invitation is reusable. */
  invitationDecline(groupId: string, input: { invitationId?: unknown; secret?: unknown }): { invitationId: string; state: "declined" } {
    const { invitation } = this.#usableInvitation(groupId, input);
    if (invitation.reusable === true) return { invitationId: invitation.invitationId, state: "declined" };
    const written = this.#store.append(groupId, current => current === null || current.invitations.find(item => item.invitationId === invitation.invitationId)?.state !== "open" ? [] : [{ eventId: `decline-${invitation.invitationId}`, author: { kind: "system" }, at: this.#now, event: { type: "member.declined", body: { invitationId: invitation.invitationId } } }]);
    this.#emit(this.#store.creatorOf(groupId) ?? "", written);
    return { invitationId: invitation.invitationId, state: "declined" };
  }

  /**
   * The invitee's engine accepts: it presents the secret, its engine key, its person, the Agents it attests (local or QCA Agents of that person only) and
   * its signed consent. The home logs `member.joined` for the person in their own right and for each Agent (`via`), records the engine key the replica's
   * signatures are checked against, mints the link token and says from which seq the person may read (`from_join`: from their own join).
   */
  invitationJoin(groupId: string, input: Record<string, unknown>): { groupId: string; token: string; expiresAt: number; home: HomeDelivery; joinSeq: number; headSeq: number; history: GroupSettings["history"] } {
    const refuse = (reason: string, message: string, code: "invalid_request" | "not_granted" = "invalid_request"): never => { throw new GroupError(code, reason, message); };
    const { state } = this.#usableInvitation(groupId, input);
    const identity = this.#options.engine?.identity;
    const publicLink = this.#options.engine?.publicLink;
    const relayLink = this.#options.engine?.relayLink;
    if (identity === undefined || (publicLink === undefined && relayLink === undefined)) return refuse("no_public_origin", "This engine has no public address or P2P relay for group links.", "not_granted");
    const homeEndpoint = publicLink !== undefined
      ? { origin: publicLink.origin, ...(publicLink.certPin === undefined ? {} : { certPin: publicLink.certPin }), ...(relayLink === undefined ? {} : { relayUrl: relayLink.url, ...(relayLink.certPin === undefined ? {} : { relayCertPin: relayLink.certPin }) }) }
      : { origin: p2pOriginOf(identity.id), relayUrl: relayLink!.url, ...(relayLink!.certPin === undefined ? {} : { relayCertPin: relayLink!.certPin }) };
    // Nobody outside signs as this engine; its own people take {@link acceptInvitation} there.
    if ((input.engine as { id?: unknown } | undefined)?.id === identity.id) return refuse("same_engine", "That engine is this group's own home.");
    const before = this.#store.memberEngine(groupId, String((input.engine as { id?: unknown } | undefined)?.id));
    const stays = state.members.some(member => member.ref.engineId === (input.engine as { id?: unknown } | undefined)?.id);
    const { engineId, joinSeq } = this.#admit(groupId, state, input);
    // A second person of an engine must not take from the first what they already read there; that engine keeps the later limit for the second itself.
    const from = state.settings.history === "all" ? 0 : joinSeq;
    this.#store.putMemberEngine(groupId, engineId, { foreignPerson: true, visibleFromSeq: stays && before !== null ? Math.min(before.visibleFromSeq, from) : from }, this.#now);
    const grant = this.#mint(groupId, engineId, homeEndpoint, identity);
    return { groupId, token: grant.token, expiresAt: grant.expiresAt, home: grant.home, joinSeq, headSeq: this.#store.head(groupId), history: state.settings.history };
  }

  /** Checks what the invitee's engine says and signed, and logs the person and their Agents. */
  #admit(groupId: string, state: GroupState, input: Record<string, unknown>): { engineId: string; joinSeq: number } {
    const refuse = (reason: string, message: string, code: "invalid_request" | "not_granted" = "invalid_request"): never => { throw new GroupError(code, reason, message); };
    const engine = input.engine as { id?: unknown; publicKey?: unknown } | undefined;
    const account = input.account as { accountId?: unknown; displayName?: unknown } | undefined;
    if (!isEngineIdValue(engine?.id) || !isPublicKey(engine?.publicKey) || typeof account?.accountId !== "string" || typeof account.displayName !== "string") return refuse("invalid_join", "engine {id, publicKey} and account {accountId, displayName} are required.");
    if (state.engines[engine.id] !== undefined && state.engines[engine.id] !== engine.publicKey) return refuse("engine_key_mismatch", "That engine id is already known with another key.", "not_granted");
    const consent = input.consent as { statement?: unknown; signature?: unknown } | undefined;
    const statement = parseJoinStatement(consent?.statement);
    const invitationId = String(input.invitationId);
    if (statement === null || typeof consent?.signature !== "string" || statement.groupId !== groupId || statement.invitationId !== invitationId || statement.engineId !== engine.id || statement.accountId !== account.accountId) return refuse("invalid_consent", "The signed consent does not match this invitation, engine and account.");
    const signed: JoinConsent = { statement, signature: consent.signature };
    if (!verifyJoin(engine.publicKey, signed)) return refuse("invalid_consent", "The consent is not signed by that engine.", "not_granted");
    if (humanHolder(state.members, statement.accountId) !== undefined) return refuse("already_member", "That person is already a member of the group.", "not_granted");
    const attestations = Array.isArray(input.attestations) ? input.attestations as AgentAttestation[] : [];
    if (attestations.length > GROUP_LIMITS.agentsPerRequestMax || (attestations.length === 0 && !statement.humanOnly) || statement.agents.length !== attestations.length) return refuse("invalid_agents", "The attested Agents must be exactly the ones the consent lists (or the person joins as a human only).");
    const verified = attestations.map((attestation, index) => {
      const body = attestation?.body;
      if (typeof body !== "object" || body === null || typeof attestation.signature !== "string" || attestation.publicKey !== engine.publicKey || !isEngineIdValue(body.engineId) || body.engineId !== engine.id) return refuse("invalid_attestation", "Each Agent must be attested by the engine that joins.");
      if (body.ownerAccountId !== statement.accountId) return refuse("not_owner", "Only a person's own Agents can join with them: an Agent of another account is not theirs to add.", "not_granted");
      if (body.kind !== "local" && body.kind !== "qca" && body.kind !== "a2a") return refuse("not_owner", "Only a local Agent, a Qoder Cloud Agent or an imported A2A Agent of the person can be a member.", "not_granted");
      if (body.kind === "a2a" && this.#options.a2aMembers === false) return refuse("a2a_unsupported", "This group's home cannot take an imported A2A Agent as a member; ask its admin to update the engine.", "not_granted");
      if (!Number.isFinite(body.issuedAt) || !Number.isFinite(body.expiresAt) || this.#now > body.expiresAt || this.#now < body.issuedAt - 60_000) return refuse("attestation_expired", "An attestation has expired; accept again.");
      if (!verifySignature(engine.publicKey as string, attestationPayload(body), attestation.signature)) return refuse("bad_attestation", "An attestation is not signed by the joining engine.", "not_granted");
      if (!statement.agents.some(agent => sameAgent(agent, { ownerAccountId: body.ownerAccountId, agentId: body.agentId })) || typeof body.name !== "string" || typeof body.agentId !== "string") return refuse("invalid_attestation", `Agent ${index + 1} is not in the consent.`);
      return body;
    });
    const written = this.#store.append(groupId, (current, head) => {
      const live = current ?? state;
      const found = live.invitations.find(item => item.invitationId === invitationId);
      if (found === undefined || found.state !== "open") throw new GroupError("not_granted", `invitation_${found?.state ?? "invalid"}`, "This invitation was just used or withdrawn.");
      const taken = new Set(handlesOf(this.#store.events(groupId)).values());
      const handle = reserveHandle(taken, handleBase(statement.displayName, "Member"));
      taken.add(handle);
      const human: HumanRef = { kind: "human", accountId: statement.accountId, engineId: engine.id as string };
      const key: EngineKey = { id: engine.id as string, publicKey: engine.publicKey as string };
      const humanState: GroupState = { ...live, members: [...live.members, { ref: human, handle, displayName: statement.displayName, role: "member", via: [], aliases: [], own: true, joinedSeq: head + 1 }] };
      const plans = planAddAgents(humanState, taken, verified.map(body => ({ ref: { ownerAccountId: body.ownerAccountId, agentId: body.agentId }, name: body.name, ownerLabel: statement.displayName, kind: body.kind, engineId: key.id, engine: key })));
      const planned: NewEvent[] = [{ eventId: `join-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "member.joined", body: { member: human, role: "member", handle, displayName: statement.displayName, own: true, engine: key, consent: signed } } },
        ...plans.map((plan): NewEvent => ({ eventId: `join-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "member.joined", body: { member: agentMember(plan.member, key.id), role: "member", handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: human, engine: key, consent: signed } } }))];
      const changed = routingAfterMembership(live.routing, [...agentRefs(live), ...plans.map(plan => plan.member)]);
      if (changed !== null) planned.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
      // The fold is the one authority: every event is checked against the group as the earlier ones leave it.
      let sim: GroupState = live;
      for (const item of planned) {
        const refusal = eventRejection(sim, { type: item.event.type, body: item.event.body, author: item.author } as never);
        if (refusal !== null) throw new GroupError("not_granted", refusal, "The group cannot take this person.");
        sim = reduceGroup(sim, { groupId, seq: sim.headSeq + 1, eventId: item.eventId, author: item.author, at: item.at, ...item.event } as GroupEvent);
      }
      return planned;
    });
    const joinSeq = written[0]!.seq;
    // Before anybody is told: a person of this engine sees the group from here on.
    if (engine.id === this.engineId) this.#store.putLocalPerson(groupId, statement.accountId, state.settings.history === "all" ? 0 : joinSeq, this.#now);
    this.#emit(this.#store.creatorOf(groupId) ?? "", written);
    return { engineId: engine.id, joinSeq };
  }

  // ---- other people: the invitee's side (G5) ---------------------------------------------------------------------------------------

  /** One call to a home that is not (yet) this engine's link: pinned TLS or C3 key-dialed relay. */
  async #invitationCall(code: InvitationCodeBody, action: "preview" | "join" | "decline", body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (code.engineId === this.engineId && action !== "join") return { ...(action === "preview" ? this.invitationPreview(code.groupId, code) : this.invitationDecline(code.groupId, code)) };
    const link: ReplicaLink = {
      groupId: code.groupId, localAccountId: "", homeEngineId: code.engineId, homePublicKey: code.publicKey, homeOrigin: code.origin, homeCertPin: code.certPin ?? null,
      ...(code.relayUrl === undefined ? {} : { homeRelayUrl: code.relayUrl }),
      ...(code.relayCertPin === undefined ? {} : { homeRelayCertPin: code.relayCertPin }),
      createdAt: this.#now,
    };
    const fetcher = this.#options.transport !== undefined
      ? this.#options.transport(link)
      : (() => {
          if (isP2pOrigin(code.origin) || code.certPin === undefined) throw new GroupError("unavailable", "home_unreachable", "This invitation requires a P2P relay transport.");
          return createPinnedTlsFetch({ certPin: code.certPin, expectedOrigin: code.origin });
        })();
    let response: Response;
    try {
      response = await fetcher(`${code.origin}/api/group-link/v1/groups/${encodeURIComponent(code.groupId)}/invitation/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invitationId: code.invitationId, secret: code.secret, ...body }), signal: AbortSignal.timeout(20_000) });
    } catch { throw new GroupError("unavailable", "home_unreachable", "The group's home cannot be reached (it may be offline, or its address or certificate is not the one in the invitation). Try again when its admin is online."); }
    const answer = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok || answer === null) {
      const details = answer?.details as { reason?: unknown } | undefined;
      const reason = typeof details?.reason === "string" ? details.reason : `http_${response.status}`;
      const codeName = typeof answer?.code === "string" && (["invalid_request", "not_found", "not_granted", "revision_conflict", "unavailable", "idempotency_conflict"] as const).includes(answer.code as never) ? answer.code as GroupError["code"] : response.status >= 500 ? "unavailable" : "not_granted";
      throw new GroupError(codeName, reason, typeof answer?.message === "string" ? answer.message : "The group's home refused.");
    }
    return answer;
  }

  /** `POST /group-invitations/preview`: what the invitation card shows, read from the home; nothing is joined, nothing is stored. */
  async previewInvitation(accountId: string, input: { code: unknown }): Promise<InvitationCard> {
    const code = decodeInvitationCode(input.code);
    const label = this.#options.directory.accountLabel(accountId);
    const answer = await this.#invitationCall(code, "preview", {}) as unknown as InvitationPreview;
    if (answer.home?.engineId !== code.engineId || answer.home.publicKey !== code.publicKey) throw new GroupError("not_granted", "home_key_mismatch", "The home that answered is not the engine named in the invitation.");
    const state = this.#store.state(code.groupId);
    const joined = state === null ? this.#store.link(code.groupId) !== null : this.#hereAs(state, accountId);
    return {
      ...answer,
      invitation: { invitationId: code.invitationId, groupId: code.groupId },
      address: { origin: code.origin, ...(code.certPin === undefined ? {} : { certPin: code.certPin }), ...(code.relayUrl === undefined ? {} : { relayUrl: code.relayUrl }) },
      you: { accountId, displayName: label },
      alreadyMember: joined,
      standing: INVITATION_STANDING,
    };
  }

  /** `POST /group-invitations/decline`: the home logs `member.declined`; the code is dead. */
  async declineInvitation(_accountId: string, input: { code: unknown }): Promise<{ invitationId: string; state: "declined" }> {
    const code = decodeInvitationCode(input.code);
    await this.#invitationCall(code, "decline", {});
    return { invitationId: code.invitationId, state: "declined" };
  }

  /**
   * `POST /group-invitations/accept`: this person joins. The Agents named must be this account's own local, QCA or imported A2A Agents (another account's is
   * `not_owner`; an `a2a` one needs a home with `groupA2aMembers`, else `a2a_unsupported`). The home answers with this engine's link (address, token); the engine stores it and starts replicating.
   */
  async acceptInvitation(accountId: string, input: { code: unknown; agents: AgentRef[]; asHumanOnly?: boolean }): Promise<{ groupId: string; joinSeq: number; history: GroupSettings["history"]; home: HomeView; alreadyMember?: boolean }> {
    const identity = this.#options.engine?.identity;
    if (identity === undefined || this.#options.secrets === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine cannot hold group links.");
    const code = decodeInvitationCode(input.code);
    const local = code.engineId === identity.id;
    const held = this.#store.state(code.groupId), known = this.#store.link(code.groupId);
    if (held !== null && this.#hereAs(held, accountId)) throw new GroupError("revision_conflict", "already_member", "You are already a member of this group.");
    // Somebody else of this engine is in that group already: its copy and its link serve this person too.
    const shares = !local && held !== null && !held.deleted && known !== null && known.closedReason === undefined && known.homeEngineId === code.engineId;
    if (!local && !shares && (held !== null || known !== null)) throw new GroupError("revision_conflict", "already_member", "This engine already holds that group.");
    if (!this.#options.directory.accountEnabled(accountId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    const agents = dedupeAgents(input.agents);
    if (agents.length === 0 && input.asHumanOnly !== true) throw new GroupError("invalid_request", "choose_agents", "Choose the Agents that join with you, or join as a person only (asHumanOnly).");
    if (agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "member_limit", `At most ${GROUP_LIMITS.agentsPerRequestMax} Agents can join at once.`);
    const attestations = agents.map(ref => this.attest(accountId, ref));
    const statement = { groupId: code.groupId, invitationId: code.invitationId, engineId: identity.id, accountId, displayName: this.#options.directory.accountLabel(accountId), agents, humanOnly: agents.length === 0 };
    const consent = signJoin(identity, statement);
    const request = { engine: { id: identity.id, publicKey: identity.publicKey }, account: { accountId, displayName: statement.displayName }, attestations, consent };
    if (local) {
      const { state } = this.#usableInvitation(code.groupId, code);
      const { joinSeq } = this.#admit(code.groupId, state, { ...request, invitationId: code.invitationId });
      this.#store.markRead(code.groupId, accountId, joinSeq);
      return { groupId: code.groupId, joinSeq, history: state.settings.history, home: this.linkView(code.groupId) };
    }
    const answer = await this.#invitationCall(code, "join", request) as { token?: unknown; home?: HomeDelivery; joinSeq?: unknown; history?: unknown };
    const home = answer.home;
    if (home?.engineId !== code.engineId || home.publicKey !== code.publicKey || home.origin !== code.origin || typeof answer.token !== "string" || !/^vlg_[A-Za-z0-9_-]{43}$/u.test(answer.token) || typeof answer.joinSeq !== "number") {
      throw new GroupError("unavailable", "bad_home_answer", "The home's answer does not match the invitation; nothing was stored.");
    }
    if (shares) {
      this.#options.secrets.put(code.groupId, answer.token);
      this.#store.putLocalPerson(code.groupId, accountId, answer.history === "all" ? 0 : answer.joinSeq, this.#now);
      this.#store.markRead(code.groupId, accountId, answer.joinSeq);
      this.#changed(accountId, code.groupId);
      this.#manager?.pokeAll(); // the home hears at once that this person is there
      return { groupId: code.groupId, joinSeq: answer.joinSeq, history: answer.history === "all" ? "all" : "from_join", home: this.linkView(code.groupId) };
    }
    const pin = code.certPin === undefined ? null : (normalizeCertPin(code.certPin) ?? code.certPin);
    this.#store.putLink({
      groupId: code.groupId, localAccountId: accountId, homeEngineId: code.engineId, homePublicKey: code.publicKey, homeOrigin: code.origin, homeCertPin: pin,
      homeRelayUrl: code.relayUrl ?? home.relayUrl ?? null, homeRelayCertPin: code.relayCertPin ?? home.relayCertPin ?? null,
      createdAt: this.#now,
    });
    this.#store.pinEngine(code.engineId, code.publicKey, this.#now);
    this.#options.secrets.put(code.groupId, answer.token);
    // What was said before the person joined is not theirs to have unread.
    this.#store.markRead(code.groupId, accountId, answer.joinSeq);
    this.#manager?.start(code.groupId);
    return { groupId: code.groupId, joinSeq: answer.joinSeq, history: answer.history === "all" ? "all" : "from_join", home: this.linkView(code.groupId) };
  }

  /**
   * Waits until a group just joined can be read here: the first sync brings its log, and until then `get` says there is no such group, so a window
   * that opens it at once would lose it. Gives up quietly after `ms` when the home is slow; the copy comes later.
   */
  async arrived(accountId: string, groupId: string, ms = 10_000): Promise<void> {
    for (const until = Date.now() + ms; Date.now() < until; await new Promise(done => setTimeout(done, 50))) {
      const state = this.#store.state(groupId);
      if (state !== null && this.#hereAs(state, accountId)) return;
    }
  }

  // ---- other people: roles, leaving, removing, one's own Agents (G5) --------------------------------------------------------------

  /** An admin promotes or demotes a person. At least one admin always remains. */
  setRole(accountId: string, groupId: string, targetAccountId: string, role: "admin" | "member"): GroupView {
    const own = this.#own(accountId, groupId);
    const viaHome = !this.isHome(own);
    if (viaHome) this.#requireAdmin(own, accountId);
    const state = viaHome ? own : this.#adminHome(accountId, groupId);
    const target = humanHolder(state.members, targetAccountId);
    if (target === undefined || target.ref.kind !== "human") throw new GroupError("not_found", "member_not_found", "That person is not in the group.");
    if (role !== "admin" && role !== "member") throw new GroupError("invalid_request", "invalid_role", "role must be admin or member.");
    if (target.role === role) return this.get(accountId, groupId);
    const by = this.#human(accountId);
    if (viaHome) {
      const refusal = eventRejection(state, { type: "role.changed", body: { member: target.ref as HumanRef, role, by }, author: by });
      if (refusal !== null) throw new GroupError(refusal === "last_admin" ? "revision_conflict" : "not_granted", refusal, refusal === "last_admin" ? "The group needs at least one admin." : "You cannot change roles in this group.");
      this.#proposeAdmin(accountId, groupId, "role.changed", { member: target.ref as HumanRef, role, by }, "role");
      return this.get(accountId, groupId);
    }
    const written = this.#store.append(groupId, current => {
      const live = current ?? state;
      const body = { member: target.ref as HumanRef, role, by };
      const refusal = eventRejection(live, { type: "role.changed", body, author: by });
      if (refusal !== null) throw new GroupError(refusal === "last_admin" ? "revision_conflict" : "not_granted", refusal, refusal === "last_admin" ? "The group needs at least one admin." : "You cannot change roles in this group.");
      return [{ eventId: `role-${newGroupId(this.#now)}`, author: by, at: this.#now, event: { type: "role.changed", body } }];
    });
    this.#emit(accountId, written);
    return this.get(accountId, groupId);
  }

  /**
   * An admin removes another person with all their Agents. Their link token is revoked at once and their engine is told once (`link.closed`); what it
   * already replicated stays with it: removal cannot recall history, and the answer says so.
   */
  removePerson(accountId: string, groupId: string, targetAccountId: string): { group: GroupView; removed: { accountId: string; displayName: string; agents: AgentRef[]; historyRecalled: false; replicatedThrough: number; note: string } } {
    const state = this.#adminHome(accountId, groupId);
    const target = humanHolder(state.members, targetAccountId);
    if (target === undefined || target.ref.kind !== "human") throw new GroupError("not_found", "member_not_found", "That person is not in the group.");
    const accounts = accountsOf(target);
    if (accounts.includes(accountId)) throw new GroupError("invalid_request", "use_leave", "To go yourself, leave the group (or delete it if you are its creator).");
    const by = this.#human(accountId);
    const agents = state.members.flatMap(member => member.ref.kind === "agent" && accounts.includes(member.ref.ownerAccountId) ? [{ ownerAccountId: member.ref.ownerAccountId, agentId: member.ref.agentId }] : []);
    const engines = new Set([target.ref, ...target.aliases].flatMap(ref => ref.kind === "human" && ref.engineId !== undefined ? [ref.engineId] : []));
    const written = this.#store.append(groupId, current => {
      const live = current ?? state;
      const body = { member: target.ref, by, cascade: agents.map(agent => agentMember(agent)) };
      const refusal = eventRejection(live, { type: "member.removed", body, author: by });
      if (refusal !== null) throw new GroupError(refusal === "last_admin" ? "revision_conflict" : "not_granted", refusal, refusal === "last_admin" ? "The group needs at least one admin." : "You cannot remove people from this group.");
      const out: NewEvent[] = [{ eventId: `rm-${newGroupId(this.#now)}`, author: by, at: this.#now, event: { type: "member.removed", body } }];
      const after = reduceGroup(live, { groupId, seq: live.headSeq + 1, eventId: "-", author: by, at: this.#now, type: "member.removed", body } as GroupEvent);
      const changed = routingAfterMembership(live.routing, agentRefs(after));
      if (changed !== null) out.push({ eventId: `set-${newGroupId(this.#now)}`, author: { kind: "system" }, at: this.#now, event: { type: "settings.changed", body: { routing: changed.routing, reason: changed.reason } } });
      return out;
    });
    this.#emit(accountId, written);
    this.#revokeVanishedEngines(groupId, new Map([...engines].map(engineId => [engineId, "removed" as const])));
    return { group: this.get(accountId, groupId), removed: { accountId: target.ref.accountId, displayName: target.displayName, agents, historyRecalled: false, replicatedThrough: written[0]!.seq - 1,
      note: "They keep everything their engine already copied and every file it already fetched: removal stops what comes next, it cannot recall what was shared." } };
  }

  /** The caller leaves the group with their Agents. On a member engine this is a signed proposal to the home (`pending` until logged); then the link closes. */
  leave(accountId: string, groupId: string): { state: "left" | "pending"; eventId: string } {
    const state = this.#own(accountId, groupId);
    const author = this.#human(accountId);
    if (authorHolder(state, author) === undefined) throw new GroupError("not_found", "not_member", "You are not a member of this group.");
    const body = { member: author as MemberRef, reason: "left" as const };
    const refusal = eventRejection(state, { type: "member.left", body, author });
    if (refusal !== null) throw new GroupError(refusal === "last_admin" ? "revision_conflict" : "not_granted", refusal === "last_admin" ? "last_admin" : refusal, refusal === "last_admin" ? "You are the only admin: make someone else an admin first, or delete the group." : "You cannot leave this group.");
    if (this.isHome(state)) {
      const eventId = `left-${newGroupId(this.#now)}`;
      const written = this.#store.append(groupId, () => [{ eventId, author, at: this.#now, event: { type: "member.left", body } }]);
      this.#emit(accountId, written);
      return { state: "left", eventId };
    }
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
    const eventId = `left-${new Bun.CryptoHasher("sha256").update(`${groupId}\n${accountId}`).digest("hex").slice(0, 24)}`;
    if (this.#store.byEventId(groupId, eventId) === null && !this.#store.outbox(groupId).some(item => item.eventId === eventId)) {
      this.#store.enqueue({ groupId, eventId, type: "member.left", author, body, at: this.#now, sig: signEvent(identity, { groupId, eventId, type: "member.left", body, author }) });
      this.#options.activity?.(accountId, { type: "group.changed", groupId });
      this.#manager?.kick(groupId);
    }
    return { state: "pending", eventId };
  }

  /** The home told this engine its link is over for good (`link.closed`): the copy stays as it is and stops updating; nothing queued for the home is sent. */
  linkClosedByHome(groupId: string, reason: LinkClosedReason): void {
    const link = this.#store.link(groupId);
    if (link === null) return;
    for (const item of this.#store.outbox(groupId)) this.#store.removeOutbox(groupId, item.eventId);
    this.#store.closeLink(groupId, reason);
    this.#manager?.refuse(groupId, reason);
    this.#replicaPresence.delete(groupId);
    this.#live(groupId, { type: "link.closed", groupId, reason });
    this.#options.activity?.(link.localAccountId, { type: "group.changed", groupId });
  }

  /** The caller adds more of their OWN Agents. On the home it is the ordinary add; on a member engine it is a signed, attested proposal to the home. */
  addMyAgents(accountId: string, groupId: string, agents: AgentRef[]): { state: "added" | "pending"; group: GroupView } {
    const state = this.#own(accountId, groupId);
    if (agents.length === 0 || agents.length > GROUP_LIMITS.agentsPerRequestMax) throw new GroupError("invalid_request", "invalid_agents", `agents must list 1 to ${GROUP_LIMITS.agentsPerRequestMax} Agents.`);
    if (authorHolder(state, this.#human(accountId)) === undefined) throw new GroupError("not_granted", "not_member", "You are not a member of this group.");
    if (this.isHome(state)) return { state: "added", group: this.addMembers(accountId, groupId, agents) };
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
    const infos = dedupeAgents(agents).map(ref => this.#checkAddable(accountId, ref));
    const taken = new Set(handlesOf(this.#store.events(groupId)).values());
    const owner = this.#human(accountId);
    const plans = planAddAgents(state, taken, infos.map(info => ({ ref: info.ref, name: info.name, ownerLabel: this.#options.directory.accountLabel(accountId), kind: info.kind, engineId: identity.id })));
    const key: EngineKey = { id: identity.id, publicKey: identity.publicKey };
    for (const plan of plans) {
      const body = { member: agentMember(plan.member, identity.id), role: "member" as const, handle: plan.handle, displayName: plan.displayName, ...(plan.agentKind === undefined ? {} : { agentKind: plan.agentKind }), ownerOf: owner, engine: key };
      const eventId = `join-${newGroupId(this.#now)}`;
      this.#store.enqueue({ groupId, eventId, type: "member.joined", author: owner, body, at: this.#now, sig: signEvent(identity, { groupId, eventId, type: "member.joined", body, author: owner }) });
    }
    this.#options.activity?.(accountId, { type: "group.changed", groupId });
    this.#manager?.kick(groupId);
    return { state: "pending", group: this.get(accountId, groupId) };
  }

  /** The caller removes one of their OWN Agents from the group. */
  removeMyAgent(accountId: string, groupId: string, ref: AgentRef): { state: "removed" | "pending"; group: GroupView } {
    const state = this.#own(accountId, groupId);
    if (ref.ownerAccountId !== accountId && !(ownerHolderOf(state, ref) !== undefined && accountsOf(ownerHolderOf(state, ref)!).includes(accountId))) throw new GroupError("not_granted", "not_owner", "Only an Agent's owner (or an admin, from the home) can remove it.");
    if (!hasAgent(state, ref)) throw new GroupError("not_found", "member_not_found", "That Agent is not in the group.");
    if (this.isHome(state)) return { state: "removed", group: this.removeAgent(accountId, groupId, ref) };
    const identity = this.#options.engine?.identity;
    if (identity === undefined) throw new GroupError("unavailable", "no_engine_identity", "This engine has no identity to sign with.");
    const author = this.#human(accountId);
    const body = { member: agentMember(ref, state.members.find(member => member.ref.kind === "agent" && sameAgent(member.ref, ref))?.ref.engineId), by: author, cascade: cascadeOfRemoving(state, ref) };
    const refusal = eventRejection(state, { type: "member.removed", body, author });
    if (refusal !== null) throw new GroupError("not_granted", refusal, "You cannot remove that Agent.");
    const eventId = `rm-${new Bun.CryptoHasher("sha256").update(`${groupId}\n${agentKey(ref)}\n${state.headSeq}`).digest("hex").slice(0, 24)}`;
    if (this.#store.byEventId(groupId, eventId) === null && !this.#store.outbox(groupId).some(item => item.eventId === eventId)) {
      this.#store.enqueue({ groupId, eventId, type: "member.removed", author, body, at: this.#now, sig: signEvent(identity, { groupId, eventId, type: "member.removed", body, author }) });
      this.#options.activity?.(accountId, { type: "group.changed", groupId });
      this.#manager?.kick(groupId);
    }
    return { state: "pending", group: this.get(accountId, groupId) };
  }

  // ---- fan-out --------------------------------------------------------------------------------------------------------------

  /** Tells `accountId` and every other person of this engine in the group that something about it changed. */
  #changed(accountId: string | undefined, groupId: string): void {
    for (const id of new Set([...(accountId === undefined ? [] : [accountId]), ...this.#localAccounts(groupId)])) this.#options.activity?.(id, { type: "group.changed", groupId });
  }

  #emit(accountId: string, events: readonly GroupEvent[]): void {
    const changed = new Set<string>();
    const readers = new Map<string, Set<string>>();
    for (const event of events) {
      // G4: a removed file leaves every replica when the removal is folded; a deleted group takes its blobs with it.
      if (event.type === "file.removed") this.#onFileRemoved(event);
      if (event.type === "message.expired") this.#onExpired(event);
      if (event.type === "group.deleted") { try { this.#store.blobs()?.removeGroup(event.groupId); } catch { /* best effort */ } }
      for (const listener of [...(this.#listeners.get(event.groupId) ?? [])]) { try { listener(event); } catch { /* one reader never blocks the writer */ } }
      let accounts = readers.get(event.groupId);
      if (accounts === undefined) { accounts = new Set([accountId, ...this.#localAccounts(event.groupId)]); readers.set(event.groupId, accounts); }
      // Whoever just left or was removed is not among them any more, and their list has to show it.
      if ((event.type === "member.left" || event.type === "member.removed") && event.body.member.kind === "human" && this.#store.localPeople(event.groupId).has(event.body.member.accountId)) accounts.add(event.body.member.accountId);
      for (const account of accounts) {
        this.#options.activity?.(account, { type: "group.activity", groupId: event.groupId, groupSeq: event.seq });
        if (event.type === "pin.proposed" || event.type === "pin.added" || event.type === "pin.rejected" || event.type === "pin.removed") this.#options.activity?.(account, { type: "pin.changed", groupId: event.groupId });
      }
      if (event.type === "group.created" || event.type === "group.deleted" || event.type === "settings.changed" || event.type === "member.joined" || event.type === "member.left" || event.type === "member.removed" || event.type === "home.moved") changed.add(event.groupId);
    }
    for (const groupId of changed) for (const account of readers.get(groupId)!) this.#options.activity?.(account, { type: "group.changed", groupId });
  }
}

/** A name a run's inbound files accept: at most 255 UTF-8 bytes, no separators or control characters. */
function runFileName(name: string, _kind: number): string {
  let clean = name.replace(/[\\/\u0000-\u001f\u007f]/gu, "_");
  while (Buffer.byteLength(clean, "utf8") > 200) clean = Array.from(clean).slice(0, -1).join("");
  return clean === "" ? "file" : clean;
}
/** The eventId of the removal of one attachment (deterministic, so a repeated removal is the same event). */
export const removalEventId = (messageSeq: number, sha256: string): string => `rmfile-${messageSeq}-${sha256.slice(0, 16)}`;
const sameShas = (stored: readonly Attachment[] | undefined, given: readonly AttachmentInput[]): boolean => JSON.stringify((stored ?? []).map(item => item.sha256)) === JSON.stringify(given.map(item => item.sha256));

function cleanName(value: unknown): string {
  if (typeof value !== "string") throw new GroupError("invalid_request", "invalid_name", "name must be a string.");
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (name === "" || name.length > GROUP_LIMITS.nameMaxChars) throw new GroupError("invalid_request", "invalid_name", `name must be 1-${GROUP_LIMITS.nameMaxChars} characters.`);
  return name;
}

function dedupeAgents<T extends AgentRef>(agents: readonly T[]): T[] {
  const seen = new Set<string>();
  return agents.filter(agent => { const key = agentKey(agent); if (seen.has(key)) return false; seen.add(key); return true; });
}

export const isRoutingPolicy = (value: unknown): value is GroupRouting["policy"] => (ROUTING_POLICIES as readonly unknown[]).includes(value);
