/**
 * Group chat, phase G1 (design 2026-11-25-group-chat.md): one engine, one person; the members are that owner and the owner's Agents.
 *
 * A group is a totally ordered event log (`seq` per group, assigned by the one sequencer there is in G1: this engine). Everything the
 * API shows is a fold of that log ({@link reduceGroup}); nothing here depends on a store, a clock or the network.
 *
 * Seams for later phases are real optional fields, never absent shapes (a later phase fills them in without a breaking change):
 *  - `engineId` on a {@link MemberRef} (G2: a member is `(engine, account, human | agent)`; G1 members are always of this engine and omit it),
 *  - `sig` on an event (G2: the author's engine signature; a G1 group's events written before it was replicated carry none),
 *  - `settings.home` (G2: the id of the home engine, the one that assigns `seq`; `null` in a group of this engine alone that was never replicated),
 *  - `attachments` on `message.posted` (G4), the event types in {@link RESERVED_EVENT_TYPES} (G3-G6), `presence` (G5).
 */

import type { SignedPersonLink } from "./identity.ts";

/** The most characters of a `turn.ended` `detail`. */
export const TURN_DETAIL_MAX_CHARS = 300;
export const GROUP_LIMITS = {
  nameMaxChars: 120,
  messageMaxChars: 16_000,
  /** The members of one group (Agents and humans); Chat rooms allow 100, a personal group needs far fewer. */
  membersMax: 32,
  agentsPerRequestMax: 16,
  eventIdPattern: "^[A-Za-z0-9._-]{8,64}$",
  groupIdPattern: "^[A-Za-z0-9_-]{26}$",
  mentionsMax: 16,
  /** `GET /groups/:id/events` replays at most this many logged events per request before the live tail. */
  replayPage: 500,
  /** The transcript window given to an Agent turn, in UTF-8 bytes of the rendered input (the Runtime admits 65,536). */
  windowBytes: 40_000,
  windowMessagesMax: 60,
  groupsPerAccountMax: 200,
} as const;

/**
 * `open` ("free conversation", `capabilities.groupOpenRouting`): a person's message that mentions nobody is heard by every Agent, one at a time, and each
 * decides by itself whether to answer (NO_REPLY is normal). See `nextOpenTurn` in rules.ts.
 */
export const ROUTING_POLICIES = ["mention_only", "facilitator", "single", "open"] as const;
export type RoutingPolicy = typeof ROUTING_POLICIES[number];

export interface AgentRef { ownerAccountId: string; agentId: string }
/** A member. `engineId` is the engine that hosts it (G2); absent only in a group written before it was replicated: the engine that created the group. */
export type MemberRef =
  | { kind: "human"; accountId: string; engineId?: string }
  | { kind: "agent"; ownerAccountId: string; agentId: string; engineId?: string };
export type HumanRef = Extract<MemberRef, { kind: "human" }>;
export type AgentMemberRef = Extract<MemberRef, { kind: "agent" }>;
/** Who authored an event: a member, or the group itself (settings and consequences the engine computed). */
export type EventAuthor = MemberRef | { kind: "system" };

/** An engine as a log records it: its id and Ed25519 public key (base64url). The key is what a replica verifies that engine's events against. */
export interface EngineKey { id: string; publicKey: string; /** G6: where the other engines reach it (a claim of the home carries its own). */ links?: EngineLink[] }
/** G6/C3: an address of an engine's group-link listener. `public`: every member engine can dial it; `person`: only that person's other engines (the desktop for its ssh-linked servers); `relay`: key-dialed end-to-end encrypted relay (C3). */
export interface EngineLink { scope: "public" | "person" | "relay"; origin: string; certPin?: string }
export const ENGINE_LINK_SCOPES = ["public", "person", "relay"] as const;

