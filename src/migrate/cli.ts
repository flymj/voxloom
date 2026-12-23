// `voxloom migrate`: moves a whole server (accounts, Agents, history, memory, artifacts, model contexts) to another
// computer. `copy` and `undo` are for people; the other words are what they run on each of the two servers.
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { BUILD_INFO } from "../build-info.ts";
import { release, holdStopped, runSource, type Report } from "./source.ts";
import { MigrationError, readIncoming, readOutgoing } from "./state.ts";
import { runTarget, withdraw } from "./target.ts";
import { Wire } from "./wire.ts";

export const MIGRATE_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2 } as const);
/** Exit status of any command refused because the data directory was moved away. */
export const MOVED_EXIT = 8;
export const MIGRATE_HELP = `migrate copy (--to SERVER | --from SERVER) [--stop-server] [--replace] [--json]  # move everything in the data directory to another server. SERVER is the command that runs voxloom there, e.g. --to "ssh new-host voxloom"; the side that is not given is this data directory. The old server must be stopped (--stop-server does it, and ends its running tasks) and stays unusable but complete afterwards. Every file is checked by checksum before the new server switches to it; run the same command again after an interruption and it continues. --replace sets aside data the new server already has
  voxloom migrate undo (--to SERVER | --from SERVER) [--discard-new-data | --without-new-server] [--json]  # go back to the old server. --without-new-server: the new one is gone for good and will never run on this data
  voxloom migrate status [--json]  # whether this data directory was moved here or away`;

class Usage extends Error {}

/** The words that run this very voxloom on a local data directory. */
const local = (root: string): string[] => [process.execPath, ...(BUILD_INFO.binaryMode === "compiled" ? [] : [resolve(import.meta.dir, "../main.ts")]), "--data-dir", root];
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** A server is a command line the person typed; what is appended are fixed words. */
function start(server: string | undefined, root: string, words: readonly string[]): ChildProcess {
  const command = `${server ?? local(root).map(quoted).join(" ")} migrate ${words.join(" ")}`;
  return spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
}

interface Ended { code: number | null; said: string }
function watch(child: ChildProcess, onEvent: (event: Record<string, unknown>) => void): Promise<Ended> {
  let rest = "", said = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      try { const event = JSON.parse(line) as Record<string, unknown>; if (typeof event.event === "string") { onEvent(event); continue; } } catch { /* ordinary text */ }
      said = `${said}${line}\n`.slice(-2_000);
    }
  });
  return new Promise(done => {
    child.once("error", error => done({ code: null, said: error.message }));
    child.once("close", code => done({ code, said: `${said}${rest}`.trim() }));
  });
}

const mb = (bytes: unknown): string => `${(Number(bytes) / 1e6).toFixed(1)} MB`;
function describe(event: Record<string, unknown>): string {
  const part = event.total === undefined ? "" : ` ${mb(event.bytes)} of ${mb(event.total)}`;
  switch (event.event) {
    case "stopping": return "Stopping the old server";
    case "freezing": return "Checking the databases of the old server";
    case "reading": return `Reading the old server:${part}`;
    case "checking": return `Checking the new server:${part}`;
    case "copying": return `Copying:${part}`;
    case "installing": return "Every file arrived intact; switching the new server to it";
    default: return "";
  }
}

async function copy(root: string, from: string | undefined, to: string | undefined, flags: { stop: boolean; replace: boolean; json: boolean }): Promise<number> {
  const stop = flags.stop ? ["--stop-server"] : [];
  const source = start(from, root, ["send", ...stop]);
  const target = start(to, root, ["receive", ...stop, ...(flags.replace ? ["--replace"] : [])]);
  let installed: Record<string, unknown> | null = null;
  const onEvent = (event: Record<string, unknown>) => {
    if (event.event === "installed") installed = event;
    process.stderr.write(flags.json ? `${JSON.stringify(event)}\n` : event.event === "installed" ? "" : `${describe(event)}\n`);
  };
  for (const [reader, writer] of [[source, target], [target, source]] as const) {
    writer.stdin!.on("error", () => { /* the exit status says why */ });
    reader.stdout!.pipe(writer.stdin!);
  }
  const [old, next] = await Promise.all([watch(source, onEvent), watch(target, onEvent)]);
  if (old.code !== 0 || next.code !== 0 || installed === null) {
    // Each end repeats the other's reason, so the same sentence is said once.
    const reasons = [...new Set([old.said, next.said].flatMap(text => text.split("\n")).map(line => line.replace(/^voxloom migrate: /u, "").trim()).filter(Boolean))];
    const own = reasons.filter(reason => !/connection to the other server was lost/u.test(reason));
    process.stderr.write(`voxloom migrate: ${(own.length > 0 ? own : reasons).join("\n") || "one of the servers could not be reached"}\n`);
    return MIGRATE_EXIT.failed;
  }
  const done = installed as Record<string, unknown>;
  if (flags.json) process.stdout.write(`${JSON.stringify(done)}\n`);
  else {
    const missing = done.missingFolders as string[];
    process.stdout.write([
      `Moved. ${done.files} files (${mb(done.bytes)}) match their checksums; ${done.databases} databases have the same ${done.rows} rows as before.`,
      `  messages ${done.messages}, memories ${done.memories}, artifacts ${done.artifacts}`,
      `  new data directory: ${done.dataDir}${done.previous === null ? "" : `\n  what was there before: ${done.previous}`}`,
      ...(missing.length === 0 ? [] : [`  not moved, because they are outside the data directory: ${missing.join(", ")}`]),
      "Start voxloom on the new server now. The old one keeps its copy and refuses to start; `voxloom migrate undo` goes back.", "",
    ].join("\n"));
  }
  return MIGRATE_EXIT.ok;
}

