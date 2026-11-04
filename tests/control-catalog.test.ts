import { expect, test } from "bun:test";
import { CHAT_NAMESPACE_MAX_OPERATIONS, CHAT_RESERVED_NAMESPACES, chatControlNamespaces, chatControlTools, chatNamespaceOf, CONTROL_TOOLS, MCP_TOOLS, TENANT_AGENT_TOOLS } from "../src/control/catalog.ts";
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

test("every chat tool is in exactly one chat namespace, within the Runtime's provider limits", () => {
  const groups = chatControlNamespaces();
  const owners = new Map<string, string[]>();
  for (const group of groups) for (const tool of group.tools) owners.set(tool.name, [...(owners.get(tool.name) ?? []), group.namespace]);
  for (const tool of chatControlTools()) expect(owners.get(tool.name)).toEqual([chatNamespaceOf(tool.name)!]);
  expect([...owners.keys()].sort()).toEqual(chatControlTools().map(tool => tool.name).sort());
  expect(chatNamespaceOf("submit_task")).toBeNull();
  for (const group of groups) {
    expect(group.tools.length).toBeLessThanOrEqual(CHAT_NAMESPACE_MAX_OPERATIONS);
    expect(group.namespace).toMatch(/^[a-z][a-z0-9_]{1,31}$/);
    expect(CHAT_RESERVED_NAMESPACES).not.toContain(group.namespace);
  }
});

test("voxloom_admin carries Agents, models, MCP servers and loops; voxloom_knowledge carries knowledge bases and jobs", () => {
  const [admin, knowledge] = chatControlNamespaces();
  expect(admin).toMatchObject({ namespace: "voxloom_admin", providerId: "voxloom.admin" });
  expect(knowledge).toMatchObject({ namespace: "voxloom_knowledge", providerId: "voxloom.knowledge" });
  expect(admin!.tools.map(tool => tool.name).sort()).toEqual(["add_mcp_server", "control_loop", "create_agent", "delete_agent", "get_agent",
    "list_agent_entries", "list_agents", "list_loops", "list_mcp_servers", "list_models", "publish_agent", "remove_mcp_server",
    "test_mcp_server", "unpublish_agent", "update_agent"]);
  expect(knowledge!.tools.map(tool => tool.name).sort()).toEqual(["cancel_knowledge_job", "create_knowledge_base", "forget_memory", "get_knowledge_job",
    "get_memory", "list_knowledge_bases", "list_knowledge_jobs", "list_memories", "preview_dingtalk_knowledge", "query_knowledge",
    "recall_memory", "remember", "restore_memory", "retire_memory", "retry_knowledge_job"]);
});
