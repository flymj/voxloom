import { t } from "@/lib/i18n";
import { startIme } from "../composer/ime.ts";
import { isAbortError, staleSessionError, type WorkbenchApi, WorkbenchApiError } from "../transport/api.ts";
import type { LiveController } from "../transport/stream.ts";
import type { AuthRequestBody, OpenedThread, SessionResponse, TaskModeSaved } from "../transport/types.ts";
import { activeAgent, activeConversation, type AuthScreen, type Dispatch, type WorkbenchState } from "./store.ts";
import { clearStoredToken, readStoredToken, writeRailCollapsed, writeStoredToken } from "./storage.ts";

export interface ActionContext {
  dispatch: Dispatch;
  getState: () => WorkbenchState;
  api: WorkbenchApi;
  /** Live updates of the open conversation; absent where nothing should stream. */
  live?: LiveController;
}

/** Throws the abort error a request raises when the session changed after it started. */
export function guard({ getState }: Pick<ActionContext, "getState">, generation: number): void {
  if (getState().generation !== generation) throw staleSessionError();
}

export function reportError({ dispatch }: Pick<ActionContext, "dispatch">, error: unknown): void {
  if (isAbortError(error) || (error instanceof WorkbenchApiError && error.status === 401)) return;
  const message = error instanceof Error && error.message ? error.message : t("wb.err.requestRetry");
  dispatch({ type: "toast/show", text: message });
}

export function captureTokenFromUrl(): string {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const token = hash.get("token");
  if (!token) return "";
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return token;
}

export async function boot(context: ActionContext, autoOpen = true): Promise<void> {
  const { dispatch, getState, api } = context;
  dispatch({ type: "session/reading" });
  const { generation, sessionRead } = getState();
  const isCurrent = () => {
    const current = getState();
    return current.generation === generation && current.sessionRead === sessionRead;
  };
  const session = await api.request<SessionResponse>("/session", { isCurrent });
  if (!isCurrent()) throw staleSessionError();
  dispatch({ type: "session/loaded", session });
  // The IME bundle reads the stored token for its own requests, so it must be there before the bundle starts.
  const { mode, token } = getState().auth;
  if (mode === "operator" && token) writeStoredToken(token);
  startIme(api);
  const agents = getState().session?.agents ?? [];
  const only = agents[0];
  if (autoOpen && agents.length === 1 && only) await openAgent(context, only.agentId, null);
}

export async function openAgent(context: ActionContext, agentId: string, teamId: string | null, shouldOpen?: () => boolean): Promise<void> {
  const { dispatch, getState, api } = context;
  const generation = getState().generation;
  dispatch({ type: "conversation/closed" });
  const { selection, session } = getState();
  const thread = await api.request<OpenedThread>("/threads", { method: "POST", body: { agentId } });
  guard(context, generation);
  const current = getState();
  if (selection !== current.selection || shouldOpen?.() === false) return;
  // A room-save refresh can preserve the pending selection while replacing
  // the access list. Do not apply a thread for an Agent removed by that read.
  if (session !== current.session && !current.session?.agents.some((agent) => agent.agentId === agentId)) return;
  dispatch({ type: "thread/opened", agentId, teamId, thread });
  const agent = activeAgent(getState());
  context.live?.start(context, thread.conversationId, agent?.shared ? "poll" : "events", () => {
    // A shared Agent or room that is gone for this account: close it and reload the session.
    dispatch({ type: "conversation/closed" });
    boot(context, false).catch((error) => reportError(context, error));
  });
}

export async function restoreSession(context: ActionContext): Promise<void> {
  const { dispatch, getState } = context;
  const fromHash = captureTokenFromUrl();
  const screen: AuthScreen = fromHash ? "operator" : "login";
  dispatch({ type: "session/cleared", screen });
  dispatch({ type: "auth/screen", screen, draftToken: screen === "operator" ? readStoredToken() : "" });
  dispatch({ type: "auth/attempt", mode: fromHash ? "operator" : "account", token: fromHash, restoring: true });
  const generation = getState().generation;
  try {
    await boot(context);
  } catch (error) {
    const stale = getState().generation !== generation;
    if (error instanceof WorkbenchApiError && error.status === 401 && !fromHash && getState().generation === generation + 1 && !getState().auth.user) {
      dispatch({ type: "auth/failed" });
    } else if (!stale && !isAbortError(error) && !(error instanceof WorkbenchApiError && error.status === 401)) {
      dispatch({ type: "auth/failed", error: (error as Error).message || t("wb.auth.enterFailed") });
    }
  } finally {
    if (getState().generation === generation) dispatch({ type: "auth/settled" });
  }
}

