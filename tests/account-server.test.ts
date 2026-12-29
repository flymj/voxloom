// Signing computers in to an account server: the real console with its second listener, and real resident agents over it.
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { removeEndpointFile, writeEndpointFile } from "../src/admin/endpoint-file.ts";
import { runAccountServer } from "../src/account-server/cli.ts";
import { accountServerOrigin, lanHost, readAccountServer, writeAccountServer } from "../src/account-server/config.ts";
import { claimSignInCode, createSignInCode, signInCodeState, signInCodeText } from "../src/account-server/codes.ts";
import { Attempts } from "../src/account-server/devices.ts";
import { clientAddress } from "../src/account-server/listener.ts";
import { claimInvite, createInvite } from "../src/account-server/invites.ts";
import { Visitors } from "../src/account-server/visitors.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { ComputerAgent, serverTransport, type ComputerAgentStatus } from "../src/personal/computers/agent.ts";
import { Registry } from "../src/storage/registry.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

const stops: Array<() => void> = [];
afterEach(async () => { for (const stop of stops.splice(0)) stop(); await runFixtureCleanups(); });
const main = resolve(import.meta.dir, "../src/main.ts");
const password = "Account-password-123";
const laptop = { id: "pc-aaaaaaaaaaaaaaaa", name: "Laptop", platform: "darwin" as const, arch: "arm64", hostname: "laptop.local", user: "ann", home: "/Users/ann" };
const studio = { ...laptop, id: "pc-bbbbbbbbbbbbbbbb", name: "Studio", hostname: "studio.local" };

async function until(done: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(20); }
}
const freePort = () => new Promise<number>((done) => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); }); });

