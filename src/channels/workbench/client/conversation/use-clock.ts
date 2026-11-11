import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let ticks = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => {
    ticks += 1;
    for (const notify of [...listeners]) notify();
  }, 1000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const idle = () => () => {};
const snapshot = () => ticks;

/** The current time, re-read once per second while `active`; nothing ticks otherwise. One timer serves every active reader. */
export function useClock(active: boolean): number {
  useSyncExternalStore(active ? subscribe : idle, snapshot, snapshot);
  return Date.now();
}
