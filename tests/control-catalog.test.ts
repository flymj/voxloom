import { expect, test } from "bun:test";
import { CHAT_NAMESPACE_MAX_OPERATIONS, CHAT_RESERVED_NAMESPACES, chatControlNamespaces, chatControlTools, chatNamespaceOf, chatOperatorTools, CONTROL_TOOLS, invocableTools, MANAGEMENT_MCP_TOOLS, MCP_TOOLS, TENANT_AGENT_TOOLS, TENANT_TOOLS } from "../src/control/catalog.ts";
import { MCP_TOOLS as SHIM_TOOLS } from "../src/mcp/inbound/tools.ts";

const MCP_ONLY = ["server_info", "submit_task", "list_teams", "get_task", "list_tasks", "task_events", "list_task_artifacts",
  "get_task_artifact", "reply_task", "cancel_task", "approve_task", "revoke_task_receipt"];

test("every control tool is annotated and names are unique", () => {
  expect(new Set(CONTROL_TOOLS.map(tool => tool.name)).size).toBe(CONTROL_TOOLS.length);
  for (const tool of CONTROL_TOOLS) {
    expect(["account", "operator"]).toContain(tool.scope);
    expect(["read", "write", "widening"]).toContain(tool.effect);
    expect(tool.surfaces.size).toBeGreaterThan(0);
  }
  expect(CONTROL_TOOLS.filter(tool => tool.effect === "widening").map(tool => tool.name).sort()).toEqual(["attach_agent_skills", "install_agent_skill", "install_library_skill", "publish_agent", "update_agent", "update_library_skill"]);
});

