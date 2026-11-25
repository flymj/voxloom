// Group chat G5 with REAL engines of DIFFERENT people: three `voxloom up` instances (own data directory, executor child, engine key, owner account), each with a
// PUBLIC-style TLS A2A listener on loopback (a self-signed certificate that peers pin); no person link anywhere. Alice's engine is the home. Only the upstream
// model is scripted. Run this file alone (it spawns executors).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { AgentApiError, createAgentClient, supportsGroupInvitations, type AgentRef, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { createPinnedTlsFetch } from "../src/accounts/personal-tools/a2a-tls.ts";
import { loadEngineIdentity, signEvent } from "../src/groups/identity.ts";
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

interface Machine { name: string; root: string; port: number; certDir: string }
function machine(name: string, modelUrl: string): Machine {
  const root = mkdtempSync(join(tmpdir(), `vlg5e2e-${name}-`));
  cleanups.push(() => removeAccountTestRoot(root));
  const certDir = mkdtempSync(join(tmpdir(), `vlg5e2e-cert-${name}-`));
  cleanups.push(() => removeAccountTestRoot(certDir));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "30", "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem")], { stdio: "ignore" });
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: modelUrl, apiKey: "sk-live-UPSTREAM-KEY-g5-people-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  return { name, root, certDir, port: freePort() };
}

async function boot(m: Machine) {
  const paths = resolvePaths(m.root);
  let stop!: () => void;
  const shutdown = new Promise<void>(resolve => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  // The PUBLIC A2A listener (what sharing with other people uses today), not the ssh one.
  const env = { ...process.env, VOXLOOM_PERSONAL_A2A_ORIGIN: `https://127.0.0.1:${m.port}`, VOXLOOM_PERSONAL_A2A_CERT: join(m.certDir, "cert.pem"), VOXLOOM_PERSONAL_A2A_KEY: join(m.certDir, "key.pem") };
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: text => err.push(text), env, onReady: value => ready.resolve(value) });
  finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  const meta = await client.meta();
  expect(supportsGroupInvitations(meta)).toBe(true);
  const pin = createHash("sha256").update(new X509Certificate(readFileSync(join(m.certDir, "cert.pem"))).raw).digest("hex");
  // links[] names the public address; the old `link` field is the ssh one and this engine has none.
  expect(meta.engine!.links).toEqual([{ kind: "public", origin: `https://127.0.0.1:${m.port}`, certPin: pin }]);
  expect(meta.engine!.link).toBeUndefined();
  let stopped = false;
  const down = async () => { if (stopped) return; stopped = true; stop(); expect((await finished).code).toBe(UP_EXIT.ok); };
  cleanups.push(down);
  return { m, paths, report, client, meta, owner: report.owner.accountId, token: printed.token, pin, stop: down };
}
type Engine = Awaited<ReturnType<typeof boot>>;

