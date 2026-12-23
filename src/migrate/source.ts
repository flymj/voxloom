// The old server's side: stop, take an exact snapshot, hand it over, and stay stopped.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { BUILD_INFO } from "../build-info.ts";
import { acquireInstanceLock, InstanceLockHeld, type InstanceLock } from "../personal/instance-lock.ts";
import { describeTree, foldDatabase, isEngineDatabase, isWal, listTree, unfoldDatabases, type Manifest } from "./snapshot.ts";
import { MIGRATION_DIR, MigrationError, manifestFile, outgoingFile, readDataOrigin, readOutgoing, writeJsonDurably, type OutgoingMigration } from "./state.ts";
import { Progress, type Wire } from "./wire.ts";

export type Report = (event: Record<string, unknown>) => void;

/** Holds the data directory for one step of a migration; nothing may run on it. */
export function holdStopped(root: string): InstanceLock {
  const running = (pid: number) => new MigrationError(`voxloom is running on ${root} (pid ${pid}); stop it first, or add --stop-server`);
  let lock: InstanceLock;
  try { lock = acquireInstanceLock(root); } catch (error) {
    if (error instanceof InstanceLockHeld) throw running(error.holder.pid);
    throw error;
  }
  const endpoint = readEndpointFile(root);
  if (endpoint === null) return lock;
  lock.release();
  throw running(endpoint.pid);
}

/** Asks the server on this data directory to stop, and waits for it. Runs that are in progress end. */
export async function stopServer(root: string, waitMs = 60_000): Promise<void> {
  const deadline = Date.now() + waitMs;
  let asked = 0;
  for (;;) {
    let pid: number;
    try { acquireInstanceLock(root).release(); const endpoint = readEndpointFile(root); if (endpoint === null) return; pid = endpoint.pid; }
    catch (error) { if (!(error instanceof InstanceLockHeld)) throw error; pid = error.holder.pid; }
    if (pid !== asked) { process.kill(pid, "SIGTERM"); asked = pid; }
    if (Date.now() > deadline) throw new MigrationError(`voxloom (pid ${pid}) did not stop in time`);
    await Bun.sleep(200);
  }
}

/** Freezes the data directory, or picks up the snapshot a stopped attempt left. From here on no server starts on it. */
export function freeze(root: string, report: Report): { manifest: Manifest; outgoing: OutgoingMigration } {
  const known = readOutgoing(root);
  if (known !== null && existsSync(manifestFile(root))) return { manifest: JSON.parse(readFileSync(manifestFile(root), "utf8")) as Manifest, outgoing: known };
  const real = realpathSync(root);
  const engine = listTree(root).filter(path => isEngineDatabase(root, path));
  const outgoing: OutgoingMigration = known ?? { v: 1, id: randomBytes(16).toString("hex"), state: "frozen", at: Date.now(), wal: engine.filter(path => isWal(root, path)) };
  mkdirSync(join(root, MIGRATION_DIR), { recursive: true, mode: 0o700 });
  writeJsonDurably(outgoingFile(root), outgoing);
  const databases: Manifest["databases"] = {};
  try {
    report({ event: "freezing" });
    for (const path of engine) databases[path] = foldDatabase(root, path);
    const size = listTree(root).reduce((sum, path) => { const stat = lstatSync(join(root, path)); return sum + (stat.isFile() ? stat.size : 0); }, 0);
    const entries = describeTree(root, new Progress(report, "reading", size).add);
    const manifest: Manifest = { v: 1, id: outgoing.id, version: BUILD_INFO.version, host: hostname(), root: real, origin: readDataOrigin(root) ?? real, entries, databases, wal: outgoing.wal ?? [] };
    writeJsonDurably(manifestFile(root), manifest);
    return { manifest, outgoing };
  } catch (error) {
    // Nothing was handed over: the server may be used as before.
    if (outgoing.state === "frozen") { try { release(root); } catch { /* the next attempt or an undo finishes it */ } }
    throw error;
  }
}

/** Makes this data directory usable again. The caller knows that no other server runs on a copy of it. */
export function release(root: string): void {
  const outgoing = readOutgoing(root);
  if (outgoing === null) return;
  unfoldDatabases(root, outgoing.wal ?? []);
  rmSync(manifestFile(root), { force: true });
  rmSync(outgoingFile(root), { force: true });
}

export async function runSource(root: string, options: { stopServer: boolean }, wire: Wire, report: Report): Promise<void> {
  if (!existsSync(join(root, "registry.sqlite"))) throw new MigrationError(`${root} on the old server holds no voxloom data`);
  if (options.stopServer) { report({ event: "stopping" }); await stopServer(root); }
  const lock = holdStopped(root);
  try {
    const { manifest, outgoing } = freeze(root, report);
    const text = Buffer.from(JSON.stringify(manifest));
    await wire.send({ type: "manifest", bytes: text.length });
    await wire.sendBytes(text);
    for (;;) {
      const message = await wire.receive();
      if (message.type === "need") {
        const wanted = message.files as Array<[index: number, offset: number]>;
        for (const [index, offset] of wanted) {
          const entry = manifest.entries[index];
          if (entry?.type !== "file" || !Number.isSafeInteger(offset) || offset < 0 || offset > entry.size) throw new MigrationError("the new server asked for something that does not exist");
          await sendFile(join(root, entry.path), entry.size, offset, index, wire);
        }
        continue;
      }
      if (message.type === "complete") {
        // Written before the new server may install: from this moment it can be running on the data.
        if (outgoing.state === "frozen") { outgoing.state = "sent"; writeJsonDurably(outgoingFile(root), outgoing); }
        await wire.send({ type: "install" });
        continue;
      }
      if (message.type === "installed") {
        writeJsonDurably(outgoingFile(root), { ...outgoing, state: "moved", at: Date.now(), to: String(message.host) } satisfies OutgoingMigration);
        await wire.send({ type: "done" });
        return;
      }
      throw new MigrationError("the new server answered with something unexpected");
    }
  } finally { lock.release(); }
}

async function sendFile(path: string, size: number, offset: number, index: number, wire: Wire): Promise<void> {
  const fd = openSync(path, "r");
  try {
    await wire.send({ type: "file", index, offset, bytes: size - offset });
    for (let at = offset; at < size;) {
      const buffer = Buffer.allocUnsafe(Math.min(1 << 18, size - at));
      const read = readSync(fd, buffer, 0, buffer.length, at);
      if (read === 0) throw new MigrationError(`${path} became shorter during the transfer`);
      await wire.sendBytes(buffer.subarray(0, read));
      at += read;
    }
  } finally { closeSync(fd); }
}
