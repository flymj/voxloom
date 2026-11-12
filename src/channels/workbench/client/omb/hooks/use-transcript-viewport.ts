// Adapted from OpenMausBot src/hooks/use-transcript-viewport.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DependencyList, type PointerEvent, type TouchEvent, type WheelEvent } from "react";
import { BOTTOM_FOLLOW_THRESHOLD, shouldResumeBottomFollow, useBottomFollowResize } from "@/lib/bottom-follow";

const WIDGETS_WITH_OWN_ARROW_KEYS = '[role="menu"], [role="menubar"], [role="listbox"], [role="tree"], [role="grid"], [role="tablist"], [role="radiogroup"], [role="slider"], select, [contenteditable="true"]';

/**
 * Bottom-follow for a transcript: it follows new content until the reader scrolls up, and resumes at the bottom.
 * `viewKey` names the conversation shown (a change re-arms following); `pinOn` lists what should pull the view down
 * while following.
 */
export function useTranscriptViewport({ viewKey, pinOn }: { viewKey: string; pinOn: DependencyList }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Follow breaks only on an upward user gesture: content growth flickers "at bottom" false for a frame.
  const [following, setFollowing] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchY = useRef(0);

  const setFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollowing(next);
  }, []);
  useBottomFollowResize(scrollRef, contentRef, followRef, viewKey);
  useEffect(() => setFollow(true), [viewKey, setFollow]);

  // `following` is omitted on purpose: re-arming only arms future content and never scrolls.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    el.scrollTop = el.scrollHeight;
    previousScrollTop.current = el.scrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinOn is the caller's dependency list
  }, [viewKey, ...pinOn]);

  // Rows inserted above the view push it down; the capture lets the next commit put the reader back.
  const heldHeight = useRef<number | null>(null);
  const holdForPrepend = useCallback(() => {
    heldHeight.current = scrollRef.current ? scrollRef.current.scrollHeight : null;
    setFollow(false);
  }, [setFollow]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (heldHeight.current === null || !el) return;
    el.scrollTop += el.scrollHeight - heldHeight.current;
    previousScrollTop.current = el.scrollTop;
    heldHeight.current = null;
  });

  const canScroll = () => {
    const el = scrollRef.current;
    return Boolean(el && el.scrollHeight - el.clientHeight >= 1);
  };
  const atEnd = () => {
    const el = scrollRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement;
      const ownKeys = typeof (event.target as Element | null)?.closest === "function" && Boolean((event.target as Element).closest(WIDGETS_WITH_OWN_ARROW_KEYS));
      if (ownKeys || !canScroll()) return;
      if (event.key === "PageUp" || ((event.key === "Home" || event.key === "ArrowUp") && !typing)) setFollow(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setFollow]);

  const jumpToLatest = useCallback(() => {
    setFollow(true);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    previousScrollTop.current = el.scrollTop;
  }, [setFollow]);

  const scrollHandlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      // Grabbing the scrollbar is a scroll gesture: its lane lies past clientWidth.
      const el = scrollRef.current;
      if (el && event.target === el && event.nativeEvent.offsetX >= el.clientWidth) setFollow(false);
    },
    onWheel: (event: WheelEvent<HTMLDivElement>) => {
      if (event.deltaY < 0 && canScroll()) setFollow(false);
      else if (atEnd()) setFollow(true);
    },
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      touchY.current = event.touches[0]?.clientY ?? 0;
    },
    onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
      const y = event.touches[0]?.clientY ?? 0;
      if (y > touchY.current + 4 && canScroll()) setFollow(false);
      else if (atEnd()) setFollow(true);
    },
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      const scrollTop = el.scrollTop;
      const resume = shouldResumeBottomFollow({
        following: followRef.current,
        previousScrollTop: previousScrollTop.current,
        scrollTop,
        distanceFromBottom: el.scrollHeight - scrollTop - el.clientHeight,
      });
      previousScrollTop.current = scrollTop;
      if (resume) setFollow(true);
    },
  };

  return { scrollRef, contentRef, following, followRef, holdForPrepend, jumpToLatest, scrollHandlers };
}
