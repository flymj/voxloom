/**
 * In-flight DWS action operations per user, shared by the action driver and the account lifecycle (created once per
 * DWS runtime). Revoke aborts them and awaits their end before it may remove credentials, so a running DWS can no longer
 * write a token into a directory that is being deleted.
 */
export interface DwsInflightHandle { readonly signal: AbortSignal; end(): void }
export class DwsInflightRegistry {
  readonly #entries = new Map<string, Set<{ controller: AbortController; done: Promise<void> }>>();

  begin(userId: string, pluginId="dws", installationGeneration=0): DwsInflightHandle {
    const key=JSON.stringify([userId,pluginId,installationGeneration]);
    let finish!: () => void;
    const entry = { controller: new AbortController(), done: new Promise<void>((resolve) => { finish = resolve; }) };
    let set = this.#entries.get(key);
    if (!set) this.#entries.set(key, set = new Set());
    set.add(entry);
    return {
      signal: entry.controller.signal,
      end: () => {
        const current = this.#entries.get(key);
        current?.delete(entry);
        if (current?.size === 0) this.#entries.delete(key);
        finish();
      },
    };
  }
  /** Aborts every in-flight operation of the user and resolves once each has ended (claim released or held). */
  async abortAndWait(userId:string,pluginId="dws",installationGeneration?:number):Promise<void>{
    const entries=[...this.#entries].filter(([key])=>{const [u,p,g]=JSON.parse(key);return u===userId&&p===pluginId&&(installationGeneration===undefined||g===installationGeneration);}).flatMap(([,entries])=>[...entries]);
    for(const entry of entries)entry.controller.abort();await Promise.all(entries.map(e=>e.done));
  }
}
export {DwsInflightRegistry as PluginInflightRegistry};