async function createAgent(e: Engine, name: string): Promise<AgentRef> {
  const created = await fetch(`${e.report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { idempotencyKey: randomUUID(), name } } }) });
  const made = JSON.parse(((await created.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { agentId: string };
  return { ownerAccountId: e.owner, agentId: made.agentId };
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
/** The same chain on both engines: seq, event id, type and signature of every event (a later member holds earlier messages without their content). */
const chain = (log: GroupEvent[]): string => JSON.stringify(log.map(event => [event.seq, event.eventId, event.type, event.sig]));
const refusal = async (task: Promise<unknown>): Promise<{ code: string; reason: string | undefined }> => { try { await task; } catch (error) { if (error instanceof AgentApiError) return { code: error.code, reason: error.toolCode }; throw error; } throw new Error("expected a refusal"); };
const owner = (view: GroupView, accountId: string) => view.presence!.owners.find(item => item.unit === "owner" && item.accountId === accountId);

test("two real engines of different people, no person link: invite -> preview -> accept; mention -> reply; presence, controls, roles, removal and leaving", async () => {
  const model = scriptedModel();
  const a = await boot(machine("a", model));
  const b = await boot(machine("b", model));
  const c = await boot(machine("c", model));
  expect(new Set([a.owner, b.owner, c.owner]).size).toBe(3);
  expect(await a.client.personLinks!()).toEqual([]);
  expect(await b.client.personLinks!()).toEqual([]);
  const alpha = await createAgent(a, "Alpha");
  const beta = await createAgent(b, "Beta");

  // A creates the group and an invitation: ONE code. An earlier message is posted first (history is from_join by default).
  const group = await a.client.createGroup!({ name: "Two people", agents: [alpha] });
  const groupId = group.groupId;
  expect(group.settings.history).toBe("from_join");
  await a.client.postGroupMessage!(groupId, { eventId: "evt-before-0001", text: "a private note from before Bob" });
  await until(async () => (await logOf(a, groupId)).some(event => event.type === "turn.ended"), "Alpha answered (single routing)");
  const invitation = await a.client.createGroupInvitation!(groupId, { note: "welcome", expiresInDays: 2 });
  expect(invitation.code).toMatch(/^vxgi1_/u);
  expect((await a.client.groupInvitations!(groupId)).map(item => [item.invitationId, item.state])).toEqual([[invitation.invitationId, "open"]]);
  expect(JSON.stringify(await logOf(a, groupId))).not.toContain(invitation.code);

  // B previews: the right facts; nothing is joined.
  const card = await b.client.previewGroupInvitation!(invitation.code);
  expect(card).toMatchObject({
    group: { groupId, name: "Two people", memory: "may_be_learnt", history: "from_join", peopleCount: 1, agentCount: 1 },
    invitedBy: { engineFingerprint: a.meta.engine!.fingerprint }, people: [{ role: "admin", agents: [{ name: "Alpha", kind: "local" }] }], note: "welcome",
    address: { origin: `https://127.0.0.1:${a.m.port}`, certPin: a.pin }, alreadyMember: false,
  });
  expect(card.standing).toContain("your own model");
  expect(await groupOf(b, groupId)).toBeNull();

  // B cannot join with Alpha (not B's), accepts with Beta.
  expect(await refusal(b.client.acceptGroupInvitation!({ code: invitation.code, agents: [alpha] }))).toEqual({ code: "not_granted", reason: "not_owner" });
  const joined = await b.client.acceptGroupInvitation!({ code: invitation.code, agents: [beta] });
  expect(joined).toMatchObject({ groupId, history: "from_join" });
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B has a complete copy");
  const onA = await a.client.getGroup!(groupId);
  const onB = await b.client.getGroup!(groupId);
  expect(onA.members.map(member => `${member.ref.kind}:${member.role}`)).toEqual(["human:admin", "agent:member", "human:member", "agent:member"]);
  expect(onB).toMatchObject({ isHome: false, myRole: "member", multiPerson: true, home: { state: "linked", reachable: true } });
  expect(onA.invitations).toEqual([expect.objectContaining({ invitationId: invitation.invitationId, state: "used" })]);
  expect((await b.client.listGroups!()).map(item => item.groupId)).toEqual([groupId]);
  const logA = await logOf(a, groupId);
  const logB = await logOf(b, groupId);
  expect(chain(logB)).toBe(chain(logA));
  // The copy verifies end to end; B holds Alice's earlier message without its content.
  for (let i = 1; i < logB.length; i += 1) expect(verifyLoggedEvent(foldGroup(logB.slice(0, i) as never), logB[i]! as never)).toEqual({ ok: true });
  expect(logB.find(event => event.eventId === "evt-before-0001")).toMatchObject({ body: { text: "", redacted: { bodyHash: expect.any(String) } } });
  expect((logA.find(event => event.eventId === "evt-before-0001") as Extract<GroupEvent, { type: "message.posted" }>).body.text).toBe("a private note from before Bob");

  // Presence: both owners report online; the home shows both.
  await a.client.putPresence!({ state: "online" });
  await b.client.putPresence!({ state: "online" });
  await until(async () => owner(await a.client.getGroup!(groupId), b.owner)?.state === "online", "A sees B online");
  expect(owner(await a.client.getGroup!(groupId), a.owner)?.state).toBe("online");

  // A mentions B's Agent: it runs on B, the reply lands on both in one order.
  const before = (await a.client.getGroup!(groupId)).headSeq;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-mention-0001", text: "@Beta hello from Alice" });
  await until(async () => (await logOf(a, groupId)).filter(event => event.type === "turn.ended" && event.seq > before).length === 1, "Beta answered");
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B follows");
  const tail = (await logOf(a, groupId)).filter(event => event.seq > before && event.type !== "engine.advertised"); // engines say where they can be reached once linked (G6)
  expect(tail.map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(tail[2]).toMatchObject({ author: { kind: "agent", agentId: beta.agentId, engineId: b.meta.engine!.id }, body: { text: "Beta read the transcript and says hello" } });
  expect(tail[3]).toMatchObject({ body: { outcome: "replied" } });
  expect(chain(await logOf(b, groupId))).toBe(chain(await logOf(a, groupId)));

  // B's owner appears offline: the mention ends at once, nothing runs on B's model.
  await b.client.putPresence!({ state: "online", appearOffline: true });
  await until(async () => owner(await a.client.getGroup!(groupId), b.owner)?.state === "offline", "A sees B offline");
  const mark = (await a.client.getGroup!(groupId)).headSeq;
  const t0 = Date.now();
  await a.client.postGroupMessage!(groupId, { eventId: "evt-offline-0001", text: "@Beta are you there" });
  const offline = (await logOf(a, groupId)).find(event => event.seq > mark && event.type === "turn.ended")!;
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(offline).toMatchObject({ author: { kind: "system" }, body: { agent: beta, outcome: "unavailable", reason: "owner_offline" } });
  await b.client.putPresence!({ appearOffline: false });
  await until(async () => owner(await a.client.getGroup!(groupId), b.owner)?.state === "online", "A sees B online again");

  // B mutes Beta: the reason is a word in the log, written by B's engine; the setting is not replicated.
  const controls = await b.client.groupAgentControls!(beta, groupId);
  expect(controls.defaults).toEqual({ reply: "automatic", muted: false, dailyRuns: 100, dailyRunsFromOthers: 40, files: "images_only" });
  await b.client.setGroupAgentControls!(beta, groupId, { ...controls.controls, muted: true });
  let m2 = (await a.client.getGroup!(groupId)).headSeq;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-muted-0001", text: "@Beta muted?" });
  await until(async () => (await logOf(a, groupId)).some(event => event.seq > m2 && event.type === "turn.ended"), "muted ended");
  expect((await logOf(a, groupId)).find(event => event.seq > m2 && event.type === "turn.ended")).toMatchObject({ body: { outcome: "unavailable", reason: "muted" } });
  // ask_me: the reply is held on B, approved by B's owner, then posted.
  await b.client.setGroupAgentControls!(beta, groupId, { ...controls.controls, reply: "ask_me" });
  m2 = (await a.client.getGroup!(groupId)).headSeq;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-draft-0001", text: "@Beta please answer" });
  await until(async () => (await b.client.groupAgentDrafts!(beta, groupId)).length === 1, "a draft is held");
  const [draft] = await b.client.groupAgentDrafts!(beta, groupId);
  expect(draft!.text).toBe("Beta read the transcript and says hello");
  expect((await logOf(a, groupId)).find(event => event.seq > m2 && event.type === "turn.waiting")).toMatchObject({ body: { kind: "draft" } });
  expect((await a.client.getGroup!(groupId)).waiting).toEqual([]);
  expect((await b.client.getGroup!(groupId)).waiting).toEqual([expect.objectContaining({ kind: "draft", draft: draft!.text })]);
  expect(await b.client.decideGroupDraft!(beta, groupId, draft!.grantSeq, "approve")).toMatchObject({ state: "approved" });
  await until(async () => (await logOf(a, groupId)).some(event => event.seq > m2 && event.type === "turn.ended"), "the approved draft was posted");
  expect((await logOf(a, groupId)).filter(event => event.seq > m2 && event.type === "message.posted" && event.author.kind === "agent")).toHaveLength(1);
  // a rejected one ends cancelled
  m2 = (await a.client.getGroup!(groupId)).headSeq;
  await a.client.postGroupMessage!(groupId, { eventId: "evt-draft-0002", text: "@Beta and again" });
  await until(async () => (await b.client.groupAgentDrafts!(beta, groupId)).length === 1, "a second draft");
  await b.client.decideGroupDraft!(beta, groupId, (await b.client.groupAgentDrafts!(beta, groupId))[0]!.grantSeq, "reject");
  await until(async () => (await logOf(a, groupId)).some(event => event.seq > m2 && event.type === "turn.ended"), "the rejected draft ended");
  expect((await logOf(a, groupId)).find(event => event.seq > m2 && event.type === "turn.ended")).toMatchObject({ body: { outcome: "cancelled", reason: "draft_rejected" } });
  await b.client.setGroupAgentControls!(beta, groupId, controls.controls);

  // A member cannot do an admin thing: not from its engine (the home is elsewhere), and not at the home when it tries the wire itself.
  expect(await refusal(b.client.updateGroup!(groupId, { name: "mine now" }))).toEqual({ code: "not_granted", reason: "not_admin" }); // G6: a member engine judges it by the admin rule
  expect(await refusal(b.client.createGroupInvitation!(groupId, {}))).toEqual({ code: "placement_elsewhere", reason: "not_home" });
  expect(await refusal(b.client.setGroupRole!(groupId, b.owner, "admin"))).toEqual({ code: "not_granted", reason: "not_admin" });
  const token = CredentialStore.open(b.paths.credentialsFile).getGroupLinkToken(groupId)!;
  const identityB = loadEngineIdentity(join(b.paths.root, "control", "instance-key"));
  const wire = async (proposals: unknown[]) => await (await createPinnedTlsFetch({ certPin: a.pin, expectedOrigin: `https://127.0.0.1:${a.m.port}` })(`https://127.0.0.1:${a.m.port}/api/group-link/v1/groups/${groupId}/proposals`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ proposals }) })).json() as { results: Array<{ status: string; reason?: string }> };
  const bobAuthor = { kind: "human" as const, accountId: b.owner, engineId: identityB.id };
  const adminBody = { member: bobAuthor, role: "admin", by: bobAuthor };
  const stolen = { member: { kind: "agent" as const, ownerAccountId: a.owner, agentId: alpha.agentId, engineId: a.meta.engine!.id }, by: bobAuthor, cascade: [] };
  const attempts = await wire([
    { eventId: "evt-grab-00000001", type: "role.changed", body: adminBody, author: bobAuthor, sig: signEvent(identityB, { groupId, eventId: "evt-grab-00000001", type: "role.changed", body: adminBody, author: bobAuthor }) },
    { eventId: "evt-grab-00000002", type: "member.removed", body: stolen, author: bobAuthor, sig: signEvent(identityB, { groupId, eventId: "evt-grab-00000002", type: "member.removed", body: stolen, author: bobAuthor }) },
  ]);
  expect(attempts.results.map(result => [result.status, result.reason])).toEqual([["rejected", "not_admin"], ["rejected", "not_owner"]]);

  // Invitations: used, expired and revoked codes are refused with distinct reasons (C, a third person, tries each).
  expect(await refusal(c.client.previewGroupInvitation!(invitation.code))).toEqual({ code: "not_granted", reason: "invitation_used" });
  const brief = await a.client.createGroupInvitation!(groupId, { expiresInDays: 0.00002 });
  await Bun.sleep(2_500);
  expect(await refusal(c.client.previewGroupInvitation!(brief.code))).toEqual({ code: "not_granted", reason: "invitation_expired" });
  const withdrawn = await a.client.createGroupInvitation!(groupId, {});
  await a.client.revokeGroupInvitation!(groupId, withdrawn.invitationId);
  expect(await refusal(c.client.acceptGroupInvitation!({ code: withdrawn.code, agents: [], asHumanOnly: true }))).toEqual({ code: "not_granted", reason: "invitation_revoked" });
  const refused = await a.client.createGroupInvitation!(groupId, {});
  await c.client.declineGroupInvitation!(refused.code);
  expect((await logOf(a, groupId)).some(event => event.type === "member.declined" && event.body.invitationId === refused.invitationId)).toBe(true);

  // history `all`: C, invited after the admin changed the setting, reads everything; as a person only (no Agent).
  await a.client.updateGroup!(groupId, { settings: { history: "all" } });
  const open = await a.client.createGroupInvitation!(groupId, {});
  await c.client.acceptGroupInvitation!({ code: open.code, agents: [], asHumanOnly: true });
  await until(async () => (await groupOf(c, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "C has a complete copy");
  const logC = await logOf(c, groupId);
  expect(JSON.stringify(logC)).not.toContain("redacted");
  expect((logC.find(event => event.eventId === "evt-before-0001") as Extract<GroupEvent, { type: "message.posted" }>).body.text).toBe("a private note from before Bob");

  // Roles: A promotes C, then demotes; the last admin cannot be demoted.
  await a.client.setGroupRole!(groupId, c.owner, "admin");
  await until(async () => (await c.client.getGroup!(groupId)).myRole === "admin", "C is admin");
  await a.client.setGroupRole!(groupId, c.owner, "member");
  expect(await refusal(a.client.setGroupRole!(groupId, a.owner, "member"))).toEqual({ code: "revision_conflict", reason: "last_admin" });

  // C leaves: member.left, the link closes, the copy stays.
  expect((await c.client.leaveGroup!(groupId)).state).toBe("pending");
  await until(async () => (await logOf(a, groupId)).some(event => event.type === "member.left"), "C left");
  await until(async () => (await c.client.getGroup!(groupId)).home!.state === "refused", "C's link is closed");
  expect(await c.client.getGroup!(groupId)).toMatchObject({ myRole: null, home: { reason: "left" } });

  // A removes B: its token dies, its link is closed with `removed`, its copy keeps what it has and stops; the result says history cannot be recalled.
  const removed = await a.client.removeGroupPerson!(groupId, b.owner);
  expect(removed.removed).toMatchObject({ historyRecalled: false, agents: [beta] });
  expect(removed.group.members.map(member => member.ref.kind)).toEqual(["human", "agent"]);
  await until(async () => (await b.client.getGroup!(groupId)).home!.state === "refused", "B's link is closed");
  expect(await b.client.getGroup!(groupId)).toMatchObject({ myRole: null, home: { reason: "removed", reachable: false } });
  const kept = (await b.client.getGroup!(groupId)).headSeq;
  expect((await wire([])).results).toBeUndefined(); // the token is dead (the home answers 401, no results)
  await a.client.postGroupMessage!(groupId, { eventId: "evt-after-rm-0001", text: "B is not here any more" });
  await Bun.sleep(1_000);
  expect((await b.client.getGroup!(groupId)).headSeq).toBe(kept);
  expect((await logOf(b, groupId)).some(event => event.type === "member.removed")).toBe(true);
});
