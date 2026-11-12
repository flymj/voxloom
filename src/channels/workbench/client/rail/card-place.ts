/** Where a card popover goes: under its info button when it fits, else over it, never past the viewport, and it scrolls inside when taller than the room. */
export interface PopoverPlace {
  left: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

export const POPOVER_WIDTH = 256;
const GAP = 4;
const EDGE = 8;

export function popoverPlace(
  anchor: { right: number; top: number; bottom: number },
  contentHeight: number,
  viewport: { width: number; height: number },
): PopoverPlace {
  const width = Math.min(POPOVER_WIDTH, viewport.width - 32);
  const left = Math.max(EDGE, Math.min(anchor.right - width, viewport.width - width - EDGE));
  const below = viewport.height - anchor.bottom - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  if (contentHeight <= below || below >= above) return { left, top: anchor.bottom + GAP, maxHeight: Math.max(below, 0) };
  return { left, bottom: viewport.height - anchor.top + GAP, maxHeight: Math.max(above, 0) };
}
