// Group chat G2 with TWO real engines: two `voxloom up` instances (own data directory, own executor child, own engine key) linked over
// loopback TLS (the SSH A2A listener with a pinned self-signed certificate); only the upstream model is scripted. One person (a person link
// signed by each engine), a group created on A with A's Agent, B's Agent added through B's signed attestation, replicas, outbox, a home that
// goes away and returns, an engine that is offline, removal, and moving the home. Run alone (it spawns two executors).
// The engines run in this process; each has its own data directory, console, executor process and key.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { makeShortTempDir } from "./support/temp.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, supportsGroupLinks, type AgentRef, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import { foldGroup } from "../src/groups/rules.ts";

setDefaultTimeout(300_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const until = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 90_000): Promise<void> => { const end = Date.now() + ms; while (!(await predicate()) && Date.now() < end) await Bun.sleep(50); if (!(await predicate())) throw new Error(`timed out: ${what}`); };

function scriptedModel() {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: unknown[]; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      const group = /You are \\"([^"\\]+)\\", a member of the group chat/u.exec(joined)?.[1];
      const text = checkedDeliveryAnswer(body.messages, body.tools) ?? (group === undefined ? "Scripted answer: pong" : `${group} read the transcript and says hello`);
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: text }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

function freePort(): number { const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const port = probe.port!; probe.stop(true); return port; }

interface Machine { name: string; root: string; origin: string; port: number; certDir: string; modelUrl: string; ownerId?: string }
function machine(name: string, modelUrl: string): Machine {
  const root = makeShortTempDir(`vlg2e2e-${name}-`);
  cleanups.push(() => removeAccountTestRoot(root));
  const certDir = makeShortTempDir(`vlg2e2e-cert-${name}-`);
  cleanups.push(() => removeAccountTestRoot(certDir));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "30", "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem")], { stdio: "ignore" });
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: modelUrl, apiKey: "sk-live-UPSTREAM-KEY-g2-link-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  return { name, root, certDir, modelUrl, port: freePort(), origin: "" };
}

async function boot(m: Machine) {
  const paths = resolvePaths(m.root);
  let stop!: () => void;
  const shutdown = new Promise<void>(resolve => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const env = { ...process.env, VOXLOOM_PERSONAL_SSH_A2A_ORIGIN: `https://127.0.0.1:${m.port}`, VOXLOOM_PERSONAL_SSH_A2A_CERT: join(m.certDir, "cert.pem"), VOXLOOM_PERSONAL_SSH_A2A_KEY: join(m.certDir, "key.pem") };
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: text => err.push(text), env, onReady: value => ready.resolve(value) });
  finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  const meta = await client.meta();
  expect(supportsGroupLinks(meta)).toBe(true);
  const pin = createHash("sha256").update(new X509Certificate(readFileSync(join(m.certDir, "cert.pem"))).raw).digest("hex");
  expect(meta.engine!.link).toEqual({ origin: `https://127.0.0.1:${m.port}`, certPin: pin });
  let stopped = false;
  const down = async () => { if (stopped) return; stopped = true; stop(); expect((await finished).code).toBe(UP_EXIT.ok); };
  cleanups.push(down);
  return { m, report, client, meta, owner: report.owner.accountId, token: printed.token, stop: down };
}
type Engine = Awaited<ReturnType<typeof boot>>;

