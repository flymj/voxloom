import type { AgentGrantRef, AccountUser } from "../../../../accounts/store.ts";
import type { ChatActor } from "../../../../chat/model.ts";
import type { WorkbenchSessionTeam } from "../../adapter.ts";
import type { WorkbenchLiveState, WorkbenchStoredMessage } from "../../model.ts";
import type { WorkbenchWorkspaceView } from "../../workspace-view.ts";
import type { WorkbenchActivity, WorkbenchActivityCall, WorkbenchCardCompact, WorkbenchCardFull, WorkbenchDefaultAgentRef, WorkbenchRoomCards } from "../../collaboration-wire.ts";

export type { WorkbenchSessionTeam, WorkbenchStoredMessage, WorkbenchWorkspaceView };
export type { WorkbenchActivity, WorkbenchActivityCall, WorkbenchCardCompact, WorkbenchCardFull, WorkbenchDefaultAgentRef, WorkbenchRoomCards };
export type { WorkbenchSessionTeamMember } from "../../adapter.ts";

export type SessionUser = AccountUser;
export type TaskMode = "conversation" | "private_task" | "answer_only";
export type AuthMode = "account" | "operator";

/** `lastMessage` of a session entry: WorkbenchAdapter.#threadSummary, or the last stored message of a room or shared Agent. */
export interface RailLastMessage {
  text: string;
  direction: string;
  occurredAt: number;
}

/** One Agent of WorkbenchAdapter.#session (the Agent's own 1:1 conversation). */
export interface SessionDirectAgent {
  agentId: string;
  displayName: string;
  conversationId: string;
  installationId: string | null;
  taskMode: TaskMode;
  installationRevision: number | null;
  lastMessage: RailLastMessage | null;
  workspace: WorkbenchWorkspaceView;
  card?: WorkbenchCardCompact;
  shared?: undefined;
  isRoom?: undefined;
}

/** WorkbenchGroupSharing.entries: an Agent a group member shared with this account. */
export interface SessionSharedAgent {
  agentId: string;
  sourceAgentId: string;
  ownerAccountId: string;
  ownerDisplayName: string;
  displayName: string;
  shared: true;
  isRoom?: undefined;
  capabilityPacks: string[];
  conversationId: string;
  installationId: string;
  taskMode: TaskMode;
  installationRevision: number;
  lastMessage: RailLastMessage | null;
  workspace: WorkbenchWorkspaceView;
  card?: WorkbenchCardCompact;
}

/** WorkbenchRooms.entry: a discussion room. `ownerDisplayName` is the group name. */
export interface SessionRoom {
  agentId: string;
  roomId: string;
  isRoom: true;
  shared: true;
  displayName: string;
  title: string;
  ownerDisplayName: string;
  groupId: string;
  memberIds: string[];
  agentRefs: AgentGrantRef[];
  members: ChatActor[];
  canManage: boolean;
  cards?: WorkbenchRoomCards;
  defaultAgentRef?: WorkbenchDefaultAgentRef;
  conversationId: string;
  installationId: string;
  taskMode: TaskMode;
  installationRevision: number;
  capabilityPacks: string[];
  lastMessage: RailLastMessage | null;
  workspace: WorkbenchWorkspaceView;
}

export type SessionAgent = SessionDirectAgent | SessionSharedAgent | SessionRoom;

/**
 * GET /api/workbench/v1/session: WorkbenchAdapter.#session, with `user`/`operator`
 * rewritten by the account gateway and `sharingAvailable` added by the adapter
 * when group sharing is on. `consoleOrigin` is read when a host provides it.
 */
export interface SessionResponse {
  connectionId: string;
  user: SessionUser | null;
  operator: boolean;
  agents: SessionAgent[];
  teams: WorkbenchSessionTeam[];
  sharingAvailable?: boolean;
  consoleOrigin?: string;
}

/**
 * POST /api/workbench/v1/threads: WorkbenchAdapter.#openThread. Rooms and shared
 * Agents answer with their session entry plus the room fields (WorkbenchRooms /
 * WorkbenchGroupSharing `/threads`).
 */
