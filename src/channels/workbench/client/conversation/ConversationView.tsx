import { useCallback, useMemo, useRef } from "react";
import { t } from "@/lib/i18n";
import { Composer } from "../composer/Composer.tsx";
import { decideApproval, retrySend } from "../state/actions.ts";
import { roomMentionNames } from "../state/selectors.ts";
import type { WorkbenchActivityCall } from "../transport/types.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation } from "../state/store.ts";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { MentionNames } from "./mention-names.ts";
import { Transcript } from "./Transcript.tsx";

/** What a conversation with no rows says; a room reads differently from a one-to-one chat. */
function EmptyConversation({ text, agentId, name }: { text: string; agentId: string; name: string }) {
  return (
    <div data-conversation-empty="" className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center">
      <ConversationAvatar kind="agent" id={agentId} name={name} size={40} />
      <p className="max-w-md text-[14px] leading-relaxed text-ink-secondary">{text}</p>
    </div>
  );
}

/** The open conversation: its transcript with the composer below it. */
export function ConversationView({ activity }: { activity?: readonly WorkbenchActivityCall[] }) {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const conversation = activeConversation(state);
  const input = useRef<HTMLTextAreaElement>(null);
  const decide = useCallback((approvalId: string, decision: "approve" | "reject") => {
    decideApproval(context, approvalId, decision).catch(() => {});
  }, [context]);
  const retry = useCallback((messageId: string) => {
    retrySend(context, messageId);
    input.current?.focus();
  }, [context]);
  const names = useMemo(() => (agent ? roomMentionNames(agent) : []), [agent]);
  if (!agent || !conversation) return null;
  const empty = agent.isRoom ? t("wb.stage.emptyRoom") : t("wb.stage.emptyAgent", { name: agent.displayName });
  return (
    <MentionNames value={names}>
      <Transcript
        key={agent.conversationId}
        conversationId={agent.conversationId}
        conversation={conversation}
        {...(activity ? { activity } : {})}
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
