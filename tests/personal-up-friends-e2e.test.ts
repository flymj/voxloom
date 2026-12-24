// Friends end to end: one person's `up` with an open account server, and two other people with an `up` of their own that has no address.
// Run alone (it spawns three executors): bun test tests/personal-up-friends-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createAgentClient, supportsFriendLink, supportsFriends, type AgentBackend } from "../sdk/agent-client/src/index.ts";
import { runAccountServer } from "../src/account-server/cli.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { runUp, type UpReady } from "../src/personal/up.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const freePort = () => new Promise<number>((done) => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); }); });

async function computer(prepare?: (command: (...args: string[]) => Promise<any>) => Promise<void>) {
  const root = makeShortTempDir("vlupf-"), paths = resolvePaths(root);
  cleanups.push(() => removeAccountTestRoot(root));
  seedDefaultProviderSkills(root);
  const command = async (...args: string[]) => JSON.parse((await runAccountServer(args, { paths, json: true })).stdout);
  await prepare?.(command);
  const stop = Promise.withResolvers<void>(), ready = Promise.withResolvers<UpReady>(), err: string[] = [];
  // As Flybots starts it: with A2A sharing on, at an address the others cannot use.
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=voxloom", "-keyout", `${root}/a2a.key`, "-out", `${root}/a2a.crt`], { stdio: "ignore" });
  const env = { ...process.env, VOXLOOM_PERSONAL_A2A_ORIGIN: `https://192.0.2.2:${await freePort()}`, VOXLOOM_PERSONAL_A2A_CERT: `${root}/a2a.crt`, VOXLOOM_PERSONAL_A2A_KEY: `${root}/a2a.key` };
  const finished = runUp({ paths, env, port: 0, json: true, shutdown: () => stop.promise, out: () => {}, err: text => err.push(text), onReady: value => ready.resolve(value) });
  void finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  cleanups.push(async () => { stop.resolve(); await finished; });
  const value = await ready.promise;
  const { token } = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  return { root, command, username: value.owner.username, engine: createAgentClient({ origin: value.origin, token }) as Required<AgentBackend> };
}
const until = async <T>(what: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 200; i += 1) { const value = await what(); if (value !== undefined && value !== false) return value; await Bun.sleep(50); }
  throw new Error("timed out");
};

/** A person who just came in reads the group from its home first. */
const say = (engine: Required<AgentBackend>, groupId: string, text: string) => until(async () => { try { return await engine.postGroupMessage(groupId, { eventId: randomUUID(), text }); } catch { return undefined; } });