export function setAuthScreen({ dispatch }: Pick<ActionContext, "dispatch">, screen: AuthScreen): void {
  dispatch({ type: "auth/screen", screen, draftToken: screen === "operator" ? readStoredToken() : "" });
}

export interface LoginValues {
  username: string;
  password: string;
  displayName: string;
  token: string;
}

export function authenticationBody(values: LoginValues, screen: AuthScreen): AuthRequestBody {
  const body: AuthRequestBody = { username: values.username.trim(), password: values.password };
  if (screen === "register") {
    const displayName = values.displayName.trim();
    if (displayName) body.displayName = displayName;
  }
  return body;
}

export async function submitLogin(context: ActionContext, values: LoginValues): Promise<void> {
  const { dispatch, getState, api } = context;
  const state = getState();
  if (state.auth.busy) return;
  const screen = state.auth.screen;
  const token = values.token.trim();
  const body = authenticationBody(values, screen);
  if (screen === "register" && body.password.length < 10) {
    dispatch({ type: "auth/failed", error: t("wb.auth.passwordShort") });
    return;
  }
  dispatch({ type: "session/cleared" });
  const generation = getState().generation;
  dispatch({ type: "auth/attempt", mode: screen === "operator" ? "operator" : "account", token: screen === "operator" ? token : "", restoring: false });
  try {
    if (screen !== "operator") {
      await api.request(`/api/auth/v1/${screen === "register" ? "register" : "login"}`, { method: "POST", body });
      guard(context, generation);
    }
    await boot(context);
  } catch (error) {
    if (getState().generation === generation && !isAbortError(error) && !(error instanceof WorkbenchApiError && error.status === 401)) {
      dispatch({ type: "auth/failed", error: (error as Error).message || t("wb.auth.enterFailed") });
    }
  } finally {
    if (getState().generation === generation) dispatch({ type: "auth/settled" });
  }
}

export async function logout(context: ActionContext): Promise<void> {
  const { dispatch, getState, api } = context;
  const accountId = getState().auth.user?.userId;
  clearStoredToken();
  dispatch({ type: "session/cleared", screen: "login" });
  const generation = getState().generation;
  dispatch({ type: "auth/attempt", mode: "account", token: "", restoring: false });
  try {
    await api.request("/api/auth/v1/logout", { method: "POST", body: {}, ...(accountId === undefined ? {} : { accountId }) });
    guard(context, generation);
  } catch (error) {
    if (getState().generation === generation && !isAbortError(error)) dispatch({ type: "auth/failed", error: t("wb.auth.logoutUnconfirmed") });
  } finally {
    if (getState().generation === generation) dispatch({ type: "auth/settled" });
  }
}

/** The host callbacks of the transport: a 401 or a changed account ends the session. */
export function sessionEnded(context: Pick<ActionContext, "dispatch">, mode: "account" | "operator", message: string): void {
  if (mode === "operator") clearStoredToken();
  context.dispatch({ type: "session/cleared", error: message });
}

export function setFilter({ dispatch }: Pick<ActionContext, "dispatch">, filter: string): void {
  dispatch({ type: "rail/filter", filter });
}

export function toggleRail({ dispatch, getState }: Pick<ActionContext, "dispatch" | "getState">, kind: "sections" | "teams", id: string): void {
  dispatch({ type: "rail/toggle", kind, id });
  writeRailCollapsed(getState().rail.collapsed);
}

export function setDrawer({ dispatch }: Pick<ActionContext, "dispatch">, open: boolean): void {
  dispatch({ type: "rail/drawer", open });
}

export function openRoomEditor({ dispatch }: Pick<ActionContext, "dispatch">): void {
  dispatch({ type: "roomEditor/open" });
}

export function closeRoomEditor({ dispatch }: Pick<ActionContext, "dispatch">): void {
  dispatch({ type: "roomEditor/close" });
}

/** Reloads the session list; the open conversation stays open while it is still in it. */
export function refreshSession(context: ActionContext): Promise<void> {
  return boot(context, false);
}

