/**
 * Whether the supervised executor has read the CURRENT model configuration.
 *
 * The executor reads its models (`model.config`) once per session, when it starts or reconnects. A provider added while it runs
 * changes the configuration on disk at once but reaches the executor only when `voxloom up` replaces it. Until then a run that uses
 * the new model is refused inside the executor (`model_id is not authorized`), so the model is "ready" for the person (it resolves)
 * before the executor can use it. This object is the one honest answer to "can the executor use what is configured now":
 *
 *  - the link server records the digest of the config it served to its live session ({@link ExecutorModelSync.serve} reader);
 *  - `voxloom up` supplies the digest of the config on disk now and the replace-when-idle check ({@link ExecutorModelSync.supervise});
 *  - {@link ExecutorModelSync.current} is true when the two agree.
 *
 * Without `supervise` (an external executor, `voxloom console`, tests) nothing is gated and `current()` is true.
 */
import { createHash } from "node:crypto";
import type { ExecutorModelConfig } from "./link-server.ts";

/** What the executor was served: the digest of the config and the model ids in its catalog. Never a key or an address. */
export interface ServedModels { digest: string; modelIds: ReadonlySet<string> }

/** The digest of what the executor is told about models (providers, shared models). */
export function executorModelConfigDigest(config: Pick<ExecutorModelConfig, "runtimeModels" | "provisions">): string {
  return createHash("sha256").update(JSON.stringify({ models: config.runtimeModels, provisions: config.provisions })).digest("hex");
}

/** The narrow view the personal service gates run admission with. */
export interface ExecutorModelGate {
  /** True when the executor can take a run now: it has the current configuration, or a replacement is deferred behind work it cannot interrupt. */
  admits(): boolean;
  /** True when the live executor's catalog has this model id (what it was started with, not what is configured now). */
  serves(modelId: string): boolean;
  /** True when the executor has the current configuration. */
  current(): boolean;
  /** Runs the replace-when-idle check now instead of at the next watcher tick. */
  nudge(): void;
}

export class ExecutorModelSync implements ExecutorModelGate {
  #served: () => ServedModels | null = () => null;
  #digest: (() => string | null) | null = null;
  #busy: () => boolean = () => false;
  #check: () => void = () => {};
  #listeners = new Set<() => void>();

  /** `voxloom up` supervises the executor: it knows the digest now, whether the executor is busy and how to run the check. */
  supervise(input: { digest: () => string | null; busy: () => boolean; check: () => void }): void {
    this.#digest = input.digest; this.#busy = input.busy; this.#check = input.check;
  }
  /** The host reads what the live executor session was served (null: none connected, or none served yet). */
  readServed(served: () => ServedModels | null): void { this.#served = served; }
  get supervised(): boolean { return this.#digest !== null; }

  current(): boolean {
    if (this.#digest === null) return true;
    const served = this.#served();
    if (served === null) return false;
    const now = this.#digest();
    return now === null || now === served.digest;
  }
  admits(): boolean {
    if (this.current()) return true;
    this.nudge();
    // A replacement that cannot happen now (runs or parked questions hold the executor) must not stall every new run: those run on the
    // executor that is there, and one that needs a model it does not have is refused by `serves` with a retryable reason.
    return this.#busy() && this.#served() !== null;
  }
  serves(modelId: string): boolean { return this.#served()?.modelIds.has(modelId) ?? false; }
  nudge(): void { try { this.#check(); } catch { /* the watcher tick retries */ } }
  /** The host calls this when the executor was served a configuration (it just picked it up). */
  served(): void { for (const listener of [...this.#listeners]) { try { listener(); } catch { /* observers never block the link */ } } }
  onServed(listener: () => void): () => void { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; }
}
