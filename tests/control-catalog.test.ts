import { expect, test } from "bun:test";
import { chatControlTools, CONTROL_TOOLS, MCP_TOOLS, TENANT_AGENT_TOOLS } from "../src/control/catalog.ts";
import { MCP_TOOLS as SHIM_TOOLS } from "../src/mcp/inbound/tools.ts";

const MCP_ONLY = ["server_info", "submit_task", "list_teams", "get_task", "list_tasks", "task_events", "list_task_artifacts",
  "get_task_artifact", "reply_task", "cancel_task", "approve_task", "revoke_task_receipt"];

test("every control tool is annotated and names are unique", () => {
  expect(new Set(CONTROL_TOOLS.map(tool => tool.name)).size).toBe(CONTROL_TOOLS.length);
  for (const tool of CONTROL_TOOLS) {
    expect(tool.scope).toBe("account");
    expect(["read", "write", "widening"]).toContain(tool.effect);
    expect(tool.surfaces.size).toBeGreaterThan(0);
  }
  expect(CONTROL_TOOLS.filter(tool => tool.effect === "widening").map(tool => tool.name).sort()).toEqual(["publish_agent", "update_agent"]);
});

test("MCP_TOOLS is the unannotated catalog in order, and the legacy path re-exports it", () => {
  expect(MCP_TOOLS).toEqual(CONTROL_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  for (const tool of MCP_TOOLS) expect(Object.keys(tool).sort()).toEqual(["description", "inputSchema", "name"]);
  expect(SHIM_TOOLS).toBe(MCP_TOOLS);
});

test("the chat subset excludes MCP-only, task-running and approval tools", () => {
  const names = chatControlTools().map(tool => tool.name);
  for (const name of MCP_ONLY) expect(names).not.toContain(name);
  expect(names).not.toContain("approve_task");
  expect(names).not.toContain("submit_task");
  expect(names).toEqual(expect.arrayContaining(["create_agent", "update_agent", "list_agents", "query_knowledge", "control_loop"]));
  for (const name of TENANT_AGENT_TOOLS) expect(names).toContain(name);
});
