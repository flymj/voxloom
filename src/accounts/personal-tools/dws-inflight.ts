/**
 * In-flight DWS action operations per user, shared by the action driver and the account lifecycle (created once per
 * DWS runtime). Revoke aborts them and awaits their end before it may remove credentials, so a running DWS can no longer
 * write a token into a directory that is being deleted.
 */
export interface DwsInflightHandle { readonly signal: AbortSignal; end(): void }
export class DwsInflightRegistry {
  readonly #entries = new Map<string, Set<{ controller: AbortController; done: Promise<void> }>>();

  begin(userId: string): DwsInflightHandle {
    let finish!: () => void;
    const entry = { controller: new AbortController(), done: new Promise<void>((resolve) => { finish = resolve; }) };
    let set = this.#entries.get(userId);
    if (!set) this.#entries.set(userId, set = new Set());
    set.add(entry);
    return {
      signal: entry.controller.signal,
      end: () => {
        const current = this.#entries.get(userId);
        current?.delete(entry);
        if (current?.size === 0) this.#entries.delete(userId);
        finish();
      },
    };
  }
  /** Aborts every in-flight operation of the user and resolves once each has ended (claim released or held). */
  async abortAndWait(userId: string): Promise<void> {
    const set = [...(this.#entries.get(userId) ?? [])];
    for (const entry of set) entry.controller.abort();
    await Promise.all(set.map((entry) => entry.done));
  }
}
