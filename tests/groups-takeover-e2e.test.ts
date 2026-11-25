// Group chat G6 with REAL engines of DIFFERENT people (automatic takeover): three `voxloom up` instances (own data directory, executor child, engine key, owner account), each with a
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
  const root = mkdtempSync(join(tmpdir(), `vlg6e2e-${name}-`));
  cleanups.push(() => removeAccountTestRoot(root));
  const certDir = mkdtempSync(join(tmpdir(), `vlg6e2e-cert-${name}-`));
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


const view = async (e: Engine, groupId: string): Promise<GroupView | null> => groupOf(e, groupId);
const KEY = (log: GroupEvent[]) => chain(log);
const verifiesAll = (sdkLog: GroupEvent[]): boolean => { const log = sdkLog as never as import("../src/groups/model.ts").GroupEvent[]; return log.every((event, index) => verifyLoggedEvent(index === 0 ? null : foldGroup(log.slice(0, index)), event).ok); };

test("three real engines: the home engine stops, a member takes the next term after the lease and the room carries on; a manual group does not; the old home returns as a member; an admin on a member engine changes a setting", async () => {
  const model = scriptedModel();
  const a = await boot(machine("a", model));
  const b = await boot(machine("b", model));
  const c = await boot(machine("c", model));
  const alpha = await createAgent(a, "Alpha");
  const beta = await createAgent(b, "Beta");
  const group = await a.client.createGroup!({ name: "Outlives", agents: [alpha] });
  const manual = await a.client.createGroup!({ name: "Stays manual", agents: [alpha] });
  const groupId = group.groupId;
  for (const id of [groupId, manual.groupId]) {
    const inviteB = await a.client.createGroupInvitation!(id, {});
    await b.client.acceptGroupInvitation!({ code: inviteB.code, agents: id === groupId ? [beta] : [] , ...(id === groupId ? {} : { asHumanOnly: true }) });
    const inviteC = await a.client.createGroupInvitation!(id, {});
    await c.client.acceptGroupInvitation!({ code: inviteC.code, agents: [], asHumanOnly: true });
    await until(async () => { const head = (await a.client.getGroup!(id)).headSeq; return (await groupOf(b, id))?.headSeq === head && (await groupOf(c, id))?.headSeq === head; }, `copies of ${id} are complete`);
  }
  // Automatic takeover is refused until every member engine said where it can be reached; it is accepted once they did.
  let accepted = false;
  await until(async () => { try { await a.client.updateGroup!(groupId, { settings: { takeover: { mode: "automatic", leaseSeconds: 60 } } }); accepted = true; return true; } catch (error) { if (error instanceof AgentApiError && (error.toolCode === "takeover_unadvertised" || error.toolCode === "takeover_needs_two_engines")) return false; throw error; } }, "automatic takeover accepted");
  expect(accepted).toBe(true);
  expect((await a.client.getGroup!(groupId)).takeover).toMatchObject({ mode: "automatic", leaseSeconds: 60 });
  expect((await a.client.getGroup!(manual.groupId)).takeover).toMatchObject({ mode: "manual" });
  await until(async () => (await groupOf(c, groupId))?.takeover?.mode === "automatic" && (await groupOf(b, groupId))?.takeover?.mode === "automatic", "the setting reached the members");

  // C1 on real engines: Bob is promoted and changes a setting from his own engine.
  const bobOnA = (await a.client.getGroup!(groupId)).members.find(member => member.ref.kind === "human" && member.ref.accountId === b.owner)!;
  expect(bobOnA).toBeDefined();
  await a.client.setGroupRole!(groupId, b.owner, "admin");
  await until(async () => (await groupOf(b, groupId))?.myRole === "admin", "Bob is admin on his engine");
  await b.client.updateGroup!(groupId, { settings: { chain: { maxRuns: 6 } } });
  await until(async () => (await a.client.getGroup!(groupId)).settings.chain.maxRuns === 6, "the home logged Bob's change");

  // The home engine goes away (its owner quit the desktop).
  await until(async () => (await groupOf(c, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "C is current before A stops");
  await a.stop();
  await until(async () => { const [vb, vc] = [await view(b, groupId), await view(c, groupId)]; return [vb, vc].some(v => v?.isHome === true && v.term === 2); }, "a member took the next term after the lease", 240_000);
  const [vb, vc] = [await view(b, groupId), await view(c, groupId)];
  const [home, other, homeView] = vb?.isHome === true ? [b, c, vb] as const : [c, b, vc!] as const;
  expect(homeView).toMatchObject({ term: 2, takeover: { mode: "automatic", lastChange: { reason: "lease_expired", term: 2 } } });
  await until(async () => { const v = await view(other, groupId); return v?.term === 2 && v.home?.state === "linked"; }, "the other member follows the new home");
  // Posts flow in the new term, from the member that is not the home.
  const posted = await other.client.postGroupMessage!(groupId, { eventId: "evt-new-term-0001", text: "the room carries on" });
  expect(posted.event.eventId).toBe("evt-new-term-0001");
  await until(async () => (await logOf(home, groupId)).some(event => event.eventId === "evt-new-term-0001"), "the post was sequenced by the new home");
  await until(async () => KEY(await logOf(home, groupId)) === KEY(await logOf(other, groupId)), "both hold one chain");
  const log = await logOf(home, groupId);
  expect(verifiesAll(log)).toBe(true);
  expect(log.filter(event => event.type === "home.term")).toHaveLength(1);
  expect(log.filter(event => event.eventId === "evt-new-term-0001")).toHaveLength(1);
  // The manual group did not move: the lease ran out there too, and nobody claimed.
  for (const e of [b, c]) expect(await groupOf(e, manual.groupId)).toMatchObject({ term: 1, isHome: false });

  // The old home returns: it is a member now and follows the new term (no automatic return home).
  const a2 = await boot(a.m);
  await until(async () => { const v = await view(a2, groupId); return v?.term === 2 && v.isHome === false && v.home?.state === "linked"; }, "the old home follows the new term", 120_000);
  await until(async () => KEY(await logOf(a2, groupId)) === KEY(await logOf(home, groupId)), "the old home holds the same chain");
  expect(verifiesAll(await logOf(a2, groupId))).toBe(true);
  expect(await groupOf(a2, manual.groupId)).toMatchObject({ term: 1, isHome: true });
});
