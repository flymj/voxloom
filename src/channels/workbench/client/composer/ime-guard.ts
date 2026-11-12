/**
 * Enter during IME composition commits the composition and must never submit.
 * WebKit can fire the committing Enter after `compositionend` with isComposing
 * already false but the legacy keyCode 229, so the tracked composition state,
 * isComposing and keyCode 229 all count.
 */
let composing = false;
const tracked = new WeakSet<Document>();

function install(): void {
  if (typeof document === "undefined" || tracked.has(document)) return;
  tracked.add(document);
  document.addEventListener("compositionstart", () => { composing = true; }, true);
  document.addEventListener("compositionend", () => { composing = false; }, true);
}

export interface EnterKeyEvent {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
}

/** True when the key event is part of an IME composition. */
export function imeEnterGuard(event: Pick<EnterKeyEvent, "isComposing" | "keyCode">): boolean {
  install();
  return Boolean(composing || event.isComposing || event.keyCode === 229);
}

/** True for an Enter keydown that must not trigger a submit or send. */
export function enterIsComposing(event: EnterKeyEvent): boolean {
  return event.key === "Enter" && imeEnterGuard(event);
}

/** Starts composition tracking; call once at startup so the first composition is seen. */
export function trackComposition(): void {
  install();
}

/** Test hook: forget tracked composition state. */
export function resetCompositionTracking(): void {
  composing = false;
}