async function accountServer(registration: "closed" | "code" = "closed", host = "127.0.0.1") {
  const port = await freePort(), origin = `http://${host}:${port}`;
  const f = await setup({ prepare: (root) => { writeAccountServer(root, { publicOrigin: origin, port, name: "Home", registration }); } });
  const call = async (method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const signIn = async (username: string, computer: object, more: object = {}, headers?: Record<string, string>) => await call("POST", "/api/auth/v1/devices", { username, password, computer, ...more }, undefined, headers);
  const attach = (computer: typeof laptop, token: () => string) => {
    const statuses: ComputerAgentStatus[] = [];
    const agent = new ComputerAgent({ computer, env: { PATH: process.env.PATH!, SHELL: "/bin/sh" }, transport: serverTransport(origin, token), onStatus: status => statuses.push(status), retryMs: { first: 50, max: 200 } });
    agent.start();
    stops.push(() => agent.stop());
    return { agent, statuses };
  };
  return { ...f, port, origin, publicCall: call, signIn, attach, root: f.paths.root };
}

test("on a shared server a team's code makes a visitor who is in that team, and an invitation a full account", async () => {
  const s = await accountServer("code");
  const ann = (await s.signIn("alice", laptop)).body.token as string;
  const team = await s.publicCall("POST", "/api/agent/v1/teams", { name: "Design" }, ann), { teamId } = team.body.team;
  const { code } = (await s.publicCall("POST", `/api/agent/v1/teams/${teamId}/code`, {}, ann)).body.code;
  const cy = await s.signIn("cyrus", studio, { register: { code } });
  expect(cy).toMatchObject({ status: 201, body: { visitor: true } });
  expect((await s.publicCall("GET", "/api/agent/v1/teams", undefined, cy.body.token)).body.teams.map((item: { teamId: string }) => item.teamId)).toEqual([teamId]);
  expect((await s.publicCall("GET", "/api/agent/v1/agents", undefined, cy.body.token)).body).toEqual({ agents: [] });
  expect((await s.publicCall("GET", "/api/agent/v1/groups", undefined, cy.body.token)).status).toBe(403);
  const dave = await s.signIn("dave", { ...studio, id: "pc-cccccccccccccccc" }, { register: { code: createInvite(s.root, 3_600_000).code } });
  expect(dave.status).toBe(201);
  expect(dave.body.visitor).toBeUndefined();
});

test("two computers signed in to one account see the same Agents, and each other", async () => {
  const s = await accountServer();
  expect((await s.publicCall("GET", "/api/auth/v1/server")).body).toEqual({ serverId: readAccountServer(s.root)!.serverId, name: "Home", registration: "closed", codes: true });
  const [a, b] = [await s.signIn("alice", laptop), await s.signIn("alice", studio)];
  expect(a).toMatchObject({ status: 200, body: { user: { username: "alice" }, computerId: laptop.id } });
  const [onA, onB] = [a, b].map(({ body }) => createAgentClient({ origin: s.origin, token: body.token }));
  const names = async (client: typeof onA) => (await client!.agents()).map((agent) => agent.name);
  expect(await names(onA)).toContain("接口助手");
  expect(await names(onB)).toEqual(await names(onA));
  // Signed in is not the same as letting the Agent in.
  const row = async (id: string) => (await onB!.computers!()).computers.find((computer) => computer.id === id);
  expect(await row(laptop.id)).toMatchObject({ connected: false, access: false, signedIn: true });
  let tokenA: string = a.body.token;
  const { agent, statuses } = s.attach(laptop, () => tokenA);
  await until(async () => (await row(laptop.id))?.connected === true);
  expect(await row(laptop.id)).toMatchObject({ access: true });
  expect((await onB!.setConversationComputer!("c1", laptop.id))).toEqual({ computer: laptop.id, chosen: true });
  agent.stop();
  await until(async () => (await row(laptop.id))?.connected === false);
  // Off the list and signed out, also while connected.
  s.attach(laptop, () => tokenA);
  await until(async () => (await row(laptop.id))?.connected === true);
  expect((await onB!.forgetComputer!(laptop.id)).computers.map(({ id }) => id)).toEqual([studio.id]);
  await expect(onA!.agents()).rejects.toMatchObject({ code: "unauthorized" });
  expect(statuses.length).toBeGreaterThan(0);
  // The other account has its own list.
  const bob = await s.signIn("bobby", { ...laptop, name: "Bob's" });
  expect((await createAgentClient({ origin: s.origin, token: bob.body.token }).computers!()).computers.map(({ name }) => name)).toEqual(["Bob's"]);
  expect((await onB!.computers!()).computers.map(({ name }) => name)).toEqual(["Studio"]);
  expect(statSync(join(s.root, "control", "computers", `${s.alice.user.userId}.json`)).mode & 0o777).toBe(0o600);
}, 60_000);

test("a sign-in opens the link of its own computer only, renews without a gap, and ends", async () => {
  const s = await accountServer();
  const first = (await s.signIn("alice", laptop)).body.token as string;
  const impostor = s.attach(studio, () => first);
  await until(() => impostor.statuses.some((status) => status.event === "disconnected" && status.reason === "invalid"));
  impostor.agent.stop();
  const works = async (token: string) => (await s.publicCall("GET", "/api/agent/v1/agents", undefined, token)).status === 200;
  const second = (await s.publicCall("POST", "/api/auth/v1/devices/renew", undefined, first)).body.token as string;
  expect([await works(first), await works(second)]).toEqual([true, true]);
  const third = (await s.publicCall("POST", "/api/auth/v1/devices/renew", undefined, second)).body.token as string;
  expect([await works(first), await works(second), await works(third)]).toEqual([false, true, true]);
  // Taking the Agent's access back ends the connection; the sign-in stays.
  const link = s.attach(laptop, () => third);
  await until(() => link.statuses.some((status) => status.event === "connected"));
  expect((await s.publicCall("PATCH", "/api/auth/v1/devices/current", { access: false }, third)).body).toEqual({ computerId: laptop.id, access: false });
  await until(() => link.statuses.some((status) => status.event === "disconnected" && status.reason === "signed_out"));
  link.agent.stop();
  expect(await works(third)).toBe(true);
  // Signing in again on the same computer ends its old sign-ins and keeps its one row.
  const again = (await s.signIn("alice", laptop)).body.token as string;
  expect([await works(second), await works(third), await works(again)]).toEqual([false, false, true]);
  expect((await s.publicCall("DELETE", "/api/auth/v1/devices/current", undefined, again)).status).toBe(204);
  expect(await works(again)).toBe(false);
  const other = (await s.signIn("alice", studio)).body.token as string;
  expect((await s.publicCall("GET", "/api/agent/v1/computers", undefined, other)).body.computers).toMatchObject([{ id: laptop.id, connected: false, signedIn: false }, { id: studio.id, signedIn: true }]);
}, 60_000);

test("the public door has sign-in and the Agent API, and nothing else", async () => {
  const s = await accountServer();
  const token = (await s.signIn("alice", laptop)).body.token as string;
  for (const path of ["/", "/workbench", "/assets/console.js", "/api/admin/v1/users", "/api/auth/v1/me", "/api/auth/v1/tokens", "/api/auth/v1/login", "/api/mcp/v1", "/api/personal/v1/tasks", "/login/link/x", "/.well-known/agent-card.json"]) {
    expect([path, (await s.publicCall("GET", path, undefined, token)).status]).toEqual([path, 404]);
  }
  for (const bearer of [undefined, "platform-console-token", s.token]) expect((await s.publicCall("GET", "/api/agent/v1/meta", undefined, bearer)).status).toBe(401);
  expect((await s.publicCall("GET", "/api/agent/v1/meta", undefined, token)).status).toBe(200);
  expect((await s.publicCall("GET", "/api/agent/v1/computers/link", undefined, token)).status).toBe(426);
  expect((await s.publicCall("GET", "/api/agent/v1/computers/link", undefined, s.token)).status).toBe(401);
  expect((await s.publicCall("GET", "/api/auth/v1/server", undefined, undefined, { origin: "https://evil.example" })).status).toBe(403);
  // A computer's sign-in is no key to the console, and the console has no sign-in route.
  expect((await fetch(`${s.parent.origin}/api/admin/v1/users`, { headers: { authorization: `Bearer ${token}` } })).status).not.toBe(200);
  expect((await fetch(`${s.parent.origin}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
}, 60_000);

test("a voice session with a configured provider also goes through the public door", async () => {
  const s = await accountServer();
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => request.headers.get("authorization") === "Bearer sk-home" && server.upgrade(request) ? undefined : new Response("no", { status: 401 }), websocket: { open(ws) { ws.send("created"); }, message() {} } });
  stops.push(() => { void upstream.stop(true); });
  writeSettings(s.paths, { operatorAccounts: [s.alice.user.userId] });
  writeProvisionsRoot(s.root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: null, providers: [{ providerId: "p", label: "P", baseUrl: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "sk-home", apiFormat: "openai", models: ["m"], sharedModels: ["m"] }] });
  const token = (await s.signIn("alice", laptop)).body.token as string;
  const { url, headers } = createAgentClient({ origin: s.origin, token }).providerRealtime!("p", { model: "omni", protocol: "openai" });
  const first = await new Promise<string>((done) => { const socket = new WebSocket(url, { headers } as unknown as string[]); socket.onmessage = ({ data }) => { done(String(data)); socket.close(); }; socket.onclose = ({ code }) => done(`closed ${code}`); });
  expect(first).toBe("created");
}, 60_000);

test("wrong passwords are limited per name and address, and say nothing about which part was wrong", async () => {
  const s = await accountServer();
  const attempt = async (username: string, address: string) => await s.signIn(username, laptop, { password: "Wrong-password-1" }, { "x-forwarded-for": `9.9.9.9, ${address}` });
  const wrong = await attempt("alice", "1.1.1.1");
  expect(wrong.status).toBe(401);
  expect((await attempt("nobody-here", "1.1.1.1")).body).toEqual(wrong.body);
  for (let index = 0; index < 9; index += 1) expect((await attempt("alice", "1.1.1.1")).status).toBe(401);
  expect((await attempt("alice", "1.1.1.1")).status).toBe(429);
  // Somebody else's guessing does not lock the person out.
  expect((await s.signIn("alice", laptop, {}, { "x-forwarded-for": "2.2.2.2" })).status).toBe(200);
  expect((await s.signIn("alice", { ...laptop, id: "../../x" })).status).toBe(400);
  expect((await s.signIn("alice", laptop, { register: {} })).body.code).toBe("registration_closed");
  const attempts = new Attempts();
  for (let index = 0; index < 60; index += 1) expect(attempts.take([["name:a", 60]], 1)).toBe(true);
  expect([attempts.take([["name:a", 60]], 2), attempts.take([["name:a", 60]], 16 * 60_000)]).toEqual([false, true]);
}, 60_000);

test("an invitation makes one account", async () => {
  const s = await accountServer("code");
  const { code } = createInvite(s.root, 60_000);
  expect((await s.signIn("carol", laptop, { register: { code: "vli_000000000000000000000000" } })).body.code).toBe("invite_invalid");
  // A name that is taken does not cost the code.
  expect((await s.signIn("alice", laptop, { register: { code } })).status).toBe(409);
  const made = await s.signIn("carol", laptop, { register: { code, displayName: "Carol" } });
  expect(made).toMatchObject({ status: 201, body: { user: { username: "carol", displayName: "Carol" } } });
  expect((await s.publicCall("GET", "/api/agent/v1/agents", undefined, made.body.token)).status).toBe(200);
  expect((await s.signIn("dave", studio, { register: { code } })).body.code).toBe("invite_invalid");
  const old = createInvite(s.root, 1_000, 1);
  expect(claimInvite(s.root, old.code)).toBeNull();
}, 60_000);

/** The secret of a code whose address is written out. */
const secretOf = (code: string) => code.split("#")[1]!.replaceAll("-", "");

test("a sign-in code signs one more computer in, once, and tells who made it", async () => {
  const s = await accountServer();
  const token = (await s.signIn("alice", laptop)).body.token as string;
  const make = async () => await s.publicCall("POST", "/api/auth/v1/codes", undefined, token);
  const use = async (code: string, computer: object = studio, address = "3.3.3.3") => await s.publicCall("POST", "/api/auth/v1/devices", { code, computer }, undefined, { "x-forwarded-for": address });
  const state = async (id: string) => (await s.publicCall("GET", `/api/auth/v1/codes/${id}`)).body;
  expect((await s.publicCall("POST", "/api/auth/v1/codes")).status).toBe(401);
  const made = await make();
  expect(made.status).toBe(201);
  expect(made.body.code).toMatch(new RegExp(`^${s.origin}/#[0-9A-Z]{4}-[0-9A-Z]{4}$`, "u"));
  expect(await state(made.body.id)).toEqual({ state: "open" });
  expect(readdirSync(join(s.root, "control", "sign-in-codes")).join()).not.toContain(secretOf(made.body.code));
  const used = await use(secretOf(made.body.code));
  expect(used).toMatchObject({ status: 200, body: { user: { username: "alice" }, computerId: studio.id } });
  expect((await s.publicCall("GET", "/api/agent/v1/agents", undefined, used.body.token)).status).toBe(200);
  expect(await state(made.body.id)).toEqual({ state: "used", computer: "Studio" });
  expect(await use(secretOf(made.body.code))).toMatchObject({ status: 403, body: { code: "code_invalid" } });
  // A newer code of the same computer ends the one before.
  const first = (await make()).body, second = (await make()).body;
  expect([await state(first.id), await state(second.id)]).toEqual([{ state: "ended" }, { state: "open" }]);
  expect((await use(secretOf(first.code))).status).toBe(403);
  expect((await use("not a code")).status).toBe(400);
  // Signed out, the computer that asked lets nobody in any more.
  await s.publicCall("DELETE", "/api/auth/v1/devices/current", undefined, token);
  expect((await use(secretOf(second.code))).body.code).toBe("code_invalid");
  // Guessing is limited, and somebody else's guessing does not matter.
  for (let index = 0; index < 20; index += 1) expect((await use("00000000", studio, "4.4.4.4")).status).toBe(403);
  expect((await use("00000000", studio, "4.4.4.4")).status).toBe(429);
  expect((await use("00000000", studio, "5.5.5.5")).status).toBe(403);
}, 60_000);

test("a code carries the address, ends after ten minutes, and the command makes one for the owner", async () => {
  const root = makeShortTempDir("vxas-"), paths = resolvePaths(root), owner = { userId: "u1", by: null };
  // The vector that Flybots checks too, on the desktop and on the phone.
  const secret = Uint8Array.from([1, 2, 3, 4, 5]);
  expect(signInCodeText("http://192.168.1.20:47825", "04106105", secret)).toBe("R2M0-2501-081G-819F");
  expect(signInCodeText("https://bots.example.com", "04106105", secret)).toBe("https://bots.example.com/#0410-6105");
  expect(createSignInCode(root, "http://192.168.1.20:47825", owner).code).toMatch(/^(?:[0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/u);
  for (const origin of ["http://192.168.1.20:8080", "https://192.168.1.20", "http://mac.local:47825", "http://127.0.0.1:47825"]) expect(createSignInCode(root, origin, owner).code.startsWith(`${origin}/#`)).toBe(true);
  const old = createSignInCode(root, "https://bots.example.com", owner, 1);
  expect([signInCodeState(root, old.id), claimSignInCode(root, secretOf(old.code))]).toEqual([{ state: "ended" }, null]);
  // One that did not lead to a sign-in can be tried again.
  const again = createSignInCode(root, "https://bots.example.com", owner);
  claimSignInCode(root, secretOf(again.code))!.giveBack();
  expect(claimSignInCode(root, secretOf(again.code))).toMatchObject(owner);

  const run = async (...args: string[]) => JSON.parse((await runAccountServer(args, { paths, json: true, stdin: async () => `${password}\n` })).stdout);
  const registry = Registry.open(paths.registryDb);
  const { user } = await registry.accounts().register({ username: "owner", password });
  await expect(run("code")).rejects.toThrow("open --origin");
  await run("open", "--origin", "http://192.168.1.20");
  const made = await run("code");
  expect(made).toMatchObject({ username: "owner", code: expect.stringMatching(/^.{19}$/u) });
  expect(signInCodeState(root, made.id)).toEqual({ state: "open" });
  // A new password ends the codes too.
  await run("password", "--password-stdin");
  expect(signInCodeState(root, made.id)).toEqual({ state: "ended" });
  new Visitors(root).add(user.username);
  await expect(run("code", "--username", "owner")).rejects.toThrow("visitor");
  registry.close();
}, 30_000);

test("plain http is for this computer and the internal network only, and says where to listen", async () => {
  for (const host of ["10.1.2.3", "172.16.0.9", "172.31.255.1", "192.168.1.20", "100.64.0.1", "30.21.0.4", "[fd12::1]", "bots", "bots.local", "bots.corp.internal", "127.0.0.1"]) expect([host, accountServerOrigin(`http://${host}:47825`)]).toEqual([host, `http://${host}:47825`]);
  for (const host of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.1.1", "169.254.169.254", "0.0.0.0", "[2001:db8::1]", "[fe80::1]", "bots.example.com", "local.example.com", "10.example.com"]) expect([host, accountServerOrigin(`http://${host}:47825`)]).toEqual([host, null]);
  const at = (publicOrigin: string | null, port = 47_825) => lanHost({ publicOrigin, port });
  expect([at("http://192.168.1.20:47825"), at("http://[fd12::1]:47825"), at("http://192.168.1.20", 80)]).toEqual(["192.168.1.20", "fd12::1", "192.168.1.20"]);
  // A proxy in front (another port), TLS, this computer only, or closed: loopback alone.
  expect([at("http://192.168.1.20"), at("https://192.168.1.20:47825"), at("http://127.0.0.1:47825"), at(null)]).toEqual([null, null, null, null]);

  const root = makeShortTempDir("vxas-"), paths = resolvePaths(root);
  const run = async (...args: string[]) => JSON.parse((await runAccountServer(args, { paths, json: true })).stdout);
  const opened = await run("open", "--origin", "http://192.168.1.20", "--registration", "code");
  expect(opened).toMatchObject({ publicOrigin: "http://192.168.1.20:47825", port: 47_825 });
  expect(await run("open", "--origin", "http://192.168.1.20:8080")).toMatchObject({ publicOrigin: "http://192.168.1.20:8080", port: 8080 });
  expect(await run("open", "--origin", "http://192.168.1.20", "--port", "47825")).toMatchObject({ publicOrigin: "http://192.168.1.20", port: 47_825 });
  // To https later: the same server, the same accounts.
  expect(await run("open", "--origin", "https://bots.example.com")).toMatchObject({ serverId: opened.serverId, publicOrigin: "https://bots.example.com", port: 47_825, registration: "code" });

  // Directly connected, nobody can choose the address their attempts are counted under.
  const request = new Request("http://x/", { headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2" } });
  expect([clientAddress(request, "192.168.1.7"), clientAddress(request, "127.0.0.1"), clientAddress(request, "::1")]).toEqual(["192.168.1.7", "2.2.2.2", "2.2.2.2"]);
});

test("other computers of the internal network sign in and attach over plain http", async () => {
  // A name resolves to nothing here, so what is checked is that the port answers on an address other than loopback.
  const s = await accountServer("closed", "bots.local");
  const { networkInterfaces } = await import("node:os");
  const outside = Object.values(networkInterfaces()).flatMap((all) => all ?? []).find((item) => item.family === "IPv4" && !item.internal)?.address ?? "127.0.0.1";
  const at = `http://${outside}:${s.port}`;
  const answer = await (await fetch(`${at}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice", password, computer: laptop }) })).json() as { token: string };
  const client = createAgentClient({ origin: at, token: answer.token });
  expect((await client.agents()).map((agent) => agent.name)).toContain("接口助手");
  const agent = new ComputerAgent({ computer: laptop, env: { PATH: process.env.PATH!, SHELL: "/bin/sh" }, transport: serverTransport(at, () => answer.token), retryMs: { first: 50, max: 200 } });
  agent.start(); stops.push(() => agent.stop());
  await until(async () => (await client.computers!()).computers[0]?.connected === true);
}, 60_000);

test("the command opens, describes and closes the server; its identity stays", async () => {
  const root = makeShortTempDir("vxas-"), paths = resolvePaths(root);
  const run = async (...args: string[]) => JSON.parse((await runAccountServer(args, { paths, json: true, stdin: async () => `${password}\n` })).stdout);
  expect(await run()).toEqual({ open: false });
  const opened = await run("open", "--origin", "https://bots.example.com", "--registration", "code", "--name", "办公室");
  expect(opened).toMatchObject({ open: true, publicOrigin: "https://bots.example.com", port: 47_825, registration: "code", name: "办公室" });
  expect(statSync(join(root, "control", "server.json")).mode & 0o777).toBe(0o600);
  expect(await run("open", "--origin", "https://new.example.com/")).toMatchObject({ serverId: opened.serverId, publicOrigin: "https://new.example.com", registration: "code" });
  // A running voxloom that does not have the port says so; one that has it is recognised by its identity.
  expect((await run()).listening).toBeUndefined();
  writeEndpointFile(root, { origin: "http://127.0.0.1:1", audience: "http://127.0.0.1:1", pid: process.pid });
  let identity = "someone else";
  const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ serverId: identity }) });
  stops.push(() => { void holder.stop(true); });
  await run("open", "--port", String(holder.port));
  expect(await run()).toMatchObject({ open: true, listening: false });
  expect((await runAccountServer([], { paths, json: false })).stdout).toContain("NOT RUNNING");
  identity = opened.serverId;
  expect(await run()).toMatchObject({ open: true, listening: true });
  removeEndpointFile(root, process.pid);
  expect((await run("invite")).code).toMatch(/^vli_/u);
  expect(await run("close")).toMatchObject({ open: false, serverId: opened.serverId });
  for (const bad of ["http://bots.example.com", "https://bots.example.com/path", "https://u:p@bots.example.com", "bots.example.com"]) expect(accountServerOrigin(bad)).toBeNull();
  for (const args of [["open", "--origin", "http://bots.example.com"], ["open"], ["open", "--origin", "https://a.example", "--registration", "open"], ["password", `--password=${password}`], ["nope"]]) await expect(run(...args)).rejects.toThrow();
  await expect(run("password", `--password=${password}`)).rejects.not.toThrow(password);

  const registry = Registry.open(paths.registryDb), accounts = registry.accounts();
  const { user } = await accounts.register({ username: "owner", password: "Forgotten-password" });
  const own = accounts.issueAccessToken(user.userId, "http://127.0.0.1:1", Date.now(), { scope: "mcp" }), other = accounts.issueAccessToken(user.userId, "http://127.0.0.1:1", Date.now(), { scope: "mcp" });
  mkdirSync(join(root, "control"), { recursive: true });
  writeFileSync(join(root, "control", "local-key.json"), JSON.stringify({ tokenId: own.tokenId, accountId: user.userId, origin: "http://127.0.0.1:1" }));
  expect(await run()).toMatchObject({ open: false, username: "owner" });
  expect(await run("password", "--password-stdin")).toEqual({ userId: user.userId, username: "owner" });
  expect((await accounts.login({ username: "owner", password })).user.userId).toBe(user.userId);
  // The running voxloom's own key survives; everything else signed in with the old password does not.
  expect([accounts.getMcpAccessToken(own.token, "http://127.0.0.1:1") !== null, accounts.getMcpAccessToken(other.token, "http://127.0.0.1:1") !== null]).toEqual([true, false]);
  registry.close();
  writeFileSync(join(root, "control", "server.json"), "{}");
  expect(() => readAccountServer(root)).toThrow("backup");
  expect(existsSync(join(root, "control", "server.json"))).toBe(true);
}, 30_000);

test("`computer-agent --server` takes its sign-in from standard input", async () => {
  const s = await accountServer();
  const data = makeShortTempDir("vxas-");
  const { body } = await s.signIn("alice", laptop);
  const child = Bun.spawn([process.execPath, main, "--data-dir", data, "computer-agent", "--server", s.origin, "--id", laptop.id, "--name", "Laptop", "--exit-with-parent"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  stops.push(() => { child.kill(); });
  child.stdin.write(`${body.token}\n`); child.stdin.flush();
  await until(async () => (await s.publicCall("GET", "/api/agent/v1/computers", undefined, body.token)).body.computers[0].connected === true);
  expect(Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(child.pid)]).stdout.toString()).not.toContain(body.token);
  child.stdin.end();
  expect(await child.exited).toBe(0);
  const refused = Bun.spawn([process.execPath, main, "--data-dir", data, "computer-agent", "--server", "http://example.com"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  expect(await refused.exited).toBe(2);
}, 60_000);
