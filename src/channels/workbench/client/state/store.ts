import type { WorkbenchLiveState, WorkbenchPushEvent } from "../../model.ts";
import type {
  AuthMode,
  MessagesPayload,
  OpenedThread,
  SessionAgent,
  SessionResponse,
  SessionRoom,
  SessionUser,
  TaskMode,
  WorkbenchSessionTeam,
  WorkbenchStoredMessage,
  WorkbenchWorkspaceView,
} from "../transport/types.ts";
import { applySnapshot, foldEvent, hasVisibleAnswer } from "./events.ts";
import { sendAccepted, sendFailed, sendStarted, takeNotice } from "./outbox.ts";
import { readRailCollapsed, type RailCollapsed } from "./storage.ts";

export type AuthScreen = "login" | "register" | "operator";

export interface ConversationState {
  messages: WorkbenchStoredMessage[];
  stream: { streamId: string; content: string } | null;
  busy: WorkbenchLiveState["busy"];
  task: WorkbenchLiveState["task"];
  submitting: boolean;
  /** Approval cards whose decision is on its way to the host. */
  approving: Record<string, true>;
  /** Counter for the ids of rows the client makes up. */
  localSeq: number;
  taskMode: TaskMode;
  installationRevision: number | null;
  workspace: WorkbenchWorkspaceView | null;
  members?: OpenedThread["members"];
  canManage?: boolean;
  loaded: boolean;
}

export interface SessionSnapshot {
  connectionId: string;
  consoleOrigin: string;
  agents: SessionAgent[];
  teams: WorkbenchSessionTeam[];
  sharingAvailable: boolean;
}

export interface WorkbenchState {
  /** Bumped when the session is cleared; late responses of an older generation are dropped. */
  generation: number;
  /** The latest session read started in this generation. */
  sessionRead: number;
  /** Bumped when the open conversation changes; late `/threads` answers of an older one are dropped. */
  selection: number;
  auth: {
    phase: "restoring" | "signed-out" | "signed-in";
    mode: AuthMode;
    token: string;
    user: SessionUser | null;
    screen: AuthScreen;
    busy: boolean;
    error?: string;
    /** Changes whenever the sign-in fields must be emptied and refocused. */
    formEpoch: number;
    /** Operator token offered in the field after switching to that screen. */
    draftToken: string;
  };
  session: SessionSnapshot | null;
  activeAgentId: string | null;
  activeTeamId: string | null;
  conversations: Record<string, ConversationState>;
  /** What was typed and not sent, per conversation; kept while another conversation is open, never persisted. */
  drafts: Record<string, string>;
  rail: { filter: string; collapsed: RailCollapsed; drawerOpen: boolean };
  toast: { id: number; text: string } | null;
  toastSeq: number;
  roomEditorOpen: boolean;
}

export type Action =
  | { type: "session/cleared"; screen?: AuthScreen; error?: string }
  | { type: "auth/screen"; screen: AuthScreen; draftToken: string }
  | { type: "auth/attempt"; mode: AuthMode; token: string; restoring: boolean }
  | { type: "auth/failed"; error?: string }
  | { type: "auth/settled" }
  | { type: "session/reading" }
  | { type: "session/loaded"; session: SessionResponse; preservePendingThread?: true }
  | { type: "conversation/closed" }
  | { type: "thread/opened"; agentId: string; teamId: string | null; thread: OpenedThread }
  | { type: "conversation/event"; conversationId: string; event: WorkbenchPushEvent; now: number }
  | { type: "conversation/snapshot"; conversationId: string; payload: MessagesPayload; now: number }
  | { type: "draft/set"; conversationId: string; text: string }
  | { type: "send/started"; conversationId: string; now: number }
  | { type: "send/accepted"; conversationId: string; inboxId: string; text: string; now: number }
  | { type: "send/failed"; conversationId: string; text: string; reason: string; now: number }
  | { type: "send/retry"; conversationId: string; messageId: string }
  | { type: "approval/deciding"; conversationId: string; approvalId: string; deciding: boolean }
  | { type: "approval/expired"; conversationId: string; approvalId: string }
  | { type: "rail/filter"; filter: string }
  | { type: "rail/toggle"; kind: keyof RailCollapsed; id: string }
  | { type: "rail/drawer"; open: boolean }
  | { type: "toast/show"; text: string }
  | { type: "toast/dismiss"; id: number }
  | { type: "roomEditor/open" }
  | { type: "roomEditor/close" }
  | { type: "room/updated"; room: SessionRoom }
  | { type: "taskMode/set"; conversationId: string; taskMode: TaskMode; installationRevision: number };

