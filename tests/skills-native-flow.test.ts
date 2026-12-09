// Regression & feature tests for the native App-level Skills & MCP flows:
// 1. Screenshot regression: ownerInteractive chat runs never pre-set ownerConfirmed on two-phase skill tools (no spurious skill_changed).
// 2. Cross-agent skill management: install_agent_skill, list_agent_skills, remove_agent_skill, attach_agent_skills digest upgrade, multi-skill library update.
// 3. Personal host-env worker environment & default/custom skillSourceHosts + GitLab URL parsing.
// 4. Agent API routes: GET /skills/:name, GET /agents/:owner/:agent/skills, GET /mcp-servers, POST /mcp-servers/:id/test, GET /skill-source-hosts, Vivarium ref=library, and host_skills.install remote collections.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { accountWorkerEnvironment, prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { AgentApiError } from "../src/agents/api/contract.ts";
import { AgentApiHttp, type AgentApiMcpServerSummary, type AgentApiOptions } from "../src/agents/api/http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_SKILL_SOURCE_HOSTS, readSettings, writeSettings } from "../src/config/settings.ts";
import type { ControlPrincipal } from "../src/control/catalog.ts";
import type { ControlProposal } from "../src/control/execute.ts";
import { executeOperatorTool, type PlatformPort } from "../src/control/operator-tools.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";
import { executeTenantTool } from "../src/control/tenant-tools.ts";
import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { AgentSkillManagerService } from "../src/skills/agent-skill-manager.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { resolveSkillLink } from "../src/skills/skill-link.ts";
import { VivariumMarketplace } from "../src/skills/vivarium-marketplace.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const OWNER = "alice";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn(); } catch { /* best effort */ }
  }
});

const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function writeSkill(parent: string, name: string, body = `Instructions for ${name}`): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
  return dir;
}

function makeSkillCollection(names: string[], version = "v1"): string {
  const dir = tmp("skill-collection-");
  for (const name of names) {
    writeSkill(join(dir, "skills"), name, `Version ${version} body for ${name}`);
  }
  return dir;
}

function fixture() {
  const root = tmp("skills-native-");
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  const admin = new AdminService({
    registry,
    paths,
    ownerAccountId: OWNER,
    workspaces: new WorkspaceManager(paths.workspacesDir),
    credentials,
  });
  const library = SkillLibrary.open(paths.root);
  const agentA = admin.createAgent({ displayName: "Dazongguan", modelId: "test:model", instructions: "Coordinator." } as never);
  const agentB = admin.createAgent({ displayName: "WorkerB", modelId: "test:model", instructions: "Specialist." } as never);
  const deps = { admin, accounts: registry.accounts(), ownerAccountId: OWNER, provisionsRoot: root, allowLocalSkillPath: true };
  const principal: ControlPrincipal = { userId: OWNER, displayName: "Alice", preset: "management", channel: "app", allowLocalSkillPath: true };
  const refA = `${OWNER}/${agentA.agentId}`;
  const refB = `${OWNER}/${agentB.agentId}`;
  const call = (name: string, args: Record<string, unknown>, over: Partial<ControlPrincipal> = {}) =>
    executeTenantTool(name, args, { ...principal, ...over }, deps);
  return { root, paths, registry, credentials, admin, library, agentA, agentB, refA, refB, deps, principal, call };
}

const payload = (outcome: { payload: unknown }) => outcome.payload as Record<string, any>;

