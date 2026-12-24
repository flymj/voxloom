// Two full accounts of one shared voxloom, signed in over its account server: friends, a chat, a group and each other's Agents, without the relay.
import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createAgentClient, type AgentBackend } from "../sdk/agent-client/src/index.ts";
import { writeAccountServer } from "../src/account-server/config.ts";
import { P2pRelayClient } from "../src/p2p/relay-client.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);
const freePort = () => new Promise<number>((done) => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); }); });
const until = async <T>(what: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 200; i += 1) { const value = await what(); if (value !== undefined && value !== false) return value; await Bun.sleep(25); }
  throw new Error("timed out");
};

test("two accounts of one voxloom become friends, chat and share a group inside the engine", async () => {
  const dial = spyOn(P2pRelayClient.prototype, "dialFetch").mockImplementation(() => { throw new Error("the relay is not needed here"); });
  try {
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    await setup({ prepare: (root) => { writeAccountServer(root, { publicOrigin: origin, port, name: "Shared" }); } });
    const signIn = async (username: string, pc: string) => {
      const answer = await fetch(`${origin}/api/auth/v1/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        username, password: "Account-password-123", computer: { id: `pc-${pc.repeat(16)}`, name: "Laptop", platform: "darwin", arch: "arm64", hostname: "laptop.local", user: username, home: `/Users/${username}` } }) });
      const { token, user } = await answer.json() as { token: string; user: { userId: string } };
      const engine = createAgentClient({ origin, token, fetch: ((input, init) => fetch(input as string, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } })) as typeof fetch }) as Required<AgentBackend>;
      return { engine, userId: user.userId, engineId: (await engine.meta() as { engine: { id: string } }).engine.id };
    };
    const [alice, bob] = [await signIn("alice", "a"), await signIn("bobby", "b")];
    expect(alice.engineId).toBe(bob.engineId);

    const { code } = await alice.engine.createContactInvite({ friend: true });
    await alice.engine.requestFriend({ username: "bobby", card: code });
    const { requestId } = (await bob.engine.friends()).requests.find((item) => item.direction === "in")!;
    const { card } = await bob.engine.acceptFriend(requestId, bob.engineId);
    const theirs = await bob.engine.connectContact(card, { friend: true });
    await bob.engine.finishFriend(requestId);
    const mine = (await alice.engine.listContacts()).find((item) => item.peer.displayName === "bobby")!;
    expect([theirs.state, theirs.peer.displayName, mine.state]).toEqual(["active", "alice", "active"]);

    const texts = async (who: typeof alice, groupId: string): Promise<string> => { let all = ""; try { for await (const item of who.engine.groupEvents(groupId, { signal: AbortSignal.timeout(300) })) all += JSON.stringify(item); } catch { /* read enough */ } return all; };
    const say = (who: typeof alice, groupId: string, text: string) => who.engine.postGroupMessage(groupId, { eventId: randomUUID(), text });
    const chat = await alice.engine.openContactChat(mine.contactId);
    expect(chat.pending).toBe(false);
    await say(alice, chat.groupId, "hello bob");
    await say(bob, chat.groupId, "hello alice");
    expect(await texts(bob, chat.groupId)).toContain("hello bob");
    expect(await texts(alice, chat.groupId)).toContain("hello alice");
    // The other one opens the same chat, not a second one.
    expect((await bob.engine.openContactChat(theirs.contactId)).groupId).toBe(chat.groupId);

    const group = await alice.engine.createGroup({ name: "Trip", agents: [] });
    await say(alice, group.groupId, "before he came");
    expect((await alice.engine.inviteContactToGroup(mine.contactId, { groupId: group.groupId })).state).toBe("accepted");
    await say(bob, group.groupId, "I am in");
    await until(async () => (await texts(alice, group.groupId)).includes("I am in"));
    expect(await texts(bob, group.groupId)).not.toContain("before he came");
    expect((await bob.engine.listGroups()).map((item) => item.groupId).sort()).toEqual([chat.groupId, group.groupId].sort());

    // An Agent is reached only when its owner opened it to this friend, whatever engine both are on.
    expect(await bob.engine.contactPeerAgents(theirs.contactId)).toEqual([]);
    const agent = (await alice.engine.agents()).find((item) => item.ownerAccountId === alice.userId)!;
    await expect(bob.engine.startRun({ agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, input: "hi", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "not_found" });
    await alice.engine.setContactGrants(mine.contactId, { agents: [{ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId, dailyRuns: 1 }] });
    expect((await bob.engine.contactPeerAgents(theirs.contactId)).map((item) => item.name)).toEqual([agent.name]);
    const ask = { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "user", parts: [{ text: "hi" }] }, configuration: { returnImmediately: true } } };
    expect(await (await bob.engine.contactPeerAgentRpc(theirs.contactId, agent.agentId, ask)).json()).toMatchObject({ result: { task: { status: {} } } });
    expect((await alice.engine.contactGrants(mine.contactId)).agents[0]!.usedToday).toBe(1);
    await alice.engine.removeContact(mine.contactId);
    await until(async () => (await bob.engine.listContacts())[0]?.state === "removed");
    expect(dial).not.toHaveBeenCalled();
  } finally { dial.mockRestore(); }
}, 60_000);
