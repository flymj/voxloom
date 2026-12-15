import type { AgentDefinition } from "../domain.ts";
import { loadTenantAgentDefinition, resolveAgentRuntimeModel } from "../accounts/personal-tools/agent-run.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { GroupDreamPorts } from "../dream/group-dream.ts";
import { sweepGroupNotebooks, type GroupGoneProbe } from "./group-way-down.ts";
import { DreamScheduler } from "../dream/dream-scheduler.ts";
import { DreamService, type DreamCompletePort, type DreamRuntimePort } from "../dream/dream-service.ts";
import { drainMemoryOutbox } from "../knowledge/memory-outbox.ts";
import { PERSONAL_MAX_ACTIVE } from "../knowledge/memory-lifecycle.ts";
import { OutcomeMemory } from "../knowledge/outcome-memory.ts";
import type { PersonalMemoryKey, PersonalMemoryManager } from "../knowledge/personal-memory.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";

/** Hourly, like the workspace maintenance of `serve`. */
export const PERSONAL_MAINTENANCE_MS = 60 * 60 * 1_000;

type HygieneStores = Pick<PersonalMemoryManager, "stores" | "open">
  & Partial<Pick<PersonalMemoryManager, "personStores" | "openPerson" | "a2aCallersOf" | "openA2a" | "a2aOnlyStores">>;

