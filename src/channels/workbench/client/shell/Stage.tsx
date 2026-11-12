import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { Composer } from "../composer/Composer.tsx";
import { ConversationView } from "../conversation/ConversationView.tsx";
import { Header } from "../conversation/Header.tsx";
import { HeaderActions } from "../panels/HeaderActions.tsx";
import { ActivityPanel } from "../panels/ActivityPanel.tsx";
import { useActivity } from "../panels/use-activity.ts";
import { LoopPanel } from "../panels/LoopPanel.tsx";
import { useLoops } from "../panels/use-loops.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation } from "../state/store.ts";

export function Stage() {
  const { state } = useStore();
  const agent = activeAgent(state);
  const open = agent !== null && activeConversation(state) !== null;
  const conversationId = open && state.auth.mode === "account" ? agent.conversationId : null;
  const [loopsOpen, setLoopsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const loops = useLoops(conversationId, loopsOpen);
  const task = activeConversation(state)?.task ?? null;
  const activity = useActivity(conversationId, `${task?.requestId ?? ""}:${task?.state ?? ""}`, task !== null);
  useEffect(() => { setLoopsOpen(false); setActivityOpen(false); }, [conversationId]);
  return (
    <main aria-label={t("wb.stage.label")} className="flex min-w-0 flex-1 flex-col bg-app">
      <Header actions={open ? <HeaderActions loops={loops} loopsOpen={loopsOpen} onToggleLoops={() => setLoopsOpen((value) => !value)} activity={activity} activityOpen={activityOpen} onToggleActivity={() => setActivityOpen((value) => !value)} /> : undefined} />
      {open && loopsOpen && <LoopPanel loops={loops} />}
      {open && activityOpen && activity.calls.length > 0 && <ActivityPanel activity={activity} />}
      {open ? (
        <ConversationView activity={activity.calls} />
      ) : (
        <>
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <p className="max-w-md text-center text-[14px] leading-relaxed text-ink-secondary">{t(state.activeAgentId === null ? "wb.stage.emptyNone" : "wb.stage.emptyAgent", { name: "" })}</p>
          </div>
          <Composer />
        </>
      )}
    </main>
  );
}