test("friends find each other by username, chat, and bring each other into groups over the server's relay", async () => {
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const [ann, bo, cy] = await Promise.all([computer(async command => { await command("open", "--origin", origin, "--port", String(port), "--registration", "code"); }), computer(), computer()]);
  const signIn = async (who: typeof bo, username: string, pc: string) => {
    const { code } = await ann.command("invite");
    const answer = await fetch(`${origin}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      username, password: "Visitor-password-1", register: { code }, computer: { id: `pc-${pc.repeat(16)}`, name: "Laptop", platform: "darwin", arch: "arm64", hostname: "laptop.local", user: username, home: `/Users/${username}` } }) });
    const { token } = await answer.json() as { token: string };
    const server = createAgentClient({ origin, token, fetch: ((input, init) => fetch(input as string, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } })) as typeof fetch }) as Required<AgentBackend>;
    expect([supportsFriends(await server.meta()), supportsFriendLink(await who.engine.meta())]).toEqual([true, true]);
    await expect(server.setFriendLink({ relayUrl: origin, name: "ann" })).rejects.toMatchObject({ toolCode: "link_unavailable" });
    const { name, relayUrl } = await server.friends();
    const link = await who.engine.setFriendLink({ relayUrl, name });
    await server.registerFriendEngine(link.engine!);
    await until(async () => (await who.engine.meta() as { engine?: { relay?: { connected?: boolean } } }).engine?.relay?.connected);
    return { ...who, server, engineId: link.engine!.engineId };
  };
  const b = await signIn(bo, "bob", "b"), c = await signIn(cy, "cyn", "c");
  const a = { ...ann, server: ann.engine, engineId: (await ann.engine.meta() as { engine: { id: string } }).engine.id };
  const befriend = async (asker: typeof a, name: string, other: typeof a) => {
    const { code } = await asker.engine.createContactInvite({ friend: true });
    await asker.server.requestFriend({ username: name, card: code });
    const { requestId } = (await other.server.friends()).requests.find(item => item.direction === "in")!;
    const { card } = await other.server.acceptFriend(requestId, other.engineId);
    const contact = await other.engine.connectContact(card, { friend: true });
    expect(contact.state).toBe("active");
    await other.server.finishFriend(requestId);
    return { mine: (await asker.engine.listContacts()).find(item => item.peer.displayName === name)!, theirs: contact };
  };
  const ab = await befriend(b, ann.username, a), bc = await befriend(b, "cyn", c), ac = await befriend(a, "cyn", c);
  expect([ab.mine.state, ab.theirs.peer.displayName, bc.mine.state, ac.mine.state]).toEqual(["active", "bob", "active", "active"]);

  // Two people who are both guests of Ann's server write to each other.
  const chat = await b.engine.openContactChat(bc.mine.contactId);
  expect(chat.pending).toBe(false);
  await say(c.engine, chat.groupId, "hello bob");
  const read = async (who: typeof b, groupId: string) => { const texts: string[] = []; const stop = AbortSignal.timeout(400); try { for await (const item of who.engine.groupEvents(groupId, { signal: stop })) texts.push(JSON.stringify(item)); } catch { /* ended */ } return texts.join("\n"); };
  await until(async () => (await read(b, chat.groupId)).includes("hello bob"));

  // Ann makes a group: her friends are in at once, under the names she knows, and do not see what was said before.
  const group = await ann.engine.createGroup({ name: "Trip", agents: [] });
  await say(ann.engine, group.groupId, "before they came");
  for (const friend of [ab.theirs, ac.mine]) expect((await ann.engine.inviteContactToGroup(friend.contactId, { groupId: group.groupId })).state).toBe("accepted");
  expect((await ann.engine.getGroup(group.groupId)).members.map(member => member.displayName).sort()).toEqual([ann.username, "bob", "cyn"].sort());
  await say(b.engine, group.groupId, "I am in");
  const seen = await until(async () => { const text = await read(c, group.groupId); return text.includes("I am in") && text; });
  expect(seen).not.toContain("before they came");

  // With the switch off, a group waits for an answer.
  expect((await b.engine.contactGrants(ab.mine.contactId)).joinGroups).toBe(true);
  await b.engine.setContactGrants(ab.mine.contactId, { joinGroups: false });
  const second = await ann.engine.createGroup({ name: "Work", agents: [] });
  expect((await ann.engine.inviteContactToGroup(ab.theirs.contactId, { groupId: second.groupId })).state).toBe("pending");
});

test("somebody with only their own engine adds a person of an account server by username, and both sides stay the same", async () => {
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const [ann, bo] = await Promise.all([computer(async command => { await command("open", "--origin", origin, "--port", String(port), "--registration", "code"); }), computer()]);
  const states = async (who: typeof ann) => (await who.engine.listContacts()).map(item => item.state);
  const ask = () => bo.engine.requestContact({ server: origin, username: ann.username, note: "It is Bo" });
  const accept = async () => { const { contactId } = await until(async () => (await ann.engine.listContacts()).find(item => item.state === "pending_in")); await ann.engine.acceptContact(contactId); return contactId; };
  const current = async (who: typeof ann) => (await until(async () => (await who.engine.listContacts()).find(item => item.state === "active"))).contactId;
  const read = async (who: typeof ann, groupId: string) => { let all = ""; try { for await (const item of who.engine.groupEvents(groupId, { signal: AbortSignal.timeout(400) })) all += JSON.stringify(item); } catch { /* ended */ } return all; };

  await expect(bo.engine.requestContact({ server: origin, username: "nobody" })).rejects.toMatchObject({ toolCode: "user_not_found" });
  await expect(bo.engine.requestContact({ server: `http://127.0.0.1:${await freePort()}`, username: "ann" })).rejects.toMatchObject({ toolCode: "server_unreachable" });
  await expect(ann.engine.requestContact({ server: origin, username: ann.username })).rejects.toMatchObject({ toolCode: "own_code" });
  expect(await ask()).toMatchObject({ state: "pending_out", peer: { displayName: ann.username } });
  expect((await ask()).state).toBe("pending_out"); // twice is one request
  expect(await ann.engine.listContacts()).toMatchObject([{ state: "pending_in", note: "It is Bo" }]);

  // Nothing here asks for a sync: what one side does is on the other at once.
  await accept();
  const chat = await bo.engine.openContactChat(await current(bo));
  expect(chat.pending).toBe(false);
  // The group is on Ann's server, and it is there to be shown on Bo's as soon as the call is answered.
  expect((await bo.engine.getGroup(chat.groupId)).members).toHaveLength(2);
  expect((await ann.engine.openContactChat(await current(ann))).groupId).toBe(chat.groupId);
  await say(bo.engine, chat.groupId, "hello from Bo");
  await say(ann.engine, chat.groupId, "hello from Ann");
  await until(async () => (await read(ann, chat.groupId)).includes("hello from Bo") && (await read(bo, chat.groupId)).includes("hello from Ann"));
  // Bo's own group, which Ann's server reaches the same way.
  const group = await bo.engine.createGroup({ name: "Trip", agents: [] });
  await bo.engine.inviteContactToGroup(await current(bo), { groupId: group.groupId });
  // A friend is in it at once, without being asked.
  await until(async () => (await ann.engine.listGroups()).find(item => item.groupId === group.groupId));
  await say(ann.engine, group.groupId, "I am in");
  await until(async () => (await read(bo, group.groupId)).includes("I am in"));

  // Bo joins the server's team later: Ann's friend is then shown by the name everybody there sees.
  await bo.engine.setFriendLink({ relayUrl: origin, name: "bo-the-guest" });
  await until(async () => (await ann.engine.syncContacts()).some(item => item.state === "active" && item.peer.displayName === "bo-the-guest"));

  // Either one ends it: gone on both, and they can start again.
  await ann.engine.removeContact(await current(ann));
  await until(async () => (await states(bo))[0] === "removed");
  await ask(); await accept(); await current(bo);
  // Their direct chat goes on where it was: no second one.
  expect((await bo.engine.openContactChat(await current(bo))).groupId).toBe(chat.groupId);
  expect((await ann.engine.openContactChat(await current(ann))).groupId).toBe(chat.groupId);
  await bo.engine.removeContact(await current(bo));
  await until(async () => !(await states(ann)).includes("active"));
  await ask(); await accept(); await current(bo);

  // What an older version left: Ann's side ended it and the news is lost. Adding her again asks her, and so does the next comparison.
  const forget = () => { const db = new Database(`${ann.root}/contacts/contacts.db`); db.run("UPDATE contacts SET state='removed', ended_by='you', notice_pending=NULL WHERE state='active'"); db.close(); };
  forget();
  expect(await states(bo)).toContain("active");
  expect((await ask()).state).toBe("pending_out");
  await accept(); await current(bo);
  forget();
  const { code } = await ann.engine.createContactInvite({ friend: true });
  await bo.engine.connectContact(code, { friend: true });
  await current(ann); await current(bo);
  forget();
  await bo.engine.syncContacts();
  expect(await states(bo)).not.toContain("active");
});
