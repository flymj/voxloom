// `voxloom agent-bundle export|inspect|import`: move an Agent between machines as one `.vxagent` file. The logic takes
// injected IO and a backend so it is testable without a process; src/cli/agent-bundle-command.ts wires the real process.
import { AgentApiError, type AgentBackend, type BundleImportOptions, type BundlePlan } from "../../sdk/agent-client/src/index.ts";
import { selectAgent, AskError } from "./ask.ts";
import { BundleError, KNOWLEDGE_MODES, MEMORY_MODES, readBundle, type KnowledgeMode, type MemoryMode } from "../agents/bundle/format.ts";

/** Exit codes of `voxloom agent-bundle`. `needsConfirmation`: the plan was printed and nothing was imported. */
export const BUNDLE_EXIT = { ok: 0, failed: 1, usage: 2, notConnected: 5, needsConfirmation: 6 } as const;

export const BUNDLE_HELP = `voxloom agent-bundle export --agent NAME --out FILE [--memory none|agent|agent+person] [--knowledge none|describe] [--server ORIGIN]
voxloom agent-bundle inspect FILE [--json]
voxloom agent-bundle import FILE [--model ID] [--kb INDEX=REF]... [--yes] [--json] [--server ORIGIN]
Moves an Agent between machines as one .vxagent file (a zip, integrity-checked by sha256, NOT signed: trust it as much as where it came from).
  export   writes the file; refuses to overwrite FILE. Memory and knowledge descriptions are off unless asked for.
  inspect  verifies FILE and prints what it holds. Offline: needs no server.
  import   shows what would be created and what is missing, then asks (or --yes); always creates a NEW Agent in your account.
           --model ID    use this model instead of the bundle's     --kb INDEX=REF  bind knowledge description INDEX to your local KB REF
Travels: instructions, profile, model choice, limits, skills, MCP server definitions, behaviour flags, optional memory.
Does not travel: credentials and tokens, knowledge content, sensitive memory, raw conversations, outcome memory, ids of the source account.
Export and import need a management-preset key (voxloom login ...). Exit codes: 0 done, 1 failed, 2 usage, 5 not connected, 6 plan shown, not imported (re-run with --yes).`;

export interface BundleIo {
  stdout(text: string): void;
  stderr(text: string): void;
  stdinIsTTY: boolean;
  /** One line from the user, null at end of input. */
  readLine(): Promise<string | null>;
  readFile(path: string): Uint8Array;
  /** Creates the file exclusively (mode 0600); throws an error with code EEXIST when it exists. */
  createFile(path: string, bytes: Uint8Array): void;
  exists(path: string): boolean;
  connect(options: { server?: string }): Promise<AgentBackend>;
}

class UsageError extends AskError {
  constructor(message: string) { super(BUNDLE_EXIT.usage, message); }
}

interface Parsed {
  verb: "export" | "inspect" | "import" | "help";
  positional: string[]; agent?: string; out?: string; memory: MemoryMode; knowledge: KnowledgeMode; server?: string; model?: string;
  kb: Record<number, string>; yes: boolean; json: boolean;
}

export function parseBundleArgs(argv: readonly string[]): Parsed {
  const out: Parsed = { verb: "help", positional: [], memory: "none", knowledge: "none", kb: {}, yes: false, json: false };
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "--help" || verb === "help") return out;
  if (verb !== "export" && verb !== "inspect" && verb !== "import") throw new UsageError(`unknown agent-bundle command ${verb}`);
  out.verb = verb;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith("--")) { out.positional.push(token); continue; }
    const name = token.split("=", 1)[0]!;
    if (name === "--help") { out.verb = "help"; return out; }
    if (name === "--yes" || name === "--json") {
      if (token.includes("=")) throw new UsageError(`${name} does not accept a value`);
      if (name === "--yes") out.yes = true; else out.json = true;
      continue;
    }
    if (!["--agent", "--out", "--memory", "--knowledge", "--server", "--model", "--kb"].includes(name)) throw new UsageError(`unknown option ${name}`);
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : rest[++i];
    if (value === undefined || value === "") throw new UsageError(`${name} requires a value`);
    if (name === "--kb") {
      const match = /^(\d{1,3})=(.+)$/u.exec(value);
      if (match === null) throw new UsageError("--kb must be INDEX=REF");
      if (Number(match[1]) in out.kb) throw new UsageError(`--kb ${match[1]} given twice`);
      out.kb[Number(match[1])] = match[2]!;
      continue;
    }
    if (seen.has(name)) throw new UsageError(`duplicate option ${name}`);
    seen.add(name);
    if (name === "--memory") {
      if (!(MEMORY_MODES as readonly string[]).includes(value)) throw new UsageError(`--memory must be ${MEMORY_MODES.join(", ")}`);
      out.memory = value as MemoryMode;
    } else if (name === "--knowledge") {
      if (!(KNOWLEDGE_MODES as readonly string[]).includes(value)) throw new UsageError(`--knowledge must be ${KNOWLEDGE_MODES.join(", ")}`);
      out.knowledge = value as KnowledgeMode;
    } else if (name === "--agent") out.agent = value;
    else if (name === "--out") out.out = value;
    else if (name === "--server") out.server = value;
    else out.model = value;
  }
  return out;
}

