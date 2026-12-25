/**
 * The tenant half of a bundle import: creates the new Agent in the caller's own account Registry, installs its skills
 * from the verified bundle and selects them. It runs where tenant writes run (the account's worker, or in-process when
 * there is no worker pool) as the internal tool `import_agent_bundle`, which only the root process invokes: it is not an
 * MCP tool. The root stages the verified bundle as a file under the tenant's tmp directory and passes its path; the tool
 * accepts only a regular file directly inside `<tenant>/tmp/agent-bundle-import/<id>/`, and re-verifies it against the
 * digest the root passed before reading anything from it.
 */
import { lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, constants, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

import type { TenantAgentWriteDeps } from "../../control/agent-writes.ts";
import type { McpPrincipal, ToolOutcome } from "../../control/catalog.ts";
import { AdminKnowledgeSourceError, AdminMcpServerError } from "../../admin/admin-service.ts";
import { AgentSkillStore } from "../../skills/agent-skill-store.ts";
import { extractSkillArchive, SkillArchiveError } from "../../skills/skill-archive.ts";
import { removeCreatedAgent } from "../agent-export.ts";
import { BUNDLE_LIMITS, BundleError, readBundle, sha256, type VerifiedBundle } from "./format.ts";

export const IMPORT_TOOL = "import_agent_bundle";
export const STAGING_DIRECTORY = "agent-bundle-import";

const fail = (code: string, message: string): ToolOutcome => ({ isError: true, payload: { code, message } });

export interface ImportToolArgs {
  stagedPath: string;
  bundleSha256: string;
  modelId: string;
  backupModelId: string | null;
  mcpServers: string[];
  knowloomKbs: string[];
  /** A transfer between one person's own engines chooses the new id beforehand, may rename, and removes its own unfinished earlier attempt.
   *  `update`: the Agent is here already, at this revision, and gets the definition in the bundle; its name stays. */
  transfer: { agentId: string; displayName: string; discard: string | null; update: number | null } | null;
}

const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function parseTransfer(value: unknown): ImportToolArgs["transfer"] | undefined {
  if (value === undefined) return null;
  const { agentId, displayName, discard, update = null } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof agentId !== "string" || !AGENT_ID.test(agentId) || typeof displayName !== "string" || displayName === "" || !(discard === null || (typeof discard === "string" && AGENT_ID.test(discard))) || !(update === null || (Number.isSafeInteger(update) && discard === null))) return undefined;
  return { agentId, displayName, discard, update: update as number | null };
}

function parseArgs(args: Record<string, unknown>): ImportToolArgs | null {
  const { stagedPath, bundleSha256, modelId, backupModelId, mcpServers, knowloomKbs } = args;
  if (typeof stagedPath !== "string" || typeof bundleSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(bundleSha256) || typeof modelId !== "string" || modelId === "") return null;
  if (backupModelId !== null && typeof backupModelId !== "string") return null;
  const list = (value: unknown): string[] | null => Array.isArray(value) && value.length <= 64 && value.every(item => typeof item === "string" && item.length <= 300) ? value as string[] : null;
  const servers = list(mcpServers), kbs = list(knowloomKbs);
  const transfer = parseTransfer(args.transfer);
  return servers === null || kbs === null || transfer === undefined ? null : { stagedPath, bundleSha256, modelId, backupModelId: backupModelId ?? null, mcpServers: servers, knowloomKbs: kbs, transfer };
}

/** The staged file's bytes, only when it is the regular file the root put at `<tenant>/tmp/agent-bundle-import/<id>/bundle.vxagent`. */
function readStaged(root: string, stagedPath: string): Buffer | null {
  try {
    const base = join(realpathSync(root), "tmp", STAGING_DIRECTORY);
    if (dirname(dirname(stagedPath)) !== base || basename(stagedPath) !== "bundle.vxagent" || !/^[0-9a-f-]{36}$/u.test(basename(dirname(stagedPath)))) return null;
    const info = lstatSync(stagedPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size > BUNDLE_LIMITS.totalBytes || realpathSync(stagedPath) !== stagedPath) return null;
    const fd = openSync(stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return fstatSync(fd).isFile() ? readFileSync(fd) : null; } finally { closeSync(fd); }
  } catch { return null; }
}

