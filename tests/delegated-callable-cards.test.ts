import { expect, test } from "bun:test";
import { delegatedCallableAgents } from "../src/accounts/personal-tools/delegated-callables.ts";
import type { ChildDelegation } from "../src/accounts/personal-tools/delegated-surface.ts";
import { peerCardOf, peerFactsOf } from "../src/accounts/agent-capability.ts";
import type { PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";

const REQUESTER = "22222222-2222-4222-8222-222222222222";
const LEAD = { ownerAccountId: "11111111-1111-4111-8111-111111111111", agentId: "lead" };
const view = (agentId: string, cardFacts?: "profile"): PersonalAgentView => ({ ownerAccountId: "33333333-3333-4333-8333-333333333333", agentId, revision: 1, name: agentId, kind: "local",
  serviceProfile: { intro: `${agentId} agent`, ...(cardFacts === undefined ? {} : { cardFacts }) }, a2aCardUrl: "", a2aAuth: "none", maxTaskRuntimeSeconds: 300 } as never);
const delegation = (agentId: string, shareChoices?: ChildDelegation["shareChoices"]): ChildDelegation => ({ conversationId: `sharedchild:${REQUESTER}:x:${agentId}`, installationId: `wbshare:${agentId}`, pluginIds: [], shareRevision: 1, ...(shareChoices === undefined ? {} : { shareChoices }) });
const facts = peerFactsOf({ skills: [{ name: "sql-lint" }], knowloomKbs: ["u:me/handbook"], mcpServers: ["docs-mcp"] });
const callableOf = (viewer: string, v: PersonalAgentView) => ({ ownerAccountId: v.ownerAccountId, agentId: v.agentId, revision: 1, name: v.name, summary: "s", kind: "local" as const, maxTaskRuntimeSeconds: 300,
  card: () => peerCardOf({ ownerAccountId: v.ownerAccountId, agentId: v.agentId, name: v.name, serviceProfile: v.serviceProfile, facts }, { ownerDisplayName: "", viewer: viewer === v.ownerAccountId ? "owner" : "other" }) });

test("a delegated lead sees, for each peer, the knowledge and tools that peer's own share lends and nothing it will not have", () => {
  const peers = [
    { view: view("both"), delegation: delegation("both", { knowledge: true, readTools: true }) },
    { view: view("knowledge"), delegation: delegation("knowledge", { knowledge: true, readTools: false }) },
    { view: view("tools"), delegation: delegation("tools", { knowledge: false, readTools: true }) },
    { view: view("neither"), delegation: delegation("neither", { knowledge: false, readTools: false }) },
    { view: view("old"), delegation: delegation("old") },
    { view: view("hidden", "profile"), delegation: delegation("hidden", { knowledge: true, readTools: true }) },
  ];
  const list = delegatedCallableAgents({ sharedPeers: () => peers, roomPeers: () => peers, callableOf }, REQUESTER, { kind: "shared" }, LEAD);
  const card = (id: string) => list.find(item => item.agentId === id)!.card!();
  expect(card("both")).toMatchObject({ skills: ["sql-lint"], knowledge: ["handbook"], tools: ["docs-mcp"] });
  expect(card("knowledge")).toMatchObject({ skills: ["sql-lint"], knowledge: ["handbook"], tools: [] });
  expect(card("tools")).toMatchObject({ skills: ["sql-lint"], knowledge: [], tools: ["docs-mcp"] });
  expect(card("neither")).toMatchObject({ skills: ["sql-lint"], knowledge: [], tools: [] });
  expect(card("old")).toMatchObject({ knowledge: [], tools: [] });
  expect(card("hidden")).toMatchObject({ skills: [], knowledge: [], tools: [] });
  // The same peer in a room is shown by the same rule.
  const room = delegatedCallableAgents({ sharedPeers: () => [], roomPeers: () => peers, callableOf }, REQUESTER, { kind: "room", roomId: "r" }, LEAD);
  expect(room.find(item => item.agentId === "knowledge")!.card!()).toMatchObject({ knowledge: ["handbook"], tools: [] });
});
