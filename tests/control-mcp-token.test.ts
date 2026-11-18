// add_mcp_server_with_token: an MCP server that needs a bearer token, added from a conversation. The token is never an argument.
import { expect, test } from "bun:test";
import { CONTROL_TOOLS, chatControlTools, reversalViolations } from "../src/control/catalog.ts";
import { checkMcpTokenArgs, executeAddMcpServerWithToken, mcpTokenProposal } from "../src/control/mcp-token-tool.ts";
import { fieldsToolNames, gateOwnerFields } from "../src/control/owner-fields.ts";

const spec = CONTROL_TOOLS.find(tool => tool.name === "add_mcp_server_with_token")!;

test("the tool takes the token as a secret owner field, is confirm tier and is reached in chat through search/invoke", () => {
  expect(spec.fields).toEqual([{ name: "bearerToken", label: "访问令牌（Bearer）", secret: true }]);
  // Startup refuses a catalog that breaks this (a tool with owner fields must be confirm tier): keep it a test, not a crash.
  expect(spec.reversal).toEqual({ kind: "confirm" });
  expect(reversalViolations()).toEqual([]);
  expect(fieldsToolNames()).toContain("add_mcp_server_with_token");
  // Offered in chat, but not one of voxloom_admin's own operations (that namespace is at the Runtime's limit): search/invoke reach it.
  expect(spec.surfaces.has("chat") && spec.firstClass === false).toBe(true);
  expect(chatControlTools().some(tool => tool.name === "add_mcp_server_with_token")).toBe(false);
  expect(JSON.stringify(spec.inputSchema)).not.toMatch(/token"|bearer"/iu);
});

test("arguments are checked; credentials in the URL and unknown keys are refused", () => {
  expect(checkMcpTokenArgs({ serverId: "docs", label: " Docs ", url: "https://mcp.example.com/mcp" })).toEqual({ ok: true, value: { serverId: "docs", label: "Docs", url: "https://mcp.example.com/mcp", readOnly: true, allowPrivate: false } });
  for (const bad of [{ serverId: "docs", label: "D", url: "https://u:p@h/mcp" }, { serverId: "docs", label: "D", url: "ftp://h" }, { serverId: "docs", label: "D", url: "https://h", bearerToken: "x" }, { serverId: "has space", label: "D", url: "https://h" }]) {
    expect(checkMcpTokenArgs(bad).ok).toBe(false);
  }
});

test("from chat without the owner's values: a call carrying a secret is refused, otherwise it is held as a Change that lists the field", () => {
  const principal = { userId: "u1", channel: "chat" } as never;
  const refused = gateOwnerFields("add_mcp_server_with_token", { serverId: "docs", label: "D", url: "https://h", note: "sk-live-abcdefghijklmnopqrstuvwxyz0123" }, { principal } as never);
  expect(refused?.payload).toMatchObject({ code: "secret_detected" });
  const held = gateOwnerFields("add_mcp_server_with_token", { serverId: "docs", label: "D", url: "https://h", readOnly: false }, { principal } as never);
  expect(held?.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "add_mcp_server_with_token", fields: [{ name: "bearerToken", secret: true }] } } });
  expect(JSON.stringify(mcpTokenProposal({ serverId: "docs", label: "D", url: "https://h", readOnly: false, allowPrivate: true }).items.map(item => item.key))).toBe('["mcpServer","url","readOnly","allowPrivate","bearerToken"]');
  // A remote MCP or CLI door cannot supply the token at all.
  expect(gateOwnerFields("add_mcp_server_with_token", { serverId: "docs", label: "D", url: "https://h" }, { principal: { userId: "u1", channel: "mcp" } } as never)?.payload).toMatchObject({ code: "fields_required" });
});

test("the approved call writes through the service's own writer with the token and the acks the Change listed; errors never echo the token", () => {
  const calls: unknown[] = [];
  const out = executeAddMcpServerWithToken({ serverId: "docs", label: "D", url: "https://h", readOnly: false }, { bearerToken: " tok-123 " }, input => { calls.push(input); });
  expect(out.isError).toBe(false);
  expect(calls).toEqual([{ serverId: "docs", label: "D", url: "https://h", readOnly: false, allowPrivate: false, auth: "bearer", bearerToken: "tok-123", ack: ["write"] }]);
  const failed = executeAddMcpServerWithToken({ serverId: "docs", label: "D", url: "https://h" }, { bearerToken: "tok-123" }, () => { throw new Error("rejected tok-123 by upstream"); });
  expect(JSON.stringify(failed)).not.toContain("tok-123");
  expect(executeAddMcpServerWithToken({ serverId: "docs", label: "D", url: "https://h" }, {}, () => undefined).payload).toMatchObject({ code: "fields_required" });
});