describe("screenshot regression: ownerInteractive admin-port never pre-confirms two-phase skill tools", () => {
  test("install_library_skill, install_agent_skill and remove_agent_skill propose frozen digests instead of failing with skill_changed", async () => {
    const f = fixture();
    const collection = makeSkillCollection(["pstack-tdd", "pstack-teach", "setup-pstack"]);
    const tenant: TenantToolClient = {
      invoke: (p, name, args) => executeTenantTool(name, args, p, f.deps),
    };
    const proposals: ControlProposal[] = [];
    const port = createAdminPort({
      principal: { userId: OWNER, displayName: "Alice", preset: "management", channel: "chat", allowLocalSkillPath: true },
      context: () => ({ allowLocalSkillPath: true }) as never,
      tenant,
      currentAgent: { ownerAccountId: OWNER, agentId: f.agentA.agentId },
      usable: async () => true,
      ownerInteractive: true,
      confirm: async () => ({ status: "applied" }),
      proposeControl: async (proposal) => {
        proposals.push(proposal);
        // Simulate owner approving the proposal: parent executes the frozen args with ownerConfirmed: true.
        const applied = await tenant.invoke(
          { userId: OWNER, displayName: "Alice", preset: "management", channel: "chat", allowLocalSkillPath: true, ownerConfirmed: true },
          proposal.tool,
          proposal.args,
        );
        if (applied.isError) return { status: "failed", failureCode: String(payload(applied).code ?? "unknown") };
        return { status: "applied" };
      },
      receipt: () => {},
    });
    const ctx = () => ({ signal: new AbortController().signal, deadlineAt: null });

    // 1. Multi-skill install_library_skill via localPath (exact scenario from screenshot!)
    const libRes = await port.invoke("install_library_skill", { localPath: collection }, ctx());
    expect(libRes.ok).toBe(true);
    expect(proposals.map(p => p.tool)).toEqual(["install_library_skill"]);
    expect(Object.keys(proposals[0]!.args.libraryDigests as Record<string, string>).sort()).toEqual(["pstack-tdd", "pstack-teach", "setup-pstack"]);
    expect(f.library.list().map(s => s.name).sort()).toEqual(["pstack-tdd", "pstack-teach", "setup-pstack"]);

    // 2. install_agent_skill (agent A installs a skill onto agent B) also proposes cleanly without skill_changed.
    const extraDir = makeSkillCollection(["debug-helper"]);
    const crossRes = await port.invoke("install_agent_skill", { ref: f.refB, localPath: extraDir, enable: true }, ctx());
    expect(crossRes.ok).toBe(true);
    expect(proposals[1]!.tool).toBe("install_agent_skill");
    expect(f.admin.agent(f.agentB.agentId).skills.map(s => s.name)).toContain("debug-helper");

    // 3. remove_agent_skill (invoked through `invoke` meta-tool since firstClass is false) proposes and executes cleanly.
    const rmRes = await port.invoke("invoke", { tool: "remove_agent_skill", args: { ref: f.refB, name: "debug-helper" } }, ctx());
    expect(rmRes.ok).toBe(true);
    expect(proposals[2]!.tool).toBe("remove_agent_skill");
    expect(f.admin.agent(f.agentB.agentId).skills.map(s => s.name)).not.toContain("debug-helper");

    // 4. Meanwhile non-instructions update_agent STILL applies directly under ownerInteractive without a proposal!
    const updRes = await port.invoke("update_agent", { ref: f.refB, expectedRevision: f.admin.agent(f.agentB.agentId).revision, name: "WorkerB-Renamed" }, ctx());
    expect(updRes.ok).toBe(true);
    expect(proposals).toHaveLength(3);
    expect(f.admin.agent(f.agentB.agentId).displayName).toBe("WorkerB-Renamed");
  });
});

