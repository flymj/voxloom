import { createHash } from "node:crypto";
import { join } from "node:path";
import { prepareAccountTenant } from "../../tenant-layout.ts";
import type { VoxLoomPaths } from "../../../config/paths.ts";
import { readSettings } from "../../../config/settings.ts";
import { mcpCredentialComplete } from "../../../mcp/credential-view.ts";
import type { McpMountHost } from "../../../mcp/mount-host.ts";
import { sharedMcpFingerprint } from "../../../mcp/shared-mcp.ts";
import { PluginRegistry } from "../../../plugins/registry.ts";
import { CredentialStore } from "../../../secrets/credential-store.ts";
import { SkillLibrary } from "../../../skills/skill-library.ts";
import type { PersonalControlStore } from "../control-store.ts";
import { isDwsSlot, resolveDwsSlot } from "../dws-connections.ts";
import type { TwinIdentity, TwinShareScope, TwinShareSelection } from "./model.ts";
import type { ShareLevel, ShareRequest } from "./share-plan.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const rank: Record<ShareLevel, number> = { read: 0, write: 1, high: 2 };
type Evidence = { item: string; local: string; remote?: string; level: ShareLevel };
const skillItem = (name: string) => `twin:skill:${name}`;
const pluginItem = (id: string) => `twin:plugin:${id}`;
const toolItem = (server: string, name: string) => `twin:mcp:${JSON.stringify([server, name])}`;

