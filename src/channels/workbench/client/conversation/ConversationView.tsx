import { useCallback } from "react";
import { t } from "@/lib/i18n";
import { decideApproval } from "../state/actions.ts";
import { mentionMates } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation, activeTeam } from "../state/store.ts";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { Transcript } from "./Transcript.tsx";

/** What a conversation with no rows says; the room and the Agent with colleagues to hand work to each read differently. */
function EmptyConversation({ text, agentId, name }: { text: string; agentId: string; name: string }) {
  return (
    <div data-conversation-empty="" className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center">
      <ConversationAvatar kind="agent" id={agentId} name={name} size={40} />
      <p className="max-w-md text-[14px] leading-relaxed text-ink-secondary">{text}</p>
    </div>
  );
}

/** The open conversation: its transcript, ready for a composer below it. */
export function ConversationView({ onRetry }: { onRetry?: (messageId: string) => void }) {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const team = activeTeam(state);
  const conversation = activeConversation(state);
  const decide = useCallback((approvalId: string, decision: "approve" | "reject") => {
    decideApproval(context, approvalId, decision).catch(() => {});
  }, [context]);
  if (!agent || !conversation) return null;
  const mates = agent.shared && !agent.isRoom ? [] : mentionMates(agent, team, state.session?.agents ?? []);
  const empty = agent.isRoom
    ? t("wb.stage.emptyRoom")
    : mates.length
      ? t("wb.stage.emptyMates", { name: agent.displayName })
      : t("wb.stage.emptyAgent", { name: agent.displayName });
  return (
    <Transcript
      key={agent.conversationId}
      conversationId={agent.conversationId}
      conversation={conversation}
      agent={agent}
      user={state.auth.user}
      empty={<EmptyConversation text={empty} agentId={agent.agentId} name={agent.displayName} />}
      onDecide={decide}
      {...(onRetry ? { onRetry } : {})}
    />
  );
}
