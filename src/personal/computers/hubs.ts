// The computers of every account of this voxloom: one hub each, made when it is first needed. `voxloom up` has a single
// account and passes its hub; a server for several accounts keeps them apart here, by the account that signed in.
import { join, resolve } from "node:path";
import { ComputerHub } from "./hub.ts";

const ACCOUNT = /^[A-Za-z0-9-]{1,64}$/u;
export const accountStateFile = (root: string, accountId: string): string => {
  if (!ACCOUNT.test(accountId)) throw new Error("not an account id");
  return join(resolve(root), "control", "computers", `${accountId}.json`);
};

/** The owner's hub in personal mode. The list used to be in `control/computers.json`. */
export const ownerHub = (root: string, ownerId: string, log?: (text: string) => void): ComputerHub =>
  new ComputerHub({ root, stateFile: accountStateFile(root, ownerId), previousStateFile: join(resolve(root), "control", "computers.json"), ...(log === undefined ? {} : { log }) });

export class ComputerHubs {
  readonly #hubs = new Map<string, ComputerHub>();
  readonly #options: { root: string; owner?: { id: string; hub: ComputerHub }; visitor?: (accountId: string) => boolean; log?: (text: string) => void };

  constructor(options: { root: string; owner?: { id: string; hub: ComputerHub }; visitor?: (accountId: string) => boolean; log?: (text: string) => void }) { this.#options = options; }

  /** Null in personal mode for anyone but the owner and visitors. A visitor's hub only keeps their sign-ins. */
  of(accountId: string): ComputerHub | null {
    const { root, owner, visitor, log } = this.#options;
    if (owner?.id === accountId) return owner.hub;
    if (owner !== undefined && visitor?.(accountId) !== true) return null;
    let hub = this.#hubs.get(accountId);
    if (hub === undefined) {
      hub = new ComputerHub({ root, stateFile: accountStateFile(root, accountId), main: false, ...(log === undefined ? {} : { log }) });
      hub.startBeat();
      this.#hubs.set(accountId, hub);
    }
    return hub;
  }

  /** The owner's hub belongs to the caller that made it. */
  async close(): Promise<void> { await Promise.all([...this.#hubs.values()].map((hub) => hub.close())); this.#hubs.clear(); }
}