/**
 * Switches the open conversation's private-task mode. The screen follows what the server answers; a revision conflict
 * means the conversation changed elsewhere, so the session is reloaded before the error is shown.
 */
export async function toggleTaskMode(context: ActionContext): Promise<void> {
  const { dispatch, getState, api } = context;
  const state = getState();
  const agent = activeAgent(state);
  if (!agent || !agent.conversationId) return;
  const { generation, selection } = state;
  const conversationId = agent.conversationId;
  const taskMode = agent.taskMode === "private_task" ? "conversation" : "private_task";
  try {
    const saved = await api.request<TaskModeSaved>(`/conversations/${encodeURIComponent(conversationId)}/task-mode`, {
      method: "POST",
      body: { taskMode, expectedRevision: agent.installationRevision },
    });
    if (generation !== getState().generation) return;
    dispatch({ type: "taskMode/set", conversationId, taskMode: saved.taskMode, installationRevision: saved.installationRevision });
  } catch (error) {
    if (generation !== getState().generation || selection !== getState().selection) return;
    if (error instanceof WorkbenchApiError && error.status === 409) await refreshSession(context).catch(() => {});
    reportError(context, error);
  }
}

/** Sends the draft of the open conversation; a failure leaves a notice row that puts the text back. */
export async function sendMessage(context: ActionContext, rawText: string): Promise<void> {
  const { dispatch, getState, api } = context;
  const state = getState();
  const agent = activeAgent(state);
  const text = rawText.trim();
  if (!agent || !agent.conversationId || !text || activeConversation(state)?.submitting) return;
  const { generation, selection } = state;
  const conversationId = agent.conversationId;
  dispatch({ type: "draft/set", conversationId, text: "" });
  dispatch({ type: "send/started", conversationId, now: Date.now() });
  try {
    const accepted = await api.request<{ inboxId: string }>(`/conversations/${encodeURIComponent(conversationId)}/messages`, { method: "POST", body: { text } });
    if (generation !== getState().generation || selection !== getState().selection) return;
    dispatch({ type: "send/accepted", conversationId, inboxId: accepted.inboxId, text, now: Date.now() });
  } catch (error) {
    if (generation !== getState().generation || selection !== getState().selection || isAbortError(error) || (error instanceof WorkbenchApiError && error.status === 401)) return;
    dispatch({ type: "send/failed", conversationId, text, reason: error instanceof Error ? error.message : "", now: Date.now() });
  }
}

/** Takes a failed message's notice away and puts its text back as the draft. */
export function retrySend({ dispatch, getState }: Pick<ActionContext, "dispatch" | "getState">, messageId: string): void {
  const agent = activeAgent(getState());
  if (agent) dispatch({ type: "send/retry", conversationId: agent.conversationId, messageId });
}

export function setDraft({ dispatch }: Pick<ActionContext, "dispatch">, conversationId: string, text: string): void {
  dispatch({ type: "draft/set", conversationId, text });
}

/**
 * Answers a pending approval card. The host settles the card and the result arrives as an `approval` event; a 404 or 409
 * means the card is gone or changed, so it reads as expired.
 */
export async function decideApproval(context: ActionContext, approvalId: string, decision: "approve" | "reject"): Promise<void> {
  const { dispatch, getState, api } = context;
  const state = getState();
  const agent = activeAgent(state);
  const conversation = activeConversation(state);
  const card = conversation?.messages.find((message) => message.card?.approvalId === approvalId)?.card;
  if (!agent || !conversation || !card || card.state !== "pending" || conversation.approving[approvalId]) return;
  const { generation, selection } = state;
  const conversationId = agent.conversationId;
  dispatch({ type: "approval/deciding", conversationId, approvalId, deciding: true });
  try {
    await api.request(
      `/conversations/${encodeURIComponent(conversationId)}/private-tasks/${encodeURIComponent(card.requestId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: { decision, expectedRevision: card.revision } },
    );
  } catch (error) {
    if (generation !== getState().generation || selection !== getState().selection) return;
    dispatch({ type: "approval/deciding", conversationId, approvalId, deciding: false });
    if (error instanceof WorkbenchApiError && (error.status === 404 || error.status === 409)) dispatch({ type: "approval/expired", conversationId, approvalId });
    reportError(context, error);
  }
}
