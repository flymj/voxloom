import type { AccountStore } from "../accounts/store.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { ensureKnowLoomTenant, stopKnowLoomTenant } from "./supervise-client.ts";

/** Optional knowledge provisioning runs independently of account worker health. */
export class KnowLoomTenantReconciler {
  readonly #controller = new AbortController();
  #pending: Promise<void> | null = null;

  constructor(private readonly paths: VoxLoomPaths, private readonly accounts: AccountStore) {}

  reconcile(): Promise<void> {
    if (this.#controller.signal.aborted) return Promise.resolve();
    if (this.#pending !== null) return this.#pending;
    const pending = Promise.resolve().then(() => this.#reconcile()).catch(() => {
      // Optional knowledge failures must not affect account-worker health.
    }).finally(() => {
      if (this.#pending === pending) this.#pending = null;
    });
    this.#pending = pending;
    return pending;
  }

  close(): Promise<void> {
    this.#controller.abort();
    return this.#pending ?? Promise.resolve();
  }

  async #reconcile(): Promise<void> {
    const signal = this.#controller.signal;
    if (signal.aborted) return;
    const userIds = this.accounts.listUsers().map((user) => user.userId);
    for (const userId of userIds) {
      if (signal.aborted) return;
      // Earlier requests may have taken seconds; never reuse their enabled snapshot.
      if (this.accounts.getUser(userId)?.enabled !== true) {
        await stopKnowLoomTenant(userId, signal);
        continue;
      }
      try { prepareAccountTenant(this.paths, userId); } catch { continue; }
      await ensureKnowLoomTenant(userId, signal);
      if (signal.aborted) return;
      if (this.accounts.getUser(userId)?.enabled !== true) {
        await stopKnowLoomTenant(userId, signal);
      }
    }
  }
}
