// `GET /computers` and `GET/PUT /conversations/:id/computer`: who may use them and what they answer.
// What a run then sees and reaches is in personal-up-computers-e2e.test.ts.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, supportsComputers } from "../sdk/agent-client/src/index.ts";
import { ComputerHub } from "../src/personal/computers/hub.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);
const laptop = { id: "pc-aaaaaaaaaaaaaaaa", name: "Ann's Laptop", platform: "darwin", arch: "arm64", hostname: "laptop.local", user: "ann", home: "/Users/ann" };
function hub(root: string): ComputerHub {
  mkdirSync(join(root, "control"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "control", "computers.json"), JSON.stringify({ v: 1, computers: [{ ...laptop, lastSeenAt: 1 }], selections: [] }));
  return new ComputerHub({ root });
}

test("the owner names the computer of a conversation, before its first run", async () => {
  const f = await setup({ computers: hub });
  const issued = await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "management" });
  const manager = ((await issued.json()) as { token: string }).token;
  const client = createAgentClient({ origin: f.parent.origin, token: manager });
  expect(supportsComputers(await client.meta())).toBe(true);
  expect(await client.computers!()).toMatchObject({ main: { platform: process.platform }, computers: [{ ...laptop, connected: false, lastSeenAt: 1 }] });
  expect(await client.conversationComputer!("c1")).toEqual({ computer: null, chosen: false });
  expect(await client.setConversationComputer!("c1", laptop.id)).toEqual({ computer: laptop.id, chosen: true });
  expect(await client.conversationComputer!("c1")).toEqual({ computer: laptop.id, chosen: true });
  await expect(client.setConversationComputer!("c1", "pc-bbbbbbbbbbbbbbbb")).rejects.toMatchObject({ code: "not_found" });
  await expect(client.conversationComputer!("bad id")).rejects.toMatchObject({ code: "not_found" });
  for (const body of [{}, { computer: 7 }, { computer: null, more: 1 }]) expect((await f.api(manager, "PUT", "/conversations/c1/computer", body)).status).toBe(400);
  expect((await f.api(manager, "POST", "/computers", {})).status).toBe(405);

  await client.setConversationComputer!("c1", null);
  expect(await client.conversationComputer!("c1")).toEqual({ computer: null, chosen: true });

  // A computer that is not used any more can be taken off the list, once.
  expect((await f.api(manager, "POST", `/computers/${laptop.id}`, {})).status).toBe(405);
  const usage = ((await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json()) as { token: string }).token;
  expect((await f.api(usage, "DELETE", `/computers/${laptop.id}`)).body.code).toBe("scope_required");
  expect((await client.forgetComputer!(laptop.id)).computers).toEqual([]);
  await expect(client.forgetComputer!(laptop.id)).rejects.toMatchObject({ code: "not_found" });

  // A usage key, and another account's management key, have no say.
  expect((await f.api(usage, "GET", "/computers")).body.code).toBe("scope_required");
  expect((await f.api(usage, "PUT", "/conversations/c1/computer", { computer: laptop.id })).body.code).toBe("scope_required");
  const other = await f.cookieCall(f.bob, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "management" });
  expect((await f.api(((await other.json()) as { token: string }).token, "GET", "/computers")).body.code).toBe("unavailable");
}, 60_000);

test("a server without computers does not advertise them", async () => {
  const f = await setup();
  expect((await f.api(null, "GET", "/meta")).body.capabilities.computers).toBeUndefined();
}, 60_000);