export interface GroupRouting {
  policy: RoutingPolicy;
  /** The Agent that answers unaddressed messages; present exactly when `policy` is `facilitator`. */
  facilitator?: AgentRef;
  /**
   * Only with `policy: "open"` ("free for all", `capabilities.groupOpenRouting`): the chain caps (`settings.chain`) do not apply to the turns of an open chain,
   * so the conversation runs until the Agents have nothing more to say or a person posts. Each owner's own controls (mute, day budget) still apply. Absent: bounded.
   */
  unbounded?: true;
}
export interface ChainSettings {
  /** Runs per chain; at most {@link CHAIN_RUNS} (the shared cap), default that. */
  maxRuns: number;
  /** Runs of one Agent per chain; at most {@link CHAIN_RUNS_PER_AGENT}. */
  maxRunsPerAgent: number;
}
/** How long a turn that needs its Agent's owner (an approval, a question) waits before it is given up. */
export const OWNER_TIMEOUT_SECONDS = { min: 60, max: 86_400, default: 1_800 } as const;
export interface WaitingSettings { ownerTimeoutSeconds: number }
/** G6: whether a member engine may take the group over by itself when the home has been silent for a lease. Absent in a log written before it existed: `manual`. */
export const TAKEOVER_MODES = ["manual", "automatic"] as const;
export type TakeoverMode = typeof TAKEOVER_MODES[number];
export const LEASE_SECONDS = { min: 60, max: 86_400, default: 300 } as const;
export interface TakeoverSettings { mode: TakeoverMode; leaseSeconds: number; /** Engine ids that may claim, in priority order; absent: every member engine that can serve the others. */ eligible?: string[] }
export const takeoverOf = (settings: { takeover?: Partial<TakeoverSettings> }): TakeoverSettings => ({
  mode: settings.takeover?.mode === "automatic" ? "automatic" : "manual",
  leaseSeconds: Math.min(LEASE_SECONDS.max, Math.max(LEASE_SECONDS.min, Math.trunc(settings.takeover?.leaseSeconds ?? LEASE_SECONDS.default))),
  ...(settings.takeover?.eligible === undefined || settings.takeover.eligible.length === 0 ? {} : { eligible: [...settings.takeover.eligible] }),
});
export interface GroupSettings {
  chain: ChainSettings;
  /** The wait for the owner of an Agent whose turn needs them (design section 3, Approvals). Absent in a log written before it existed: read as the default. */
  waiting: WaitingSettings;
  /** The engine that sequences the group (its id); `null` in a group that was never replicated (G1). Changes only by `home.moved`. */
  home: string | null;
  /** Reserved (G2): what a member joining later may read. G1 groups show everything to their one person. */
  history: "all" | "from_join";
  /**
   * G3: whether a member Agent may carry what it learnt in this group into its long-term memory (through its Dream, with the owner's
   * decision). Absent in a log that never set it: read as `may_be_learnt`.
   */
  memory?: GroupMemorySetting;
  /** G4: file limits and retention (see {@link filesOf}). */
  files?: Partial<GroupFileSettings>;
  /** G6: automatic takeover (see {@link takeoverOf}). */
  takeover?: Partial<TakeoverSettings>;
  /** G6: how long message bodies are kept (admin only). Older ones are tombstoned on every replica by `message.expired`. Absent: `forever`. */
  retention?: FileRetention;
}
export const messageRetentionOf = (settings: { retention?: FileRetention }): FileRetention => settings.retention ?? "forever";
/** G4: what a group allows to be attached. Absent in a log that never set it: read as the defaults. */
export const FILE_RETENTIONS = ["forever", "90d", "30d"] as const;
export type FileRetention = typeof FILE_RETENTIONS[number];
export interface GroupFileSettings { maxFileBytes: number; quotaBytes: number; retention: FileRetention }
const MIB = 1024 * 1024;
export const FILE_SETTING_BOUNDS = {
  maxFileBytes: { min: 64 * 1024, max: 100 * MIB, default: 25 * MIB },
  quotaBytes: { min: 1 * MIB, max: 10 * 1024 * MIB, default: 1024 * MIB },
  retention: { default: "forever" as FileRetention },
} as const;
export const DEFAULT_FILE_SETTINGS = (): GroupFileSettings => ({ maxFileBytes: FILE_SETTING_BOUNDS.maxFileBytes.default, quotaBytes: FILE_SETTING_BOUNDS.quotaBytes.default, retention: FILE_SETTING_BOUNDS.retention.default });
export const filesOf = (settings: { files?: Partial<GroupFileSettings> }): GroupFileSettings => ({ ...DEFAULT_FILE_SETTINGS(), ...(settings.files ?? {}) });
export const RETENTION_MS: Record<FileRetention, number | null> = { forever: null, "90d": 90 * 86_400_000, "30d": 30 * 86_400_000 };

