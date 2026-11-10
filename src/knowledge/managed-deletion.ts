import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { Registry } from "../storage/registry.ts";
import type { KnowledgeShareService } from "./knowledge-shares.ts";
import { GatewayError } from "./managed-control.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Root-only coordination. Only the authenticated owner's tenant is opened. */
export class ManagedKnowledgeDeletion {
  constructor(private readonly options: {
    paths: VoxLoomPaths;
    registry: Registry;
    shares: Pick<KnowledgeShareService, "removeDeletedKb">;
  }) {}

  #tenant<T>(owner: string, run: (registry: Registry) => T): T {
    const registry = Registry.open(prepareAccountTenant(this.options.paths, owner).paths.registryDb);
    try { return run(registry); } finally { registry.close(); }
  }

  preview(owner: string, kbId: string) {
    const agents = this.#tenant(owner, registry => registry.listAgents().filter(a => a.knowloomKbs.includes(kbId))
      .map(a => ({ agentId: a.agentId, displayName: a.displayName, revision: a.revision })).sort((a, b) => a.agentId.localeCompare(b.agentId)));
    const shares = this.options.registry.knowledgeShares().listByOwner(owner).filter(s => s.state === "active" && s.kbIds.includes(kbId));
    const discoverable = this.options.registry.knowledgeOffers().isDiscoverable(owner, kbId);
    return { agents, shareCount: shares.length, groupCount: new Set(shares.flatMap(s => s.audience.kind === "installation" ? [s.audience.installationId] : [])).size,
      discoverable, token: hash([owner, kbId, agents, shares, discoverable]) };
  }

  confirm(owner: string, kbId: string, token: string): void {
    if (!/^[a-f0-9]{64}$/u.test(token) || this.preview(owner, kbId).token !== token) throw new GatewayError(409, "conflict");
  }

  #receipt(owner: string, kbId: string, command: string): string {
    const directory = join(this.options.paths.root, "managed-knowledge-deletions");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return join(directory, hash([owner, kbId, command]) + ".json");
  }

  async resume(owner: string, kbId: string, command: string, token: string): Promise<unknown | undefined> {
    const path = this.#receipt(owner, kbId, command);
    if (!existsSync(path)) return undefined;
    const receipt = JSON.parse(readFileSync(path, "utf8")) as { token: string; value: unknown };
    if (receipt.token !== token) throw new GatewayError(409, "conflict");
    await this.#cleanup(owner, kbId);
    return receipt.value;
  }

  async complete(owner: string, kbId: string, command: string, token: string, value: unknown): Promise<void> {
    // Record success before touching local references. An exact browser retry
    // can finish cleanup after a crash without replaying the upstream deletion.
    const path = this.#receipt(owner, kbId, command), temporary = path + "." + randomUUID() + ".tmp";
    writeFileSync(temporary, JSON.stringify({ token, value }), { mode: 0o600 });
    renameSync(temporary, path);
    await this.#cleanup(owner, kbId);
  }

  async #cleanup(owner: string, kbId: string): Promise<void> {
    this.options.registry.knowledgeOffers().set(owner, kbId, false);
    await this.options.shares.removeDeletedKb(owner, kbId);
    this.#tenant(owner, registry => {
      for (const agent of registry.listAgents()) {
        if (!agent.knowloomKbs.includes(kbId)) continue;
        // Existing CAS/history path updates only the binding, preserving all
        // other current fields and making old editors conflict on save.
        registry.detachDeletedKnowledge(agent.agentId, agent.revision, kbId);
      }
    });
  }
}
