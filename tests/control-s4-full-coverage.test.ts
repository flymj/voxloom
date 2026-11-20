import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { readAccountIntegrationSettings } from "../src/config/account-integrations.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { changeTool } from "../src/control/change-tools.ts";
import { inverseCall } from "../src/control/change-receipts.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { readPriorState } from "../src/control/prior-state.ts";
import { createTenantToolClient } from "../src/control/tenant-client.ts";
import { executeTenantTool } from "../src/control/tenant-tools.ts";
import { isVoxloomProductTurn } from "../src/runtime/product-turn.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { createAgentClient, supportsMcpOAuth } from "../sdk/agent-client/src/index.ts";
import { createMcpClient, listMcpServers } from "../src/mcp/servers.ts";
import type { McpPrincipal } from "../src/control/catalog.ts";

function removeDirForce(root: string): void {
  const unlock = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) unlock(full);
        else chmodSync(full, 0o600);
      } catch { /* ignore */ }
    }
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupWorld(options: { hostEnv?: boolean; operator?: boolean } = {}) {
  const rawRoot = mkdtempSync(join(tmpdir(), "voxloom-s4-ctrl-"));
  const root = realpathSync(rawRoot);
  const paths = resolvePaths(root);
  const rootReg = Registry.open(paths.registryDb);
  const user = (await rootReg.accounts().register({ username: "alice", password: "Account-password-123" })).user;
  const tenant = prepareAccountTenant(paths, user.userId);
  const tenantReg = Registry.open(tenant.paths.registryDb);
  const tenantCreds = CredentialStore.open(tenant.paths.credentialsFile);
  const admin = new AdminService({
    registry: tenantReg,
    workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
    credentials: tenantCreds,
    paths: tenant.paths,
    ownerAccountId: user.userId,
  });

  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    resolveAgent: (uid, agent) => tenantReg.getAgent(agent.agentId)?.enabled ? { revision: 1, catalogRevision: 1, actionIds: [] } : null,
    execution: {
      paths,
      loadAgent: (_p, ref) => (ref.ownerAccountId === user.userId ? tenantReg.getAgent(ref.agentId) : null),
    },
    teamTools: {
      admission: {
        teamsOfFresh: () => tenantReg.listTeams(),
        coordinatedEnabledTeams: () => tenantReg.listTeams().filter(t => t.enabled),
        usableAgents: () => tenantReg.listAgents().filter(a => a.enabled).map(a => ({
          ownerAccountId: user.userId,
          agentId: a.agentId,
          revision: a.revision,
          name: a.displayName,
          access: a.pzoneAccess,
          serviceProfile: a.serviceProfile,
          kind: a.kind,
          enabled: a.enabled,
          callable: { submitTask: true, getTask: true, update: true },
        })) as never,
      },
      grantsFor: (uid, refs) => ({
        groups: [],
        grants: refs.map(ref => ({
          ownerAccountId: ref.ownerAccountId,
          agentId: ref.agentId,
          visible: ref.ownerAccountId === uid,
          ownedByCaller: ref.ownerAccountId === uid,
          groupIds: [],
        })),
      }) as never,
    },
  });

  const principal: McpPrincipal = {
    userId: user.userId,
    displayName: "Alice",
    preset: "management",
    channel: "chat",
    ...(options.operator ? { operator: true as const } : {}),
  };

  const allowHost = options.hostEnv === true;
  const tenantClient = createTenantToolClient({
    workers: null,
    paths,
    allowLocalSkillPath: () => allowHost,
  });

  const platformPort = {
    accounts: rootReg.accounts(),
    admin,
    paths,
    provisionsRoot: root,
    catalogHas: (ref: { ownerAccountId: string; agentId: string }) => tenantReg.getAgent(ref.agentId) !== null,
    onAccountDisabled: () => {},
    onGroupMembersChanged: () => {},
    readSettings: () => readSettings(paths),
    writeSettings: (patch: Record<string, unknown>) => writeSettings(paths, patch as never),
    defaultModel: () => null,
    setDefaultModel: async () => ({ ok: true as const }),
  };

  const makeContext = (override: Partial<ControlContext> = {}): ControlContext => ({
    principal,
    service,
    settingsPaths: tenant.paths,
    platform: platformPort as never,
    ownedAgents: () => tenantReg.listAgents(),
    teams: () => tenantReg.listTeams(),
    allowStdioMcp: allowHost,
    allowLocalSkillPath: allowHost,
    mcpOAuth: {
      start: async (_p, serverId) => ({
        serverId,
        authorizationUrl: "https://auth.example.com/oauth/authorize?state=abc",
        state: "abc",
        expiresAt: Date.now() + 300_000,
      }),
    },
    agents: {
      list: () => [],
      get: (_uid, ref) => {
        const a = ref.ownerAccountId === user.userId ? tenantReg.getAgent(ref.agentId) : null;
        return a === null ? null : {
          ownerAccountId: user.userId, agentId: a.agentId, revision: a.revision, name: a.displayName,
          access: a.pzoneAccess, serviceProfile: a.serviceProfile, kind: a.kind, enabled: a.enabled,
          callable: { submitTask: true, getTask: true, update: true },
        } as never;
      },
    },
    ...override,
  });

  cleanups.push(async () => {
    await service.drain();
    service.close();
    tenantReg.close();
    rootReg.close();
    removeDirForce(rawRoot);
  });

  return { root, paths, userId: user.userId, tenant, tenantReg, tenantCreds, admin, service, principal, tenantClient, makeContext };
}