/** G4: one file or image of a message. `mediaType`, `size`, `kind`, `width` and `height` are the engine's reading of the bytes, never the client's word. */
export interface Attachment {
  sha256: string;
  /** Sanitised: no path separators or control characters, at most 255 characters. */
  name: string;
  mediaType: string;
  size: number;
  kind: "image" | "file";
  width?: number;
  height?: number;
  /** Optional client-made WebP preview (base64, at most {@link ATTACHMENT_LIMITS.thumbMaxBytes} bytes decoded). The engine never makes one. */
  thumb?: string;
  /** The poster marks it private: no note that rests on this message may be promoted into an Agent's long-term memory (G3 confidentiality gate). */
  private?: boolean;
}
export const ATTACHMENT_LIMITS = { perMessageMax: 10, nameMaxChars: 255, thumbMaxBytes: 48 * 1024, thumbMaxSide: 1024, sha256Pattern: "^[0-9a-f]{64}$" } as const;

export const GROUP_MEMORY_SETTINGS = ["may_be_learnt", "stays_here"] as const;
export type GroupMemorySetting = typeof GROUP_MEMORY_SETTINGS[number];
export const groupMemoryOf = (settings: Pick<GroupSettings, "memory">): GroupMemorySetting => settings.memory ?? "may_be_learnt";

export const DEFAULT_SETTINGS = (): GroupSettings => ({ chain: { maxRuns: 12, maxRunsPerAgent: 3 }, waiting: { ownerTimeoutSeconds: OWNER_TIMEOUT_SECONDS.default }, home: null, history: "all" });

export interface Mention { ownerAccountId: string; agentId: string }

/** What a waiting turn waits for: an approval of one of its actions, the answer to a question it asked, or (G5, the owner's `ask_me` control) the owner's decision on its finished reply. All belong to the Agent's owner. */
export type WaitKind = "approval" | "input" | "draft";
export type TurnOutcome = "replied" | "silent" | "failed" | "unavailable" | "cancelled";
/** Why a turn was granted. */
export type GrantReason = "mention" | "relay" | "routing.single" | "routing.facilitator" | "routing.open";

interface EventBase {
  groupId: string;
  /** The group's total order: 1, 2, 3 ... without holes. */
  seq: number;
  /** Chosen by the author; unique in the group; the idempotency key of the event. */
  eventId: string;
  author: EventAuthor;
  /** Unix milliseconds; display only (order is `seq`). */
  at: number;
  /** The author's engine signature over `(groupId, eventId, type, canonical body hash)` and the author (see identity.ts). Absent on events logged before the group was replicated. */
  sig?: string;
}

/**
 * What kind of Agent a member is. Absent means `local`: an Agent of the owner's engine. `qca` is a Qoder Cloud Agent the owner connected (it runs in Qoder's
 * cloud, called through the owner's Flybots). `a2a` (`capabilities.groupA2aMembers`) is an external Agent the owner imported over A2A: its owner's engine calls
 * it with the owner's own key, in one remote conversation per group, and the room's transcript window goes to its provider on every turn it takes.
 */
