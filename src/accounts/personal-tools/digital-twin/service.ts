import { fail } from "../control-validation.ts";
import type { TwinConfigInput } from "./model.ts";
import type { TwinStore } from "./store.ts";

/** Agent resolver returns only enabled, usable Agents; additionally require ownership here. */
export class TwinService {
  constructor(private readonly store: TwinStore, private readonly agents: { list(owner: string): Array<{ ownerAccountId: string; agentId: string }> }) {}
  saveConfig(owner: string, input: TwinConfigInput, expectedRevision: number) {
    if (!this.agents.list(owner).some(agent => agent.ownerAccountId === owner && agent.agentId === input.agentId)) fail("NOT_FOUND");
    return this.store.saveConfig(owner, input, expectedRevision);
  }
}
