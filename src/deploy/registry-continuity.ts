import { Database } from "bun:sqlite";

import { canonicalDigest } from "../coding/canonical-digest.ts";

interface AgentContinuityRow {
  agent_id: string;
  display_name: string;
  instructions: string;
  model_id: string;
  thinking_effort: string | null;
  capability_packs: string;
  coding_execution_mode: "background" | "foreground";
  limits_json: string;
  knowloom_kb: string | null;
  knowloom_kbs: string | null;
  enabled: number;
  revision: number;
}

interface CodingWorkspaceContinuityRow {
  coding_workspace_id: string;
  display_name: string;
  root_path: string;
  enabled: number;
  revision: number;
}

interface RepositoryBindingContinuity {
  codingWorkspaceId: string;
  ordinal: number;
  accessMode: "read_only" | "controlled_write";
  isDefault: boolean;
}

interface InstallationContinuityRow {
  installation_id: string;
  workspace_id: string;
  provider: string;
  connection_id: string;
  conversation_id: string;
  agent_id: string;
  state: string;
  agent_revision_policy: string;
  pinned_agent_revision: number | null;
  coding_workspace_id: string | null;
  knowloom_kb: string | null;
  reply_mode: string;
  task_mode: string;
  web_access_enabled: number;
  enabled: number;
  revision: number;
}

function tableHasColumn(
  db: Database,
  table: string,
  column: string,
): boolean {
  const row = db
    .query("SELECT 1 AS present FROM pragma_table_info(?) WHERE name=? LIMIT 1")
    .get(table, column) as { present: number } | null;
  return row?.present === 1;
}

function parseContinuityKnowloomKbs(
  rawJson: string | null,
  legacy: string | null,
): string[] {
  if (typeof rawJson === "string" && rawJson.trim() !== "") {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (Array.isArray(parsed)) {
        return [...new Set(
          parsed.map((item) => String(item).trim()).filter((item) => item !== ""),
        )];
      }
    } catch {
      // Fall through to the legacy single-KB column.
    }
  }
  const single = legacy?.trim() || "";
  return single === "" ? [] : [single];
}

export interface RegistryContinuitySnapshot {
  agents: Array<{
    agentId: string;
    displayName: string;
    instructions: string;
    modelId: string;
    thinkingEffort: string | null;
    capabilityPacks: string[];
    codingExecutionMode: "background" | "foreground";
    limits: unknown;
    knowloomKb: string | null;
    knowloomKbs: string[];
    enabled: boolean;
    revision: number;
  }>;
  codingWorkspaces: Array<{
    codingWorkspaceId: string;
    displayName: string;
    rootPath: string;
    enabled: boolean;
    revision: number;
  }>;
  installations: Array<{
    installationId: string;
    workspaceId: string;
    provider: string;
    connectionId: string;
    conversationId: string;
    agentId: string;
    state: string;
    agentRevisionPolicy: string;
    pinnedAgentRevision: number | null;
    codingWorkspaceId: string | null;
    repositoryBindings: RepositoryBindingContinuity[];
    knowloomKb: string | null;
    replyMode: string;
    taskMode: string;
    webAccessEnabled: boolean;
    enabled: boolean;
    revision: number;
  }>;
}