export type GroupAgentKind = "local" | "qca" | "a2a";
/** The kinds an Agent member can carry in the log (`local` is the absence of the key). */
export type GroupMemberAgentKind = Exclude<GroupAgentKind, "local">;
export interface MemberJoinedBody {
  member: MemberRef;
  /** An Agent member of a kind other than `local` (`qca` or `a2a` is written; absent is `local`). */
  agentKind?: GroupMemberAgentKind;
  role: "admin" | "member";
  /** What mentions and the member list show; unique in the group. */
  handle: string;
  displayName: string;
  /** An Agent member: the human that owns it. The reducer adds that human with `via: [agent]` when absent. */
  ownerOf?: HumanRef;
  /** A human member: added in their own right (stays when their last `via` Agent leaves). */
  own?: boolean;
  /** G2: the engine that hosts this member, with its public key (a member of another engine; the home's own members omit it). */
  engine?: EngineKey;
  /** G2: `ownerOf` is the same person as this existing human member, by a person link signed by each engine: they are one member, shown once. */
  sameAs?: HumanRef;
  /** G2: the person link that backs `sameAs`; a replica verifies it with the engine keys it has pinned. */
  personLink?: SignedPersonLink;
  /** Names for an owner added because of the Agent (the event's consequence; informational). */
  ownerHandle?: string;
  ownerDisplayName?: string;
  /**
   * G5: a person (and the Agents they chose) joined by accepting an invitation. Logged by the home on behalf of the invitee's engine: the
   * engine's own signature over the statement is what a replica verifies, so the home cannot make anyone a member.
   */
  consent?: JoinConsent;
}

/** What an invitee's engine signs when its person accepts: who, which invitation, which Agents. */
export interface JoinStatement { groupId: string; invitationId: string; engineId: string; accountId: string; displayName: string; agents: AgentRef[]; humanOnly: boolean }
export interface JoinConsent { statement: JoinStatement; signature: string }
export const INVITATION_STATES = ["open", "used", "declined", "revoked"] as const;
export type InvitationState = typeof INVITATION_STATES[number];
/** G5: an invitation as the log shows it (never its secret). `joined` is who used it. */
export interface GroupInvitation { invitationId: string; invitedBy: HumanRef; expiresAt: number; note?: string; state: InvitationState; createdSeq: number; reusable?: boolean; useCount?: number; joined?: { accountId: string; engineId: string; agents: string[] } }
export const INVITATION_LIMITS = { defaultDays: 7, maxDays: 30, reusableMaxDays: 365, noteMaxChars: 280, openMax: 20, idPattern: "^inv_[A-Za-z0-9_-]{16}$", failuresMax: 10 } as const;