describe("S4 full control coverage", () => {
  test("add_mcp_server_with_headers collects dynamic secret header fields and update_mcp_server narrows/undoes & widens/confirms", async () => {
    const f = await setupWorld({ hostEnv: true });
    const held = await executeControlTool("add_mcp_server_with_headers", {
      serverId: "hdr-1",
      label: "Header MCP",
      url: "https://mcp.example.com",
      headers: { "x-client": "voxloom" },
      secretHeaderNames: ["x-api-key", "x-tenant-token"],
      readOnly: true,
    }, f.makeContext());
    expect(held.isError).toBe(true);
    const payload = held.payload as { code: string; details: { proposal: { fields: Array<{ name: string; secret: true }> } } };
    expect(payload.code).toBe("confirmation_required");
    expect(payload.details.proposal.fields.map(x => x.name)).toEqual(["header:x-api-key", "header:x-tenant-token"]);

    const applied = await executeControlTool("add_mcp_server_with_headers", {
      serverId: "hdr-1",
      label: "Header MCP",
      url: "https://mcp.example.com",
      headers: { "x-client": "voxloom" },
      secretHeaderNames: ["x-api-key", "x-tenant-token"],
      readOnly: true,
    }, f.makeContext({
      ownerConfirmed: true,
      ownerFields: { "header:x-api-key": "super-secret-hdr-99", "header:x-tenant-token": "tenant-tok-88" },
    }));
    expect(applied.isError).toBe(false);
    expect(JSON.stringify(applied.payload)).not.toContain("super-secret-hdr-99");
    expect(listMcpServers(f.tenant.paths, f.tenantCreds)[0]?.secretHeaderNames).toEqual(["x-api-key", "x-tenant-token"]);

    // Narrowing update is direct and reversible via prior-state undo.
    const prior = await readPriorState("update_mcp_server", {
      serverId: "hdr-1",
      label: "Narrowed Header MCP",
      tools: { allow: ["fetch_doc"], levels: { fetch_doc: "read" } },
    }, { readMcpServer: (id) => f.service.getMcpServer(f.userId, id) });
    expect(prior.kind).toBe("ok");
    if (prior.kind === "ok") {
      expect(prior.prior?.kind).toBe("mcp_server");
    }

    const narrowed = await executeControlTool("update_mcp_server", {
      serverId: "hdr-1",
      label: "Narrowed Header MCP",
      tools: { allow: ["fetch_doc"], levels: { fetch_doc: "read" } },
    }, f.makeContext());
    expect(narrowed.isError).toBe(false);
    expect((narrowed.payload as { label: string }).label).toBe("Narrowed Header MCP");

    if (prior.kind === "ok") {
      const undo = inverseCall("update_mcp_server", { serverId: "hdr-1", label: "Narrowed Header MCP" }, narrowed.payload as Record<string, unknown>, prior.prior);
      expect(undo?.tool).toBe("update_mcp_server");
      const heldUndo = await executeControlTool(undo!.tool, undo!.args, f.makeContext());
      expect(heldUndo.isError).toBe(true);
      expect((heldUndo.payload as { code: string }).code).toBe("confirmation_required");
      const undone = await executeControlTool(undo!.tool, undo!.args, f.makeContext({ ownerConfirmed: true }));
      expect(undone.isError).toBe(false);
      expect(f.service.getMcpServer(f.userId, "hdr-1")?.label).toBe("Header MCP");
    }

    // Widening update waits for confirmation, then applies when confirmed.
    const widenHeld = await executeControlTool("update_mcp_server", { serverId: "hdr-1", readOnly: false }, f.makeContext());
    expect(widenHeld.isError).toBe(true);
    expect((widenHeld.payload as { code: string }).code).toBe("confirmation_required");

    const widenApplied = await executeControlTool("update_mcp_server", { serverId: "hdr-1", readOnly: false }, f.makeContext({ ownerConfirmed: true }));
    expect(widenApplied.isError).toBe(false);
    expect((widenApplied.payload as { readOnly: boolean }).readOnly).toBe(false);

    // start_mcp_oauth works via agent-client & HTTP route too.
    const oauthAdded = await executeControlTool("add_oauth_mcp_server", {
      serverId: "oa-1", label: "OA", url: "https://mcp.example.com",
    }, f.makeContext({ ownerConfirmed: true }));
    expect(oauthAdded.isError).toBe(false);
    const oauthStart = await executeControlTool("start_mcp_oauth", { serverId: "oa-1" }, f.makeContext());
    expect(oauthStart.isError).toBe(false);
    expect((oauthStart.payload as { authorizationUrl: string }).authorizationUrl).toContain("https://auth.example.com");
  });

  test("localPath skill install/inspect/update/detach work in host-env, block symlinks and non-host-env", async () => {
    const f = await setupWorld({ hostEnv: true });
    const skillSrc = join(f.root, "src-skill");
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(join(skillSrc, "SKILL.md"), "---\nname: host-helper\ndescription: Helps inspect files safely\n---\n# Host Helper\nUse read-only checks.\n", "utf8");
    mkdirSync(join(skillSrc, "references"), { recursive: true });
    writeFileSync(join(skillSrc, "references", "guide.md"), "# Guide\nDetails\n", "utf8");

    // Non-host-env tenant client refuses localPath.
    const isolatedClient = createTenantToolClient({ workers: null, paths: f.paths, allowLocalSkillPath: () => false });
    const refused = await isolatedClient.invoke(f.principal, "install_library_skill", { localPath: skillSrc });
    expect(refused.isError).toBe(true);
    expect((refused.payload as { code: string }).code).toBe("unavailable");

    // Host-env proposes with canonicalPath + digests, then installs on confirm.
    const proposalRes = await f.tenantClient.invoke(f.principal, "install_library_skill", { localPath: skillSrc });
    expect(proposalRes.isError).toBe(true);
    const proposal = (proposalRes.payload as { details: { proposal: { args: Record<string, unknown> } } }).details.proposal;
    const confirmed = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "install_library_skill", proposal.args);
    expect(confirmed.isError).toBe(false);

    // Symlink in localPath is rejected cleanly.
    const symDir = join(f.root, "sym-skill");
    mkdirSync(symDir, { recursive: true });
    writeFileSync(join(symDir, "SKILL.md"), "---\nname: sym-skill\ndescription: Sym test\n---\n", "utf8");
    symlinkSync(join(skillSrc, "references", "guide.md"), join(symDir, "link.md"));
    const symRes = await f.tenantClient.invoke(f.principal, "install_library_skill", { localPath: symDir });
    expect(symRes.isError).toBe(true);

    // inspect_library_skill returns bounded SKILL.md and relative files without leaking host paths.
    const inspected = await f.tenantClient.invoke(f.principal, "inspect_library_skill", { name: "host-helper" });
    expect(inspected.isError).toBe(false);
    expect((inspected.payload as { files: string[]; skillMarkdown: string }).files).toContain("SKILL.md");
    expect((inspected.payload as { skillMarkdown: string }).skillMarkdown).toContain("Host Helper");
    expect(JSON.stringify(inspected.payload)).not.toContain(f.root);

    // Update skill from stored localPath provenance after editing SKILL.md.
    writeFileSync(join(skillSrc, "SKILL.md"), "---\nname: host-helper\ndescription: Helps inspect files v2\n---\n# Host Helper v2\n", "utf8");
    const updProp = await f.tenantClient.invoke(f.principal, "update_library_skill", { name: "host-helper" });
    expect(updProp.isError).toBe(true);
    const updArgs = (updProp.payload as { details: { proposal: { args: Record<string, unknown> } } }).details.proposal.args;
    const updDone = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "update_library_skill", updArgs);
    expect(updDone.isError).toBe(false);

    // Create Agent, attach skill, then detach_agent_skills cleanly.
    const agent = f.admin.createAgent({ displayName: "Skilled Agent", modelId: "m1" });
    const ref = `${f.userId}/${agent.agentId}`;
    const attachProp = await f.tenantClient.invoke(f.principal, "attach_agent_skills", { ref, expectedRevision: agent.revision, skills: ["host-helper"] });
    const attachArgs = (attachProp.payload as { details: { proposal: { args: Record<string, unknown> } } }).details.proposal.args;
    const attached = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "attach_agent_skills", attachArgs);
    expect(attached.isError).toBe(false);
    const revAfterAttach = (attached.payload as { revision: number }).revision;

    const detached = await f.tenantClient.invoke(f.principal, "detach_agent_skills", { ref, expectedRevision: revAfterAttach, skills: ["host-helper"] });
    expect(detached.isError).toBe(false);
    expect((detached.payload as { detached: string[]; skills: string[] })).toMatchObject({ detached: ["host-helper"], skills: [] });
  });

  test("schedules CRUD + run_schedule_now + agent revisions + opened fields + teams CRUD + operator integrations/policies", async () => {
    const f = await setupWorld({ hostEnv: true, operator: true });
    const a1 = f.admin.createAgent({ displayName: "Worker One", modelId: "m1", instructions: "Initial instructions", serviceProfile: { portrait: "engineering", specialty: "Ops", tagline: "Ops", intro: "Does ops", example: "Check", strengths: ["ops"], whenToCall: "When ops needed", notFor: "", examples: [], cardFacts: "profile" } });
    const a2 = f.admin.createAgent({ displayName: "Worker Two", modelId: "m1", serviceProfile: { portrait: "research", specialty: "QA", tagline: "QA", intro: "Does QA", example: "Test", strengths: ["qa"], whenToCall: "When QA needed", notFor: "", examples: [], cardFacts: "profile" } });
    const ref1 = `${f.userId}/${a1.agentId}`;
    const ref2 = `${f.userId}/${a2.agentId}`;

    // Opened fields on update_agent (limits/continuousTask/a2aPublished accepted -> confirmation_required with items) + list/restore_agent_revision
    const confirmNeeded = await f.tenantClient.invoke(f.principal, "update_agent", {
      ref: ref1,
      expectedRevision: a1.revision,
      limits: { maxConcurrentTasks: 3, maxTaskRuntimeSeconds: 120 },
      continuousTask: { enabled: true },
      a2aPublished: true,
    });
    expect(confirmNeeded.isError).toBe(true);
    expect((confirmNeeded.payload as { code: string }).code).toBe("confirmation_required");
    const items = (confirmNeeded.payload as { details: { items: Array<{ key: string }> } }).details.items;
    expect(items.length).toBeGreaterThanOrEqual(2);
    const { agent: updatedAgent } = f.admin.applyAgentAssistantPatch({
      agentId: a1.agentId,
      expectedRevision: a1.revision,
      patch: {
        limits: { maxConcurrentTasks: 3, maxTaskRuntimeSeconds: 120 },
        continuousTask: { enabled: true },
        a2aPublished: true,
      },
      acknowledged: items.map(item => item.key),
      source: "assistant",
      actor: f.userId,
    });
    const rev2 = updatedAgent.revision;
    const revs = await f.tenantClient.invoke(f.principal, "list_agent_revisions", { ref: ref1 });
    expect(revs.isError).toBe(false);
    expect((revs.payload as { revisions: Array<{ revision: number }> }).revisions.length).toBeGreaterThanOrEqual(2);

    const restoreProp = await f.tenantClient.invoke(f.principal, "restore_agent_revision", { ref: ref1, revision: 1, expectedRevision: rev2 });
    expect(restoreProp.isError).toBe(true);
    expect((restoreProp.payload as { code: string }).code).toBe("confirmation_required");
    const restored = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "restore_agent_revision", { ref: ref1, revision: 1, expectedRevision: rev2 });
    expect(restored.isError).toBe(false);
    expect(f.admin.agent(a1.agentId).continuousTask.enabled).toBe(false);

    // Schedules: create (confirm, defaults to agent_thread), list, update (prior+undo), pause<->resume, run_schedule_now, delete
    const schedSpec = { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" };
    const schedHeld = await executeControlTool("create_schedule", { ref: ref1, message: "每日巡检", schedule: schedSpec }, f.makeContext());
    expect(schedHeld.isError).toBe(true);
    const schedCreated = await executeControlTool("create_schedule", { ref: ref1, message: "每日巡检", schedule: schedSpec }, f.makeContext({ ownerConfirmed: true }));
    expect(schedCreated.isError).toBe(false);
    const createdSched = schedCreated.payload as { scheduleId: string; revision: number; destination: { kind: string; conversationId?: string } };
    expect(createdSched.destination.kind).toBe("agent_thread");

    const listedSched = await executeControlTool("list_schedules", { agentId: a1.agentId }, f.makeContext());
    expect((listedSched.payload as { schedules: unknown[] }).schedules).toHaveLength(1);

    const schedPrior = await readPriorState("update_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: createdSched.revision, message: "改后指令" }, {
      readSchedule: (id) => f.service.schedules().get(f.userId, id),
    });
    expect(schedPrior.kind).toBe("ok");
    const schedUpdated = await executeControlTool("update_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: createdSched.revision, message: "改后指令" }, f.makeContext());
    expect(schedUpdated.isError).toBe(false);
    const updRev = (schedUpdated.payload as { revision: number }).revision;
    if (schedPrior.kind === "ok") {
      const schedUndo = inverseCall("update_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: createdSched.revision, message: "改后指令" }, schedUpdated.payload as Record<string, unknown>, schedPrior.prior);
      expect(schedUndo?.tool).toBe("update_schedule");
      const undone = await executeControlTool(schedUndo!.tool, schedUndo!.args, f.makeContext());
      expect((undone.payload as { message: string }).message).toBe("每日巡检");
    }

    const paused = await executeControlTool("pause_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: updRev + 1 }, f.makeContext());
    expect((paused.payload as { enabled: boolean }).enabled).toBe(false);
    const pauseRev = (paused.payload as { revision: number }).revision;
    const resumed = await executeControlTool("resume_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: pauseRev }, f.makeContext());
    expect((resumed.payload as { enabled: boolean }).enabled).toBe(true);
    const resRev = (resumed.payload as { revision: number }).revision;

    const runNow = await executeControlTool("run_schedule_now", { scheduleId: createdSched.scheduleId }, f.makeContext({ ownerConfirmed: true }));
    expect(runNow.isError).toBe(false);
    const runTaskId = (runNow.payload as { taskId: string }).taskId;

    // list_agent_runs & get_run_summary read owned Agent runs cleanly.
    const runsList = await executeControlTool("list_agent_runs", { agentId: a1.agentId, limit: 10 }, f.makeContext());
    expect((runsList.payload as { runs: Array<{ taskId: string }> }).runs.some(r => r.taskId === runTaskId)).toBe(true);
    const runSummary = await executeControlTool("get_run_summary", { taskId: runTaskId }, f.makeContext());
    expect((runSummary.payload as { taskId: string; agentRef: string }).agentRef).toBe(ref1);

    const deletedSched = await executeControlTool("delete_schedule", { scheduleId: createdSched.scheduleId, expectedRevision: resRev }, f.makeContext({ ownerConfirmed: true }));
    expect(deletedSched.isError).toBe(false);

    // Teams CRUD + check_team
    const createdTeam = await f.tenantClient.invoke(f.principal, "create_team", {
      name: "Quality Team",
      coordinator: ref1,
      members: [{ ref: ref2, role: "reviewer" }],
      policy: { restrictCalls: true, allowMemberToMember: false },
    });
    expect(createdTeam.isError).toBe(false);
    const teamId = (createdTeam.payload as { teamId: string }).teamId;
    const teamRev = (createdTeam.payload as { revision: number }).revision;

    const checkedTeam = await executeControlTool("check_team", { teamId }, f.makeContext());
    expect(checkedTeam.isError).toBe(false);
    expect((checkedTeam.payload as { status: string }).status).toBe("ready");

    // Widening team policy asks for confirm; confirmed applies.
    const teamWidenHeld = await f.tenantClient.invoke(f.principal, "update_team", {
      teamId,
      expectedRevision: teamRev,
      policy: { allowMemberToMember: true },
    });
    expect(teamWidenHeld.isError).toBe(true);
    expect((teamWidenHeld.payload as { code: string }).code).toBe("confirmation_required");

    const teamWidened = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "update_team", {
      teamId,
      expectedRevision: teamRev,
      policy: { allowMemberToMember: true },
    });
    expect(teamWidened.isError).toBe(false);
    const teamDel = await f.tenantClient.invoke({ ...f.principal, ownerConfirmed: true }, "delete_team", {
      teamId,
      expectedRevision: (teamWidened.payload as { revision: number }).revision,
    });
    expect(teamDel.isError).toBe(false);

    // Operator integrations & platform policies
    const intHeld = await executeControlTool("set_integration_key", { provider: "brave" }, f.makeContext());
    expect(intHeld.isError).toBe(true);
    expect((intHeld.payload as { details: { proposal: { fields: Array<{ name: string }> } } }).details.proposal.fields.map(x => x.name)).toEqual(["apiKey"]);

    const intApplied = await executeControlTool("set_integration_key", { provider: "brave" }, f.makeContext({
      ownerConfirmed: true,
      ownerFields: { apiKey: "BSA-brave-secret-key-123" },
    }));
    expect(intApplied.isError).toBe(false);
    expect((intApplied.payload as { braveApiKeyConfigured: boolean }).braveApiKeyConfigured).toBe(true);
    expect(JSON.stringify(intApplied.payload)).not.toContain("BSA-brave-secret-key-123");
    expect(readAccountIntegrationSettings(f.paths).braveApiKeyConfigured).toBe(true);

    const webSet = await executeControlTool("set_web_access", { enabled: true }, f.makeContext());
    expect((webSet.payload as { webAccessEnabled: boolean }).webAccessEnabled).toBe(true);
    const gitConfirmed = await executeControlTool("set_git_hosts", { hosts: ["github.com", "gitlab.com"] }, f.makeContext({ ownerConfirmed: true }));
    expect((gitConfirmed.payload as { gitHosts: string[] }).gitHosts).toEqual(["github.com", "gitlab.com"]);
    const sandboxConfirmed = await executeControlTool("set_workspace_write_without_sandbox", { enabled: true }, f.makeContext({ ownerConfirmed: true }));
    expect((sandboxConfirmed.payload as { workspaceWriteWithoutSandbox: boolean }).workspaceWriteWithoutSandbox).toBe(true);

    const integView = await executeControlTool("get_integrations", {}, f.makeContext());
    expect(integView.payload).toMatchObject({
      braveApiKeyConfigured: true,
      webAccessEnabled: true,
      gitHosts: ["github.com", "gitlab.com"],
      workspaceWriteWithoutSandbox: true,
    });
  });

  test("product-turn exposes bot-designer & S4 capabilities and agent-client SDK 1.4.12 calls mcpOAuth endpoints", async () => {
    expect(isVoxloomProductTurn("帮我设计一个 bot")).toBe(true);
    expect(isVoxloomProductTurn("使用 bot-designer 审查团队")).toBe(true);
    expect(isVoxloomProductTurn("定时器电路怎么画")).toBe(false);
    const botDesignerSkill = readFileSync(join(process.cwd(), "skills", "bot-designer", "SKILL.md"), "utf8");
    expect(botDesignerSkill).toContain("bot-designer");
    expect(botDesignerSkill).toContain("test_agent");
    expect(botDesignerSkill).toContain("dry_run");
    expect(changeTool("create_schedule")?.name).toBe("create_schedule");
    expect(changeTool("create_team")?.name).toBe("create_team");

    const f = await setupWorld();
    const api = new AgentApiHttp({
      authenticate: () => ({ userId: f.userId, displayName: "Alice", preset: "management" }),
      service: f.service,
      context: () => f.makeContext(),
      mcpOAuth: {
        start: async (_p, serverId) => ({ serverId, authorizationUrl: "https://auth.example.com/start", state: "st1", expiresAt: 999999 }),
        status: (_p, serverId) => ({ serverId, status: "completed", configured: true }),
      },
    });
    const client = createAgentClient({
      origin: "http://localhost",
      token: "vlu_test",
      fetch: ((input: string | URL | Request, init?: RequestInit) => api.handle(input instanceof Request ? input : new Request(String(input), init))) as unknown as typeof fetch,
    });
    const meta = await client.meta();
    expect(supportsMcpOAuth(meta)).toBe(true);
    expect((await client.startMcpOAuth!("oa1")).authorizationUrl).toBe("https://auth.example.com/start");
    expect(await client.mcpOAuthStatus!("oa1")).toEqual({ serverId: "oa1", status: "completed", configured: true });
  });
});