const when = (ms: number): string => new Date(ms).toISOString();

function renderPlan(plan: BundlePlan): string {
  const lines = [
    `Agent: ${plan.agent.displayName}  (a NEW Agent in your account; nothing is overwritten)`,
    `Model: ${plan.model.requested} -> ${plan.model.effective} (${plan.model.resolution})${plan.model.backup === null ? "" : `, backup ${plan.model.backup}`}`,
    `Skills (${plan.skills.length}): ${plan.skills.map(skill => `${skill.name}@${skill.digest.slice(0, 12)}`).join(", ") || "none"}`,
    `MCP servers (${plan.mcpServers.length}):${plan.mcpServers.length === 0 ? " none" : ""}`,
    ...plan.mcpServers.map(server => `  ${server.serverId}  ${server.url}  ${server.readOnly ? "read-only" : "READ-WRITE"}  ${server.action}${server.localServerId === server.serverId ? "" : ` as ${server.localServerId}`}${server.credentialState === "credential_missing" ? "  credential_missing (add it yourself)" : ""}`),
    plan.memory === null ? "Memory: not in the bundle" : `Memory: ${plan.memory.records} records (agent ${plan.memory.layers.agent}, person ${plan.memory.layers.person})`,
    ...(plan.knowledge.length === 0 ? [] : [`Knowledge descriptions (${plan.knowledge.length}; content never travels):`,
      ...plan.knowledge.map(base => `  [${base.index}] ${base.name}  (${base.source})  ${base.state === "mapped" ? `mapped to ${base.ref}` : "knowledge_missing (bind with --kb INDEX=REF)"}`)]),
    ...(plan.warnings.length === 0 ? [] : ["Warnings:", ...plan.warnings.map(warning => `  ${warning.code}${Object.entries(warning).filter(([key]) => key !== "code").map(([key, value]) => ` ${key}=${String(value)}`).join("")}`)]),
    `Integrity: ${plan.integrity}`,
  ];
  return lines.join("\n");
}

export async function runAgentBundle(argv: readonly string[], io: BundleIo): Promise<number> {
  try {
    const args = parseBundleArgs(argv);
    if (args.verb === "help") { io.stdout(`${BUNDLE_HELP}\n`); return BUNDLE_EXIT.ok; }
    if (args.verb === "inspect") return inspect(args, io);
    if (args.verb === "export") return await exportBundle(args, io);
    return await importBundle(args, io);
  } catch (error) {
    if (error instanceof AskError) { io.stderr(`${error.message}\n`); return error.code; }
    if (error instanceof AgentApiError) {
      const hint = error.code === "scope_required" ? "\nThis key is a usage key; log in again with a management key: voxloom login --server URL --username USER" : "";
      io.stderr(`error: ${error.message} (${error.code})${hint}\n`);
      return error.code === "unauthorized" || error.status === 0 ? BUNDLE_EXIT.notConnected : BUNDLE_EXIT.failed;
    }
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return BUNDLE_EXIT.failed;
  }
}

function readVerified(path: string, io: BundleIo) {
  let bytes: Uint8Array;
  try { bytes = io.readFile(path); } catch { throw new UsageError(`Cannot read ${path}`); }
  try { return { bytes, bundle: readBundle(bytes) }; } catch (error) {
    if (error instanceof BundleError) throw new AskError(BUNDLE_EXIT.failed, `${path} is not a valid bundle: ${error.code}: ${error.message}`);
    throw error;
  }
}