export type GroupEventBody =
  | { type: "group.created"; body: { name: string; routing: GroupRouting; settings: GroupSettings; creator: HumanRef; /** G2: the home engine at creation and its key. */ engine?: EngineKey } }
  | { type: "group.deleted"; body: { by: HumanRef } }
  | { type: "settings.changed"; body: { name?: string; routing?: GroupRouting; settings?: Partial<GroupSettings>; /** Why the engine changed it by itself. `home_set`: a group of this engine alone becomes replicable (the home engine and its key are recorded). */ reason?: "agent_added" | "facilitator_removed" | "home_set"; homeEngine?: EngineKey } }
  | { type: "member.joined"; body: MemberJoinedBody }
  | { type: "member.left"; body: { member: MemberRef; reason: "left" | "owner_follows_agent" } }
  /** G5: an admin invited a person to the group (the one-time code is never logged). */
  | { type: "member.invited"; body: { invitationId: string; invitedBy: HumanRef; expiresAt: number; note?: string; reusable?: boolean } }
  /** G5: the invitee declined (logged by the home on the invitee's word, which only the secret's holder can give). */
  | { type: "member.declined"; body: { invitationId: string } }
  | { type: "invitation.revoked"; body: { invitationId: string; by: HumanRef } }
  /** G5: an admin promotes or demotes a person. At least one admin always remains. */
  | { type: "role.changed"; body: { member: HumanRef; role: "admin" | "member"; by: HumanRef } }
  | { type: "member.removed"; body: { member: MemberRef; by: MemberRef; /** Members that left with it because they were only there for it (owner follows Agent). */ cascade: MemberRef[] } }
  | { type: "message.posted"; body: { text: string; mentions: Mention[]; replyTo?: string; /** G2: an Agent's reply posted by its own engine names the grant it answers (the home checks the grant is open). */ grantSeq?: number; /** G4: files and images (at most {@link ATTACHMENT_LIMITS.perMessageMax}); part of the signed body. */ attachments?: Attachment[];
      /** G5: a message that was posted before this replica's member joined, under the group's `from_join` history: the home sends the event without its content, only the hash the author signed (so the chain still verifies). `text` is empty. Never part of a proposal. */ redacted?: { bodyHash: string } } }
  | { type: "message.edited"; body: { target: string; text: string } }
  /** G4: the poster (or, for an Agent's message, its owner) or an admin removes an attachment of message `messageSeq`; every replica deletes the blob it holds. The message keeps a placeholder. */
  | { type: "file.removed"; body: { sha256: string; messageSeq: number } }
  | { type: "message.deleted"; body: { target: string } }
  /**
   * A person stopped the conversation (`POST /groups/:id/stop`, `capabilities.groupOpenRouting`): every chain whose root is older than this event grants nothing
   * further (no open turn, no relay), and the turns still open are cancelled. Authored by a human member; routing is not changed. `upToSeq` is the head the
   * person saw (informational: the event's own position decides). An engine that does not know the type folds it as a no-op.
   */
  | { type: "floor.stopped"; body: { upToSeq: number } }
  | { type: "turn.granted"; body: { agent: AgentRef; upToSeq: number; chainId: string; triggerSeq: number; reason: GrantReason } }
  /** The turn is parked until the Agent's owner decides or answers. Carries no run id: that is shown to the owner only (`GroupView.waiting`). The turn stays open (no new grant, the caps count it once) until `turn.ended`. */
  | { type: "turn.waiting"; body: { agent: AgentRef; chainId: string; grantSeq: number; kind: WaitKind } }
  | { type: "turn.ended"; body: { agent: AgentRef; outcome: TurnOutcome; chainId: string; /** The `turn.granted` this ends; null when the turn was refused before a grant (chain limits, unavailable Agent). */ grantSeq: number | null; triggerSeq: number; reason?: string; /** The reason in words for a person (a QCA Agent's turn only), at most {@link TURN_DETAIL_MAX_CHARS} characters. */ detail?: string; /** The `message.posted` that holds the reply, when `outcome` is `replied`. */ messageSeq?: number; /** G2: the reply this turn ended with (its eventId); `messageSeq` is filled in by the home. */ messageEventId?: string } }
  /** G2: the home moves to another member engine. `lastSeq` is the seq of this event (the new home starts at `lastSeq + 1`). `forced`: the old home was unreachable and the new home's own replica head is the truth. */
  | { type: "home.moved"; body: { from: string; to: EngineKey; lastSeq: number; forced?: boolean; /** G6: the term this move starts (the previous + 1); absent in a log written before it. */ term?: number } }
  /**
   * G6: a member engine claims the home because the lease ran out. Authored by the group, signed by the claimant (`home`). Valid only as the
   * very next event after `basedOn`, for the next term, in a group whose takeover mode is automatic (see `eventRejection`).
   */
  | { type: "home.term"; body: { term: number; home: EngineKey; previous: string; basedOn: { seq: number; eventId: string }; lease: { seconds: number }; reason: "lease_expired" } }
  /** G6: an engine says where it can be reached (its links). Authored by a human member on that engine, or by the group for the home itself. */
  | { type: "engine.advertised"; body: { engine: EngineKey } }
  /** G6: the home tombstones message bodies up to `upToSeq` (older than the group's retention at `cutoff`): bodies and inline thumbs are dropped on every replica, hashes stay so the signatures and the chain still verify. */
  | { type: "message.expired"; body: { upToSeq: number; cutoff: number; retention: FileRetention } }
  /** G6: what the home did with events of an earlier term that it was offered (the tail of an old home): how many it sequenced again, and which it dropped and why. */
  | { type: "tail.resolved"; body: { term: number; from: string; resequenced: number; dropped: Array<{ eventId: string; reason: string }>; droppedCount: number } }
  /** G3: an Agent of the group proposes a fact for the room's pinboard (L1s). Nothing is pinned until a human member confirms (`pin.added`). `pinId` is the proposal's eventId. */
  | { type: "pin.proposed"; body: { pinId: string; text: string; proposer: AgentMemberRef; /** The transcript positions the proposal rests on. */ sources: number[] } }
  /** G3: a human member confirmed the proposal `pinId` as it was written (`text` repeats it, so the signed event says what was pinned). The pin is injected into every member Agent's group run. */
  | { type: "pin.added"; body: { pinId: string; text: string; confirmedBy: HumanRef } }
  /** G3: a human member declined the proposal `pinId`. */
  | { type: "pin.rejected"; body: { pinId: string; rejectedBy: HumanRef } }
  /** G3: a human member removed the pin `pinId`. */
  | { type: "pin.removed"; body: { pinId: string; removedBy: HumanRef } };

