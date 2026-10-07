import { dirname } from "node:path";
import { tenantRegistryFile } from "../chat/directory.ts";
import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { Registry } from "../storage/registry.ts";
import { MachineExecutionBroker } from "./machine-execution.ts";
import { MachineExecutionError, type MachineExecutionPort } from "./machine-protocol.ts";

/** Account identity comes from task admission, never from a model argument or Agent ownership. */
export class AccountMachineDirectory {
  readonly #accounts = new Map<string, { file: string; registry: Registry; broker: MachineExecutionBroker }>();
  readonly #abort = new AbortController();
  constructor(readonly paths: VoxLoomPaths, readonly isUserEnabled: (userId: string) => boolean) {}

  forUser(userId: string): MachineExecutionPort {
    return { invoke: async (operation, args, context) => {
      try {
        if (this.#abort.signal.aborted || !this.isUserEnabled(userId)) throw new MachineExecutionError("machine_unavailable");
        const file = tenantRegistryFile(this.paths, userId);
        if (file === null) throw new MachineExecutionError("machine_unavailable");
        let account = this.#accounts.get(userId);
        if (account !== undefined && account.file !== file) throw new MachineExecutionError("machine_unavailable");
        if (account === undefined) {
          const registry = Registry.openReadOnly(file);
          if (registry === null) throw new MachineExecutionError("machine_unavailable");
          try {
            const paths = resolvePaths(dirname(file));
            account = { file, registry, broker: new MachineExecutionBroker({ registry: registry.executionTargets(), credentials: CredentialStore.open(paths.credentialsFile), paths }) };
            this.#accounts.set(userId, account);
          } catch { registry.close(); throw new MachineExecutionError("machine_unavailable"); }
        }
        return await account.broker.invoke(operation, args, { ...context, signal: AbortSignal.any([context.signal, this.#abort.signal]) });
      } catch (error) {
        if (error instanceof MachineExecutionError) throw error;
        throw new MachineExecutionError("machine_unavailable");
      }
    } };
  }

  close(): void {
    this.#abort.abort();
    for (const account of this.#accounts.values()) account.registry.close();
    this.#accounts.clear();
  }
}
