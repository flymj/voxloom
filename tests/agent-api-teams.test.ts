// Teams end to end over the real Agent API: two accounts on one server, the real personal task service and Runtime; only the model is scripted.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAgentClient, supportsTeams, TEAM_REASONS, TEAM_ROLES } from "../sdk/agent-client/src/index.ts";
import { createA2aBackend } from "../sdk/agent-client/src/a2a.ts";
import { AGENT_API_TEAMS } from "../src/agents/api/contract.ts";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);

test("a colleague joins with the team code, chats with an opened Agent in chat-only runs, and is cut off when removed", async () => {
  const offered: string[][] = [];
  const f = await setup({ modelStream: request => { offered.push((request.tool_schemas ?? []).map(schema => String((schema as { function?: { name?: string }; name?: string }).function?.name ?? (schema as { name?: string }).name ?? ""))); return undefined; } });
  const clientOf = (token: string) => createAgentClient({ origin: f.parent.origin, token });
  const bobToken = await f.mcpToken(f.bob);
  const alice = clientOf(f.token), bob = clientOf(bobToken);
  expect(supportsTeams(await bob.meta())).toBe(true);

  const team = await alice.createTeam!({ name: "Design" });
  const code = (await alice.teamCode!(team.teamId))!;
  expect(await bob.previewTeam!(code.code)).toMatchObject({ name: "Design", ownerName: "alice", joined: false });
  expect((await bob.joinTeam!(code.code)).bots).toEqual([]);
  await expect(bob.openTeamBot!(team.teamId, f.agent)).rejects.toMatchObject({ toolCode: "agent_not_found" });
  await alice.openTeamBot!(team.teamId, f.agent, { dailyRuns: 5 });
  expect((await bob.listTeams!())[0]!.bots[0]).toMatchObject({ ...f.agent, name: "接口助手", ownerName: "alice", yours: false });
  // Opening an Agent to a team does not put it in the member's own Agent list, so none of the owner's doors open.
  expect((await bob.agents()).some(agent => agent.agentId === f.agent.agentId)).toBe(false);

  const bot = createA2aBackend({
    agentUrl: `https://team.invalid/a2a/agents/${f.agent.agentId}`, pollIntervalMs: 50, card: { name: "接口助手", capabilities: { streaming: true } },
    fetch: (async (_url: unknown, init?: RequestInit) => await bob.teamBotRpc!(team.teamId, f.agent, JSON.parse(String(init?.body)))) as typeof fetch,
  });
  const ask = async (input: string) => await bot.startRun({ agent: f.agent, input, conversation: "talk-1", idempotencyKey: randomUUID() });
  const started = await ask("hello from bobby");
  for await (const _ of bot.events(started.taskId)) { /* to the end */ }
  expect(await bot.getRun(started.taskId)).toMatchObject({ status: "completed", result: { text: "Done." } });
  expect(gatewayTexts.some(text => text.includes("hello from bobby"))).toBe(true);
  // The owner-account port is still named in the tool list; `chat-only-runs.test.ts` shows that every call through it is refused.
  expect(offered.flat().filter(name => !name.startsWith("personal_tools_execute") && /file|exec|command|bash|shell|edit|mcp|machines/iu.test(name))).toEqual([]);
  expect((await bob.listTeams!())[0]!.bots[0]!.usedToday).toBe(1);
  // The owner sees who asked.
  const inbox = await f.api(f.token, "GET", `/agents/${f.agent.ownerAccountId}/${f.agent.agentId}/a2a-inbox`);
  expect(inbox.text).toContain("bobby · Design");

  const held = await ask("HOLD please");
  await alice.removeTeamMember!(team.teamId, f.bob.user.userId);
  await expect(bot.getRun(held.taskId)).rejects.toThrow("Team not found");
  expect(await bob.listTeams!()).toEqual([]);
  for (let i = 0; i < 100; i += 1) {
    if ((await f.api(f.token, "GET", `/agents/${f.agent.ownerAccountId}/${f.agent.agentId}/a2a-inbox`)).text.includes("cancel")) break;
    await Bun.sleep(50);
  }
  expect((await f.api(f.token, "GET", `/agents/${f.agent.ownerAccountId}/${f.agent.agentId}/a2a-inbox`)).text).toContain("cancel");
}, 60_000);

test("teams need a management key, refuse unknown fields, and the client's constants equal the contract", async () => {
  const f = await setup();
  expect((await f.api(null, "GET", "/teams")).status).toBe(401);
  expect((await f.api(f.token, "POST", "/teams", { name: "T", owner: "x" })).status).toBe(400);
  expect((await f.api(f.token, "GET", "/teams/tm_nope")).body.details.toolCode).toBe("team_not_found");
  expect([...TEAM_REASONS]).toEqual([...AGENT_API_TEAMS.reasons]);
  expect([...TEAM_ROLES]).toEqual([...AGENT_API_TEAMS.roles]);
}, 60_000);
