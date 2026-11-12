// Adapted from OpenMausBot src/components/GlassScrollFrame.tsx (scroll fade) @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type RefObject } from "react";

import { cn } from "@/lib/cn";

type ScrollFade = "start" | "end" | "both";

/** Which edges of a scrolling list have more of it past them. */
export function scrollFadeOf({ scrollTop, scrollHeight, clientHeight }: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): ScrollFade | null {
  const start = scrollTop > 1;
  const end = scrollTop < scrollHeight - clientHeight - 1;
  return start && end ? "both" : start ? "start" : end ? "end" : null;
}

function watchScrollFade(list: HTMLElement, frame: HTMLElement): () => void {
  const update = () => {
    const fade = scrollFadeOf(list);
    if (fade) frame.setAttribute("data-scroll-fade", fade);
    else frame.removeAttribute("data-scroll-fade");
  };
  update();
  list.addEventListener("scroll", update, { passive: true });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
  resize?.observe(list);
  for (const child of Array.from(list.children)) resize?.observe(child);
  return () => {
    list.removeEventListener("scroll", update);
    resize?.disconnect();
    frame.removeAttribute("data-scroll-fade");
  };
}

const FADE_BAND = "pointer-events-none absolute inset-x-0 z-10 h-6 bg-[var(--scroll-fade-surface,var(--color-panel))] opacity-0 transition-opacity duration-150 ease-out";

/** A scrolling list whose content melts into the canvas at an edge that has more past it. */
export function FadeScroller({ listRef, className, children, ...rest }: HTMLAttributes<HTMLDivElement> & { listRef: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!frame.current || !listRef.current) return;
    return watchScrollFade(listRef.current, frame.current);
  }, [listRef]);
  return (
    <div ref={frame} data-scroll-fade-frame="" className="group/fade relative min-h-0 flex-1 [--scroll-fade-surface:var(--color-app)]">
      <div ref={listRef} className={cn("h-full overflow-y-auto", className)} {...rest}>
        {children}
      </div>
      <div aria-hidden="true" data-scroll-fade-edge="top"
        className={cn(FADE_BAND, "top-0 [mask-image:linear-gradient(to_bottom,black,transparent)] group-data-[scroll-fade=start]/fade:opacity-100 group-data-[scroll-fade=both]/fade:opacity-100")} />
      <div aria-hidden="true" data-scroll-fade-edge="bottom"
        className={cn(FADE_BAND, "bottom-0 [mask-image:linear-gradient(to_top,black,transparent)] group-data-[scroll-fade=end]/fade:opacity-100 group-data-[scroll-fade=both]/fade:opacity-100")} />
    </div>
  );
}