export async function executeImportAgentBundle(args: Record<string, unknown>, principal: McpPrincipal, deps: TenantAgentWriteDeps): Promise<ToolOutcome> {
  if (principal.anonymous === true || principal.guest === true || principal.userId === "") return fail("auth_required", "An authenticated principal is required.");
  if (principal.userId !== deps.ownerAccountId) return fail("forbidden", "The principal does not match this account.");
  const input = parseArgs(args);
  if (input === null) return fail("invalid_arguments", "The import arguments are invalid.");
  const bytes = readStaged(deps.provisionsRoot, input.stagedPath);
  if (bytes === null) return fail("invalid_arguments", "The staged bundle is not available.");
  if (sha256(bytes) !== input.bundleSha256) return fail("bundle_digest_mismatch", "The staged bundle does not match the previewed one.");
  let agentId: string | null = null;
  const scratch = join(dirname(input.stagedPath), `skills-${randomUUID()}`);
  try {
    const bundle = readBundle(bytes);
    if (input.transfer?.discard != null) removeCreatedAgent(deps.admin, deps.provisionsRoot, input.transfer.discard);
    const definition = {
      serviceProfile: bundle.agent.serviceProfile, instructions: bundle.agent.instructions,
      modelId: input.modelId, backupModelId: input.backupModelId, thinkingEffort: bundle.agent.thinkingEffort as never, limits: bundle.agent.limits,
      knowloomKbs: input.knowloomKbs, mcpServers: input.mcpServers,
      discloseKnowledgeSources: bundle.agent.discloseKnowledgeSources, discloseCodePaths: bundle.agent.discloseCodePaths, dreamTime: bundle.agent.dreamTime,
    };
    const update = input.transfer?.update ?? null;
    if (update !== null) {
      const target = input.transfer!.agentId;
      if (deps.admin.agent(target).revision !== update) return fail("agent_changed", "The Agent was changed here.");
      const skills = installSkills(deps, target, bundle, scratch, true);
      if ("isError" in skills) return skills;
      const updated = deps.admin.updateAgent(target, update, { ...definition, skills: skills.installed });
      return { isError: false, payload: { agentId: target, revision: updated.revision, name: updated.displayName, modelId: updated.modelId, skills: skills.installed } };
    }
    agentId = deps.admin.createAgent({ displayName: input.transfer?.displayName ?? bundle.agent.displayName, ...definition }, input.transfer?.agentId).agentId;
    const skills = installSkills(deps, agentId, bundle, scratch, false);
    if ("isError" in skills) return rolledBack(deps, agentId, skills);
    const { installed } = skills;
    if (installed.length > 0) deps.admin.updateAgent(agentId, deps.admin.agent(agentId).revision, { skills: installed });
    const created = deps.admin.agent(agentId);
    return { isError: false, payload: { agentId, revision: created.revision, name: created.displayName, modelId: created.modelId, skills: installed } };
  } catch (error) {
    if (agentId !== null) removeCreatedAgent(deps.admin, deps.provisionsRoot, agentId);
    if (error instanceof BundleError) return fail(error.code, error.message);
    if (error instanceof AdminKnowledgeSourceError) return fail("knowledge_ref_invalid", "A mapped knowledge reference is not available to this account.");
    if (error instanceof AdminMcpServerError) return fail("invalid_arguments", "An MCP server of the bundle is not configured.");
    return fail("internal_error", "The Agent could not be imported.");
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Puts the bundle's skills into the Agent's own store. With `replace`, one that is there in another version gives way to it. */
function installSkills(deps: TenantAgentWriteDeps, agentId: string, bundle: VerifiedBundle, scratch: string, replace: boolean): { installed: Array<{ name: string; digest: string }> } | ToolOutcome {
  const installed: Array<{ name: string; digest: string }> = [];
  if (bundle.agent.skills.length === 0) return { installed };
  const store = new AgentSkillStore(deps.provisionsRoot);
  const present = new Map(replace ? store.list(agentId).map(skill => [skill.name, skill.digest]) : []);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  for (const skill of bundle.agent.skills) {
    if (present.get(skill.name) !== skill.digest) {
      const archive = join(scratch, `${skill.name}.zip`);
      writeFileSync(archive, bundle.skills.get(skill.name)!, { flag: "wx", mode: 0o600 });
      const stage = join(scratch, skill.name);
      try { extractSkillArchive(archive, stage); } catch (error) {
        return fail("skill_archive_invalid", error instanceof SkillArchiveError ? error.message : "A skill archive could not be read.");
      }
      const prepared = store.stage(agentId, stage, { name: skill.name });
      if (prepared.digest !== skill.digest) return fail("skill_digest_mismatch", `Skill ${skill.name} does not match its recorded digest.`);
      store.installPrepared(agentId, prepared, { source: `agent-bundle:${bundle.manifest.bundleId}`, force: replace });
    }
    installed.push({ name: skill.name, digest: skill.digest });
  }
  return { installed };
}

function rolledBack(deps: TenantAgentWriteDeps, agentId: string, outcome: ToolOutcome): ToolOutcome {
  removeCreatedAgent(deps.admin, deps.provisionsRoot, agentId);
  return outcome;
}
