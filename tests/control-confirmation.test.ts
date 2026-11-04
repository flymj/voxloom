import { expect, test } from "bun:test";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";

const principal = { userId: "alice", displayName: "Alice", preset: "management" as const, channel: "chat" as const };
function ctx(over: { existing?: { audience: "granted" | "registered" | "public"; anonymousExecution: boolean } | null; ownerConfirmed?: true } = {}) {
  const calls = { publish: [] as unknown[], add: [] as unknown[] };
  const service = {
    mcpEntry: () => over.existing ?? null,
    publishMcpEntry: async (_u: string, input: unknown) => { calls.publish.push(input); return { entryId: "e", ownerAccountId: "alice", agentId: "a1", audience: "public", enabled: true, revision: 1, anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [], agentRevision: 3, fingerprint: "f" }; },
    addMcpServer: (_u: string, input: unknown) => { calls.add.push(input); },
  };
  const context = { principal, service, ownedAgents: () => [{ agentId: "a1", displayName: "Helper" }],
    ...(over.ownerConfirmed === true ? { ownerConfirmed: true as const } : {}) } as unknown as ControlContext;
  return { context, calls };
}
const publishArgs = { ref: "alice/a1", expectedRevision: 3, audience: "public", anonymousExecution: true };

test("publish_agent widening returns a host-built proposal and does nothing without ownerConfirmed", async () => {
  const { context, calls } = ctx();
  const out = await executeControlTool("publish_agent", publishArgs, context);
  expect(out.isError).toBe(true);
  expect(out.payload).toMatchObject({ code: "confirmation_required", details: { proposal: {
    tool: "publish_agent", args: publishArgs, agentId: "a1", summary: "将 Agent Helper 的发布范围从 granted 扩大到 public，并开启匿名执行",
    items: [{ key: "audience", label: "受众", before: "granted", after: "public" }, { key: "anonymousExecution", label: "匿名执行", before: "关闭", after: "开启" }],
  } } });
  expect(calls.publish).toEqual([]);
});

test("ownerConfirmed lets the widening proceed; arguments cannot set it", async () => {
  const { context, calls } = ctx({ ownerConfirmed: true });
  expect((await executeControlTool("publish_agent", publishArgs, context)).isError).toBeFalsy();
  expect(calls.publish).toHaveLength(1);
  const plain = ctx();
  const injected = await executeControlTool("publish_agent", { ...publishArgs, ownerConfirmed: true }, plain.context);
  expect(injected.payload).toMatchObject({ code: "confirmation_required" });
  expect(plain.calls.publish).toEqual([]);
});

test("narrowing or keeping the audience needs no confirmation", async () => {
  const { context, calls } = ctx({ existing: { audience: "public", anonymousExecution: true } });
  expect((await executeControlTool("publish_agent", publishArgs, context)).isError).toBeFalsy();
  expect(calls.publish).toHaveLength(1);
});

test("add_mcp_server: defaults stay read-only; write or private need ownerConfirmed and map to acks", async () => {
  const base = { serverId: "s", label: "Docs", url: "https://x.example/mcp" };
  const plain = ctx();
  expect((await executeControlTool("add_mcp_server", base, plain.context)).isError).toBeFalsy();
  expect(plain.calls.add).toEqual([{ ...base, readOnly: true, allowPrivate: false, ack: [] }]);
  const refused = await executeControlTool("add_mcp_server", { ...base, readOnly: false, allowPrivate: true }, plain.context);
  expect(refused.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "add_mcp_server", summary: "为 MCP 服务 Docs 开启写权限 / 允许内网地址",
    items: [{ key: "readOnly" }, { key: "allowPrivate" }] } } });
  expect(plain.calls.add).toHaveLength(1);
  const confirmed = ctx({ ownerConfirmed: true });
  await executeControlTool("add_mcp_server", { ...base, readOnly: false, allowPrivate: true }, confirmed.context);
  expect(confirmed.calls.add).toEqual([{ ...base, readOnly: false, allowPrivate: true, ack: ["write", "private"] }]);
});
