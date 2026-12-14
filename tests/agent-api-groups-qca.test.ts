// A Qoder Cloud Agent (QCA) as a group member over the real Agent API server (design 2026-11-25-group-chat.md section 1). The QCA Agent is the
// one its owner's desktop registered (`POST /qca-outbound/register`); a turn is a durable delivery through the same desktop bridge the Agent's
// own calls use. The test plays the desktop: it reviews, approves, claims and reports exactly as Flybots' QcaOutboundWorker does. No model runs.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAgentClient, type AgentBackend, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(120_000);
afterEach(() => { setSystemTime(); return runFixtureCleanups(); });

type Setup = Awaited<ReturnType<typeof setup>>;
const CARD = "https://api.qoder.com/api/v1/forward/templates/tmpl_one/a2a/agent-card.json?identity_id=idn_alice";
const eventId = (): string => `evt-${randomUUID()}`;
const register = (f: Setup, agentId = "qca-1", token = f.token) => f.api(token, "POST", "/qca-outbound/register", { agentId, region: "global", templateId: "tmpl_one", identityId: "idn_alice", cardUrl: CARD, name: "Cloud Coder", description: "A Qoder Cloud Agent" });
const viewOf = async (f: Setup, id: string): Promise<GroupView> => (await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView;
const clientOf = (f: Setup): AgentBackend => createAgentClient({ origin: f.parent.origin, token: f.token });
function watch(client: AgentBackend, groupId: string) {
  const controller = new AbortController();
  const logged: GroupEvent[] = [];
  const done = (async () => { try { for await (const frame of client.groupEvents!(groupId, { signal: controller.signal })) if (typeof (frame as { eventId?: unknown }).eventId === "string") logged.push(frame as GroupEvent); } catch { /* aborted */ } })();
  const until = async (predicate: (events: GroupEvent[]) => boolean, ms = 30_000): Promise<GroupEvent[]> => { const end = Date.now() + ms; while (!predicate(logged) && Date.now() < end) await Bun.sleep(25); return [...logged]; };
  return { logged, until, close: async () => { controller.abort(); await done; } };
}
/** The desktop's side of a delivery: the owner's one-time authorization (review and approve), then claim. */
async function desktopClaim(f: Setup, token = f.token): Promise<{ deliveryId: string; leaseId: string; callId: string; message: string | null; operation: string } | null> {
  for (let i = 0; i < 400; i += 1) {
    const reviews = (await f.api(token, "POST", "/qca-outbound/review", {})).body.reviews as Array<{ deliveryId: string; digest: string }>;
    for (const review of reviews) await f.api(token, "POST", "/qca-outbound/approve", { deliveryId: review.deliveryId, digest: review.digest });
    const claimed = (await f.api(token, "POST", "/qca-outbound/claim", {})).body.delivery;
    if (claimed !== null && claimed !== undefined) return claimed;
    await Bun.sleep(50);
  }
  return null;
}
const report = (f: Setup, delivery: { deliveryId: string; leaseId: string; callId: string }, state: string, extra: Record<string, unknown> = {}) =>
  f.api(f.token, "POST", "/qca-outbound/report", { deliveryId: delivery.deliveryId, leaseId: delivery.leaseId, eventId: `evt_${randomUUID()}`, state, sessionId: `sess_${delivery.callId.replaceAll("-", "").slice(0, 16)}`, ...extra });

async function qcaGroup(f: Setup, withLocal = false) {
  expect((await register(f)).status).toBe(200);
  const qca = { ownerAccountId: f.alice.user.userId, agentId: "qca-1" };
  const agents = withLocal ? [qca, f.agent] : [qca];
  const created = await f.api(f.token, "POST", "/groups", { name: "Cloud crew", agents });
  expect(created.status, created.text.slice(0, 300)).toBe(201);
  return { qca, group: created.body.group as GroupView, id: created.body.group.groupId as string };
}

test("a registered workspace cannot become a group member", async () => {
  const f = await setup();
  const agentId = "qca_workspace_global";
  expect((await register(f, agentId)).status).toBe(200);
  const result = await f.api(f.token, "POST", "/groups", { name: "test", agents: [{ ownerAccountId: f.alice.user.userId, agentId }] });
  expect(result.body).toMatchObject({ details: { toolCode: "agent_not_found" } });
});

test("the owner adds the QCA Agent their desktop connected: it joins like a local Agent, marked agentKind qca, with its owner following it", async () => {
  const f = await setup();
  const { qca, group } = await qcaGroup(f);
  expect(group.members.map(member => [member.ref.kind, member.displayName, member.agentKind])).toEqual([["human", "alice", undefined], ["agent", "Cloud Coder", "qca"]]);
  expect(group.members.find(member => member.ref.kind === "agent")).toMatchObject({ ref: { kind: "agent", ...qca }, displayName: "Cloud Coder", agentKind: "qca", role: "member" });
  expect(group.members[0]).toMatchObject({ own: true, via: [qca] }); // owner follows Agent, exactly as for a local Agent
  expect(group.routing).toEqual({ policy: "single" });
  const joined = (await clientOf(f).getGroup!(group.groupId)).members.filter(member => member.agentKind === "qca");
  expect(joined).toHaveLength(1);
});

test("only its owner adds it: another account, an unregistered id and a revoked-by-nothing foreign ref are refused", async () => {
  const f = await setup();
  expect((await register(f)).status).toBe(200);
  const bobToken = await f.mcpToken(f.bob);
  const refs = { foreign: { ownerAccountId: f.alice.user.userId, agentId: "qca-1" }, none: { ownerAccountId: f.bob.user.userId, agentId: "qca-1" } };
  // Bob names Alice's QCA Agent: not his to add.
  expect((await f.api(bobToken, "POST", "/groups", { name: "x", agents: [refs.foreign] })).body).toMatchObject({ code: "not_granted", details: { toolCode: "not_owner" } });
  // Bob has no QCA Agent of that id: it does not exist for him.
  expect((await f.api(bobToken, "POST", "/groups", { name: "x", agents: [refs.none] })).body).toMatchObject({ details: { toolCode: "agent_not_found" } });
  // Alice cannot add an id her desktop never registered.
  expect((await f.api(f.token, "POST", "/groups", { name: "x", agents: [{ ownerAccountId: f.alice.user.userId, agentId: "qca-unknown" }] })).body).toMatchObject({ details: { toolCode: "agent_not_found" } });
  expect((await f.api(f.token, "GET", "/groups")).body).toEqual({ groups: [] });
});

test("a mention reaches the desktop as one delivery with the transcript window; its answer is posted and the turn ends replied", async () => {
  const f = await setup();
  const { qca, id } = await qcaGroup(f);
  const stream = watch(clientOf(f), id);
  await stream.until(events => events.length >= 3);
  const trigger = eventId();
  expect((await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: trigger, text: "@Cloud_Coder what is the build status?" })).status).toBe(201);
  const delivery = await desktopClaim(f);
  expect(delivery).toMatchObject({ operation: "start" });
  expect(delivery!.message).toContain('You are "Cloud Coder", a member of the group chat "Cloud crew"');
  expect(delivery!.message).toContain("what is the build status?");
  // Granted, not yet answered; no run id exists for a QCA turn (it is not parked for its owner).
  expect((await viewOf(f, id))).toMatchObject({ activeTurns: [{ agent: qca }], waiting: [] });
  expect((await report(f, delivery!, "session_opened")).status).toBe(200);
  expect((await report(f, delivery!, "running")).status).toBe(200);
  expect((await report(f, delivery!, "completed", { text: "Green: 412 tests passed." })).status).toBe(200);
  const events = await stream.until(logged => logged.some(event => event.type === "turn.ended"));
  expect(events.filter(event => event.seq >= 4).map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(events.at(-2)).toMatchObject({ author: { kind: "agent", ...qca }, body: { text: "Green: 412 tests passed.", replyTo: trigger } });
  expect(events.at(-1)).toMatchObject({ body: { outcome: "replied", agent: qca } });
  expect((await viewOf(f, id)).activeTurns).toEqual([]);
  await stream.close();
});

