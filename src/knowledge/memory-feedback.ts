import type { ChannelConnection, ConversationInstallation, FeedbackEvent } from "../domain.ts";
import { PersistenceConflictError, type InboxRecord, type Registry } from "../storage/registry.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { MemoryAction } from "./memory-actions.ts";
import type { MemoryActor } from "./memory-lifecycle.ts";

/**
 * Group memory M5 👎 loop (plan 2.10.2 M5 "👎 反馈").
 *
 * A negative feedback on an answer looks up the entries that answer was
 * submitted with (memory_injections) and records one `retire` proposal for
 * them, idempotent by the feedback event ID. When the feedback actor may
 * retire every target it is executed at once; otherwise it stays a
 * proposal. The reply lists group short codes only, and is not sent in
 * `memoryPrompts=off`.
 *
 * A feedback event is not a ChannelEvent: the actor comes from the channel
 * callback whose connection ownership the acceptance already verified, and
 * whether it is a human is decided here from `feedback.actorId` and the
 * provider rules, not with humanTriggeredEvent.
 */

export function feedbackActorIsHuman(feedback: Pick<FeedbackEvent, "provider" | "actorId">, connection: Pick<ChannelConnection, "clientId" | "robotCode"> | null): boolean {
  // Only DingTalk and Feishu deliver feedback callbacks; both carry the
  // clicking user's own ID. The app's own identities are never a human.
  if (feedback.provider !== "dingtalk" && feedback.provider !== "feishu") return false;
  const actorId = feedback.actorId.trim();
  if (actorId === "" || actorId.length > 256) return false;
  if (connection !== null && (actorId === connection.clientId || (connection.robotCode !== "" && actorId === connection.robotCode))) return false;
  return true;
}

export interface NegativeFeedbackResult {
  action: MemoryAction | null;
  executed: boolean;
  reply: string | null;
}

export function feedbackReplyKey(feedback: Pick<FeedbackEvent, "provider" | "providerEventId">): string {
  return `feedback-reply:${feedback.provider}:${feedback.providerEventId}`;
}

function replyText(store: WorkspaceStore, action: MemoryAction): string {
  const codes = action.targets.map(target => store.memory().get(target.candidate_id)?.shortCode).filter((code): code is string => code !== undefined);
  const listed = codes.map(code => `\`${code}\``).join("、");
  if (action.status === "applied") return `已根据你的反馈撤下这次回答用到的群记忆：${listed}。`;
  if (action.status === "pending") {
    return `这次回答用到了群记忆 ${listed}。已记下撤下提议 \`${action.shortCode}\`，需要管理人或操作者回复「确认提议 ${action.shortCode}」后生效。`;
  }
  return `这次回答用到的群记忆 ${listed} 已有变化，撤下提议 \`${action.shortCode}\` 没有执行。`;
}

export function handleNegativeFeedback(input: {
  registry: Registry;
  store: WorkspaceStore;
  installation: ConversationInstallation;
  inbox: InboxRecord;
  feedback: FeedbackEvent;
  now: number;
}): NegativeFeedbackResult {
  const { registry, store, installation, inbox, feedback, now } = input;
  const none: NegativeFeedbackResult = { action: null, executed: false, reply: null };
  if (feedback.sentiment !== "negative") return none;
  if (!feedbackActorIsHuman(feedback, registry.getConnection(feedback.connectionId))) return none;
  const sourceEventId = `feedback:${feedback.provider}:${feedback.providerEventId}`;
  const actions = store.memoryActions();
  let action = actions.bySourceEvent(sourceEventId);
  if (action === null) {
    // Submitted injections plus what the run read with group_memory.recall (M6).
    const admission = registry.getInboxRunAdmission(inbox.inboxId);
    const used = [...new Set([
      ...store.memoryInjections().list(inbox.inboxId).filter(row => row.state === "submitted").map(row => row.candidateId),
      ...(admission === null ? [] : store.memoryInjections().toolReadsForClientRequest(admission.clientRequestId)),
    ])]
      .filter(id => {
        const entry = store.memory().get(id);
        return entry !== null && entry.scope === "group" && entry.status === "active";
      });
    if (used.length === 0) return none;
    action = actions.propose({ action: "retire", candidateIds: used, proposerActorId: feedback.actorId, source: "feedback", sourceEventId, now }).action;
  }
  const stewards = new Set(registry.listMemoryStewards(installation.installationId).map(row => row.actorId));
  const direct = inbox.event.conversationKind === "direct";
  const actor: MemoryActor = { actorId: feedback.actorId, role: direct || stewards.has(feedback.actorId) ? "steward" : "member", via: "group", stewards };
  let executed = false;
  if (action.status === "pending" && actions.authorizedForAll(action, actor)) {
    const outcome = actions.confirm(action.actionId, actor, now);
    action = outcome.action;
    executed = outcome.outcome === "applied";
  }
  const reply = replyText(store, action);
  if (registry.memoryPrompts(installation.installationId) === "off") return { action, executed, reply: null };
  const key = feedbackReplyKey(feedback);
  try {
    registry.enqueueOutbound({
      inboxId: key,
      replyToInboxId: inbox.inboxId,
      connectionId: inbox.event.connectionId,
      conversationId: inbox.event.conversationId,
      inboundTransportEventId: inbox.event.transportEventId,
      body: { text: reply, format: "text" },
      availableAt: now,
    });
  } catch (error) {
    // A replay whose proposal changed state since the first reply keeps the first reply.
    if (!(error instanceof PersistenceConflictError)) throw error;
  }
  store.retainAssistantMessage({
    runtimeRunId: key,
    actorId: installation.agentId,
    actorDisplayName: registry.getAgent(installation.agentId)?.displayName ?? "Agent",
    text: reply,
    recordedAt: now,
    messageType: "control",
    sourceForgetEpoch: store.memory().forgetEpoch(),
    memoryRefs: action.targets.map(target => target.candidate_id),
    promptInboxId: key,
  });
  return { action, executed, reply };
}
