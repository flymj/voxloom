/**
 * Friends by username, on an account server.
 *
 * The server only introduces people: it keeps who asked whom, and hands the asker's contact card to the person who says yes. The friendship
 * itself is a contact between the two people's own engines (`src/contacts`), which talk end to end through this server's relay; the server
 * sees no message, no group and no Agent.
 */
export const FRIEND_LIMITS = {
  noteMaxChars: 280, openRequestsMax: 20, waitingMax: 50, blocksMax: 500, enginesPerAccountMax: 5,
  /** As long as the longest contact card: a request without a working card is of no use. */
  requestMs: 30 * 86_400_000,
  /** Usernames one account may try in a window: the answer says whether a name exists. */
  triesMax: 30, triesWindowMs: 60 * 60_000,
} as const;

/** The distinct reasons a friends call is refused with (`details.toolCode`). */
export const FRIEND_REASONS = [
  "answer_invalid", "card_invalid", "engine_refused", "engine_unknown", "friend_yourself", "link_unavailable", "request_not_found", "requests_full", "same_engine", "tries_exceeded", "user_not_found",
] as const;
export type FriendReason = typeof FRIEND_REASONS[number];

export class FriendError extends Error {
  constructor(readonly code: "invalid_request" | "not_found" | "not_granted" | "unavailable", readonly reason: FriendReason, message: string) {
    super(message);
    this.name = "FriendError";
  }
}

export interface FriendRequestView {
  requestId: string;
  direction: "in" | "out";
  /** The other person's username. */
  name: string;
  /** `accepted`: agreed, and the two computers are not connected yet. A refusal is not told: to the asker the request stays `pending`. */
  state: "accepted" | "pending";
  note?: string;
  createdAt: number;
  /** For `out`: the asker's own contact card in it, to revoke when the request is withdrawn. */
  inviteId?: string;
}
export interface FriendsView {
  /** The name other people find this account by. */
  name: string;
  /** The relay of this server, for the engine of the person (`PUT /friends/link` there). */
  relayUrl: string;
  requests: FriendRequestView[];
  blocked: string[];
}

/** What an engine signs so that a server lets it use the relay for one account: nobody can put somebody else's engine in their place. */
export const friendEngineStatement = (relayUrl: string, name: string): string => ["voxloom.friend-engine.v1", relayUrl, name].join("\n");