test("MCP_TOOLS is the unannotated catalog in order, and the legacy path re-exports it", () => {
  // search, invoke and add_model_provider are chat-only (V4): the remote MCP door never lists them.
  expect(MCP_TOOLS).toEqual(CONTROL_TOOLS.filter(tool => tool.surfaces.has("mcp")).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  expect(MCP_TOOLS.some(tool => ["search", "invoke", "add_model_provider"].includes(tool.name))).toBe(false);
  for (const tool of MCP_TOOLS) expect(Object.keys(tool).sort()).toEqual(["description", "inputSchema", "name"]);
  expect(SHIM_TOOLS).toBe(MCP_TOOLS);
});

test("the chat subset excludes MCP-only, task-running and approval tools", () => {
  const names = chatControlTools().map(tool => tool.name);
  for (const name of MCP_ONLY) expect(names).not.toContain(name);
  expect(names).not.toContain("approve_task");
  expect(names).not.toContain("submit_task");
  expect(names).toEqual(expect.arrayContaining(["create_agent", "update_agent", "list_agents", "query_knowledge", "control_loop"]));
  const invocable = invocableTools().map(tool => tool.name);
  for (const name of TENANT_AGENT_TOOLS) expect(invocable).toContain(name);
});

test("every chat tool is in exactly one chat namespace, within the Runtime's provider limits", () => {
  const groups = chatControlNamespaces();
  const owners = new Map<string, string[]>();
  for (const group of groups) for (const tool of group.tools) owners.set(tool.name, [...(owners.get(tool.name) ?? []), group.namespace]);
  for (const tool of [...chatControlTools(), ...chatOperatorTools()]) expect(owners.get(tool.name)).toEqual([chatNamespaceOf(tool.name)!]);
  expect([...owners.keys()].sort()).toEqual([...chatControlTools(), ...chatOperatorTools()].map(tool => tool.name).sort());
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
  expect(admin!.tools.map(tool => tool.name).sort()).toEqual(["add_mcp_server", "attach_agent_skills", "connect_account", "control_loop", "create_agent", "delete_agent", "export_agent_to_operator", "get_agent", "get_attention_policy", "install_agent_skill", "install_library_skill", "invoke",
    "list_agent_entries", "list_agent_exports", "list_agents", "list_conversations", "list_library_skills", "list_loops", "list_mcp_servers", "list_models", "open_conversation", "publish_agent", "remove_library_skill", "remove_mcp_server", "search",
    "set_attention_policy", "set_conversation_mode", "set_conversation_state", "test_mcp_server", "unpublish_agent", "update_agent", "withdraw_agent_export"]);
  expect(knowledge!.tools.map(tool => tool.name).sort()).toEqual(["cancel_knowledge_job", "create_knowledge_base", "dismiss_skill_candidate", "dream_decide", "dream_now", "dream_report", "forget_group", "forget_memory", "get_knowledge_job",
    "get_memory", "list_knowledge_bases", "list_knowledge_jobs", "list_knowledge_shares", "list_memories", "list_skill_candidates", "memory_metrics", "preview_dingtalk_knowledge", "promote_skill_candidate", "propose_skill_revision", "query_knowledge",
    "recall_memory", "remember", "restore_memory", "retire_memory", "retry_knowledge_job", "revert_skill_revision", "set_group_memory", "set_memory_shareable", "withdraw_knowledge_share"]);
});

test("tenant tools are the Agent writes plus the four conversation tools, and the writes are management-only", () => {
  expect([...TENANT_TOOLS].sort()).toEqual([
    "attach_agent_skills", "create_agent", "create_team", "delete_agent", "delete_team", "detach_agent_skills",
    "inspect_library_skill", "install_agent_skill", "install_library_skill", "list_agent_revisions", "list_agent_skills", "list_conversations", "list_library_skills",
    "open_conversation", "remove_agent_skill", "remove_library_skill", "restore_agent_revision", "set_conversation_mode", "set_conversation_state",
    "update_agent", "update_library_skill", "update_team",
  ]);
  expect(TENANT_AGENT_TOOLS).toBe(TENANT_TOOLS);
  for (const name of ["open_conversation", "set_conversation_state", "set_conversation_mode", "connect_account"]) expect(MANAGEMENT_MCP_TOOLS.has(name)).toBe(true);
  expect(MANAGEMENT_MCP_TOOLS.has("list_conversations")).toBe(false);
  const byName = new Map(CONTROL_TOOLS.map(tool => [tool.name, tool] as const));
  expect(byName.get("list_conversations")).toMatchObject({ effect: "read", scope: "account" });
  expect(byName.get("connect_account")).toMatchObject({ effect: "write", scope: "account" });
  for (const name of [...TENANT_TOOLS, "connect_account"]) expect(chatNamespaceOf(name)).toBe("voxloom_admin");
  for (const group of chatControlNamespaces()) expect(group.tools.length).toBeLessThanOrEqual(32);
});

const OPERATOR_NAMES = ["bind_installation", "create_group", "delete_group", "get_platform_settings", "import_agent_export", "list_channels", "list_groups", "list_installations",
  "list_submitted_agent_exports", "list_users", "reject_agent_export",
  "set_channel_default_agent", "set_channel_enabled", "set_channel_task_permission", "set_default_model", "set_installation_mode", "set_installation_state",
  "set_operator_accounts", "set_user_enabled", "update_group"];

test("voxloom_operator carries exactly the platform tools, all operator-scope, management-only and surfaced to both", () => {
  const operator = chatControlNamespaces()[2]!;
  expect(operator).toMatchObject({ namespace: "voxloom_operator", providerId: "voxloom.operator" });
  expect(operator.tools.map(tool => tool.name).sort()).toEqual(OPERATOR_NAMES);
  expect(operator.tools.length).toBeLessThanOrEqual(CHAT_NAMESPACE_MAX_OPERATIONS);
  expect(chatOperatorTools().map(tool => tool.name).sort()).toEqual(OPERATOR_NAMES);
  for (const tool of operator.tools) {
    expect(tool.scope).toBe("operator");
    expect(tool.domain).toBe("platform");
    expect([...tool.surfaces].sort()).toEqual(["chat", "mcp"]);
    expect(MANAGEMENT_MCP_TOOLS.has(tool.name)).toBe(true);
  }
  expect(chatControlTools().some(tool => OPERATOR_NAMES.includes(tool.name))).toBe(false);
  expect(CONTROL_TOOLS.filter(tool => tool.scope === "operator" && tool.effect === "read").map(tool => tool.name).sort())
    .toEqual(["get_integrations", "get_platform_settings", "list_channels", "list_groups", "list_installations", "list_submitted_agent_exports", "list_users"]);
  expect(MCP_TOOLS.some(tool => tool.name === "list_users")).toBe(true);
});