export function initialState(): WorkbenchState {
  return {
    generation: 0,
    sessionRead: 0,
    selection: 0,
    auth: { phase: "restoring", mode: "account", token: "", user: null, screen: "login", busy: false, formEpoch: 0, draftToken: "" },
    session: null,
    activeAgentId: null,
    activeTeamId: null,
    conversations: {},
    drafts: {},
    rail: { filter: "", collapsed: readRailCollapsed(), drawerOpen: false },
    toast: null,
    toastSeq: 0,
    roomEditorOpen: false,
  };
}

function conversationFrom(thread: OpenedThread): ConversationState {
  return {
    messages: thread.messages ?? [],
    stream: thread.stream ?? null,
    busy: thread.busy ?? null,
    task: thread.task ?? null,
    submitting: false,
    approving: {},
    localSeq: 0,
    taskMode: thread.taskMode ?? "conversation",
    installationRevision: thread.installationRevision ?? null,
    workspace: thread.workspace ?? null,
    ...(thread.members === undefined ? {} : { members: thread.members }),
    ...(typeof thread.canManage === "boolean" ? { canManage: thread.canManage } : {}),
    loaded: true,
  };
}

/** The session entry learns what opening the conversation reported (ids, mode, workspace, room roster). */
function agentOpened(agent: SessionAgent, thread: OpenedThread): SessionAgent {
  return {
    ...agent,
    conversationId: thread.conversationId,
    installationId: thread.installationId,
    taskMode: thread.taskMode || "conversation",
    installationRevision: thread.installationRevision,
    ...(thread.workspace ? { workspace: thread.workspace } : {}),
    ...(thread.members ? { members: thread.members } : {}),
    ...(thread.memberIds ? { memberIds: thread.memberIds } : {}),
    ...(thread.agentRefs ? { agentRefs: thread.agentRefs } : {}),
    ...(typeof thread.canManage === "boolean" ? { canManage: thread.canManage } : {}),
    ...(thread.cards ? { cards: thread.cards } : {}),
    ...(thread.defaultAgentRef !== undefined ? { defaultAgentRef: thread.defaultAgentRef } : {}),
  } as SessionAgent;
}

function actorOf(state: WorkbenchState, conversationId: string) {
  const agent = state.session?.agents.find((item) => item.conversationId === conversationId);
  return agent ? { agentId: agent.agentId, displayName: agent.displayName } : null;
}

/** Replaces one conversation, and leaves the state as it was when nothing in it changed. */
function withConversation(state: WorkbenchState, conversationId: string, change: (conversation: ConversationState) => ConversationState): WorkbenchState {
  const held = state.conversations[conversationId];
  if (held === undefined) return state;
  const next = change(held);
  return next === held ? state : { ...state, conversations: { ...state.conversations, [conversationId]: next } };
}

function withSession(state: WorkbenchState, change: (session: SessionSnapshot) => SessionSnapshot): WorkbenchState {
  return state.session === null ? state : { ...state, session: change(state.session) };
}

