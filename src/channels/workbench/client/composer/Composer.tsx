import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { ELEVATED_FLOAT } from "@/components/elevated";
import { ComposerSendButton } from "@/components/ComposerSendButton";
import { MentionMenu } from "@/components/MentionMenu";
import { MentionTextarea } from "@/components/MentionTextarea";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sendMessage, setDraft } from "../state/actions.ts";
import { conversationMates } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation, activeTeam } from "../state/store.ts";
import { composerPlaceholder, withMention } from "./composer-text.ts";
import { imeEnterGuard, trackComposition } from "./ime-guard.ts";
import { MentionChips } from "./MentionChips.tsx";
import { useMentionPicker } from "./use-mention-picker.ts";

/**
 * The message box under the transcript. The form is the IME's anchor (it measures its box and reads the focused
 * textarea inside it); the foot below the form is outside the anchor and keeps the line where the IME's hint lands.
 */
export function Composer({ textareaRef }: { textareaRef?: RefObject<HTMLTextAreaElement | null> }) {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const team = activeTeam(state);
  const conversation = activeConversation(state);
  const open = agent !== null && conversation !== null;
  const conversationId = open ? agent.conversationId : "";
  const text = open ? state.drafts[conversationId] ?? "" : "";
  const submitting = conversation?.submitting ?? false;
  const mates = useMemo(() => (agent ? conversationMates(agent, team, state.session?.agents ?? []).map((mate) => mate.displayName) : []), [agent, team, state.session?.agents]);
  const peers = useMemo(() => mates.map((name) => ({ name })), [mates]);
  const [caret, setCaret] = useState(0);
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = textareaRef ?? ownRef;
  const pendingCaret = useRef<number | null>(null);
  const picker = useMentionPicker(text, caret, mates);
  useEffect(() => trackComposition(), []);

  // A programmatic edit (a chip, a picked mention) puts the caret after what it added.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (pendingCaret.current === null || !input) return;
    input.focus();
    input.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [text, inputRef]);

  const edit = (next: string, at: number) => {
    setDraft(context, conversationId, next);
    setCaret(at);
  };
  const pickChip = (name: string) => {
    const next = withMention(text, name);
    pendingCaret.current = next.length;
    edit(next, next.length);
  };
  const pickMention = (name: string) => {
    if (picker.query === null) return;
    const before = text.slice(0, picker.query.start);
    const next = `${before}@${name} ${text.slice(caret)}`;
    pendingCaret.current = before.length + name.length + 2;
    picker.dismiss();
    edit(next, pendingCaret.current);
  };
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (open && text.trim() !== "" && !submitting) sendMessage(context, text).catch(() => {});
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method's confirming Enter and arrows pick its own candidates: neither send nor move the @ list.
    if (imeEnterGuard(event.nativeEvent)) return;
    if (picker.open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        picker.move(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pickMention(picker.choices[picker.highlight]!.name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        picker.dismiss();
        return;
      }
    }
    // Enter, Ctrl+Enter and Cmd+Enter send; Shift+Enter keeps the newline.
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };
  const label = t("wb.composer.send");
  return (
    <div data-composer-area="" className="shrink-0 px-5 pb-1 pt-1">
      <div className="chat-column">
        <MentionChips names={mates} disabled={!open} onPick={pickChip} />
        <form data-web-ime-anchor="" onSubmit={submit} className="relative">
          <MentionMenu
            listRef={picker.listRef}
            motion={picker.motion}
            choices={picker.choices}
            highlight={picker.highlight}
            ariaLabel={t("wb.composer.mentionMenu")}
            kindLabel={t("wb.composer.mentionKind")}
            onPick={(choice) => pickMention(choice.name)}
            onHighlight={picker.setHighlight}
          />
          <div className={cn("flex flex-col rounded-2xl px-3 py-2 focus-within:ring-[1.5px] focus-within:ring-accent/50", ELEVATED_FLOAT)}>
            <MentionTextarea
              inputRef={inputRef}
              peers={peers}
              wrapperClassName="self-stretch"
              dir="auto"
              rows={1}
              value={text}
              disabled={!open}
              aria-label={t("wb.composer.label")}
              placeholder={composerPlaceholder(agent, team, mates.length > 0)}
              onChange={(event) => {
                picker.reopen();
                edit(event.target.value, event.target.selectionStart ?? event.target.value.length);
              }}
              onKeyUp={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
              onClick={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
              onKeyDown={onKeyDown}
              className="block max-h-[min(40vh,calc(12*1.5rem))] min-h-6 w-full resize-none overflow-y-auto bg-transparent px-1 py-1 text-[15px] leading-6 outline-none placeholder:text-ink-tertiary disabled:cursor-not-allowed"
            />
            <div className="flex items-center justify-end gap-3 pt-1">
              <span data-composer-hint="" className="text-[12px] text-ink-tertiary max-[520px]:hidden">{t("wb.composer.hint")}</span>
              <ComposerSendButton label={label} title={label} sending={submitting} disabled={!open || text.trim() === "" || submitting} />
            </div>
          </div>
        </form>
        <div data-composer-foot="" aria-hidden="true" className="h-6" />
      </div>
    </div>
  );
}
