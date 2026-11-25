/**
 * Group chat, phase G1 (design 2026-11-25-group-chat.md): one engine, one person; the members are that owner and the owner's Agents.
 *
 * A group is a totally ordered event log (`seq` per group, assigned by the one sequencer there is in G1: this engine). Everything the
 * API shows is a fold of that log ({@link reduceGroup}); nothing here depends on a store, a clock or the network.
 *
 * Seams for later phases are real optional fields, never absent shapes (a later phase fills them in without a breaking change):
 *  - `engineId` on a {@link MemberRef} (G2: a member is `(engine, account, human | agent)`; G1 members are always of this engine and omit it),
 *  - `sig` on an event (G5: the author's engine signature; G1 events are unsigned and carry none),
 *  - `settings.home` (G2/G6: the home engine; G1 only accepts `null`, meaning this engine),
 *  - `attachments` on `message.posted` (G4), the event types in {@link RESERVED_EVENT_TYPES} (G3-G6), `presence` (G5).
 */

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

export const ROUTING_POLICIES = ["mention_only", "facilitator", "single"] as const;
export type RoutingPolicy = typeof ROUTING_POLICIES[number];

export interface AgentRef { ownerAccountId: string; agentId: string }
/** A member. `engineId` is reserved for G2 (absent = this engine). */
export type MemberRef =
  | { kind: "human"; accountId: string; engineId?: string }
  | { kind: "agent"; ownerAccountId: string; agentId: string; engineId?: string };
export type HumanRef = Extract<MemberRef, { kind: "human" }>;
export type AgentMemberRef = Extract<MemberRef, { kind: "agent" }>;
/** Who authored an event: a member, or the group itself (settings and consequences the engine computed). */
export type EventAuthor = MemberRef | { kind: "system" };

export interface GroupRouting { policy: RoutingPolicy; /** The Agent that answers unaddressed messages; present exactly when `policy` is `facilitator`. */ facilitator?: AgentRef }
export interface ChainSettings {
  /** Runs per chain; at most {@link CHAIN_RUNS} (the shared cap), default that. */
  maxRuns: number;
  /** Runs of one Agent per chain; at most {@link CHAIN_RUNS_PER_AGENT}. */
  maxRunsPerAgent: number;
}
/** How long a turn that needs its Agent's owner (an approval, a question) waits before it is given up. */
export const OWNER_TIMEOUT_SECONDS = { min: 60, max: 86_400, default: 1_800 } as const;
export interface WaitingSettings { ownerTimeoutSeconds: number }
export interface GroupSettings {
  chain: ChainSettings;
  /** The wait for the owner of an Agent whose turn needs them (design section 3, Approvals). Absent in a log written before it existed: read as the default. */
  waiting: WaitingSettings;
  /** Reserved (G2/G6): the engine that sequences the group. G1 accepts only `null`: this engine. */
  home: string | null;
  /** Reserved (G2): what a member joining later may read. G1 groups show everything to their one person. */
  history: "all" | "from_join";
}

export const DEFAULT_SETTINGS = (): GroupSettings => ({ chain: { maxRuns: 12, maxRunsPerAgent: 3 }, waiting: { ownerTimeoutSeconds: OWNER_TIMEOUT_SECONDS.default }, home: null, history: "all" });

export interface Mention { ownerAccountId: string; agentId: string }

/** What a waiting turn waits for: an approval of one of its actions, or the answer to a question it asked. Both belong to the Agent's owner. */
export type WaitKind = "approval" | "input";
export type TurnOutcome = "replied" | "silent" | "failed" | "unavailable" | "cancelled";
/** Why a turn was granted. */
export type GrantReason = "mention" | "relay" | "routing.single" | "routing.facilitator";

interface EventBase {
  groupId: string;
  /** The group's total order: 1, 2, 3 ... without holes. */
  seq: number;
  /** Chosen by the author; unique in the group; the idempotency key of the event. */
  eventId: string;
  author: EventAuthor;
  /** Unix milliseconds; display only (order is `seq`). */
  at: number;
  /** Reserved (G5): the author's engine signature over `(groupId, eventId, type, body hash)`. */
  sig?: string;
}

/** What kind of Agent a member is. Absent means `local`: an Agent of the owner's engine. `qca` is a Qoder Cloud Agent the owner connected (it runs in Qoder's cloud, called through the owner's Flybots). */
export type GroupAgentKind = "local" | "qca";
export interface MemberJoinedBody {
  member: MemberRef;
  /** An Agent member of a kind other than `local` (only `qca` is written; absent is `local`). */
  agentKind?: "qca";
  role: "admin" | "member";
  /** What mentions and the member list show; unique in the group. */
  handle: string;
  displayName: string;
  /** An Agent member: the human that owns it. The reducer adds that human with `via: [agent]` when absent. */
  ownerOf?: HumanRef;
  /** A human member: added in their own right (stays when their last `via` Agent leaves). */
  own?: boolean;
  /** Names for an owner added because of the Agent (the event's consequence; informational). */
  ownerHandle?: string;
  ownerDisplayName?: string;
}