export function reducer(state: WorkbenchState, action: Action): WorkbenchState {
  switch (action.type) {
    case "session/cleared": {
      const fresh = initialState();
      return {
        ...fresh,
        generation: state.generation + 1,
        selection: state.selection + 1,
        auth: {
          ...fresh.auth,
          phase: "signed-out",
          screen: action.screen ?? state.auth.screen,
          formEpoch: state.auth.formEpoch + 1,
          ...(action.error === undefined ? {} : { error: action.error }),
        },
        rail: { ...fresh.rail, collapsed: state.rail.collapsed },
        toastSeq: state.toastSeq,
      };
    }
    case "auth/screen":
      return { ...state, auth: { ...state.auth, screen: action.screen, draftToken: action.draftToken, formEpoch: state.auth.formEpoch + 1, busy: false, phase: state.auth.phase === "restoring" ? "restoring" : "signed-out" } };
    case "auth/attempt": {
      const { error: _discarded, ...auth } = state.auth;
      return { ...state, auth: { ...auth, mode: action.mode, token: action.token, busy: true, phase: action.restoring ? "restoring" : auth.phase } };
    }
    case "auth/failed": {
      const { error: _discarded, ...auth } = state.auth;
      return {
        ...state,
        auth: { ...auth, phase: "signed-out", busy: false, formEpoch: auth.formEpoch + 1, draftToken: "", ...(action.error === undefined ? {} : { error: action.error }) },
      };
    }
    case "auth/settled":
      return { ...state, auth: { ...state.auth, busy: false, formEpoch: state.auth.formEpoch + 1 } };
    case "session/reading":
      return { ...state, sessionRead: state.sessionRead + 1 };
    case "session/loaded": {
      const { session } = action;
      const operator = Boolean(session.operator);
      const agents = session.agents || [];
      const active = state.activeAgentId !== null && agents.some((agent) => agent.agentId === state.activeAgentId);
      const preservePending = action.preservePendingThread === true && state.activeAgentId === null
        && state.auth.mode === (operator ? "operator" : "account")
        && state.session?.connectionId === session.connectionId
        && (operator || session.user?.enabled === true && state.auth.user?.userId === session.user.userId);
      const { error: _discarded, ...auth } = state.auth;
      return {
        ...state,
        auth: { ...auth, phase: "signed-in", mode: operator ? "operator" : "account", token: operator ? auth.token : "", user: session.user || null },
        session: {
          connectionId: session.connectionId,
          consoleOrigin: session.consoleOrigin || "",
          agents,
          teams: session.teams || [],
          sharingAvailable: Boolean(session.sharingAvailable),
        },
        ...(active || preservePending ? {} : { activeAgentId: null, activeTeamId: null, conversations: {}, selection: state.selection + 1 }),
      };
    }
    case "conversation/closed":
      return { ...state, activeAgentId: null, activeTeamId: null, conversations: {}, selection: state.selection + 1 };
    case "thread/opened": {
      const next = withSession(state, (session) => ({
        ...session,
        agents: session.agents.map((agent) => (agent.agentId === action.agentId ? agentOpened(agent, action.thread) : agent)),
      }));
      return {
        ...next,
        activeAgentId: action.agentId,
        activeTeamId: action.teamId,
        conversations: { [action.thread.conversationId]: conversationFrom(action.thread) },
        rail: { ...next.rail, drawerOpen: false },
      };
    }
    case "conversation/event":
      return withConversation(state, action.conversationId, (conversation) => foldEvent(conversation, action.event, actorOf(state, action.conversationId), action.now));
    case "conversation/snapshot": {
      const { payload } = action;
      const next = withConversation(state, action.conversationId, (conversation) => ({
        ...applySnapshot(conversation, payload.messages, payload),
        ...(payload.members === undefined ? {} : { members: payload.members }),
        ...(typeof payload.canManage === "boolean" ? { canManage: payload.canManage } : {}),
      }));
      if (!payload.members) return next;
      return withSession(next, (session) => ({
        ...session,
        agents: session.agents.map((agent) => agent.isRoom && agent.conversationId === action.conversationId
          ? {
            ...agent, members: payload.members!, memberIds: payload.memberIds || [], agentRefs: payload.agentRefs || [], canManage: Boolean(payload.canManage),
            ...(payload.cards ? { cards: payload.cards } : {}),
            ...(payload.defaultAgentRef !== undefined ? { defaultAgentRef: payload.defaultAgentRef } : {}),
          }
          : agent),
      }));
    }
    case "draft/set": {
      if ((state.drafts[action.conversationId] ?? "") === action.text) return state;
      const { [action.conversationId]: _gone, ...rest } = state.drafts;
      return { ...state, drafts: action.text === "" ? rest : { ...rest, [action.conversationId]: action.text } };
    }
    case "send/started":
      return withConversation(state, action.conversationId, (conversation) => sendStarted(conversation, action.now));
    case "send/accepted":
      return withConversation(state, action.conversationId, (conversation) => sendAccepted(conversation, action.inboxId, action.text, action.now));
    case "send/failed": {
      const failed = withConversation(state, action.conversationId, (conversation) => sendFailed(conversation, action.text, action.reason, actorOf(state, action.conversationId), action.now));
      return failed.drafts[action.conversationId] ? failed : reducer(failed, { type: "draft/set", conversationId: action.conversationId, text: action.text });
    }
    case "send/retry": {
      const conversation = state.conversations[action.conversationId];
      const taken = conversation === undefined ? null : takeNotice(conversation, action.messageId);
      if (taken === null) return state;
      return reducer({ ...state, conversations: { ...state.conversations, [action.conversationId]: taken.conversation } }, { type: "draft/set", conversationId: action.conversationId, text: taken.text });
    }
    case "approval/deciding":
      return withConversation(state, action.conversationId, (conversation) => {
        if (action.deciding === (action.approvalId in conversation.approving)) return conversation;
        const { [action.approvalId]: _gone, ...rest } = conversation.approving;
        return { ...conversation, approving: action.deciding ? { ...rest, [action.approvalId]: true } : rest };
      });
    case "approval/expired":
      return withConversation(state, action.conversationId, (conversation) => ({
        ...conversation,
        messages: conversation.messages.map((message) => message.card?.approvalId === action.approvalId ? { ...message, card: { ...message.card, state: "expired" as const } } : message),
      }));
    case "rail/filter":
      return { ...state, rail: { ...state.rail, filter: action.filter } };
    case "rail/toggle": {
      const ids = state.rail.collapsed[action.kind];
      const next = ids.includes(action.id) ? ids.filter((id) => id !== action.id) : [...ids, action.id];
      return { ...state, rail: { ...state.rail, collapsed: { ...state.rail.collapsed, [action.kind]: next } } };
    }
    case "rail/drawer":
      return { ...state, rail: { ...state.rail, drawerOpen: action.open } };
    case "toast/show":
      return { ...state, toastSeq: state.toastSeq + 1, toast: { id: state.toastSeq + 1, text: action.text } };
    case "toast/dismiss":
      return state.toast !== null && state.toast.id === action.id ? { ...state, toast: null } : state;
    case "roomEditor/open":
      return state.roomEditorOpen ? state : { ...state, roomEditorOpen: true };
    case "roomEditor/close":
      return state.roomEditorOpen ? { ...state, roomEditorOpen: false } : state;
    case "room/updated":
      return withSession(state, (session) => ({
        ...session,
        agents: session.agents.map((agent) => (agent.agentId === action.room.agentId && agent.isRoom
          ? { ...agent, ...action.room, lastMessage: agent.lastMessage, conversationId: agent.conversationId }
          : agent)),
      }));
    case "taskMode/set": {
      const { taskMode, installationRevision } = action;
      const next = withConversation(state, action.conversationId, (conversation) => ({ ...conversation, taskMode, installationRevision }));
      return withSession(next, (session) => ({
        ...session,
        agents: session.agents.map((agent) => (agent.conversationId === action.conversationId ? { ...agent, taskMode, installationRevision } as SessionAgent : agent)),
      }));
    }
  }
}

export type Dispatch = (action: Action) => void;

export interface WorkbenchStore {
  getState(): WorkbenchState;
  dispatch: Dispatch;
  subscribe(listener: () => void): () => void;
}

export function createWorkbenchStore(initial: WorkbenchState = initialState()): WorkbenchStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function activeAgent(state: WorkbenchState): SessionAgent | null {
  if (state.session === null || state.activeAgentId === null) return null;
  return state.session.agents.find((agent) => agent.agentId === state.activeAgentId) ?? null;
}

export function activeTeam(state: WorkbenchState): WorkbenchSessionTeam | null {
  if (state.session === null || state.activeTeamId === null) return null;
  return state.session.teams.find((team) => team.teamId === state.activeTeamId) ?? null;
}

export function activeConversation(state: WorkbenchState): ConversationState | null {
  const agent = activeAgent(state);
  return agent === null ? null : state.conversations[agent.conversationId] ?? null;
}

/** True while a task runs, an activity label shows, or a stream has no visible answer yet. */
export function conversationBusy(conversation: ConversationState | null): boolean {
  if (conversation === null) return false;
  if (conversation.task || conversation.busy) return true;
  return Boolean(conversation.stream && !hasVisibleAnswer(conversation.stream.content));
}