function dedupPersonalKeys(items: Array<PersonalMemoryKey & { installationIds: string[] }>): Array<PersonalMemoryKey & { installationIds: string[] }> {
  const seen = new Set<string>();
  const out: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
  for (const item of items) {
    const key = `${item.accountId}\u0000${item.agentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * M3 (P0-4): hygiene of every personal store, by store (not by DM installation): expired messages, expired unconfirmed entries,
 * the outcome index bound, the 2,000-active cap and the memory outbox. Failures stay isolated per store.
 */
export function maintainPersonalStores(registry: Registry, personalMemory: HygieneStores, now: number): void {
  let stores: ReturnType<PersonalMemoryManager["stores"]> = [];
  try { stores = personalMemory.stores(); } catch { return; }
  let a2aOnly: ReturnType<PersonalMemoryManager["a2aOnlyStores"]> = [];
  try { a2aOnly = personalMemory.a2aOnlyStores?.() ?? []; } catch { a2aOnly = []; }
  // P2-3: the account's person store gets the same hygiene as its Agent stores.
  let persons: ReturnType<PersonalMemoryManager["personStores"]> = [];
  try { persons = personalMemory.personStores?.() ?? []; } catch { persons = []; }
  const a2aTargets: Array<() => ReturnType<PersonalMemoryManager["open"]>> = [];
  if (personalMemory.a2aCallersOf !== undefined && personalMemory.openA2a !== undefined) {
    for (const agent of dedupPersonalKeys([...stores, ...a2aOnly])) {
      try {
        for (const caller of personalMemory.a2aCallersOf(agent.accountId, agent.agentId)) {
          a2aTargets.push(() => personalMemory.openA2a!({ accountId: agent.accountId, agentId: agent.agentId, callerScope: caller.callerScope }));
        }
      } catch { /* ignore one damaged agent dir */ }
    }
  }
  const targets: Array<() => ReturnType<PersonalMemoryManager["open"]>> = [
    ...stores.map(entry => () => personalMemory.open(entry)),
    ...persons.map(entry => () => personalMemory.openPerson!(entry.accountId)),
    ...a2aTargets,
  ];
  for (const openStore of targets) {
    try {
      const store = openStore();
      store.purgeExpiredMessages(now);
      store.memory().expireUnconfirmed(now);
      new OutcomeMemory(store).sweep(now);
      store.memory().enforceCaps({ maxActive: PERSONAL_MAX_ACTIVE }, now);
      drainMemoryOutbox(store, registry, now);
    } catch {
      // One damaged store never blocks the others; retried by the next hourly pass.
    }
  }
}

/**
 * The live owner check of a personal store that has no usable DM installation (Workbench-only; every store in personal mode): the
 * Agent when the account is enabled and the Agent exists, is enabled, is local and has this id in the account's tenant; null otherwise.
 * The one definition `serve` and `voxloom up` both use.
 */
export function personalOwnerAgentResolver(registry: Registry, paths: VoxLoomPaths): (key: PersonalMemoryKey) => AgentDefinition | null {
  return key => {
    if (registry.accounts().getUser(key.accountId)?.enabled !== true) return null;
    const agent = loadTenantAgentDefinition(paths, { ownerAccountId: key.accountId, agentId: key.agentId, revision: 0 });
    return agent !== null && agent.enabled && agent.kind === "local" && agent.agentId === key.agentId ? { ...agent, ownerAccountId: key.accountId } : null;
  };
}

export interface PersonalMemoryUpkeepOptions {
  registry: Registry;
  workspaces: WorkspaceManager;
  paths: VoxLoomPaths;
  personalMemory: PersonalMemoryManager;
  /**
   * Group chat G3: the stage "group -> Agent" of the nightly Dream (`ports`), how the hourly sweep learns a group ended for an Agent
   * (`probe`), and what a past request was (probation read evidence). Absent: the Dream does not look at group notebooks.
   */
  groupMemory?: { ports: Omit<GroupDreamPorts, "now">; probe?: GroupGoneProbe; complete?: (input: { system: string; user: string; modelId: string; key: string }) => Promise<string> };
  /** The model runtime a Dream runs on. Lazy by contract: it is only called when a Dream is actually due, so a host may start its Runtime here. */
  runtime: DreamRuntimePort;
  /** Optional plain-text completion port (no coding session, no skills, no KB) preferred by all Dream stages. */
  complete?: DreamCompletePort;
  /** Dream scheduler poll period; default 30 s. */
  pollMs?: number;
  /** Hygiene period; default one hour. */
  maintenanceMs?: number;
  now?: () => number;
  /** Observer for a tick that failed; the upkeep itself never throws. */
  onError?: (error: unknown) => void;
}

/**
 * Personal-mode memory upkeep (`voxloom up`): the nightly Dream and the hourly hygiene `serve` gives personal stores, with no
 * installations, groups or digests. Reuses {@link DreamScheduler} (personal stores only, `installations: false`) and
 * {@link maintainPersonalStores}. Timers are unref'd; {@link stop} clears them and waits for a Dream in flight.
 */
export class PersonalMemoryUpkeep {
  readonly #options: PersonalMemoryUpkeepOptions;
  readonly #dream: DreamScheduler;
  #maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  #firstTimer: ReturnType<typeof setTimeout> | null = null;
  #started = false;
  #stopped = false;

  constructor(options: PersonalMemoryUpkeepOptions) {
    this.#options = options;
    const now = options.now;
    const { personalMemory } = options;
    this.#dream = new DreamScheduler({
      registry: options.registry, workspaces: options.workspaces, installations: false,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      ...(now === undefined ? {} : { now }),
      service: new DreamService({
        registry: options.registry, workspaces: options.workspaces, runtime: options.runtime, ...(options.complete === undefined ? {} : { complete: options.complete }), ...(now === undefined ? {} : { now }),
        ...(options.groupMemory === undefined ? {} : { groupMemory: { manager: personalMemory, ports: options.groupMemory.ports, ...(options.groupMemory.complete === undefined ? {} : { complete: options.groupMemory.complete }) } }),
        a2aMemory: { manager: personalMemory, ...(options.complete === undefined ? {} : { complete: options.complete }) },
        resolveModelId: (agent, modelId) => resolveAgentRuntimeModel(options.paths, agent, modelId),
      }),
      // Personal mode has no DM installations: every store is its own subject under the live owner check, whatever an earlier `serve` recorded.
      personalMemory: {
        // Agents that only chatted in groups or over A2A still have L1 stores whose memories Dream should distill into L2.
        stores: () => dedupPersonalKeys([
          ...personalMemory.stores(),
          ...(options.groupMemory === undefined ? [] : personalMemory.groupOnlyStores()),
          ...personalMemory.a2aOnlyStores(),
        ]).map(entry => ({ ...entry, installationIds: [] })),
        open: key => personalMemory.open(key),
        personStores: () => personalMemory.personStores(),
        openPerson: accountId => personalMemory.openPerson(accountId),
      },
      resolveOwnerAgent: personalOwnerAgentResolver(options.registry, options.paths),
    });
  }

  /** One hygiene pass over every personal store. Never throws. */
  hygiene(now: number = this.#options.now?.() ?? Date.now()): void {
    if (this.#stopped) return;
    try { maintainPersonalStores(this.#options.registry, this.#options.personalMemory, now); }
    catch (error) { this.#report(error); }
    // Group chat G3, the way down: notebooks of groups that ended for an Agent are purged or archived; archives older than 30 days go.
    const probe = this.#options.groupMemory?.probe;
    if (probe !== undefined) {
      const manager = this.#options.personalMemory;
      try { sweepGroupNotebooks(manager, probe, (accountId, agentId) => manager.hasAgent({ accountId, agentId }) ? manager.open({ accountId, agentId }) : null, now); }
      catch (error) { this.#report(error); }
    }
  }

  /** One Dream scheduling pass (what the poll timer runs). Never throws. */
  async dreamTick(now?: number): Promise<void> {
    if (this.#stopped) return;
    try { await this.#dream.tick(now); } catch (error) { this.#report(error); }
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    // The first pass runs off the boot path (the store walk is synchronous); the scheduler's own poll starts the Dream.
    this.#firstTimer = setTimeout(() => { this.#firstTimer = null; this.hygiene(); }, 0);
    this.#firstTimer.unref?.();
    this.#maintenanceTimer = setInterval(() => this.hygiene(), this.#options.maintenanceMs ?? PERSONAL_MAINTENANCE_MS);
    this.#maintenanceTimer.unref?.();
    this.#dream.start();
  }

  /** Clears the timers and waits for a Dream in flight. Idempotent; the upkeep cannot be started again. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#firstTimer !== null) clearTimeout(this.#firstTimer);
    if (this.#maintenanceTimer !== null) clearInterval(this.#maintenanceTimer);
    this.#firstTimer = null;
    this.#maintenanceTimer = null;
    try { await this.#dream.stop(); } catch (error) { this.#report(error); }
  }

  #report(error: unknown): void {
    try { this.#options.onError?.(error); } catch { /* an observer never breaks the upkeep */ }
  }
}