export type GroupEvent = EventBase & GroupEventBody;
export type GroupEventType = GroupEvent["type"];
export const EVENT_TYPES: readonly GroupEventType[] = ["group.created", "group.deleted", "settings.changed", "member.joined", "member.left", "member.removed", "member.invited", "member.declined", "invitation.revoked", "role.changed", "message.posted", "message.edited", "message.deleted", "file.removed", "floor.stopped", "turn.granted", "turn.waiting", "turn.ended", "home.moved", "home.term", "engine.advertised", "tail.resolved", "message.expired", "pin.proposed", "pin.added", "pin.rejected", "pin.removed"];
/** Named by the design, not produced in G1; a client must ignore a type it does not know. */
export const RESERVED_EVENT_TYPES = ["reaction.set"] as const;

/** Frames that exist only on the wire, never in the log (typing, streaming): no `id:` line, so a resume cursor never points at one. */
export type LiveFrame =
  | { type: "turn.typing"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number; monologue?: readonly string[] }
  | { type: "message.delta"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number; delta: string }
  /** G2: the engines' presence changed (live state, never logged). */
  | { type: "presence.changed"; groupId: string; presence: GroupPresence }
  /** G5: the home closed this engine's link for good (its person left or was removed, the group ended): said once, then the copy stops updating. */
  | { type: "link.closed"; groupId: string; reason: LinkClosedReason }
  /** G6: this home stepped down: a claim of a higher term is the new truth. The stream ends after it; the copy follows the claimant. */
  | { type: "term.changed"; groupId: string; claim: GroupEvent };
export const LIVE_FRAME_TYPES = ["turn.typing", "message.delta", "presence.changed", "link.closed", "term.changed"] as const;
export const LINK_CLOSED_REASONS = ["left", "removed", "group_deleted"] as const;
export type LinkClosedReason = typeof LINK_CLOSED_REASONS[number];

/** `connected`: the engine's link to the home is up (heartbeat within 60 s). `offline`: it is not. `unknown`: this engine cannot tell (a replica whose own link to the home is down). */
export type PresenceState = "connected" | "offline" | "unknown";
export interface EnginePresence { engineId: string; state: PresenceState; /** Unix ms of the last change of state; null when it has none yet. */ since: number | null }
/**
 * G5: whether a person's Flybots is there (reported by the client to its own engine, relayed to every group's home). `unknown`: nothing was ever reported
 * (a single-person group still lets that person's Agents run; a group with other people does not).
 */
export const OWNER_STATES = ["online", "away", "offline", "unknown"] as const;
export type OwnerState = typeof OWNER_STATES[number];
/** A presence unit: an owner with all their local Agents, or one QCA Agent (own state; reachable only while its owner's engine is). */
export type OwnerPresence =
  | { unit: "owner"; accountId: string; state: OwnerState; since: number | null }
  | { unit: "qca"; agent: AgentRef; state: "online" | "offline" | "unknown"; ownerReachable: boolean; since: number | null };
/** Live presence of a group's member engines and of its people. */
export interface GroupPresence { source: "home" | "replica"; engines: EnginePresence[]; owners: OwnerPresence[] }

