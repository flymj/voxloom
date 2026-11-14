// `voxloom ask`: run one of your Agents from the shell. The logic takes injected streams, argv and a backend so it is
// testable without a process; src/cli/ask-command.ts wires it to the real process and the saved login.
import {
  AgentApiError, isKind, run,
  type AgentBackend, type AgentInfo, type LoggedRunEvent, type RunContextItem, type RunView,
} from "../../sdk/agent-client/src/index.ts";

/** Exit codes of `voxloom ask`, listed in its help. */
export const ASK_EXIT = { completed: 0, failed: 1, usage: 2, needsInput: 3, needsApproval: 4, notConnected: 5, cancelled: 130 } as const;

export const ASK_HELP = `voxloom ask [--agent NAME] [--conversation ID] [--server ORIGIN] [--context-file PATH]... [--note TEXT]... [--json] [--no-input] [PROMPT...]
Runs one of your Agents and streams the answer to stdout. With piped stdin: the prompt when none is given, else context.
  --agent NAME      agent id, exact name or owner/name (optional when exactly one Agent is callable)
  --conversation ID continue (or start) a conversation: the Agent remembers earlier turns; one turn at a time
  --context-file P  attach a file's text (repeatable)        --note TEXT   attach a note (repeatable)
  --json            one JSON event per line, then {"kind":"result","run":...}
  --no-input        never prompt: a question exits 3, an approval exits 4
Exit codes: 0 completed, 1 run failed, 2 usage, 3 needs input, 4 needs approval, 5 not connected or unauthorized, 130 cancelled.`;

export interface AskIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  stdinIsTTY: boolean;
  /** Reads piped stdin to its end; only called when stdin is not a TTY. */
  readStdin(): Promise<string>;
  /** One line from the user, null at end of input. */
  readLine(): Promise<string | null>;
  readFile(path: string): string;
  /** Aborted on SIGINT. */
  interrupt?: AbortSignal;
  /** Resolves the server and credential, or rejects with an AskError(notConnected). */
  connect(options: { server?: string }): Promise<AgentBackend>;
}

export class AskError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.name = "AskError"; this.code = code; }
}

interface AskArgs { agent?: string; conversation?: string; server?: string; contextFiles: string[]; notes: string[]; json: boolean; noInput: boolean; words: string[] }

export function parseAskArgs(argv: readonly string[]): AskArgs & { help: boolean } {
  const out: AskArgs & { help: boolean } = { contextFiles: [], notes: [], json: false, noInput: false, words: [], help: false };
  const values = ["--agent", "--conversation", "--server", "--context-file", "--note"];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") { out.words.push(...argv.slice(i + 1)); break; }
    if (!token.startsWith("--")) { out.words.push(token); continue; }
    const name = token.split("=", 1)[0]!;
    if (name === "--json" || name === "--no-input" || name === "--help") {
      if (token.includes("=")) throw new AskError(ASK_EXIT.usage, `${name} does not accept a value`);
      if (name === "--json") out.json = true; else if (name === "--no-input") out.noInput = true; else out.help = true;
      continue;
    }
    if (!values.includes(name)) throw new AskError(ASK_EXIT.usage, `unknown option ${name}`);
    const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[++i];
    if (value === undefined || value === "") throw new AskError(ASK_EXIT.usage, `${name} requires a value`);
    if (name === "--context-file") out.contextFiles.push(value);
    else if (name === "--note") out.notes.push(value);
    else if (name === "--conversation") {
      if (out.conversation !== undefined) throw new AskError(ASK_EXIT.usage, `duplicate option ${name}`);
      if (!/^[A-Za-z0-9._-]{1,64}$/u.test(value)) throw new AskError(ASK_EXIT.usage, "--conversation must be 1-64 characters from A-Z a-z 0-9 . _ -");
      out.conversation = value;
    } else {
      if (out[name === "--agent" ? "agent" : "server"] !== undefined) throw new AskError(ASK_EXIT.usage, `duplicate option ${name}`);
      if (name === "--agent") out.agent = value; else out.server = value;
    }
  }
  return out;
}

const label = (row: AgentInfo): string => `${row.name}  (${row.ref})`;

/** Callable rows only. `--agent` matches the id (or stable ref), else the exact name, else owner/name; ambiguity is refused. */
export function selectAgent(rows: readonly AgentInfo[], requested: string | undefined): AgentInfo {
  const callable = rows.filter(row => row.callable?.submitTask === true);
  if (requested === undefined) {
    if (callable.length === 1) return callable[0]!;
    if (callable.length === 0) throw new AskError(ASK_EXIT.usage, "No Agent you can run was found.");
    throw new AskError(ASK_EXIT.usage, `Several Agents can be run; pick one with --agent:\n${callable.map(row => `  ${label(row)}`).join("\n")}`);
  }
  const tiers: Array<(row: AgentInfo) => boolean> = [
    row => row.agentId === requested || row.ref === requested,
    row => row.name === requested,
    row => { const slash = requested.indexOf("/"); return slash > 0 && row.name === requested.slice(slash + 1) && (row.ownerAccountId === requested.slice(0, slash) || row.ownerLabel === requested.slice(0, slash)); },
  ];
  for (const tier of tiers) {
    const hits = callable.filter(tier);
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new AskError(ASK_EXIT.usage, `"${requested}" matches several Agents; use the stable reference:\n${hits.map(row => `  ${label(row)}`).join("\n")}`);
  }
  throw new AskError(ASK_EXIT.usage, `No callable Agent matches "${requested}".${callable.length === 0 ? "" : ` Callable:\n${callable.map(row => `  ${label(row)}`).join("\n")}`}`);
}