describe("cross-agent skill management & library upgrade edge cases", () => {
  test("install_agent_skill supports localPath and fromAgent; list_agent_skills reports shadow state with no path leaks; remove_agent_skill restores library inheritance", async () => {
    const f = fixture();
    const collection = makeSkillCollection(["pstack-tdd", "pstack-teach"], "v1");

    // Install collection onto Agent A via two-phase install_agent_skill
    const p1 = await f.call("install_agent_skill", { ref: f.refA, localPath: collection, enable: true });
    expect(p1.isError).toBe(true);
    expect(payload(p1).code).toBe("confirmation_required");
    const appliedA = await f.call("install_agent_skill", payload(p1).details.proposal.args, { ownerConfirmed: true });
    expect(appliedA.isError).toBe(false);
    expect(payload(appliedA).installed.map((s: { name: string }) => s.name).sort()).toEqual(["pstack-tdd", "pstack-teach"]);
    expect((payload(appliedA).skills as string[]).sort()).toEqual(["pstack-tdd", "pstack-teach"]);

    // Copy one skill from Agent A to Agent B using fromAgent
    const pCopy = await f.call("install_agent_skill", { ref: f.refB, fromAgent: { ref: f.refA, skill: "pstack-tdd" }, enable: true });
    expect(payload(pCopy).code).toBe("confirmation_required");
    const copiedB = await f.call("install_agent_skill", payload(pCopy).details.proposal.args, { ownerConfirmed: true });
    expect(copiedB.isError).toBe(false);
    expect(f.admin.agent(f.agentB.agentId).skills.map(s => s.name)).toEqual(["pstack-tdd"]);

    // Install a newer version of pstack-tdd into the account library
    const v2Dir = makeSkillCollection(["pstack-tdd"], "v2");
    f.library.install({ kind: "path", path: join(v2Dir, "skills", "pstack-tdd") }, { actor: OWNER });

    // list_agent_skills on Agent B shows pstack-tdd is shadowing the library with a different digest, and leaks zero paths!
    const listedB = await f.call("list_agent_skills", { ref: f.refB });
    expect(listedB.isError).toBe(false);
    const bodyB = payload(listedB);
    expect(bodyB.installed).toHaveLength(1);
    expect(bodyB.installed[0]).toMatchObject({ name: "pstack-tdd", enabled: true, shadowsLibrary: true, libraryDigestDiffers: true });
    expect(bodyB.library).toEqual([expect.objectContaining({ name: "pstack-tdd", active: false, shadowedByAgent: true })]);
    expect(JSON.stringify(bodyB)).not.toContain(f.root);
    expect(JSON.stringify(bodyB)).not.toContain(tmpdir());

    // attach_agent_skills with an outdated private copy upgrades cleanly (using force: true) without duplicate entries
    const pUpgrade = await f.call("attach_agent_skills", { ref: f.refB, expectedRevision: f.admin.agent(f.agentB.agentId).revision, skills: ["pstack-tdd"] });
    expect(payload(pUpgrade).code).toBe("confirmation_required");
    const upgraded = await f.call("attach_agent_skills", payload(pUpgrade).details.proposal.args, { ownerConfirmed: true });
    expect(upgraded.isError).toBe(false);
    expect(f.admin.agent(f.agentB.agentId).skills).toHaveLength(1);
    expect(f.admin.agent(f.agentB.agentId).skills[0]!.digest).toBe(f.library.list().find(s => s.name === "pstack-tdd")!.digest);

    // After upgrade, libraryDigestDiffers is false
    const listedAfterUpgrade = payload(await f.call("list_agent_skills", { ref: f.refB }));
    expect(listedAfterUpgrade.installed[0]).toMatchObject({ name: "pstack-tdd", shadowsLibrary: true, libraryDigestDiffers: false });

    // remove_agent_skill detaches and deletes the private copy so library inheritance resumes cleanly
    const pRemove = await f.call("remove_agent_skill", { ref: f.refB, name: "pstack-tdd" });
    expect(payload(pRemove).code).toBe("confirmation_required");
    const removed = await f.call("remove_agent_skill", payload(pRemove).details.proposal.args, { ownerConfirmed: true });
    expect(removed.isError).toBe(false);
    const listedAfterRemove = payload(await f.call("list_agent_skills", { ref: f.refB }));
    expect(listedAfterRemove.installed).toEqual([]);
    expect(listedAfterRemove.enabled).toEqual([]);
    expect(listedAfterRemove.library).toEqual([expect.objectContaining({ name: "pstack-tdd", active: true, shadowedByAgent: false })]);
  });

  test("attach_agent_skills returns unchanged only when both name AND digest match", async () => {
    const f = fixture();
    const v1 = makeSkillCollection(["lint"], "v1");
    f.library.install({ kind: "path", path: join(v1, "skills", "lint") }, { actor: OWNER });
    const p1 = await f.call("attach_agent_skills", { ref: f.refA, expectedRevision: 1, skills: ["lint"] });
    await f.call("attach_agent_skills", payload(p1).details.proposal.args, { ownerConfirmed: true });

    // Same digest -> unchanged
    const same = await f.call("attach_agent_skills", { ref: f.refA, expectedRevision: 2, skills: ["lint"] });
    expect(same.isError).toBe(false);
    expect(payload(same).unchanged).toBe(true);

    // Update library -> different digest -> proposes upgrade instead of saying unchanged
    const v2 = makeSkillCollection(["lint"], "v2");
    f.library.install({ kind: "path", path: join(v2, "skills", "lint") }, { actor: OWNER, force: true });
    const diff = await f.call("attach_agent_skills", { ref: f.refA, expectedRevision: 2, skills: ["lint"] });
    expect(diff.isError).toBe(true);
    expect(payload(diff).code).toBe("confirmation_required");
  });

  test("update_library_skill works on a multi-skill collection installed from a local folder", async () => {
    const f = fixture();
    const collection = makeSkillCollection(["pack-one", "pack-two"], "v1");
    const pInstall = await f.call("install_library_skill", { localPath: collection });
    const resInstall = await f.call("install_library_skill", payload(pInstall).details.proposal.args, { ownerConfirmed: true });
    expect(resInstall.isError).toBe(false);
    const oldDigest = f.library.list().find(s => s.name === "pack-one")!.digest;

    // Modify pack-one inside the collection directory and run update_library_skill
    writeSkill(join(collection, "skills"), "pack-one", "Updated v2 body for pack-one");
    const pUpd = await f.call("update_library_skill", { name: "pack-one" });
    expect(pUpd.isError).toBe(true);
    expect(payload(pUpd).code).toBe("confirmation_required");
    const resUpd = await f.call("update_library_skill", payload(pUpd).details.proposal.args, { ownerConfirmed: true });
    expect(resUpd.isError).toBe(false);
    expect(f.library.list().find(s => s.name === "pack-one")!.digest).not.toBe(oldDigest);
  });

  test("host_skills.install accepts a remote multi-skill collection (git provenance) and installs all skills atomically", async () => {
    const f = fixture();
    const bundleDir = makeSkillCollection(["alpha-skill", "beta-skill"]);
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: {
        async resolve({ source }) {
          return { path: bundleDir, provenance: { kind: "git", source } };
        },
      },
    });
    const res = await manager.invoke(
      {
        subject_id: f.agentA.agentId,
        subject_revision: f.agentA.revision,
        session_id: "sess-1",
        run_id: "run-1",
        call_id: "call-1",
        signal: new AbortController().signal,
      },
      "install",
      { source: "https://github.com/org/plugin-repo", enable: true },
    );
    expect((res.installed as Array<{ name: string }>).map(s => s.name).sort()).toEqual(["alpha-skill", "beta-skill"]);
    expect(res.enabled).toBe(true);
    expect(f.registry.getAgent(f.agentA.agentId)!.skills.map(s => s.name).sort()).toEqual(["alpha-skill", "beta-skill"]);
  });
});