export function registryContinuitySnapshot(
  registryPath: string,
): RegistryContinuitySnapshot {
  const db = new Database(registryPath, { readonly: true, strict: true });
  try {
    const knowloomKbsProjection = tableHasColumn(db, "agents", "knowloom_kbs")
      ? "knowloom_kbs"
      : "NULL AS knowloom_kbs";
    const thinkingEffortProjection = tableHasColumn(db, "agents", "thinking_effort")
      ? "thinking_effort"
      : "NULL AS thinking_effort";
    const agents = db.query(`
      SELECT agent_id,display_name,instructions,model_id,${thinkingEffortProjection},capability_packs,
             coding_execution_mode,limits_json,knowloom_kb,${knowloomKbsProjection},
             enabled,revision
      FROM agents ORDER BY agent_id
    `).all() as AgentContinuityRow[];
    const codingWorkspaces = db.query(`
      SELECT coding_workspace_id,display_name,root_path,enabled,revision
      FROM coding_workspaces ORDER BY coding_workspace_id
    `).all() as CodingWorkspaceContinuityRow[];
    const webAccessProjection = tableHasColumn(db, "installations", "web_access_enabled")
      ? "web_access_enabled"
      : "0 AS web_access_enabled";
    const taskModeProjection = tableHasColumn(db, "installations", "task_mode")
      ? "task_mode"
      : "'conversation' AS task_mode";
    const installations = db.query(`
      SELECT installation_id,workspace_id,provider,connection_id,conversation_id,
             agent_id,state,agent_revision_policy,pinned_agent_revision,
             coding_workspace_id,knowloom_kb,reply_mode,${taskModeProjection},${webAccessProjection},enabled,revision
      FROM installations ORDER BY installation_id
    `).all() as InstallationContinuityRow[];
    // Continuity measures effective configuration, not generated binding IDs.
    // A pre-v39 singleton normalizes to the same semantic binding after migration.
    const repositoryBindings = new Map<string, RepositoryBindingContinuity[]>();
    if (tableHasColumn(db, "installation_repository_bindings", "binding_id")) {
      const rows = db.query(`SELECT installation_id,coding_workspace_id,ordinal,access_mode,is_default
        FROM installation_repository_bindings ORDER BY installation_id,ordinal`).all() as Array<{
        installation_id: string; coding_workspace_id: string; ordinal: number;
        access_mode: RepositoryBindingContinuity["accessMode"]; is_default: number;
      }>;
      for (const row of rows) {
        const entries = repositoryBindings.get(row.installation_id) ?? [];
        entries.push({ codingWorkspaceId: row.coding_workspace_id, ordinal: row.ordinal,
          accessMode: row.access_mode, isDefault: row.is_default === 1 });
        repositoryBindings.set(row.installation_id, entries);
      }
    } else {
      for (const row of installations) repositoryBindings.set(row.installation_id,
        row.coding_workspace_id === null ? [] : [{ codingWorkspaceId: row.coding_workspace_id,
          ordinal: 0, accessMode: "controlled_write", isDefault: true }]);
    }
    return {
      agents: agents.map((row) => ({
        agentId: row.agent_id,
        displayName: row.display_name,
        instructions: row.instructions,
        modelId: row.model_id,
        thinkingEffort: row.thinking_effort,
        capabilityPacks: (JSON.parse(row.capability_packs) as string[]).toSorted(),
        codingExecutionMode: row.coding_execution_mode,
        limits: JSON.parse(row.limits_json) as unknown,
        knowloomKb: row.knowloom_kb,
        knowloomKbs: parseContinuityKnowloomKbs(row.knowloom_kbs, row.knowloom_kb),
        enabled: row.enabled === 1,
        revision: row.revision,
      })),
      codingWorkspaces: codingWorkspaces.map((row) => ({
        codingWorkspaceId: row.coding_workspace_id,
        displayName: row.display_name,
        rootPath: row.root_path,
        enabled: row.enabled === 1,
        revision: row.revision,
      })),
      installations: installations.map((row) => ({
        installationId: row.installation_id,
        workspaceId: row.workspace_id,
        provider: row.provider,
        connectionId: row.connection_id,
        conversationId: row.conversation_id,
        agentId: row.agent_id,
        state: row.state,
        agentRevisionPolicy: row.agent_revision_policy,
        pinnedAgentRevision: row.pinned_agent_revision,
        codingWorkspaceId: row.coding_workspace_id,
        repositoryBindings: repositoryBindings.get(row.installation_id) ?? [],
        knowloomKb: row.knowloom_kb,
        replyMode: row.reply_mode,
        taskMode: row.task_mode,
        webAccessEnabled: row.web_access_enabled === 1,
        enabled: row.enabled === 1,
        revision: row.revision,
      })),
    };
  } finally {
    db.close(false);
  }
}

export function registryContinuityDigest(registryPath: string): string {
  return canonicalDigest(registryContinuitySnapshot(registryPath));
}