function inspect(args: Parsed, io: BundleIo): number {
  if (args.positional.length !== 1) throw new UsageError("inspect takes exactly one FILE");
  const { bundle } = readVerified(args.positional[0]!, io);
  const m = bundle.manifest;
  const summary = {
    schema: m.schema, bundleId: m.bundleId, createdAt: m.createdAt, producer: m.producer, sha256: bundle.sha256, size: bundle.size,
    agent: { displayName: m.agent.displayName, sourceRevision: m.agent.sourceRevision, model: bundle.agent.model.modelId, backupModel: bundle.agent.backupModel?.modelId ?? null },
    skills: bundle.agent.skills.map(skill => ({ name: skill.name, digest: skill.digest })),
    mcpServers: bundle.agent.mcp.map(server => ({ serverId: server.serverId, url: server.url, readOnly: server.readOnly, credentialState: server.credentialState })),
    memory: bundle.memory === null ? null : { mode: m.includes.memory.mode, records: bundle.memory.length, skipped: m.includes.memory.skipped,
      layers: { agent: bundle.memory.filter(r => r.layer === "agent").length, person: bundle.memory.filter(r => r.layer === "person").length } },
    knowledge: bundle.knowledge === null ? null : bundle.knowledge.map(base => ({ name: base.name, source: base.source })),
    integrity: "sha256-pinned, unsigned",
  };
  if (args.json) { io.stdout(`${JSON.stringify(summary)}\n`); return BUNDLE_EXIT.ok; }
  io.stdout([
    `Bundle ${m.bundleId}  (${m.schema}, made ${when(m.createdAt)} by ${m.producer.product} ${m.producer.version})`,
    `Agent: ${m.agent.displayName}  (source revision ${m.agent.sourceRevision})`,
    `Model: ${summary.agent.model}${summary.agent.backupModel === null ? "" : `, backup ${summary.agent.backupModel}`}`,
    `Skills (${summary.skills.length}): ${summary.skills.map(skill => `${skill.name}@${skill.digest.slice(0, 12)}`).join(", ") || "none"}`,
    `MCP servers (${summary.mcpServers.length}): ${summary.mcpServers.map(server => `${server.serverId}${server.credentialState === "credential_missing" ? " (credential missing)" : ""}`).join(", ") || "none"}`,
    summary.memory === null ? "Memory: not in the bundle" : `Memory: ${summary.memory.records} records (agent ${summary.memory.layers.agent}, person ${summary.memory.layers.person})`,
    summary.knowledge === null ? "Knowledge: not in the bundle" : `Knowledge descriptions: ${summary.knowledge.map(base => `${base.name} (${base.source})`).join(", ") || "none"}`,
    `File: ${bundle.size} bytes, sha256 ${bundle.sha256}`,
    "Integrity: sha256-pinned, unsigned (every file matches the manifest; the manifest itself is not signed).",
  ].join("\n") + "\n");
  return BUNDLE_EXIT.ok;
}

async function exportBundle(args: Parsed, io: BundleIo): Promise<number> {
  if (args.positional.length > 0) throw new UsageError("export takes no positional arguments");
  if (args.agent === undefined) throw new UsageError("--agent is required");
  if (args.out === undefined) throw new UsageError("--out is required");
  if (io.exists(args.out)) throw new UsageError(`${args.out} already exists; refusing to overwrite it`);
  const backend = await io.connect(args.server === undefined ? {} : { server: args.server });
  if (backend.exportBundle === undefined) throw new AskError(BUNDLE_EXIT.failed, "This server does not offer Agent bundles.");
  const agent = selectAgent(await backend.agents(), args.agent);
  const built = await backend.exportBundle({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, { memory: args.memory, knowledge: args.knowledge });
  try { io.createFile(args.out, built.bytes); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`${args.out} already exists; refusing to overwrite it`);
    throw new AskError(BUNDLE_EXIT.failed, `Cannot write ${args.out}`);
  }
  if (args.json) io.stdout(`${JSON.stringify({ out: args.out, bundleId: built.bundleId, sha256: built.sha256, size: built.bytes.length })}\n`);
  else io.stdout(`Wrote ${args.out} (${built.bytes.length} bytes, sha256 ${built.sha256}).\nIt is integrity-checked but not signed; the file holds no credentials. Memory: ${args.memory}, knowledge: ${args.knowledge}.\n`);
  return BUNDLE_EXIT.ok;
}

async function importBundle(args: Parsed, io: BundleIo): Promise<number> {
  if (args.positional.length !== 1) throw new UsageError("import takes exactly one FILE");
  const { bytes } = readVerified(args.positional[0]!, io); // refused early, offline, before any server is contacted
  const backend = await io.connect(args.server === undefined ? {} : { server: args.server });
  if (backend.previewBundle === undefined || backend.importBundle === undefined) throw new AskError(BUNDLE_EXIT.failed, "This server does not offer Agent bundles.");
  const options: BundleImportOptions = { ...(args.model === undefined ? {} : { model: args.model }), knowledge: args.kb };
  const plan = await backend.previewBundle(bytes, options);
  if (!args.json) io.stdout(`${renderPlan(plan)}\n`);
  if (!args.yes) {
    if (!io.stdinIsTTY) {
      if (args.json) io.stdout(`${JSON.stringify({ plan, needsConfirmation: true })}\n`);
      io.stderr("Nothing was imported. Re-run with --yes to import exactly this plan.\n");
      return BUNDLE_EXIT.needsConfirmation;
    }
    io.stderr("Import this Agent? [y/N] ");
    const answer = await io.readLine();
    if (answer === null || !/^\s*y(es)?\s*$/iu.test(answer)) { io.stderr("Nothing was imported.\n"); return BUNDLE_EXIT.needsConfirmation; }
  }
  const imported = await backend.importBundle(bytes, { ...options, confirm: plan.confirm });
  if (args.json) io.stdout(`${JSON.stringify({ plan, imported })}\n`);
  else {
    io.stdout(`Imported ${imported.agent.name} as ${imported.agent.ref}.\n`);
    if (imported.memory !== null) io.stdout(`Memory: ${imported.memory.state}${imported.memory.state === "imported" ? ` (${imported.memory.created} new: ${imported.memory.active} active, ${imported.memory.pending} pending; ${imported.memory.alreadyPresent} already there; ${imported.memory.refused.length} refused)` : ""}\n`);
  }
  return BUNDLE_EXIT.ok;
}
