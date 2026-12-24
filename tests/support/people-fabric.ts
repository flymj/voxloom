// Group chat G5 in process: several engines of DIFFERENT people, each with its own store, identity and service, linked by the real group-link protocol
// (link-server.ts / link-client.ts) over a fetch that calls the other engine's handler by origin. Scripted Agent turns. Used by groups-people*.test.ts.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { createEngineIdentity, type EngineIdentity } from "../../src/groups/identity.ts";
import { createGroupLinkHandler } from "../../src/groups/link-server.ts";
import type { AgentRef, GroupEvent } from "../../src/groups/model.ts";
import { eventSignerOf, GroupService, type GroupDirectory, type GroupTurnPort, type TurnPoll } from "../../src/groups/service.ts";
import { GroupStore } from "../../src/groups/store.ts";
import { makeTempDir } from "./temp.ts";

export const TIMING = { backoffMs: [10, 20, 40], heartbeatMs: 40, offlineAfterMs: 400, tickMs: 20, replicaWaitMs: 300, turnGraceMs: 300 };
export const PIN = "ab".repeat(32);
export const until = async (predicate: () => boolean, ms = 8_000, what = "condition"): Promise<void> => { const end = Date.now() + ms; while (!predicate() && Date.now() < end) await Bun.sleep(10); if (!predicate()) throw new Error(`timed out waiting for ${what}`); };
export const ref = (owner: string, id: string): AgentRef => ({ ownerAccountId: owner, agentId: id });

export interface AgentSpec { name: string; kind?: string; /** An `a2a` Agent: false when its import has no card address (default: it has one). */ card?: boolean }
export interface PeopleEngine {
  name: string; accountId: string; origin: string; identity: EngineIdentity; store: GroupStore; service: GroupService; handler: ReturnType<typeof createGroupLinkHandler>;
  started: Array<{ account: string; agent: string; input: string; files: number; images: number; agentKind?: string; ownerOnly?: boolean }>; secrets: Map<string, string>; clock: { t: number }; down: { value: boolean };
  /** While set, this engine's runs do not finish (a turn in flight). */ hold: { value: boolean }; /** The state its directory reports for its Qoder Cloud Agents. */ qca: { value: "online" | "offline" | "unknown" };
  /** What an Agent of this engine answers (by agent id, input); `null`: "<name> here". */
  script: { fn: ((agent: string, input: string) => string | null) | null };
  /** The engine process restarts: a new service over the same store and credentials (the link manager starts again from the database). */
  restart: () => void;
}
export interface Fabric { engines: Map<string, PeopleEngine>; closers: Array<() => void> }
export const newFabric = (): Fabric => ({ engines: new Map(), closers: [] });
export const closeFabric = (fabric: Fabric): void => { for (const close of fabric.closers.splice(0).reverse()) close(); fabric.engines.clear(); };

export function peopleEngine(fabric: Fabric, name: string, accountId: string, agents: Record<string, AgentSpec>, options: { public?: boolean; label?: string; qca?: boolean; postsPerMinute?: number | undefined; blobDailyBytes?: number | undefined; vision?: boolean | undefined; /** Other accounts of this engine, with the Agents each owns. */ others?: Record<string, Record<string, AgentSpec>>; ownerTimeoutMs?: number | undefined; /** false: an engine without `capabilities.groupA2aMembers` (version skew). */ a2aMembers?: boolean | undefined } = {}): PeopleEngine {
  const origin = `https://${name.toLowerCase()}.example:4430`;
  const identity = createEngineIdentity();
  const store = new GroupStore(new Database(":memory:"), { signer: eventSignerOf(identity), blobRoot: makeTempDir(`vox-people-${name}-`) });
  const secrets = new Map<string, string>();
  const clock = { t: Date.now() };
  const started: PeopleEngine["started"] = [];
  const script: PeopleEngine["script"] = { fn: null };
  const down = { value: false };
  const hold = { value: false };
  const qca: PeopleEngine["qca"] = { value: "online" };
  const directory: GroupDirectory = {
    agent: (account, r) => {
      const spec = r.ownerAccountId !== account ? undefined : (account === accountId ? agents : options.others?.[account] ?? {})[r.agentId];
      return spec === undefined ? null : { ref: r, name: spec.name, kind: spec.kind ?? "local", enabled: true, ...(spec.kind === "a2a" ? { hasCard: spec.card !== false } : {}) };
    },
    accountLabel: id => id === accountId ? options.label ?? accountId.replace(/^acct-/u, "") : options.others?.[id] === undefined ? id : id.replace(/^acct-/u, ""),
    accountEnabled: () => true,
    qcaState: () => qca.value,
  };
  const runs = new Map<string, string>();
  const turns: GroupTurnPort = {
    supportsImages: () => options.vision === true,
    async start(input) {
      started.push({ account: input.accountId, agent: input.agent.agentId, input: input.input, files: input.files?.length ?? 0, images: input.images?.length ?? 0, ...(input.agentKind === undefined ? {} : { agentKind: input.agentKind }), ...(input.ownerOnly === true ? { ownerOnly: true } : {}) });
      const runId = `${name}-run-${input.idempotencyKey}`;
      if (!runs.has(runId)) runs.set(runId, script.fn?.(input.agent.agentId, input.input) ?? `${agents[input.agent.agentId]?.name ?? "Agent"} here`);
      return { runId };
    },
    async poll(_a, runId, cursor): Promise<TurnPoll> { if (hold.value) return { state: "running", cursor, deltas: [] }; return { state: "done", cursor: cursor + 1, deltas: [], status: "completed", text: runs.get(runId) ?? null }; },
    async cancel() { /* nothing runs */ },
  };
  const build = (): GroupService => new GroupService({
    store, directory, turns, pollMs: 5, ...(options.ownerTimeoutMs === undefined ? {} : { ownerTimeoutMs: options.ownerTimeoutMs }), turnTimeoutMs: 3_000, link: TIMING, now: () => clock.t,
    ...(options.postsPerMinute === undefined ? {} : { postsPerMinute: options.postsPerMinute }), ...(options.blobDailyBytes === undefined ? {} : { blobDailyBytes: options.blobDailyBytes }),
    ...(options.a2aMembers === undefined ? {} : { a2aMembers: options.a2aMembers }),
    engine: { identity, ...(options.public === false ? {} : { publicLink: { origin, certPin: PIN } }) },
    secrets: { get: id => secrets.get(id) ?? null, put: (id, token) => { secrets.set(id, token); }, delete: id => { secrets.delete(id); } },
    transport: () => (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const request = new Request(String(input), init);
      const target = fabric.engines.get(new URL(request.url).origin);
      if (down.value || target === undefined || target.down.value) throw new Error("connect ECONNREFUSED");
      const response = await target.handler(request);
      return response ?? new Response("no", { status: 404 });
    }) as typeof fetch,
  });
  const service = build();
  const handler = createGroupLinkHandler(service);
  const engine: PeopleEngine = { name, accountId, origin, identity, store, service, handler, started, secrets, clock, down, script, hold, qca, restart: () => {
    engine.service.close();
    engine.service = build();
    engine.handler = createGroupLinkHandler(engine.service);
    engine.service.resume();
  } };
  fabric.engines.set(origin, engine);
  fabric.closers.push(() => { engine.service.close(); store.close(); });
  service.resume();
  return engine;
}