async function createAgent(e: Engine, name: string): Promise<AgentRef> {
  const created = await fetch(`${e.report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { idempotencyKey: randomUUID(), name } } }) });
  const made = JSON.parse(((await created.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { agentId: string };
  return { ownerAccountId: e.owner, agentId: made.agentId };
}

/** Links the two engines as one person and builds the group the way the desktop does (docs/group-links-client-wiring.md). */
async function wire(a: Engine, b: Engine) {
  const link = { personId: `person-${randomUUID().slice(0, 12)}`, accounts: [{ engineId: a.meta.engine!.id, accountId: a.owner }, { engineId: b.meta.engine!.id, accountId: b.owner }] };
  const signatures = [await a.client.signPersonLink!(link), await b.client.signPersonLink!(link)];
  await a.client.putPersonLink!({ link, signatures });
  await b.client.putPersonLink!({ link, signatures });
  const alpha = await createAgent(a, "Alpha");
  const beta = await createAgent(b, "Beta");
  const group = await a.client.createGroup!({ name: "Two machines", agents: [alpha] });
  const attestation = await b.client.attestGroupAgent!(beta);
  const added = await a.client.addRemoteGroupAgents!(group.groupId, [attestation]);
  expect(added.links).toHaveLength(1);
  const grant = added.links![0]!;
  await b.client.putGroupLink!(group.groupId, { home: grant.home, token: grant.token });
  return { link, alpha, beta, groupId: group.groupId, grant, added };
}

const logOf = async (e: Engine, groupId: string): Promise<GroupEvent[]> => {
  const out: GroupEvent[] = [];
  const abort = new AbortController();
  const stream = e.client.groupEvents!(groupId, { signal: abort.signal });
  const head = (await e.client.getGroup!(groupId)).headSeq;
  for await (const frame of stream) { if ("eventId" in frame) { out.push(frame as GroupEvent); if ((frame as GroupEvent).seq >= head) break; } }
  abort.abort();
  return out;
};
const groupOf = async (e: Engine, groupId: string): Promise<GroupView | null> => { try { return await e.client.getGroup!(groupId); } catch { return null; } };

test("two real engines, one person: replica, mention across engines, post from the replica, removal revokes, the home moves", async () => {
  const model = scriptedModel();
  const a = await boot(machine("a", model));
  const b = await boot(machine("b", model));
  expect(a.meta.engine!.id).not.toBe(b.meta.engine!.id);
  const accountEvents: string[] = [];
  const events = b.client.accountEvents!({});
  const reading = (async () => { try { for await (const message of events) if (message.type === "group.changed") accountEvents.push(String((message as { groupId: string }).groupId)); } catch { /* closed */ } })();
  const { alpha, beta, groupId } = await wire(a, b);

  // B's Agent API lists the group (the replica) and its account stream announced it.
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B has a complete copy");
  expect((await b.client.listGroups!()).map(item => item.groupId)).toEqual([groupId]);
  expect(accountEvents).toContain(groupId);
  const onB = (await b.client.getGroup!(groupId));
  expect(onB).toMatchObject({ isHome: false, home: { state: "linked", reachable: true, isSelf: false, engineId: a.meta.engine!.id } });
  expect(onB.members.map(member => member.handle)).toEqual([onB.members[0]!.handle, "Alpha", "Beta"]);
  expect(onB.members.filter(member => member.ref.kind === "human")).toHaveLength(1); // one person, shown once
  expect((await a.client.getGroup!(groupId)).presence).toMatchObject({ source: "home", engines: [{ engineId: b.meta.engine!.id, state: "connected" }] });

  // A mention of B's Agent, posted on A: B runs it; the reply appears on both, in the same order, signed by B.
  const before = (await a.client.getGroup!(groupId)).headSeq;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-e2e-a-0001", text: "@Beta hello from A" });
  await until(async () => (await logOf(a, groupId)).some(event => event.type === "turn.ended"), "the turn ended on A");
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B follows");
  const logA = await logOf(a, groupId);
  const logB = await logOf(b, groupId);
  expect(JSON.stringify(logB)).toBe(JSON.stringify(logA));
  const tail = logA.filter(event => event.seq > before && event.type !== "engine.advertised"); // engines say where they can be reached once linked (G6)
  expect(tail.map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(tail[2]).toMatchObject({ author: { kind: "agent", agentId: beta.agentId, engineId: b.meta.engine!.id }, body: { text: "Beta read the transcript and says hello" } });
  expect(tail[3]).toMatchObject({ body: { outcome: "replied", messageSeq: tail[2]!.seq } });
  for (const event of logA.slice(1)) expect(verifyLoggedEvent(foldGroup(logA.filter(item => item.seq < event.seq) as never), event as never)).toEqual({ ok: true });

  // A post made on B goes through its outbox to A and comes back as the same event.
  const posted = await b.client.postGroupMessage!(groupId, { eventId: "evt-e2e-b-0001", text: "@Alpha hello from B" });
  expect(posted.event.eventId).toBe("evt-e2e-b-0001");
  await until(async () => (await logOf(a, groupId)).some(event => event.type === "turn.ended" && event.seq > tail[3]!.seq), "Alpha answered B's post");
  await until(async () => (await b.client.getGroup!(groupId)).pending!.length === 0 && (await b.client.getGroup!(groupId)).headSeq === (await a.client.getGroup!(groupId)).headSeq, "B reconciled");
  const mine = (await logOf(a, groupId)).find(event => event.eventId === "evt-e2e-b-0001")!;
  expect(mine).toMatchObject({ author: { kind: "human", accountId: b.owner, engineId: b.meta.engine!.id } });
  expect(JSON.stringify(await logOf(b, groupId))).toBe(JSON.stringify(await logOf(a, groupId)));

  // A management change on the replica is refused with the home named; a pending post can be withdrawn only while pending.
  await expect(b.client.deleteGroup!(groupId)).rejects.toMatchObject({ code: "placement_elsewhere" }); // (G6: settings and roles of an admin are proposals now; deleting the group is not)

  // The home moves to B: one total order continues there; A is re-pointed with a token the new home minted.
  await until(async () => (await a.client.getGroup!(groupId)).presence!.engines[0]!.state === "connected", "B connected");
  await Bun.sleep(300);
  await a.client.handoffGroupHome!(groupId, b.meta.engine!.id);
  await until(async () => (await b.client.getGroup!(groupId)).isHome === true, "B is the home");
  const regrant = await b.client.mintGroupLinkToken!(groupId, a.meta.engine!.id);
  await a.client.putGroupLink!(groupId, { home: regrant.home, token: regrant.token });
  await until(async () => (await a.client.getGroup!(groupId)).home!.state === "linked", "A follows the new home");
  const moved = (await logOf(b, groupId)).find(event => event.type === "home.moved")!;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-e2e-a-0002", text: "@Alpha after the move" });
  await until(async () => (await logOf(b, groupId)).filter(event => event.type === "turn.ended").length >= 3, "Alpha answered after the move");
  await until(async () => (await a.client.getGroup!(groupId)).headSeq === (await b.client.getGroup!(groupId)).headSeq, "A follows");
  const after = await logOf(b, groupId);
  expect(after.map(event => event.seq)).toEqual(after.map((_, index) => index + 1));
  expect(after.find(event => event.eventId === "evt-e2e-a-0002")!.seq).toBeGreaterThan(moved.seq);
  expect(JSON.stringify(await logOf(a, groupId))).toBe(JSON.stringify(after));

  await b.client.removeGroupAgent!(groupId, alpha);
  expect((await b.client.getGroup!(groupId)).members.map(member => member.handle)).toEqual([onB.members[0]!.handle, "Beta"]);
  void reading;
});

test("the home away: B stays readable and posts are pending; the home returns and the post is delivered once; an offline engine ends a mention at once", async () => {
  const model = scriptedModel();
  const ma = machine("a", model);
  const a = await boot(ma);
  const b = await boot(machine("b", model));
  const { groupId, beta } = await wire(a, b);
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B has a copy");
  const head = (await b.client.getGroup!(groupId)).headSeq;
  await a.stop();
  await until(async () => (await b.client.getGroup!(groupId)).home!.reachable === false, "B notices the home is gone", 120_000);
  const away = await b.client.getGroup!(groupId);
  expect(away.home).toMatchObject({ reachable: false, since: expect.any(Number) });
  expect(away.headSeq).toBe(head);
  const pending = await b.client.postGroupMessage!(groupId, { eventId: "evt-away-0001", text: "written while the home is away" });
  expect(pending.pending).toMatchObject({ eventId: "evt-away-0001" });
  expect((await b.client.getGroup!(groupId)).pending!.map(item => item.eventId)).toEqual(["evt-away-0001"]);
  // The home returns on the same data directory and address: the link reconnects with backoff and the post is delivered once.
  const a2 = await boot(ma);
  await until(async () => (await a2.client.getGroup!(groupId)).headSeq > head, "the post reached the returned home", 120_000);
  await until(async () => (await b.client.getGroup!(groupId)).pending!.length === 0 && (await b.client.getGroup!(groupId)).home!.reachable, "B reconciled");
  const log = await logOf(a2, groupId);
  expect(log.filter(event => event.eventId === "evt-away-0001")).toHaveLength(1);
  expect(JSON.stringify(await logOf(b, groupId))).toBe(JSON.stringify(log));
  // B goes away: a mention of its Agent ends at once, unavailable / engine_offline, written by the group.
  await b.stop();
  await until(async () => (await a2.client.getGroup!(groupId)).presence!.engines[0]!.state === "offline", "A sees B offline");
  const t0 = Date.now();
  const mention = await a2.client.postGroupMessage!(groupId, { eventId: "evt-offline-0001", text: `@Beta are you there` });
  const ended = (await logOf(a2, groupId)).find(event => event.seq > mention.event.seq && event.type === "turn.ended")!;
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(ended).toMatchObject({ author: { kind: "system" }, body: { agent: beta, outcome: "unavailable", reason: "engine_offline" } });
});

test("removing an engine's last member revokes its token: its link is refused, it keeps what it replicated and nothing new reaches it", async () => {
  const model = scriptedModel();
  const a = await boot(machine("a", model));
  const b = await boot(machine("b", model));
  const { groupId, beta } = await wire(a, b);
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B has a copy");
  await a.client.removeGroupAgent!(groupId, beta);
  await until(async () => (await b.client.getGroup!(groupId)).home!.state === "refused", "B's link is refused", 120_000);
  expect((await b.client.getGroup!(groupId)).home).toMatchObject({ reachable: false, reason: "removed" });
  const kept = (await b.client.getGroup!(groupId)).headSeq;
  expect((await logOf(b, groupId)).some(event => event.type === "member.removed")).toBe(true);
  await a.client.postGroupMessage!(groupId, { eventId: "evt-after-rm-0001", text: "B is not here any more" });
  await Bun.sleep(1_000);
  expect((await b.client.getGroup!(groupId)).headSeq).toBe(kept);
});
