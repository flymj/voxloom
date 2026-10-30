import { fail } from "../control-validation.ts";
import type { TwinConfigInput, TwinIdentity } from "./model.ts";
import type { TwinStore } from "./store.ts";
import type { TwinDwsPort } from "./dws-port.ts";

/** Agent resolver returns only enabled, usable Agents; additionally require ownership here. */
export class TwinService {
  constructor(private readonly store: TwinStore, private readonly agents: { list(owner: string): Array<{ ownerAccountId: string; agentId: string }> }) {}
  saveConfig(owner: string, input: TwinConfigInput, expectedRevision: number) {
    if (!this.agents.list(owner).some(agent => agent.ownerAccountId === owner && agent.agentId === input.agentId)) fail("NOT_FOUND");
    return this.store.saveConfig(owner, input, expectedRevision);
  }
  async searchGroups(port: TwinDwsPort, identity: TwinIdentity, query: string, signal: AbortSignal) {
    const result=await port.searchGroups(identity,query,signal);
    return {candidates:this.store.saveCandidates(identity,result.candidates,Date.now()),complete:result.complete};
  }
}