describe("personal host-env worker environment, default hosts & GitLab link parsing", () => {
  test("accountWorkerEnvironment passes SSH/TLS/proxy vars only when hostEnv is true and account sandbox is off", () => {
    const root = tmp("worker-env-");
    const paths = resolvePaths(root);
    const layout = prepareAccountTenant(paths, "11111111-1111-4111-8111-111111111111");
    const saved = {
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HOME: process.env.HOME,
      VOXLOOM_ACCOUNT_SANDBOX: process.env.VOXLOOM_ACCOUNT_SANDBOX,
    };
    try {
      process.env.SSH_AUTH_SOCK = "/tmp/fake-ssh.sock";
      process.env.GIT_SSL_CAINFO = "/etc/ssl/corp-ca.pem";
      process.env.HTTPS_PROXY = "http://proxy.corp:8080";
      process.env.HOME = "/Users/developer";
      delete process.env.VOXLOOM_ACCOUNT_SANDBOX;

      const isolated = accountWorkerEnvironment(layout);
      expect(isolated.SSH_AUTH_SOCK).toBeUndefined();
      expect(isolated.GIT_SSL_CAINFO).toBeUndefined();
      expect(isolated.HTTPS_PROXY).toBeUndefined();
      expect(isolated.VOXLOOM_HOST_ENV_WORKER).toBeUndefined();
      expect(isolated.VOXLOOM_HOST_HOME).toBeUndefined();

      const hostEnv = accountWorkerEnvironment(layout, { hostEnv: true });
      expect(hostEnv.SSH_AUTH_SOCK).toBe("/tmp/fake-ssh.sock");
      expect(hostEnv.GIT_SSL_CAINFO).toBe("/etc/ssl/corp-ca.pem");
      expect(hostEnv.HTTPS_PROXY).toBe("http://proxy.corp:8080");
      expect(hostEnv.VOXLOOM_HOST_ENV_WORKER).toBe("1");
      expect(hostEnv.VOXLOOM_HOST_HOME).toBe("/Users/developer");

      // Sandboxed mode MUST remain isolated even if hostEnv: true was passed.
      process.env.VOXLOOM_ACCOUNT_SANDBOX = "1";
      const sandboxed = accountWorkerEnvironment(layout, { hostEnv: true });
      expect(sandboxed.SSH_AUTH_SOCK).toBeUndefined();
      expect(sandboxed.VOXLOOM_HOST_ENV_WORKER).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("DEFAULT_SKILL_SOURCE_HOSTS includes internal GitLab hosts and resolveSkillLink handles generic GitLab tree URLs & SSH URLs", async () => {
    expect(DEFAULT_SKILL_SOURCE_HOSTS).toContain("gitlab.alibaba-inc.com");
    expect(DEFAULT_SKILL_SOURCE_HOSTS).toContain("gitlab-sp.alibaba-inc.com");

    const ssh = await resolveSkillLink(
      { source: "git@gitlab-sp.alibaba-inc.com:luoti.mj/vivarium", subdirectory: "plugins/pstack/skills" },
      { allowedHosts: [...DEFAULT_SKILL_SOURCE_HOSTS] },
    );
    expect(ssh).toMatchObject({ kind: "git", repo: "git@gitlab-sp.alibaba-inc.com:luoti.mj/vivarium", subdirectory: "plugins/pstack/skills" });

    const tree = await resolveSkillLink(
      { source: "https://gitlab-sp.alibaba-inc.com/luoti.mj/vivarium/-/tree/main/plugins/pstack/skills" },
      { allowedHosts: [...DEFAULT_SKILL_SOURCE_HOSTS], listRemoteRefs: async () => ["main"] },
    );
    expect(tree).toMatchObject({
      kind: "git",
      repo: "https://gitlab-sp.alibaba-inc.com/luoti.mj/vivarium.git",
      ref: "main",
      subdirectory: "plugins/pstack/skills",
    });

    // Custom operator-allowed GitLab host works identically!
    const custom = await resolveSkillLink(
      { source: "https://git.custom.example/team/repo/-/tree/dev/skills/demo" },
      { allowedHosts: ["git.custom.example"], listRemoteRefs: async () => ["dev"] },
    );
    expect(custom).toMatchObject({
      kind: "git",
      repo: "https://git.custom.example/team/repo.git",
      ref: "dev",
      subdirectory: "skills/demo",
    });
  });

  test("operator tool set_skill_source_hosts proposes and updates platform settings", async () => {
    const f = fixture();
    const platform = {
      readSettings: () => readSettings(f.paths),
      writeSettings: (patch: Parameters<typeof writeSettings>[1]) => writeSettings(f.paths, patch),
    } as unknown as PlatformPort;
    const opPrincipal: ControlPrincipal = { userId: OWNER, displayName: "Alice", preset: "management", channel: "app", operator: true };
    const nextHosts = [...DEFAULT_SKILL_SOURCE_HOSTS, "git.internal.corp"];

    const proposed = await executeOperatorTool("set_skill_source_hosts", { hosts: nextHosts }, opPrincipal, platform);
    expect(proposed.isError).toBe(true);
    expect(payload(proposed).code).toBe("confirmation_required");

    const applied = await executeOperatorTool("set_skill_source_hosts", payload(proposed).details.proposal.args, opPrincipal, platform, { ownerConfirmed: true });
    expect(applied.isError).toBe(false);
    expect(readSettings(f.paths).skillSourceHosts).toContain("git.internal.corp");
  });
});

describe("Agent API native Skills & MCP endpoints + Vivarium library target", () => {
  test("GET /skills/:name, GET /agents/:owner/:agent/skills, GET /mcp-servers, POST /mcp-servers/:id/test, GET /skill-source-hosts, and /marketplace/skills ref=library", async () => {
    const f = fixture();
    const ownerUuid = "11111111-1111-4111-8111-111111111111";
    const tenantLayout = prepareAccountTenant(f.paths, ownerUuid);
    writeSettings(tenantLayout.paths, {
      mcpServers: [{
        serverId: "github-mcp",
        label: "GitHub MCP",
        transport: "streamable-http",
        url: "https://api.githubcopilot.com/mcp",
        readOnly: true,
        timeoutMs: 15_000,
        allowPrivate: false,
        createdAt: new Date().toISOString(),
      }],
    });
    const skillDir = makeSkillCollection(["pstack-tdd"]);
    f.library.install({ kind: "path", path: join(skillDir, "skills", "pstack-tdd") }, { actor: ownerUuid });

    // Create a local Vivarium git repository to test ref=library end-to-end
    const marketSource = tmp("vivarium-lib-src-");
    const git = (...args: string[]) => execFileSync("git", ["-C", marketSource, ...args], { stdio: "pipe" });
    git("init");
    const pkgSkillDir = join(marketSource, "plugin", "skills", "market-lib-skill");
    mkdirSync(pkgSkillDir, { recursive: true });
    writeFileSync(join(pkgSkillDir, "SKILL.md"), "---\nname: market-lib-skill\ndescription: Library market skill\n---\nMarket body\n");
    writeFileSync(join(marketSource, "catalog.json"), JSON.stringify({
      schemaVersion: 1,
      packages: [{
        packageId: "market-pack",
        kind: "plugin",
        version: "1.0.0",
        path: "plugin",
        description: "Library test plugin",
        components: ["skills"],
        entries: [{
          entryId: "market-lib-skill",
          kind: "skill",
          installPath: "skills/market-lib-skill/SKILL.md",
          path: "plugin/skills/market-lib-skill/SKILL.md",
          description: "Library market skill",
          taskWords: ["library"],
        }],
      }],
    }));
    git("add", ".");
    git("-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "v1");
    const marketplace = new VivariumMarketplace(marketSource, join(f.root, "market-cache"));

    // Wire PersonalToolsService + AgentApiHttp
    const tenantDeps = { ...f.deps, ownerAccountId: ownerUuid };
    const tenant: TenantToolClient = {
      invoke: (p, name, args) => executeTenantTool(name, args, p, tenantDeps),
    };
    const service = new PersonalToolsService({
      platformRoot: f.root,
      isUserEnabled: () => true,
      resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
      execution: {
        paths: f.paths,
        mcp: {
          tools: async () => ({
            ok: true as const,
            server: { serverId: "github-mcp", label: "GitHub MCP", readOnly: true },
            tools: [
              { name: "read_doc", level: "read", levelSource: "server", description: "Read a document" },
              { name: "search_doc", level: "read", levelSource: "server", description: "Search documents" },
            ],
          }),
        },
      } as never,
    });
    cleanups.push(() => service.close());
    service.setAdmin({
      tenant,
      context: (p) => ({
        principal: p,
        service,
        agents: { list: () => [], get: () => null },
        ownedAgents: () => f.admin.listAgents(),
      }) as never,
    });

    const mcpRows: AgentApiMcpServerSummary[] = [{
      serverId: "github-mcp",
      label: "GitHub MCP",
      transport: "streamable-http",
      authKind: "bearer",
      readOnly: true,
      trusted: false,
      timeoutMs: 15000,
      credentialConfigured: true,
      hasCredentials: true,
      mountedAgents: [`${ownerUuid}/${f.agentA.agentId}`],
      createdAt: new Date().toISOString(),
      host: "api.githubcopilot.com",
      path: "/mcp",
    }];

    const api = new AgentApiHttp({
      service,
      authenticate: (req) => req.headers.get("authorization") === "Bearer alice-mgmt"
        ? { userId: ownerUuid, displayName: "Alice", preset: "management", operator: true }
        : null,
      context: () => ({
        service,
        agents: { list: () => [], get: () => null },
      }) as unknown as ReturnType<AgentApiOptions["context"]>,
      mcpServers: {
        list: () => ({ allowStdio: true, servers: mcpRows }),
      },
      skillSourceHosts: {
        list: () => [...DEFAULT_SKILL_SOURCE_HOSTS, "git.extra.example"],
      },
      marketplace: {
        service: marketplace,
        withTarget: (_p, agentId, authorized) => use => {
          if (!authorized()) throw new AgentApiError("unauthorized", "Invalid key.");
          const agent = f.registry.getAgent(agentId);
          if (!agent) throw new AgentApiError("not_found", "Agent not found.");
          return use({ agent, store: new AgentSkillStore(f.paths.root), bind: skills => f.registry.updateAgent(agentId, agent.revision, { skills }) });
        },
        withLibrary: (_p, authorized) => use => {
          if (!authorized()) throw new AgentApiError("unauthorized", "Invalid key.");
          return use({ library: f.library, actor: ownerUuid });
        },
      },
    });

    const client = createAgentClient({
      origin: "http://agent-api.local",
      token: "alice-mgmt",
      fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const res = await api.handle(req);
        if (res === null) throw new Error(`Unhandled route: ${req.url}`);
        return res;
      }) as typeof fetch,
    });

    const info = await client.meta();
    expect(info.capabilities).toMatchObject({
      skillInspect: true,
      agentSkills: true,
      mcpManagement: true,
      skillSourceHosts: true,
    });

    // 1. Inspect library skill
    const inspected = await client.inspectLibrarySkill!("pstack-tdd");
    expect(inspected).toMatchObject({ name: "pstack-tdd", description: "pstack-tdd description" });
    expect(inspected.skillMarkdown).toContain("Version v1 body for pstack-tdd");
    expect(JSON.stringify(inspected)).not.toContain(f.root);

    // 2. List agent skills (private + inherited library)
    const agentSkills = await client.listAgentSkills!({ ownerAccountId: ownerUuid, agentId: f.agentA.agentId });
    expect(agentSkills.installed).toEqual([]);
    expect(agentSkills.library).toEqual([expect.objectContaining({ name: "pstack-tdd", active: true, shadowedByAgent: false })]);

    // 3. List & test MCP servers (no raw URL or secret)
    const mcpList = await client.listMcpServers!();
    expect(mcpList.allowStdio).toBe(true);
    expect(mcpList.servers).toHaveLength(1);
    expect(mcpList.servers[0]).toMatchObject({ serverId: "github-mcp", host: "api.githubcopilot.com", path: "/mcp", mountedAgents: [`${ownerUuid}/${f.agentA.agentId}`] });
    expect(JSON.stringify(mcpList)).not.toContain("https://");

    const tested = await client.testMcpServer!("github-mcp");
    expect(tested).toMatchObject({
      serverId: "github-mcp",
      label: "GitHub MCP",
      readOnly: true,
      tools: [
        expect.objectContaining({ name: "read_doc" }),
        expect.objectContaining({ name: "search_doc" }),
      ],
    });

    // 4. Skill source hosts
    const hosts = await client.listSkillSourceHosts!();
    expect(hosts.canManage).toBe(true);
    expect(hosts.hosts).toContain("gitlab-sp.alibaba-inc.com");
    expect(hosts.hosts).toContain("git.extra.example");

    // 5. Vivarium marketplace targeting Account Skill Library (ref = "library")
    const found = await client.searchMarketplaceSkills!({ ref: "library", query: "library" });
    expect(found.packages).toHaveLength(1);
    expect(found.packages[0]).toMatchObject({ packageId: "market-pack", installable: true });
    const installed = await client.installMarketplaceSkill!({ ref: "library", revision: found.revision, packageId: "market-pack", enable: true });
    expect(installed).toMatchObject({ installedVersion: "1.0.0", enabled: true });
    expect(f.library.list().find(s => s.name === "market-lib-skill")).toBeDefined();

    // Searching library again now reports installedVersion = "1.0.0"
    const foundAfter = await client.searchMarketplaceSkills!({ ref: "library", query: "library" });
    expect(foundAfter.packages[0]).toMatchObject({ installedVersion: "1.0.0", enabled: true, updateAvailable: false });
  });
});