export type GroupEventBody =
  | { type: "group.created"; body: { name: string; routing: GroupRouting; settings: GroupSettings; creator: HumanRef } }
  | { type: "group.deleted"; body: { by: HumanRef } }
  | { type: "settings.changed"; body: { name?: string; routing?: GroupRouting; settings?: Partial<GroupSettings>; /** Why the engine changed it by itself. */ reason?: "agent_added" | "facilitator_removed" } }
  | { type: "member.joined"; body: MemberJoinedBody }
  | { type: "member.left"; body: { member: MemberRef; reason: "left" | "owner_follows_agent" } }
  | { type: "member.removed"; body: { member: MemberRef; by: MemberRef; /** Members that left with it because they were only there for it (owner follows Agent). */ cascade: MemberRef[] } }
  | { type: "message.posted"; body: { text: string; mentions: Mention[]; replyTo?: string; /** Reserved (G4). */ attachments?: never[] } }
  | { type: "message.edited"; body: { target: string; text: string } }
  | { type: "message.deleted"; body: { target: string } }
  | { type: "turn.granted"; body: { agent: AgentRef; upToSeq: number; chainId: string; triggerSeq: number; reason: GrantReason } }
  /** The turn is parked until the Agent's owner decides or answers. Carries no run id: that is shown to the owner only (`GroupView.waiting`). The turn stays open (no new grant, the caps count it once) until `turn.ended`. */
  | { type: "turn.waiting"; body: { agent: AgentRef; chainId: string; grantSeq: number; kind: WaitKind } }
  | { type: "turn.ended"; body: { agent: AgentRef; outcome: TurnOutcome; chainId: string; /** The `turn.granted` this ends; null when the turn was refused before a grant (chain limits, unavailable Agent). */ grantSeq: number | null; triggerSeq: number; reason?: string; /** The reason in words for a person (a QCA Agent's turn only), at most {@link TURN_DETAIL_MAX_CHARS} characters. */ detail?: string; /** The `message.posted` that holds the reply, when `outcome` is `replied`. */ messageSeq?: number } };

export type GroupEvent = EventBase & GroupEventBody;
export type GroupEventType = GroupEvent["type"];
export const EVENT_TYPES: readonly GroupEventType[] = ["group.created", "group.deleted", "settings.changed", "member.joined", "member.left", "member.removed", "message.posted", "message.edited", "message.deleted", "turn.granted", "turn.waiting", "turn.ended"];
/** Named by the design, not produced in G1; a client must ignore a type it does not know. */
export const RESERVED_EVENT_TYPES = ["member.invited", "member.declined", "role.changed", "reaction.set", "pin.added", "pin.removed", "file.removed", "home.moved"] as const;

/** Frames that exist only on the wire, never in the log (typing, streaming): no `id:` line, so a resume cursor never points at one. */
export type LiveFrame =
  | { type: "turn.typing"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number }
  | { type: "message.delta"; groupId: string; agent: AgentRef; chainId: string; grantSeq: number; delta: string };
export const LIVE_FRAME_TYPES = ["turn.typing", "message.delta"] as const;

export interface MemberState {
  ref: MemberRef;
  handle: string;
  displayName: string;
  role: "admin" | "member";
  /** Humans: the Agents of theirs in the group that keep them here. */
  via: AgentRef[];
  /** Humans: added in their own right. */
  own: boolean;
  /** An Agent member that is not `local` (only `qca`); absent is `local`. */
  agentKind?: "qca";
  joinedSeq: number;
}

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
}

export const memberKey = (ref: MemberRef | AgentRef): string =>
  "kind" in ref ? (ref.kind === "human" ? `h:${ref.accountId}` : `a:${ref.ownerAccountId}/${ref.agentId}`) : `a:${ref.ownerAccountId}/${ref.agentId}`;
export const agentKey = (ref: AgentRef): string => `a:${ref.ownerAccountId}/${ref.agentId}`;
export const sameAgent = (a: AgentRef, b: AgentRef): boolean => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;
export const agentMember = (ref: AgentRef): AgentMemberRef => ({ kind: "agent", ownerAccountId: ref.ownerAccountId, agentId: ref.agentId });
export const humanMember = (accountId: string): HumanRef => ({ kind: "human", accountId });

export class GroupError extends Error {
  /** `code` is one of the Agent API's closed codes; `reason` is the machine reason clients match on (`details.toolCode`). */
  constructor(readonly code: "invalid_request" | "not_found" | "not_granted" | "idempotency_conflict" | "revision_conflict" | "unavailable" | "payload_too_large", readonly reason: string, message: string) {
    super(message);
    this.name = "GroupError";
  }
}