/** Reads the real owner resources. Its evidence is host-only and never a browser DTO. */
export class TwinResourceAuthority {
  constructor(private readonly control: PersonalControlStore, private readonly paths: VoxLoomPaths, private readonly mcp: Pick<McpMountHost, "list" | "tools">) {}
  private skill(owner: string, name: string) {
    const library = SkillLibrary.open(join(this.paths.root, "users", owner));
    const entry = library.list().find(item => item.name === name); if (!entry) throw Error("twin_skill_unavailable");
    library.scope([name]); // verifies the immutable snapshot bytes as well as the installed tree.
    return { name, digest: entry.digest, level: entry.level };
  }
  private plugin(owner: string, id: string, identity?: TwinIdentity) {
    if (id !== "dws" && isDwsSlot(id)) throw Error("twin_plugin_unavailable");
    const installation = this.control.installations().get(owner, id);
    const capture = new PluginRegistry(this.control.plugins()).capture(id);
    if (!installation.installed || !capture?.commandsReady) throw Error("twin_plugin_unavailable");
    const accounts = this.control.accounts(owner);
    // Sharing a package grants commands in this group’s selected DingTalk account, independent of the legacy default.
    const slot = id === "dws" && identity ? (identity.ownerAccountId === owner ? resolveDwsSlot(accounts, identity) : null) : id;
    if (slot === null) throw Error("twin_plugin_unavailable");
    const account = accounts.find(item => item.provider === slot);
    return { id, revision: installation.revision, selection: capture.selection, account: account ? { generation: account.generation, state: account.state, identity: account.identity } : null };
  }
  private server(owner: string, id: string) {
    const tenant = prepareAccountTenant(this.paths, owner), config = readSettings(tenant.paths).mcpServers.find(item => item.serverId === id);
    if (!config || config.transport !== "streamable-http" || config.profile === "knowloom" || config.auth.kind === "none") throw Error("twin_mcp_unavailable");
    const credentials = CredentialStore.open(tenant.paths.credentialsFile), credential = credentials.getMcpCredential(id);
    if (!mcpCredentialComplete(config, credential) || !this.mcp.list(owner).some(item => item.serverId === id && item.credentialConfigured)) throw Error("twin_mcp_unauthorized");
    const credentialProof = credentials.mcpCredentialProof(id); if (!credentialProof) throw Error("twin_mcp_unauthorized");
    return { fingerprint: sharedMcpFingerprint(config), local: digest({ config, credentialProof }), readOnly: config.readOnly };
  }
  async catalog(owner: string) {
    const skills = SkillLibrary.open(prepareAccountTenant(this.paths, owner).root).list().map(item => ({ name: item.name, level: item.level }));
    const plugins = this.control.installations().listInstalled(owner).flatMap(item => {
      try { const captured = new PluginRegistry(this.control.plugins()).capture(item.pluginId); if (!captured?.commandsReady) return []; const pkg = this.control.plugins().version(captured.selection.ref).pkg; return [{ id: item.pluginId, name: pkg.definition.display.name }]; } catch { return []; }
    });
    const mcp = await Promise.all(this.mcp.list(owner).slice(0, 64).map(async server => {
      const listed = server.credentialConfigured ? await this.mcp.tools(owner, server.serverId, undefined, { fresh: true }) : { ok: false as const, reason: "not_authenticated" as const };
      return { id: server.serverId, name: server.label, available: listed.ok, tools: listed.ok ? listed.tools.slice(0, 128).flatMap(tool => tool.share === "denied" ? [] : [{ name: tool.name, level: tool.level, share: tool.share, readOnly: server.readOnly }]) : [] };
    }));
    return { skills: skills.slice(0, 128), plugins: plugins.slice(0, 128), mcp };
  }
  async prepare(owner: string, selection: ShareRequest, identity?: TwinIdentity): Promise<{ scope: TwinShareSelection; proof: string; preview: string[] }> {
    const seen = new Set<string>(), evidence: Evidence[] = [], preview: string[] = [];
    const unique = (item: string) => { if (seen.has(item)) throw Error("twin_resource_duplicate"); seen.add(item); };
    const skillEntries = selection.skills.map(name => { const item = skillItem(name); unique(item); const fact = this.skill(owner, name); evidence.push({ item, local: digest(fact), level: fact.level }); preview.push(`技能 ${name} · ${fact.level}`); return fact; });
    const plugins = selection.plugins.map(input => { const item = pluginItem(input.id); unique(item); const fact = this.plugin(owner, input.id, identity); evidence.push({ item, local: digest(fact), level: input.level }); preview.push(`插件 ${input.id} · ${input.level}`); return { pluginId: input.id, requestedLevel: input.level, confirmedLevel: input.level }; });
    const mcp: TwinShareSelection["mcp"] = [];
    for (const selected of selection.mcp) {
      const server = this.server(owner, selected.serverId), listed = await this.mcp.tools(owner, selected.serverId, undefined, { fresh: true });
      if (!listed.ok) throw Error("twin_mcp_unavailable");
      const tools = selected.tools.map(input => {
        const item = toolItem(selected.serverId, input.name); unique(item);
        const actual = listed.tools.find(tool => tool.name === input.name); if (!actual) throw Error("twin_mcp_tool_unavailable");
        if (input.level === "read" ? actual.share !== "read" : server.readOnly || actual.share !== "write" || (input.level === "write" && actual.level === "high")) throw Error("twin_mcp_level_invalid");
        const remote = digest({ name: actual.name, level: actual.level, share: actual.share, reason: actual.reason ?? null, declarationChanged: actual.declarationChanged });
        evidence.push({ item, local: server.local, remote, level: input.level }); preview.push(`MCP ${selected.serverId} / ${input.name} · ${input.level}`);
        return { name: input.name, level: actual.level, requestedLevel: input.level, confirmedLevel: input.level };
      });
      if (!tools.length) throw Error("twin_mcp_tool_unavailable");
      mcp.push({ serverId: selected.serverId, fingerprint: server.fingerprint, tools });
    }
    evidence.sort((a, b) => a.item.localeCompare(b.item));
    const maxLevel = skillEntries.reduce<ShareLevel>((highest, entry) => rank[entry.level] > rank[highest] ? entry.level : highest, "read");
    const confirmedAt = Date.now();
    const scope: TwinShareSelection = { plugins, mcp, skills: { items: skillEntries.map(entry => ({ kind: "skill" as const, name: entry.name })), maxLevel }, confirmations: evidence.map(entry => ({ item: entry.item, level: entry.level, confirmedBy: { kind: "account" as const, id: owner }, confirmedAt, fingerprint: entry.remote ? entry.local + ":" + entry.remote : entry.local })) };
    if (!this.current(owner, { ...scope, fingerprint: "pending" }, identity)) throw Error("twin_resource_changed");
    return { scope, proof: JSON.stringify(evidence), preview };
  }
  private check(owner: string, scope: TwinShareScope, identity?: TwinIdentity): boolean {
      const evidence = new Map(scope.confirmations.filter(item => item.item.startsWith("twin:")).map(item => [item.item, item]));
      let count = 0;
      for (const item of scope.skills.items) {
        if (item.kind !== "skill") return false;
        const fact = this.skill(owner, item.name), entry = evidence.get(skillItem(item.name)); count++;
        if (!entry || entry.fingerprint !== digest(fact) || entry.level !== fact.level || rank[fact.level] > rank[scope.skills.maxLevel]) return false;
      }
      for (const item of scope.plugins) { const entry = evidence.get(pluginItem(item.pluginId)); count++; if (!entry || entry.fingerprint !== digest(this.plugin(owner, item.pluginId, identity)) || entry.level !== item.confirmedLevel) return false; }
      for (const server of scope.mcp) {
        const local = this.server(owner, server.serverId); if (local.fingerprint !== server.fingerprint) return false;
        for (const tool of server.tools) { const entry = evidence.get(toolItem(server.serverId, tool.name)); count++; if (!entry || !entry.fingerprint.startsWith(local.local + ":") || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(entry.fingerprint) || entry.level !== tool.confirmedLevel) return false; }
      }
      return evidence.size === count && scope.confirmations.length === count;
  }
  issue(owner: string, scope: TwinShareScope, identity?: TwinIdentity): "changed" | "unavailable" | null {
    try { return this.check(owner, scope, identity) ? null : "changed"; }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      return ["twin_skill_unavailable", "twin_plugin_unavailable", "twin_mcp_unavailable", "twin_mcp_unauthorized"].includes(message) || (error instanceof Error && error.name === "SkillLibraryError") ? "changed" : "unavailable";
    }
  }
  current(owner: string, scope: TwinShareScope, identity?: TwinIdentity): boolean { return this.issue(owner, scope, identity) === null; }
  async refreshIssue(owner: string, scope: TwinShareScope, identity?: TwinIdentity): Promise<"changed" | "unavailable" | null> {
    try {
      const initial = this.issue(owner, scope, identity); if (initial) return initial;
      for (const server of scope.mcp) {
        const listed = await this.mcp.tools(owner, server.serverId, undefined, { fresh: true }); if (!listed.ok) return "unavailable";
        for (const tool of server.tools) {
          const actual = listed.tools.find(item => item.name === tool.name), entry = scope.confirmations.find(item => item.item === toolItem(server.serverId, tool.name));
          if (!actual || !entry || entry.fingerprint.split(":")[1] !== digest({ name: actual.name, level: actual.level, share: actual.share, reason: actual.reason ?? null, declarationChanged: actual.declarationChanged })) return "changed";
        }
      }
      return this.issue(owner, scope, identity);
    } catch { return "unavailable"; }
  }
}