class Interrupted extends Error {}

export async function runAsk(argv: readonly string[], io: AskIo): Promise<number> {
  let runId: string | null = null;
  let backend: AgentBackend | null = null;
  try {
    const args = parseAskArgs(argv);
    if (args.help) { io.stdout(`${ASK_HELP}\n`); return ASK_EXIT.completed; }
    const context: RunContextItem[] = [];
    for (const path of args.contextFiles) {
      let text: string;
      try { text = io.readFile(path); } catch { throw new AskError(ASK_EXIT.usage, `Cannot read --context-file ${path}`); }
      if (text === "") throw new AskError(ASK_EXIT.usage, `--context-file ${path} is empty`);
      context.push({ kind: "file", label: path, text });
    }
    for (const note of args.notes) context.push({ kind: "note", label: "note", text: note });
    let prompt = args.words.join(" ").trim();
    if (!io.stdinIsTTY) {
      const piped = await io.readStdin();
      if (prompt === "") prompt = piped.trim();
      else if (piped.trim() !== "") context.push({ kind: "selection", label: "stdin", text: piped });
    }
    if (prompt === "") throw new AskError(ASK_EXIT.usage, "Nothing to ask: give a prompt as arguments or on stdin.");

    backend = await io.connect(args.server === undefined ? {} : { server: args.server });
    const agent = selectAgent(await backend.agents(), args.agent);
    const interactive = io.stdinIsTTY && !args.noInput;
    const handle = await run(backend, { agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, input: prompt, ...(context.length === 0 ? {} : { context }), ...(args.conversation === undefined ? {} : { conversation: args.conversation }) },
      io.interrupt === undefined ? {} : { signal: io.interrupt });
    runId = handle.run.taskId;
    return await follow(backend, handle.run, handle.events, args.json, interactive, io);
  } catch (error) {
    if (error instanceof Interrupted || io.interrupt?.aborted === true) {
      if (backend !== null && runId !== null) await backend.cancel(runId).catch(() => undefined);
      io.stderr("cancelled\n");
      return ASK_EXIT.cancelled;
    }
    if (error instanceof AskError) { io.stderr(`${error.message}\n`); return error.code; }
    if (error instanceof AgentApiError) {
      if (error.code === "conversation_busy") { io.stderr(`error: this conversation still has a run in progress; wait for it to finish or cancel it, then ask again (conversation_busy)\n`); return ASK_EXIT.failed; }
      io.stderr(`error: ${error.message} (${error.code})${runId === null ? "" : `\nrun: ${runId}`}\n`);
      return error.code === "unauthorized" || error.status === 0 ? ASK_EXIT.notConnected : ASK_EXIT.failed;
    }
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return ASK_EXIT.failed;
  }
}

