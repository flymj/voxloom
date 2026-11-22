// SDK 1.4.x: the retired `management` run option is gone; the marker is server-written from the credential preset.
import { expect, test } from "bun:test";
import { createAgentClient, run, supportsManagement } from "../sdk/agent-client/src/index.ts";

const agent = { ownerAccountId: "o", agentId: "a" };
function client() {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return Response.json({ run: { taskId: "t", status: "running", revision: 1 } }, { status: 201 }); }) as unknown as typeof fetch;
  return { bodies, api: createAgentClient({ origin: "http://h:1/", token: "vlu_tok", fetch: fetchImpl }) };
}

test("startRun never sends a management request field", async () => {
  const { bodies, api } = client();
  await api.startRun({ agent, input: "x" });
  await run(api, { agent, input: "x" }).catch(() => undefined);
  expect(bodies.every(body => !("management" in body))).toBe(true);
});

test("supportsManagement reads the capability or the revision", () => {
  const meta = (revision: number, capabilities: Record<string, unknown> = {}) => ({ product: "voxloom", version: "x", api: { agent: { major: 1, revision } }, capabilities }) as never;
  expect(supportsManagement(meta(4))).toBe(true);
  expect(supportsManagement(meta(3, { management: true }))).toBe(true);
  expect(supportsManagement(meta(3))).toBe(false);
});
