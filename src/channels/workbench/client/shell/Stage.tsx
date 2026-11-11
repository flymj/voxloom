import { t } from "@/lib/i18n";
import { Composer } from "../composer/Composer.tsx";
import { ConversationView } from "../conversation/ConversationView.tsx";
import { Header } from "../conversation/Header.tsx";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation } from "../state/store.ts";

export function Stage() {
  const { state } = useStore();
  const open = activeAgent(state) !== null && activeConversation(state) !== null;
  return (
    <main aria-label={t("wb.stage.label")} className="flex min-w-0 flex-1 flex-col bg-app">
      <Header />
      {open ? (
        <ConversationView />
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