/** Runs one short command on a server and reads its JSON answer. */
async function ask(server: string | undefined, root: string, words: string[], which: string): Promise<Record<string, unknown>> {
  const child = start(server, root, words);
  let out = "";
  child.stdin!.on("error", () => { /* the exit status says why */ });
  child.stdin!.end();
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => { out += chunk; });
  const ended = await watch(child, () => undefined);
  if (ended.code !== 0) throw new MigrationError(`the ${which} server: ${ended.said.replace(/^voxloom migrate: /u, "") || "no answer"}`);
  try { return JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, unknown>; } catch { throw new MigrationError(`the ${which} server answered with something else: ${out.slice(0, 200)}`); }
}

async function undo(root: string, from: string | undefined, to: string | undefined, flags: { discard: boolean; without: boolean; json: boolean }): Promise<number> {
  const { outgoing } = await ask(from, root, ["status", "--json"], "old") as { outgoing: ReturnType<typeof readOutgoing> };
  if (outgoing === null) throw new MigrationError("the old server was not moved, or is already back in use");
  let aside: unknown = null;
  // Before every file was sent, the new server cannot have started on the data.
  if (outgoing.state !== "frozen" && !flags.without) {
    aside = (await ask(to, root, ["withdraw", "--id", outgoing.id, ...(flags.discard ? ["--discard-new-data"] : [])], "new")).aside;
  }
  await ask(from, root, ["release", "--id", outgoing.id], "old");
  if (flags.json) process.stdout.write(`${JSON.stringify({ event: "undone", aside })}\n`);
  else process.stdout.write(`The old server can be started again, with everything it had before the move.${aside === null ? "" : `\nThe new server's copy is out of use, in ${String(aside)} there.`}\n`);
  return MIGRATE_EXIT.ok;
}

function parse(args: readonly string[], values: readonly string[], flags: readonly string[]): { value(name: string): string | undefined; flag(name: string): boolean } {
  const given = new Map<string, string>(), set = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (flags.includes(arg)) set.add(arg);
    else if (values.includes(arg) && args[index + 1] !== undefined) given.set(arg, args[index += 1]!);
    else throw new Usage(`unknown or incomplete option ${arg}`);
  }
  return { value: name => given.get(name), flag: name => set.has(name) };
}

/** `args` still holds `--json`. */
export async function runMigrate(root: string, args: readonly string[]): Promise<number> {
  const [word, ...rest] = args;
  const report: Report = event => { process.stderr.write(`${JSON.stringify(event)}\n`); };
  const answer = (value: unknown): number => { process.stdout.write(`${JSON.stringify(value)}\n`); return MIGRATE_EXIT.ok; };
  let wire: Wire | null = null;
  try {
    if (word === "copy" || word === "undo") {
      const options = parse(rest, ["--from", "--to"], word === "copy" ? ["--stop-server", "--replace", "--json"] : ["--discard-new-data", "--without-new-server", "--json"]);
      const from = options.value("--from"), to = options.value("--to"), without = options.flag("--without-new-server");
      if (from === undefined && to === undefined && !without) throw new Usage("name the other server with --to or --from");
      return word === "copy"
        ? await copy(root, from, to, { stop: options.flag("--stop-server"), replace: options.flag("--replace"), json: options.flag("--json") })
        : await undo(root, from, to, { discard: options.flag("--discard-new-data"), without, json: options.flag("--json") });
    }
    if (word === "status") {
      const json = parse(rest, [], ["--json"]).flag("--json"), outgoing = readOutgoing(root), incoming = readIncoming(root);
      if (json) return answer({ outgoing: outgoing === null ? null : { ...outgoing, wal: undefined }, incoming });
      process.stdout.write(outgoing !== null ? `${outgoing.state === "moved" ? `Moved to ${outgoing.to}` : "Being moved to another server"}, ${new Date(outgoing.at).toISOString()}\n`
        : incoming !== null ? `Moved here from ${incoming.from}, ${new Date(incoming.at).toISOString()}\n` : "Never moved\n");
      return MIGRATE_EXIT.ok;
    }
    if (word === "release") {
      const id = parse(rest, ["--id"], []).value("--id"), outgoing = readOutgoing(root);
      if (outgoing !== null && outgoing.id !== id) throw new MigrationError("another migration was started since");
      const lock = holdStopped(root);
      try { release(root); } finally { lock.release(); }
      return answer({ released: true });
    }
    if (word === "withdraw") {
      const options = parse(rest, ["--id"], ["--discard-new-data"]);
      return answer(withdraw(root, options.value("--id") ?? "", options.flag("--discard-new-data")));
    }
    if (word === "send") {
      const stopServer = parse(rest, [], ["--stop-server"]).flag("--stop-server");
      wire = new Wire(process.stdin, process.stdout);
      await runSource(root, { stopServer }, wire, report);
      return MIGRATE_EXIT.ok;
    }
    if (word === "receive") {
      const options = parse(rest, [], ["--replace", "--stop-server"]);
      wire = new Wire(process.stdin, process.stdout);
      await runTarget(root, { replace: options.flag("--replace"), stopServer: options.flag("--stop-server") }, wire, report);
      return MIGRATE_EXIT.ok;
    }
    throw new Usage(word === undefined ? "say what to do" : `unknown command ${word}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Usage) { process.stderr.write(`voxloom migrate: ${message}\nUsage: voxloom ${MIGRATE_HELP}\n`); return MIGRATE_EXIT.usage; }
    process.stderr.write(`voxloom migrate: ${message}\n`);
    await wire?.send({ type: "error", message }).catch(() => undefined);
    return MIGRATE_EXIT.failed;
  }
}
