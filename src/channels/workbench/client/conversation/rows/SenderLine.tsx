import { t } from "@/lib/i18n";
import { ConversationAvatar } from "../ConversationAvatar.tsx";
import { clockText } from "../../state/view-models.ts";


/** The line above the first bubble of a speaker: avatar, name, an AI badge for room Agents and the time. */
export function SenderLine({ actorId, name, isAgent = false, at = 0 }: { actorId: string; name: string; isAgent?: boolean; at?: number }) {
  return (
    <div data-sender="" className="mb-1 flex items-center gap-2 px-0.5">
      <ConversationAvatar kind="agent" id={actorId} name={name} size={24} />
      <span className="min-w-0 truncate text-[13px] font-medium text-ink-secondary">{name}</span>
      {isAgent && <span data-ai-badge="" className="shrink-0 rounded bg-accent/15 px-1 text-[12px] font-semibold leading-4 text-accent-text">{t("wb.conv.ai")}</span>}
      {at > 0 && <time className="shrink-0 tabular-nums leading-[18px] text-[12px] text-ink-tertiary">{clockText(at)}</time>}
    </div>
  );
}