export interface MemberState {
  ref: MemberRef;
  handle: string;
  displayName: string;
  role: "admin" | "member";
  /** Humans: the Agents of theirs in the group that keep them here. */
  via: AgentRef[];
  /** Humans: added in their own right. */
  own: boolean;
  /** Humans (G2): other accounts, on other engines, that a person link ties to this member: one person, shown once. */
  aliases: HumanRef[];
  /** An Agent member that is not `local` (`qca` or `a2a`); absent is `local`. */
  agentKind?: GroupMemberAgentKind;
  joinedSeq: number;
}

/** G3 bounds of the pinboard. */
export const PIN_LIMITS = { textMaxChars: 1_000, activeMax: 100, proposalsMax: 20, sourcesMax: 20, pinIdPattern: "^[A-Za-z0-9._-]{8,64}$" } as const;
export interface GroupPin { pinId: string; text: string; addedSeq: number; confirmedBy: HumanRef }
export interface PinProposal { pinId: string; text: string; proposer: AgentMemberRef; sources: number[]; proposedSeq: number }
export const PIN_EVENT_TYPES = ["pin.proposed", "pin.added", "pin.rejected", "pin.removed"] as const;

export interface GroupState {
  groupId: string;
  name: string;
  routing: GroupRouting;
  settings: GroupSettings;
  creator: HumanRef;
  members: MemberState[];
  headSeq: number;
  createdAt: number;
  deleted: boolean;
  /** G2: the engine whose members carry no `engineId` (the engine that created, or first replicated, the group); null in a group that was never replicated. */
  originEngineId: string | null;
  /** G3: the active pins (the room's agreed facts), oldest first; at most {@link PIN_LIMITS.activeMax}. */
  pins: GroupPin[];
  /** G3: proposals waiting for a human member, oldest first; at most {@link PIN_LIMITS.proposalsMax}. */
  pinProposals: PinProposal[];
  /** G2: the engine keys the log records (home, and every member engine at its `member.joined`), by engine id. A replica verifies signatures against these. */
  engines: Record<string, string>;
  /** G5: the invitations the log shows, oldest first. */
  invitations: GroupInvitation[];
  /** G6: the term of the current home (1 at creation). */
  term: number;
  /** G6: when the current home took the term (unix ms), and the `basedOn.seq` of the claim that did (`headSeq - 1` of that event; 0 at creation). */
  homeSince: number;
  termBasedOnSeq: number;
  /** G6: the eventId of the newest event (`basedOn.eventId` of a claim that would follow). */
  headEventId: string;
  /** G6: the links each engine advertised, by engine id. */
  engineLinks: Record<string, EngineLink[]>;
  /** G6: the newest `message.expired` checkpoint (0 when none). */
  expiredUpTo: number;
  /** G6: the last change of home. */
  lastChange?: { at: number; from: string; to: string; term: number; reason: "handoff" | "forced" | "lease_expired"; resequenced: number; dropped: number };
}

export const memberKey = (ref: MemberRef | AgentRef): string =>
  "kind" in ref ? (ref.kind === "human" ? `h:${ref.accountId}` : `a:${ref.ownerAccountId}/${ref.agentId}`) : `a:${ref.ownerAccountId}/${ref.agentId}`;
export const agentKey = (ref: AgentRef): string => `a:${ref.ownerAccountId}/${ref.agentId}`;
export const sameAgent = (a: AgentRef, b: AgentRef): boolean => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;
export const agentMember = (ref: AgentRef, engineId?: string): AgentMemberRef => ({ kind: "agent", ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, ...(engineId === undefined ? {} : { engineId }) });
export const humanMember = (accountId: string, engineId?: string): HumanRef => ({ kind: "human", accountId, ...(engineId === undefined ? {} : { engineId }) });

export class GroupError extends Error {
  /** `code` is one of the Agent API's closed codes; `reason` is the machine reason clients match on (`details.toolCode`). */
  constructor(readonly code: "invalid_request" | "not_found" | "not_granted" | "idempotency_conflict" | "revision_conflict" | "unavailable" | "payload_too_large" | "placement_elsewhere", readonly reason: string, message: string, /** Machine-readable numbers a client may use (for example `received` on an upload offset mismatch). */ readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = "GroupError";
  }
}
