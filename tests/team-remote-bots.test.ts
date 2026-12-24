// An Agent on a member's own computer, end to end: two servers with real task services and Runtimes, only the models scripted, and the
// member's client carrying requests between them, as Flybots does.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createA2aBackend } from "../sdk/agent-client/src/a2a.ts";
import { AgentApiError, createAgentClient, supportsTeamRemoteBots, type AgentBackend } from "../sdk/agent-client/src/index.ts";
import { TeamRelay } from "../src/teams/relay.ts";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);
const SERVER = "11111111-1111-4111-8111-111111111111";
const until = async (what: string, test: () => Promise<boolean> | boolean): Promise<void> => { for (let i = 0; i < 100; i += 1) { if (await test()) return; await Bun.sleep(50); } throw new Error(`timed out: ${what}`); };

/** What the member's client does while it is running. */
function carry(there: AgentBackend, own: AgentBackend, agentIds: string[]): () => void {
  const abort = new AbortController();
  void (async () => {
    for await (const message of there.teamRelay!(agentIds, { signal: abort.signal })) {
      if (message.type === "ready") continue;
      const ref = { serverId: SERVER, teamId: message.teamId, agentId: message.agentId };
      if (message.type === "cancel") { await own.cancelAwayTeamBot!(ref, message.accountId).catch(() => undefined); continue; }
      void own.awayTeamBotRpc!(ref, { caller: message.caller, request: message.request })
        .then(async response => ({ status: 200, body: await response.text() }), error => ({ status: 502, body: error instanceof AgentApiError ? error.toolCode ?? "" : "" }))
        .then(answer => there.answerTeamRelay!(message.requestId, answer)).catch(() => undefined);
    }
  })().catch(() => undefined);
  return () => abort.abort();
}

