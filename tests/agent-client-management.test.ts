// SDK 1.4.0: the `management` run option (Agent API revision 4) against a fake fetch.
import { expect, test } from "bun:test";
import { createAgentClient, run, supportsManagement } from "../sdk/agent-client/src/index.ts";

const agent = { ownerAccountId: "o", agentId: "a" };
function client() {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return Response.json({ run: { taskId: "t", status: "running", revision: 1 } }, { status: 201 }); }) as unknown as typeof fetch;
  return { bodies, api: createAgentClient({ origin: "http://h:1/", token: "vlu_tok", fetch: fetchImpl }) };
}

test("startRun sends management only when the caller set it, and forwards false as an explicit false", async () => {
  const { bodies, api } = client();
  await api.startRun({ agent, input: "x" });
  await api.startRun({ agent, input: "x", management: true });
  await api.startRun({ agent, input: "x", management: false });
  expect(bodies.map(body => body.management)).toEqual([undefined, true, false]);
  expect("management" in bodies[0]!).toBe(false);
});

test("run() passes management through", async () => {
  const { bodies, api } = client();
  await run(api, { agent, input: "x", management: true }).catch(() => undefined);
  expect(bodies[0]!.management).toBe(true);
});

test("supportsManagement reads the capability or the revision", () => {
  const meta = (revision: number, capabilities: Record<string, unknown> = {}) => ({ product: "voxloom", version: "x", api: { agent: { major: 1, revision } }, capabilities }) as never;
  expect(supportsManagement(meta(4))).toBe(true);
  expect(supportsManagement(meta(3, { management: true }))).toBe(true);
  expect(supportsManagement(meta(3))).toBe(false);
});