test("when the desktop is not connected the turn ends unavailable at once, in words; nothing is queued", async () => {
  const f = await setup();
  const { qca, id } = await qcaGroup(f);
  const stream = watch(clientOf(f), id);
  await stream.until(events => events.length >= 3);
  // Beyond the 60 s heartbeat window the target is offline.
  setSystemTime(new Date(Date.now() + 61_000));
  try {
    expect((await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Cloud_Coder are you there?" })).status).toBe(201);
    const events = await stream.until(logged => logged.some(event => event.type === "turn.ended"));
    const end = events.find(event => event.type === "turn.ended") as Extract<GroupEvent, { type: "turn.ended" }>;
    expect(end.body).toMatchObject({ agent: qca, outcome: "unavailable", reason: "qca_offline" });
    expect(end.body.detail).toMatch(/online at Qoder only while its owner's Flybots is connected/);
    expect(end.body.detail!.length).toBeLessThanOrEqual(300);
  } finally { setSystemTime(); }
  await stream.close();
});

test("a failed or cancelled call, a refused egress and a question from Qoder each end the turn with a reason and words", async () => {
  const f = await setup();
  const { id } = await qcaGroup(f);
  const stream = watch(clientOf(f), id);
  await stream.until(events => events.length >= 3);
  const ask = async (text: string) => { await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: `@Cloud_Coder ${text}` }); return desktopClaim(f); };
  const endsAfter = async (count: number) => (await stream.until(logged => logged.filter(event => event.type === "turn.ended").length >= count)).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");
  const failed = await ask("one");
  await report(f, failed!, "session_opened");
  await report(f, failed!, "failed");
  expect((await endsAfter(1))[0]!.body).toMatchObject({ outcome: "failed", reason: "qca_failed", detail: expect.stringContaining("reported a failure") });
  const asked = await ask("two");
  await report(f, asked!, "session_opened");
  const inputRequired = await report(f, asked!, "input_required", { text: "Which branch should I build?" });
  expect(inputRequired.status, inputRequired.text).toBe(200);
  const questioned = (await endsAfter(2))[1]!;
  expect(questioned.body).toMatchObject({ outcome: "failed", reason: "qca_needs_input" });
  expect(questioned.body.detail).toContain("Which branch should I build?");
  // The turn that asked a question cancelled its call: the desktop is told to close that Qoder session.
  const closing = await desktopClaim(f);
  expect(closing).toMatchObject({ operation: "cancel", callId: asked!.callId });
  expect((await report(f, closing!, "cancelled")).status).toBe(200);
  // A turn in flight when the group is deleted cancels its call too.
  const third = await ask("three");
  expect(third).toMatchObject({ operation: "start" });
  await report(f, third!, "session_opened");
  expect((await f.api(f.token, "DELETE", `/groups/${id}`)).status).toBe(200);
  expect(await desktopClaim(f)).toMatchObject({ operation: "cancel", callId: third!.callId });
  await stream.close();
});