export interface OpenedThread {
  conversationId: string;
  installationId: string;
  messages: WorkbenchStoredMessage[];
  taskMode: TaskMode;
  installationRevision: number;
  busy: WorkbenchLiveState["busy"];
  task: WorkbenchLiveState["task"];
  stream: WorkbenchLiveState["stream"];
  workspace: WorkbenchWorkspaceView;
  members?: ChatActor[];
  memberIds?: string[];
  agentRefs?: AgentGrantRef[];
  canManage?: boolean;
  cards?: WorkbenchRoomCards;
  defaultAgentRef?: WorkbenchDefaultAgentRef;
}

/**
 * GET /api/workbench/v1/conversations/:id/messages: the stored history plus what the host is doing now; a room adds
 * its roster (WorkbenchRooms).
 */
export interface MessagesPayload extends Partial<WorkbenchLiveState> {
  messages: WorkbenchStoredMessage[];
  members?: ChatActor[];
  memberIds?: string[];
  agentRefs?: AgentGrantRef[];
  canManage?: boolean;
  cards?: WorkbenchRoomCards;
  defaultAgentRef?: WorkbenchDefaultAgentRef;
}

/** Body of POST /api/auth/v1/login and /register (accounts/http.ts); a blank display name is omitted. */
export interface AuthRequestBody {
  username: string;
  password: string;
  displayName?: string;
}

/** Response of /api/auth/v1/login, /register and /me. */
export interface AuthResponse {
  user: SessionUser;
}

/** Error bodies of accounts/http.ts and the workbench gateway. */
export interface ErrorPayload {
  code?: string;
  message?: string;
}

/** Codes of AccountError (accounts/store.ts) the sign-in screen words itself. */
export type AccountErrorCode = "USERNAME_TAKEN" | "INVALID_CREDENTIALS" | "INVALID_INPUT";

/** Answer of POST /conversations/:id/task-mode (WorkbenchAdapter.#setTaskMode). */
export interface TaskModeSaved {
  taskMode: TaskMode;
  installationRevision: number;
}

/** GET and PUT /shares/:agentId (WorkbenchGroupSharing): the saved choice plus what can be chosen. */
export interface ShareConfig {
  groupIds: string[];
  pluginIds: string[];
  /** What travels with the share besides the Agent; absent from an older server, which means off. */
  knowledge?: boolean;
  readTools?: boolean;
  groups: Array<{ groupId: string; name: string }>;
  accounts: Array<{ provider: string; label: string }>;
  /** What the owner would be lending with each choice: the Agent's knowledge-base labels and MCP servers (read-tool count when known). */
  capabilities?: { knowledge: string[]; tools: Array<{ serverId: string; label: string; readTools: number | null }> };
}

/** GET and PUT /shares/consent/:sharedRef: the caller's own enabled Agents and which of them the shared Agent may consult. */
export interface ConsentConfig {
  agents: Array<{ agentId: string; name: string; specialty?: string; allowed: boolean }>;
  revision: number;
}

/** What the owner chose to share, as PUT /shares/:agentId takes it. */
export interface ShareChoice {
  groupIds: string[];
  pluginIds: string[];
  knowledge: boolean;
  readTools: boolean;
}

export interface RoomOptionGroup {
  groupId: string;
  name: string;
  members: Array<{ userId: string; displayName: string }>;
  agents: Array<{ ownerAccountId: string; agentId: string; name: string; ownerDisplayName: string; card?: WorkbenchCardCompact }>;
}

/** GET /rooms/options (WorkbenchRooms.optionsFor). */
export interface RoomOptions {
  groups: RoomOptionGroup[];
}

/** Body of POST /rooms and PUT /rooms/:id/members. */
export interface RoomRoster {
  memberIds: string[];
  agentRefs: AgentGrantRef[];
}

/** One loop of GET /conversations/:id/loops (loopView in src/loops/execution-port.ts). */
export interface LoopView {
  loopId: string;
  goal: string;
  status: string;
  revision: number;
  nextWakeAt: number | null;
  summary: string;
  updatedAt: number;
  lastError?: string | null;
  resources?: string[];
}

export interface LoopList {
  loops: LoopView[];
  enabled: boolean;
}