export const logOf = (e: PeopleEngine, groupId: string): GroupEvent[] => e.store.events(groupId);
/** The same chain: every seq has the same event id, type and signature. (A member who joined later holds earlier messages without their content.) */
export const sameLog = (x: PeopleEngine, y: PeopleEngine, groupId: string): boolean => x.store.head(groupId) === y.store.head(groupId)
  && JSON.stringify(x.store.events(groupId).map(event => [event.seq, event.eventId, event.type, event.sig])) === JSON.stringify(y.store.events(groupId).map(event => [event.seq, event.eventId, event.type, event.sig]));
export const caught = async (task: () => unknown | Promise<unknown>): Promise<{ code: string; reason: string }> => {
  try { await task(); } catch (error) { const e = error as { code?: string; reason?: string }; return { code: String(e.code), reason: String(e.reason) }; }
  throw new Error("expected a refusal");
};

/** Alice's group on engine A with her Agent, and Bob accepted (with his Agent) from engine B. Everyone reports presence `online`. */
export async function aliceAndBob(fabric: Fabric, options: { history?: "all" | "from_join"; bobAgents?: string[]; postsPerMinute?: number; blobDailyBytes?: number; vision?: boolean; bobOwnerTimeoutMs?: number } = {}) {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } }, { ...(options.postsPerMinute === undefined ? {} : { postsPerMinute: options.postsPerMinute }), ...(options.blobDailyBytes === undefined ? {} : { blobDailyBytes: options.blobDailyBytes }), ...(options.vision === undefined ? {} : { vision: options.vision }) });
  const b = peopleEngine(fabric, "B", "acct-bob", { scribe: { name: "Scribe" }, helper: { name: "Helper" }, remote: { name: "Remote", kind: "a2a", card: false }, imported: { name: "Imported", kind: "a2a" } }, { ...(options.vision === undefined ? {} : { vision: options.vision }), ...(options.bobOwnerTimeoutMs === undefined ? {} : { ownerTimeoutMs: options.bobOwnerTimeoutMs }) });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  if (options.history !== undefined) a.service.patch(a.accountId, group.groupId, { settings: { history: options.history } });
  const invitation = a.service.createInvitation(a.accountId, group.groupId, { note: "welcome" });
  const bobAgents = (options.bobAgents ?? ["scribe"]).map(id => ref(b.accountId, id));
  const joined = await b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: bobAgents });
  await until(() => b.store.head(group.groupId) === a.store.head(group.groupId), 8_000, "B has a complete copy");
  a.service.putPresence(a.accountId, { state: "online" });
  b.service.putPresence(b.accountId, { state: "online" });
  await until(() => a.service.get(a.accountId, group.groupId).presence.owners.some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "online"), 8_000, "A sees Bob online");
  expect(joined.groupId).toBe(group.groupId);
  return { a, b, groupId: group.groupId, invitation, joined };
}