async function follow(backend: AgentBackend, started: RunView, events: AsyncIterable<LoggedRunEvent>, json: boolean, interactive: boolean, io: AskIo): Promise<number> {
  const id = started.taskId;
  let lastChar = "\n";
  let wrote = false;
  const streamed = new Map<string, string>();
  // The server re-commits the final answer under the result output id right after the model turn's own commit.
  let lastCommitted: string | null = null;
  const write = (text: string): void => { if (text !== "") { io.stdout(text); lastChar = text[text.length - 1]!; wrote = true; } };
  const endLine = (): void => { if (!json && lastChar !== "\n") write("\n"); };
  const finish = async (code: number): Promise<number> => {
    let view = started;
    try { view = await backend.getRun(id); } catch { /* the last known view is enough */ }
    if (json) io.stdout(`${JSON.stringify({ kind: "result", run: view })}\n`);
    else if (!wrote && code === ASK_EXIT.completed && view.result?.text) write(view.result.text);
    endLine();
    return code;
  };
  const say = (text: string): void => { endLine(); io.stderr(`${text}\n`); };
  const ask = async (prompt: string): Promise<string | null> => {
    io.stderr(prompt);
    const aborted = io.interrupt === undefined ? null : new Promise<never>((_, reject) => {
      if (io.interrupt!.aborted) reject(new Interrupted());
      io.interrupt!.addEventListener("abort", () => reject(new Interrupted()), { once: true });
    });
    return await (aborted === null ? io.readLine() : Promise.race([io.readLine(), aborted]));
  };

  for await (const { readSeq, at, event } of events) {
    if (json) io.stdout(`${JSON.stringify({ readSeq, at, event })}\n`);
    if (isKind(event, "status") || isKind(event, "stage")) {
      if (io.stderrIsTTY) io.stderr(`· ${event.code}\n`);
    }
    if (isKind(event, "body.delta") && !json && io.stdoutIsTTY) {
      if (streamed.size > 0 && !streamed.has(event.outputId) && lastChar !== "\n") write("\n");
      streamed.set(event.outputId, (streamed.get(event.outputId) ?? "") + event.delta);
      write(event.delta);
    } else if (isKind(event, "body.reset") && !json && io.stdoutIsTTY) {
      // What was streamed for this output is retracted; the committed text restarts it.
      if (streamed.has(event.outputId)) { streamed.set(event.outputId, ""); endLine(); }
    } else if (isKind(event, "body.commit") && !json) {
      const repeat = event.text === lastCommitted;
      if (event.purpose !== "progress") lastCommitted = event.text;
      if (repeat) continue;
      if (io.stdoutIsTTY) {
        const seen = streamed.get(event.outputId) ?? "";
        if (event.text.startsWith(seen)) write(event.text.slice(seen.length));
        else { endLine(); write(event.text); }
        streamed.set(event.outputId, event.text);
        endLine();
      } else if (event.purpose !== "progress") {
        if (wrote && lastChar !== "\n") write("\n");
        write(event.text);
      }
    } else if (isKind(event, "question")) {
      const current = await backend.getRun(id);
      if (current.status !== "waiting_for_input") continue; // already answered elsewhere
      const choices = event.interaction?.choices ?? [];
      say(`${event.text}${choices.map((choice, index) => `\n  ${index + 1}. ${choice}`).join("")}`);
      const answered = interactive ? await readAnswer(ask, choices) : null;
      if (answered === null) {
        io.stderr(`run ${id} is waiting for your input. Answer with: voxloom my task reply --task ${id} --input TEXT\n`);
        return await finish(ASK_EXIT.needsInput);
      }
      await backend.reply(id, { expectedRevision: current.revision, message: answered });
    } else if (isKind(event, "status") && event.code === "waiting_approval") {
      let current = await backend.getRun(id);
      if (current.status !== "waiting_for_approval") continue;
      const pending = current.approvals.filter(item => item.state === undefined || item.state === "pending");
      if (pending.length === 0) {
        io.stderr(`run ${id} needs an approval that only the Console can give (the Agent's own configuration or a write-tier tool call).\n`);
        return await finish(ASK_EXIT.needsApproval);
      }
      if (!interactive) {
        io.stderr(`run ${id} is waiting for approval of:\n${pending.map(item => `  ${item.approvalId}  ${item.effectSummary ?? item.targetSummary ?? ""}`).join("\n")}\nDecide with: voxloom my task approve|reject --task ${id} --approval ID\n`);
        return await finish(ASK_EXIT.needsApproval);
      }
      for (const item of pending) {
        say(`Approval needed${item.targetSummary === undefined ? "" : `: ${item.targetSummary}`}${item.effectSummary === undefined ? "" : `\n  ${item.effectSummary}`}`);
        const answer = await ask("Approve? [y/N] ");
        if (answer === null) return await finish(ASK_EXIT.needsApproval);
        try {
          current = await backend.approve(id, item.approvalId, { expectedRevision: current.revision, decision: /^\s*y(es)?\s*$/iu.test(answer) ? "approve" : "reject" });
        } catch (error) {
          if (error instanceof AgentApiError && error.code === "confirmation_required") {
            io.stderr(`run ${id}: this approval must be given in the Console.\n`);
            return await finish(ASK_EXIT.needsApproval);
          }
          throw error;
        }
      }
      if (current.status === "waiting_for_approval" && !current.approvals.some(item => item.state === undefined || item.state === "pending")) {
        io.stderr(`run ${id} still needs an approval that only the Console can give.\n`);
        return await finish(ASK_EXIT.needsApproval);
      }
    } else if (isKind(event, "terminal")) {
      const code = event.code === "completed" ? ASK_EXIT.completed : event.code === "cancelled" ? ASK_EXIT.cancelled : ASK_EXIT.failed;
      if (code !== ASK_EXIT.completed) say(`run ${id} ${event.code}${event.reasonCode === undefined ? "" : ` (${event.reasonCode})`}${event.modelFailureLine === undefined ? "" : `: ${event.modelFailureLine}`}`);
      return await finish(code);
    }
  }
  return await finish(ASK_EXIT.failed);
}

/** A non-empty line; a number picks that choice. Null at end of input. */
async function readAnswer(ask: (prompt: string) => Promise<string | null>, choices: readonly string[]): Promise<string | null> {
  for (;;) {
    const line = await ask("> ");
    if (line === null) return null;
    const text = line.trim();
    if (text === "") continue;
    const picked = /^\d+$/u.test(text) ? choices[Number(text) - 1] : undefined;
    return picked ?? text;
  }
}
