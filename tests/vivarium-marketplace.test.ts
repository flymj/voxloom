import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { VivariumMarketplace } from "../src/skills/vivarium-marketplace.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { createAgentClient, supportsMarketplaceSkills } from "../sdk/agent-client/src/index.ts";
import { AgentApiHttp, type AgentApiOptions } from "../src/agents/api/http.ts";
import { AgentApiError } from "../src/agents/api/contract.ts";

test("installing a pinned marketplace package and updating its Agent bindings is isolated and retryable", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vivarium-marketplace-test-")));
  const source = join(root, "source");
  const data = resolvePaths(join(root, "data"));
  const registry = Registry.open(data.registryDb);
  const store = new AgentSkillStore(data.root);
  const alpha = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  const bravo = registry.createAgent({ displayName: "Bravo", modelId: "fixture:model" });
  const service = new VivariumMarketplace(source, join(root, "cache"));
  const ref = "owner/alpha";
  let rejectBinding = false;
  const target = (id: string): Parameters<VivariumMarketplace["search"]>[2] => use => {
    const agent = registry.getAgent(id)!;
    return use({ agent, store, bind: skills => {
      if (rejectBinding) throw new Error("temporary conflict");
      return registry.updateAgent(id, agent.revision, { skills });
    } });
  };
  const alphaTarget = target(alpha.agentId);
  const names = ["market-a", "market-b"];
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
  const publish = (version: string, broken = false) => {
    const packages = [{
      packageId: "market-tools", kind: "plugin", version, path: "plugin", description: "Example plugin", components: ["skills"],
      entries: names.map(entryId => ({
        entryId, kind: "skill", installPath: `skills/${entryId}/SKILL.md`, path: `plugin/skills/${entryId}/SKILL.md`,
        description: entryId, taskWords: ["AXI stall"],
      })),
    }];
    for (const name of names) {
      const directory = join(source, "plugin", "skills", name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: example skill\n---\nVersion ${version}\n`);
      if (broken && name === "market-b") writeFileSync(join(directory, "SKILL.md"), "Invalid skill manifest\n");
    }
    writeFileSync(join(source, "catalog.json"), JSON.stringify({ schemaVersion: 1, packages }));
    git("add", ".");
    git("-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", version);
  };
  try {
    mkdirSync(source);
    git("init");
    publish("1.0.0");
    const v1 = await service.search("AXI stall", false, alphaTarget);
    expect(v1.packages[0]?.installable).toBe(true);
    const install = (revision: string, enable = false) => service.install({ ref, packageId: "market-tools", revision, enable }, alphaTarget);
    rejectBinding = true;
    expect(await install(v1.revision, true)).toEqual({ installedVersion: "1.0.0", enabled: false, bindingError: expect.any(String) });
    expect(store.list(bravo.agentId)).toEqual([]);
    expect(registry.getAgent(bravo.agentId)?.skills).toEqual([]);
    rejectBinding = false;
    expect(await install(v1.revision, true)).toEqual({ installedVersion: "1.0.0", enabled: true });
    const previous = registry.getAgent(alpha.agentId)!;
    expect(previous.skills.map(skill => skill.name)).toEqual(names);

    publish("2.0.0", true);
    const broken = await service.search("market-a", true, alphaTarget);
    expect(broken.packages[0]).toMatchObject({ installedVersion: "1.0.0", updateAvailable: true, enabled: true });
    await expect(install(broken.revision)).rejects.toThrow("failed VoxLoom package validation");
    expect(registry.getAgent(alpha.agentId)).toEqual(previous);
    expect(store.list(alpha.agentId).every(skill => readFileSync(join(skill.path, "SKILL.md"), "utf8").includes("Version 1.0.0"))).toBe(true);

    publish("2.0.0");
    const v2 = await service.search("market-a", true, alphaTarget);
    await expect(install(v1.revision)).rejects.toThrow("catalog has changed");
    expect(await install(v2.revision)).toEqual({ installedVersion: "2.0.0", enabled: true });
    expect(registry.getAgent(alpha.agentId)?.skills.map(skill => skill.digest)).not.toEqual(previous.skills.map(skill => skill.digest));
    expect((await service.search("market-a", false, target(bravo.agentId))).packages[0]?.installedVersion).toBeUndefined();
    renameSync(source, join(root, "offline"));
    expect(await service.search("market-a", true, alphaTarget)).toMatchObject({
      revision: v2.revision, stale: true, packages: [{ installedVersion: "2.0.0", enabled: true, updateAvailable: false }],
    });
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("management-key SDK routes operate on the owner Agent and preserve other accounts", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vivarium-api-fixture-")));
  const source = join(root, "source");
  const data = resolvePaths(join(root, "data"));
  const registry = Registry.open(data.registryDb);
  const agent = registry.createAgent({ displayName: "Alice's Agent", modelId: "fixture:model" });
  const store = new AgentSkillStore(data.root);
  const service = new VivariumMarketplace(source, join(root, "cache"));
  const api = new AgentApiHttp({
    service: {} as AgentApiOptions["service"],
    context: () => { throw new Error("Unexpected catalog access"); },
    authenticate: request => {
      switch (request.headers.get("authorization")) {
        case "Bearer owner": return { userId: "alice", displayName: "Alice", preset: "management" };
        case "Bearer other": return { userId: "bob", displayName: "Bob", preset: "management" };
        case "Bearer usage": return { userId: "alice", displayName: "Alice", preset: "usage" };
        default: return null;
      }
    },
    marketplace: {
      service,
      withTarget: (_principal, agentId, authorized) => use => {
        if (!authorized()) throw new AgentApiError("unauthorized", "Invalid key.");
        const current = registry.getAgent(agentId);
        if (current === null) throw new AgentApiError("not_found", "Agent not found.");
        return use({ agent: current, store, bind: skills => registry.updateAgent(agentId, current.revision, { skills }) });
      },
    },
  });
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
    const skill = "market-standalone";
    const packaged = `packages/${skill}`;
    const exported = `skills/${skill}/SKILL.md`;
    const skillDir = join(source, packaged, "skills", skill);
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "references", "guide.md"), "Trace reference\n");
    writeFileSync(join(source, packaged, exported), `---\nname: ${skill}\ndescription: Standalone example\n---\nMarketplace instructions. Read [the trace guide](references/guide.md).\n`);
    writeFileSync(join(source, "catalog.json"), JSON.stringify({
      schemaVersion: 1, packages: [{
        packageId: skill, kind: "standalone-skill", version: "1.0.0", path: packaged, description: "Standalone example", components: ["skills"],
        entries: [{ entryId: skill, kind: "skill", installPath: exported, path: `${packaged}/${exported}`, description: "Standalone example" }],
      }, {
        packageId: "market-shared", kind: "plugin", version: "1.0.0", path: packaged, description: "Requires package resources", components: ["skills", "shared-resources"],
        entries: [{ entryId: skill, kind: "skill", installPath: exported, path: `${packaged}/${exported}`, description: "Standalone example" }],
      }],
    }));
    git("init");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "standalone");
    const ref = `alice/${agent.agentId}`;
    const origin = "http://voxloom.test";
    const transport = (async (input: string | Request | URL, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      return (await api.handle(request)) ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    const client = createAgentClient({ origin, token: "owner", fetch: transport });
    expect(supportsMarketplaceSkills(await client.meta())).toBe(true);
    const inventory = await client.searchMarketplaceSkills!({ ref, query: skill });
    expect(inventory.packages).toMatchObject([
      { packageId: "market-shared", installable: false, reason: expect.any(String) },
      { packageId: skill, enabled: false, installable: true },
    ]);
    expect(inventory.packages[0]?.installedVersion).toBeUndefined();
    const url = `${origin}/api/agent/v1/marketplace/skills?ref=${encodeURIComponent(ref)}`;
    expect((await transport(url, { headers: { authorization: "Bearer other" } })).status).toBe(404);
    expect((await transport(url, { headers: { authorization: "Bearer usage" } })).status).toBe(403);
    expect(await client.installMarketplaceSkill!({ ref, packageId: skill, revision: inventory.revision, enable: true })).toEqual({ installedVersion: "1.0.0", enabled: true });
    expect((await client.searchMarketplaceSkills!({ ref })).packages.find(item => item.packageId === skill))
      .toMatchObject({ installedVersion: "1.0.0", enabled: true });
    const installed = store.list(agent.agentId)[0]!;
    expect(readFileSync(join(installed.path, "references", "guide.md"), "utf8")).toBe("Trace reference\n");
    await expect(client.installMarketplaceSkill!({ ref, packageId: "market-shared", revision: inventory.revision })).rejects.toThrow("includes components");
  } finally {
    api.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