test("a member opens an Agent of their own computer; the others chat with it there, and only while it is open and connected", async () => {
  const team = await setup();
  const offered: string[] = [];
  const home = await setup({ modelStream: request => { offered.push(...(request.tool_schemas ?? []).map(schema => String((schema as { function?: { name?: string }; name?: string }).function?.name ?? (schema as { name?: string }).name ?? ""))); return undefined; } });
  const alice = createAgentClient({ origin: team.parent.origin, token: team.token });
  const bob = createAgentClient({ origin: team.parent.origin, token: await team.mcpToken(team.bob) });
  const bobHome = createAgentClient({ origin: home.parent.origin, token: home.token });
  expect([supportsTeamRemoteBots(await bob.meta()), supportsTeamRemoteBots(await bobHome.meta())]).toEqual([true, true]);
  const { teamId } = await alice.createTeam!({ name: "Design" });
  await bob.joinTeam!((await alice.teamCode!(teamId))!.code);

  const agentId = home.agent.agentId === team.agent.agentId ? "unused" : home.agent.agentId;
  expect(agentId).not.toBe("unused");
  const here = { ownerAccountId: team.bob.user.userId, agentId }, away = { serverId: SERVER, teamId, agentId };
  // Nobody opens another member's Agent, and an Agent of the team's own server is not "remote".
  await expect(alice.openTeamBot!(teamId, here, { remote: { name: "x" } })).rejects.toMatchObject({ toolCode: "agent_not_found" });
  await expect(alice.openTeamBot!(teamId, team.agent, { remote: { name: "x" } })).rejects.toMatchObject({ toolCode: "invalid_team" });

  const opened = await bobHome.openAwayTeamBot!(away, { dailyRuns: 2 });
  await bob.openTeamBot!(teamId, here, { dailyRuns: 5, remote: { name: opened.name, description: opened.description } });
  const seen = async () => (await alice.listTeams!())[0]!.bots[0];
  expect(await seen()).toMatchObject({ ...here, name: opened.name, ownerName: "bobby", remote: "offline", yours: false });

  const bot = createA2aBackend({
    agentUrl: "https://team.invalid/a2a/agents/x", pollIntervalMs: 50, card: { name: "x", capabilities: { streaming: false } },
    fetch: (async (_url: unknown, init?: RequestInit) => await alice.teamBotRpc!(teamId, here, JSON.parse(String(init?.body)))) as typeof fetch,
  });
  const ask = async (input: string) => await bot.startRun({ agent: here, input, conversation: "talk-1", idempotencyKey: randomUUID() });
  await expect(ask("anyone?")).rejects.toThrow("not connected");
  expect((await seen())!.usedToday).toBe(0);

  let stop = carry(bob, bobHome, [agentId]);
  await until("online", async () => (await seen())?.remote === "online");
  offered.length = 0;
  const started = await ask("hello from alice");
  for await (const _ of bot.events(started.taskId)) { /* to the end */ }
  expect(await bot.getRun(started.taskId)).toMatchObject({ status: "completed", result: { text: "Done." } });
  expect(gatewayTexts.some(text => text.includes("hello from alice"))).toBe(true);
  expect(offered.length).toBeGreaterThan(0);
  expect(offered.filter(name => !name.startsWith("personal_tools_execute") && /file|exec|command|bash|shell|edit|mcp|machines/iu.test(name))).toEqual([]);
  expect((await seen())!.usedToday).toBe(1);
  const inbox = async () => (await home.api(home.token, "GET", `/agents/${home.agent.ownerAccountId}/${agentId}/a2a-inbox`)).text;
  expect(await inbox()).toContain("alice · Design");

  // The owner's own limit (2) is stricter than what the team's server says (5).
  await ask("second");
  await expect(ask("third")).rejects.toThrow("used up");
  expect((await seen())!.usedToday).toBe(2);
  // The team's server cannot reach an Agent that was not opened, nor another method.
  await expect(bobHome.awayTeamBotRpc!({ ...away, teamId: "tm_0123456789abcdef" }, { caller: { accountId: "x", name: "x", teamName: "x" }, request: { method: "GetTask" } })).rejects.toMatchObject({ toolCode: "agent_not_open" });
  await expect(alice.teamBotRpc!(teamId, here, { jsonrpc: "2.0", id: 1, method: "SendStreamingMessage", params: {} })).rejects.toMatchObject({ toolCode: "invalid_team" });

  // Going offline and coming back; then an admin takes the Agent down, and what runs on the member's computer ends.
  stop();
  await until("offline", async () => (await seen())?.remote === "offline");
  await bobHome.openAwayTeamBot!(away, { dailyRuns: 10 });
  stop = carry(bob, bobHome, [agentId]);
  await until("online again", async () => (await seen())?.remote === "online");
  await ask("HOLD please");
  await alice.closeTeamBot!(teamId, here);
  await until("cancelled", async () => (await inbox()).includes("cancel"));
  await expect(ask("still there?")).rejects.toThrow("not open to the team");
  await bobHome.closeAwayTeamBot!(away);
  expect(await bobHome.awayTeamBots!()).toEqual([]);
  stop();
}, 90_000);

test("a computer that keeps silent counts as offline, and only the account that was asked can answer", async () => {
  const relay = new TeamRelay({ answerMs: 60 }), changed: string[] = [];
  relay.onChange = id => { changed.push(id); };
  const reader = relay.open("bo", ["a1"], new AbortController().signal)!.getReader();
  await reader.read();
  expect([relay.online("bo", "a1"), relay.online("bo", "a2"), relay.online("cy", "a1")]).toEqual([true, false, false]);
  const target = { teamId: "tm_1", agentId: "a1" }, caller = { accountId: "ada", name: "Ada", teamName: "T" };
  const answered = relay.ask("bo", target, caller, {});
  const { requestId } = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]!) as { requestId: string };
  expect(relay.answer("cy", requestId, { status: 200, body: "stolen" })).toBe(false);
  expect(relay.answer("bo", requestId, { status: 200, body: "mine" })).toBe(true);
  expect(await answered).toEqual({ status: 200, body: "mine" });
  expect(await relay.ask("bo", target, caller, {})).toBeNull();
  expect(relay.online("bo", "a1")).toBe(false);
  expect(changed).toEqual(["bo", "bo"]);
});
