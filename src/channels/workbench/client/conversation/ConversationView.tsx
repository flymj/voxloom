import { useCallback, useMemo, useRef } from "react";
import { t } from "@/lib/i18n";
import { Composer } from "../composer/Composer.tsx";
import { decideApproval, retrySend } from "../state/actions.ts";
import { conversationMates } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation, activeTeam } from "../state/store.ts";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { MentionNames } from "./mention-names.ts";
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

/** The open conversation: its transcript with the composer below it. */
export function ConversationView() {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const team = activeTeam(state);
  const conversation = activeConversation(state);
  const input = useRef<HTMLTextAreaElement>(null);
  const decide = useCallback((approvalId: string, decision: "approve" | "reject") => {
    decideApproval(context, approvalId, decision).catch(() => {});
  }, [context]);
  const retry = useCallback((messageId: string) => {
    retrySend(context, messageId);
    input.current?.focus();
  }, [context]);
  const mates = useMemo(() => (agent ? conversationMates(agent, team, state.session?.agents ?? []).map((mate) => mate.displayName) : []), [agent, team, state.session?.agents]);
  if (!agent || !conversation) return null;
  const empty = agent.isRoom
    ? t("wb.stage.emptyRoom")
    : mates.length
      ? t("wb.stage.emptyMates", { name: agent.displayName })
      : t("wb.stage.emptyAgent", { name: agent.displayName });
  return (
    <MentionNames value={mates}>
      <Transcript
        key={agent.conversationId}
        conversationId={agent.conversationId}
        conversation={conversation}
        agent={agent}
        user={state.auth.user}
        empty={<EmptyConversation text={empty} agentId={agent.agentId} name={agent.displayName} />}
        onDecide={decide}
        onRetry={retry}
      />
      <Composer textareaRef={input} />
    </MentionNames>
  );
}
