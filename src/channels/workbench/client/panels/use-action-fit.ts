import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

const GAP = 8;
const MORE_WIDTH = 32;

export interface ActionFit {
  /** How many of the actions stay in the header; the rest go to the menu. */
  inline: number;
}

/**
 * Decides how many of the `keys`' buttons fit in `slot`. The slot's width does not depend on its content, so a button's
 * width is remembered while it is shown and used to place it again after it has moved to the menu. Until every width is
 * known all buttons are shown, which measures them before the first paint. A slot with no layout (width 0) keeps them all.
 */
export function useActionFit(slot: RefObject<HTMLElement | null>, keys: readonly string[]): ActionFit {
  const widths = useRef(new Map<string, number>());
  const [fitted, setFitted] = useState(keys.length);
  const [, learned] = useState(0);
  const measure = useCallback(() => {
    const element = slot.current;
    if (!element) return;
    let added = false;
    for (const button of element.querySelectorAll<HTMLElement>("[data-action-key]")) {
      const width = button.getBoundingClientRect().width;
      if (width <= 0) continue;
      if (!widths.current.has(button.dataset["actionKey"]!)) added = true;
      widths.current.set(button.dataset["actionKey"]!, width);
    }
    // The count rendered below depends on which widths are known, so a newly learned width needs a render even when `fitted` stays as it was
    // (an action that arrives after the first fit is shown unmeasured, and would otherwise stay in the header beside the ones that fit).
    if (added) learned((count) => count + 1);
    const available = element.clientWidth;
    if (!available) return setFitted(keys.length);
    const known = keys.map((key) => widths.current.get(key));
    if (known.some((width) => width === undefined)) return;
    let best = 0;
    for (let count = keys.length; count >= 0; count -= 1) {
      const shown = (known as number[]).slice(0, count);
      const used = shown.reduce((sum, width) => sum + width, 0) + GAP * Math.max(0, shown.length - 1) + (count < keys.length ? MORE_WIDTH + (count > 0 ? GAP : 0) : 0);
      if (used <= available + 0.5) {
        best = count;
        break;
      }
    }
    setFitted(best);
  }, [slot, keys.join("\u0001")]);
  useLayoutEffect(measure);
  useEffect(() => {
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "function" && slot.current ? new ResizeObserver(measure) : null;
    if (observer && slot.current) observer.observe(slot.current);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [measure, slot]);
  const unmeasured = keys.some((key) => !widths.current.has(key));
  return { inline: unmeasured ? keys.length : Math.min(fitted, keys.length) };
}
