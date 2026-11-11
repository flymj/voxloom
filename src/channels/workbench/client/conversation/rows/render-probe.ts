let probe: ((key: string) => void) | null = null;

/** Test seam: sees the key of every row component that renders. */
export function setRenderProbe(next: ((key: string) => void) | null): void {
  probe = next;
}

export function noteRender(key: string): void {
  probe?.(key);
}
