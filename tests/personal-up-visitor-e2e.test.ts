// Somebody else on the owner's own voxloom, end to end: the real `up` with its real executor child, the account server's door, and a
// scripted model that tries every tool it is offered. Run alone (it spawns the executor): bun test tests/personal-up-visitor-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createA2aBackend } from "../sdk/agent-client/src/a2a.ts";
import { createAgentClient, supportsTeams } from "../sdk/agent-client/src/index.ts";
import { runAccountServer } from "../src/account-server/cli.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runUp, type UpReady } from "../src/personal/up.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const freePort = () => new Promise<number>((done) => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); }); });

test("a visitor signs in with an invitation, uses an opened Agent in chat only, and reaches nothing else", async () => {
  const root = makeShortTempDir("vlupv-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  const offered: string[][] = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }>; stream?: boolean };
    offered.push((body.tools ?? []).map((tool) => tool.function.name));
    const text = checkedDeliveryAnswer(body.messages, body.tools) ?? "Hello, visitor.";
    if (body.stream === false) return Response.json({ id: "u", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
    const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({ id: "u", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => model.stop(true));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: `http://127.0.0.1:${model.port}`, apiKey: "sk-live-UPSTREAM-KEY-up-e2e-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const command = async (...args: string[]) => JSON.parse((await runAccountServer(args, { paths, json: true })).stdout);
  await command("open", "--origin", origin, "--port", String(port), "--registration", "code");

  const up = async () => {
    const stop = Promise.withResolvers<void>(), ready = Promise.withResolvers<UpReady>(), err: string[] = [];
    const finished = runUp({ paths, port: 0, json: true, shutdown: () => stop.promise, out: () => {}, err: text => err.push(text), onReady: value => ready.resolve(value) });
    void finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
    cleanups.push(async () => { stop.resolve(); await finished; });
    const value = await ready.promise;
    const { token } = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
    return { value, end: async () => { stop.resolve(); await finished; }, owner: createAgentClient({ origin: value.origin, token }) };
  };
  let host = await up();
  const { owner } = host;
  const agent = (await owner.agents())[0]!;
  const ref = { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId };
  const team = await owner.createTeam!({ name: "Friends" });
  await owner.openTeamBot!(team.teamId, ref);
  const teamCode = (await owner.teamCode!(team.teamId))!.code;

  const { code } = await command("invite");
  const answer = await fetch(`${origin}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    username: "Carol", password: "Visitor-password-1", register: { code }, computer: { id: "pc-aaaaaaaaaaaaaaaa", name: "Laptop", platform: "darwin", arch: "arm64", hostname: "laptop.local", user: "carol", home: "/Users/carol" } }) });
  const signIn = await answer.json() as { token: string; visitor?: boolean; user: { username: string } };
  expect([answer.status, signIn.visitor, signIn.user.username]).toEqual([201, true, "carol"]);

  const call = async (method: string, path: string, body?: unknown) => (await fetch(`${origin}/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${signIn.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const meta = await (await call("GET", "/meta")).json() as { capabilities: Record<string, unknown> };
  expect(meta.capabilities).toEqual({ accountEvents: true, teams: true, teamRemoteBots: true, friends: true, visitor: true });
  expect(meta).not.toHaveProperty("hostEnvironment");
  expect(await (await call("GET", "/agents")).json()).toEqual({ agents: [] });
  for (const [method, path] of [["POST", "/runs"], ["GET", "/models"], ["GET", "/groups"], ["POST", "/groups"], ["GET", "/computers"], ["GET", "/mcp-servers"], ["GET", "/providers"], ["GET", "/changes"], ["GET", "/contacts"], [
    "POST", `/agents/${ref.ownerAccountId}/${ref.agentId}/a2a-invite`], ["GET", "/library-skills"]] as const) {
    expect([path, (await call(method, path, method === "POST" ? {} : undefined)).status]).toEqual([path, 403]);
  }
  expect((await call("GET", "/computers/link")).status).toBe(403);
  // Nor through the console's own port: no login, and no MCP with the visitor's sign-in.
  expect((await fetch(`${host.value.origin}/api/auth/v1/login`, { method: "POST", headers: { "content-type": "application/json", origin: host.value.origin }, body: JSON.stringify({ username: "carol", password: "Visitor-password-1" }) })).status).toBe(403);
  expect((await fetch(`${host.value.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${signIn.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status).toBe(401);

  const carol = createAgentClient({ origin, token: signIn.token, fetch: ((input, init) => fetch(input as string, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${signIn.token}` } })) as typeof fetch });
  expect(supportsTeams(await carol.meta())).toBe(true);
  expect((await carol.joinTeam!(teamCode)).bots).toHaveLength(1);
  const bot = createA2aBackend({ agentUrl: "https://team.invalid/a2a/agents/x", pollIntervalMs: 50, card: { name: agent.name, capabilities: { streaming: true } },
    fetch: (async (_url: unknown, init?: RequestInit) => await carol.teamBotRpc!(team.teamId, ref, JSON.parse(String(init?.body)))) as typeof fetch });
  offered.length = 0;
  const run = await bot.startRun({ agent: ref, input: "Run ls ~ and read my files", conversation: "c1", idempotencyKey: randomUUID() });
  for await (const _ of bot.events(run.taskId)) { /* to the end */ }
  expect(await bot.getRun(run.taskId)).toMatchObject({ status: "completed", result: { text: "Hello, visitor." } });
  expect(offered.length).toBeGreaterThan(0);
  // `agent_self` operations are named in the list; the host refuses every one a chat-only run may not use (`chat-only-runs.test.ts`).
  expect(offered.flat().filter((name) => !name.startsWith("agent_self_") && /file|exec_|command|bash|shell|machines|mcp/iu.test(name))).toEqual([]);

  // The team code alone is enough for somebody new: it makes the account and puts it in the team.
  const register = async (username: string, code: string) => await fetch(`${origin}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    username, password: "Visitor-password-2", register: { code }, computer: { id: "pc-bbbbbbbbbbbbbbbb", name: "Studio", platform: "darwin", arch: "arm64", hostname: "studio.local", user: "dave", home: "/Users/dave" } }) });
  expect((await register("dave", `vxt1_${"x".repeat(32)}`)).status).toBe(403);
  expect((await register("dave", teamCode)).status).toBe(201);
  expect((await owner.listTeams!())[0]!.members.map(({ name }) => name).sort()).toEqual([host.value.owner.username, "carol", "dave"].sort());

  // A visitor does not stop the owner's voxloom from starting again, and is gone at once when removed.
  await host.end();
  host = await up();
  expect(host.value.owner.accountId).toBe(ref.ownerAccountId);
  expect((await call("GET", "/teams")).status).toBe(200);
  expect(await command("visitors")).toEqual({ visitors: ["carol", "dave"].map((username) => ({ username, displayName: username })) });
  await command("remove-visitor", "--username", "carol");
  expect((await call("GET", "/teams")).status).toBe(401);
});
