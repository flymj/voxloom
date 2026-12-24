import { afterEach, expect, test } from "bun:test";
import type { PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";
import { TEAM_LIMITS, TeamError } from "../src/teams/model.ts";
import { TeamService } from "../src/teams/service.ts";
import { TeamStore } from "../src/teams/store.ts";

const DAY = 86_400_000;
const stores: TeamStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup() {
  const store = TeamStore.open(":memory:"); stores.push(store);
  const codes = new Map<string, string>(), told: string[] = [], cancelled: string[] = [], disabled = new Set<string>(), calls: string[] = [];
  const clock = { now: Date.UTC(2026, 11, 23, 12) };
  const answer = { ok: true, isNewTask: true, during: async () => {} };
  const service = new TeamService({
    store, now: () => clock.now, publish: (account, team) => { told.push(`${account}:${team}`); },
    directory: { accountLabel: id => id === "gone" ? null : id.toUpperCase(), accountEnabled: id => !disabled.has(id) },
    secrets: { get: id => codes.get(id) ?? null, put: (id, code) => { codes.set(id, code); }, delete: id => { codes.delete(id); } },
    agents: {
      getOwnedLocal: (owner, agentId) => agentId === `${owner}-bot` ? { agentId, name: `${owner}'s bot`, description: "Helps", view: { agentId } as PersonalAgentView } : null,
      rpc: async (_request, input) => { calls.push(`${input.caller}>${input.ownerAccountId}/${input.view.agentId}`); await answer.during(); return { response: new Response("{}", { status: answer.ok ? 200 : 415 }), isNewTask: answer.isNewTask }; },
      cancel: async (caller, agent) => { cancelled.push(agent === undefined ? caller : `${caller}@${agent.agentId}`); },
    },
  });
  const send = (caller: string, teamId: string, owner: string, message: Record<string, unknown> = {}) =>
    service.rpc(caller, teamId, owner, `${owner}-bot`, new Request("http://x/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message } }) }));
  return { store, service, codes, told, cancelled, disabled, clock, answer, calls, send };
}
const reason = async (work: () => unknown): Promise<string> => {
  try { await work(); } catch (error) { if (error instanceof TeamError) return error.reason; throw error; }
  return "accepted";
};

test("a team code lets a person join at once; only the owner and admins see it, and a team is invisible to others", async () => {
  const { service } = setup();
  const team = service.create("ada", { name: " Design " });
  expect(team).toMatchObject({ name: "Design", role: "owner", bots: [], members: [{ accountId: "ada", name: "ADA", role: "owner", you: true }] });
  const code = service.code("ada", team.teamId)!;
  expect(code).toMatchObject({ state: "open", uses: 0, maxUses: 20 });
  expect(service.preview("bo", code.code)).toEqual({ teamId: team.teamId, name: "Design", description: "", ownerName: "ADA", memberCount: 1, joined: false });
  expect(await reason(() => service.get("bo", team.teamId))).toBe("team_not_found");
  const joined = service.join("bo", code.code);
  expect(joined.role).toBe("member");
  expect(joined.members.every(member => member.codeId === undefined)).toBe(true);
  expect(service.get("ada", team.teamId).members[1]).toMatchObject({ accountId: "bo", codeId: code.codeId });
  expect(await reason(() => service.code("bo", team.teamId))).toBe("not_team_admin");
  service.join("bo", code.code);
  expect(service.code("ada", team.teamId)!.uses).toBe(1);
});

test("a code expires, fills up, and dies when it is reset; wrong codes are limited", async () => {
  const { service, clock } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  const first = service.resetCode("ada", teamId, { maxUses: 1, expiresInDays: 1 });
  service.join("bo", first.code);
  expect(await reason(() => service.join("cy", first.code))).toBe("code_full");
  const second = service.resetCode("ada", teamId, {});
  expect(await reason(() => service.join("cy", first.code))).toBe("code_invalid");
  clock.now += 7 * DAY;
  expect(await reason(() => service.join("cy", second.code))).toBe("code_expired");
  const third = service.resetCode("ada", teamId, {});
  for (let i = 0; i < TEAM_LIMITS.codeFailuresMax; i += 1) expect(await reason(() => service.preview("eve", "vxt1_nope"))).toBe("code_invalid");
  expect(await reason(() => service.join("eve", third.code))).toBe("code_attempts");
  clock.now += TEAM_LIMITS.codeFailuresWindowMs;
  expect(service.join("eve", third.code).role).toBe("member");
});

test("after a leak, everyone who joined with that code goes in one step, with their Agents and running requests", async () => {
  const { service, cancelled, told } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  const old = service.code("ada", teamId)!;
  for (const id of ["bo", "cy", "di"]) service.join(id, old.code);
  service.setRole("ada", teamId, "di", "admin");
  service.openBot("cy", teamId, "cy-bot", {});
  const fresh = service.resetCode("ada", teamId, {});
  service.join("ed", fresh.code);
  told.length = 0;
  const { removed, team } = await service.removeJoinedWith("di", teamId, old.codeId);
  expect(removed).toBe(2);
  expect(team.members.map(member => member.accountId)).toEqual(["ada", "di", "ed"]);
  expect(team.bots).toEqual([]);
  expect(cancelled).toEqual([`${teamId}:bo`, `${teamId}:cy`, `${teamId}:ada@cy-bot`, `${teamId}:di@cy-bot`, `${teamId}:ed@cy-bot`]);
  expect(told).toContain(`bo:${teamId}`);
  expect(service.list("bo")).toEqual([]);
});

test("members cannot manage, admins cannot touch the owner or each other, and the owner cannot leave", async () => {
  const { service } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  const { code } = service.code("ada", teamId)!;
  for (const id of ["bo", "cy", "di"]) service.join(id, code);
  for (const id of ["bo", "cy"]) service.setRole("ada", teamId, id, "admin");
  expect(await reason(() => service.resetCode("di", teamId, {}))).toBe("not_team_admin");
  expect(await reason(() => service.update("di", teamId, { name: "X" }))).toBe("not_team_admin");
  expect(await reason(() => service.removeMember("di", teamId, "bo"))).toBe("not_team_admin");
  expect(await reason(() => service.removeMember("bo", teamId, "cy"))).toBe("not_team_owner");
  expect(await reason(() => service.removeMember("bo", teamId, "ada"))).toBe("not_team_owner");
  expect(await reason(() => service.setRole("bo", teamId, "di", "admin"))).toBe("not_team_owner");
  expect(await reason(() => service.setRole("ada", teamId, "ada", "member"))).toBe("member_not_found");
  expect(await reason(() => service.delete("bo", teamId))).toBe("not_team_owner");
  expect(await reason(() => service.leave("ada", teamId))).toBe("owner_cannot_leave");
  await service.leave("di", teamId);
  await service.delete("ada", teamId);
  expect(service.list("bo")).toEqual([]);
  expect(await reason(() => service.preview("di", code))).toBe("code_invalid");
});

test("only an Agent's owner opens it; the daily limit counts everyone but the owner and gives back a refused request", async () => {
  const { service, send, answer, calls, clock } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  service.join("bo", service.code("ada", teamId)!.code);
  expect(await reason(() => send("bo", teamId, "ada"))).toBe("agent_not_open");
  expect(await reason(() => service.openBot("bo", teamId, "ada-bot", {}))).toBe("agent_not_found");
  expect(service.openBot("ada", teamId, "ada-bot", { dailyRuns: 2 }).bots[0]).toMatchObject({ name: "ada's bot", ownerName: "ADA", dailyRuns: 2, usedToday: 0, yours: true });
  answer.ok = false; await send("bo", teamId, "ada"); answer.ok = true;
  await send("ada", teamId, "ada");
  await send("bo", teamId, "ada"); await send("bo", teamId, "ada", { taskId: "follow-up" }); await send("bo", teamId, "ada");
  expect(calls.at(-1)).toBe(`${teamId}:bo>ada/ada-bot`);
  expect(service.get("bo", teamId).bots[0]).toMatchObject({ usedToday: 2, yours: false });
  expect(await reason(() => send("bo", teamId, "ada"))).toBe("budget_exceeded");
  clock.now += DAY;
  expect(await reason(() => send("bo", teamId, "ada"))).toBe("accepted");
});

test("two requests at once cannot both take the last one of the day", async () => {
  const { service, send, answer } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  service.join("bo", service.code("ada", teamId)!.code);
  service.openBot("ada", teamId, "ada-bot", { dailyRuns: 1 });
  answer.during = () => Bun.sleep(5);
  expect((await Promise.all([reason(() => send("bo", teamId, "ada")), reason(() => send("bo", teamId, "ada"))])).sort()).toEqual(["accepted", "budget_exceeded"]);
});

test("a removed member, a closed Agent, a removed owner and a disabled account are refused at the next request", async () => {
  const { service, send, disabled, cancelled } = setup();
  const { teamId } = service.create("ada", { name: "T" });
  const { code } = service.code("ada", teamId)!;
  service.join("bo", code); service.join("cy", code);
  service.openBot("ada", teamId, "ada-bot", {}); service.openBot("cy", teamId, "cy-bot", {});
  await service.removeMember("ada", teamId, "bo");
  expect(await reason(() => send("bo", teamId, "ada"))).toBe("team_not_found");
  service.join("bo", code);
  disabled.add("cy");
  expect(service.get("bo", teamId).bots.map(bot => bot.agentId)).toEqual(["ada-bot"]);
  expect(await reason(() => send("bo", teamId, "cy"))).toBe("team_bot_unavailable");
  disabled.clear();
  expect(await reason(() => service.closeBot("bo", teamId, "ada", "ada-bot"))).toBe("not_team_admin");
  await service.closeBot("ada", teamId, "cy", "cy-bot");
  expect(cancelled).toContain(`${teamId}:bo@cy-bot`);
  expect(await reason(() => send("bo", teamId, "cy"))).toBe("agent_not_open");
});
