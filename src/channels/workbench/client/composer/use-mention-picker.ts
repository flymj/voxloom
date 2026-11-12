import { useEffect, useMemo, useRef, useState } from "react";
import { useMenuMotion } from "@/components/MenuMotion";
import { mentionChoicesForQuery, mentionQueryAt } from "@/lib/mentions";
import type { MentionChoiceRow } from "../state/cards.ts";

/** The @ list for the word at the caret: its rows, the highlighted one, and what picking or dismissing does. */
export function useMentionPicker(text: string, caret: number, rows: readonly MentionChoiceRow[]) {
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const query = rows.length > 0 ? mentionQueryAt(text, caret) : null;
  const choices = useMemo(
    () => (query === null || query.start === dismissedAt ? [] : mentionChoicesForQuery(rows.map((row) => ({ id: row.name, name: row.name, caption: row.caption, match: row.match })), query.query)),
    [rows, query?.start, query?.query, dismissedAt],
  );
  const open = choices.length > 0;
  const motion = useMenuMotion(open);
  const highlight = Math.min(highlighted, Math.max(choices.length - 1, 0));
  useEffect(() => setHighlighted(0), [query?.start, query?.query]);
  useEffect(() => {
    if (open) listRef.current?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, open]);
  return {
    open,
    choices,
    motion,
    listRef,
    highlight,
    query,
    setHighlight: setHighlighted,
    move: (delta: number) => setHighlighted((highlight + delta + choices.length) % choices.length),
    dismiss: () => setDismissedAt(query?.start ?? null),
    reopen: () => setDismissedAt(null),
  };
}
