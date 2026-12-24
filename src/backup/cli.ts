// `voxloom backup`: the copies that `voxloom up` makes before another version opens the data directory.
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { acquireInstanceLock, InstanceLockHeld, type InstanceLock } from "../personal/instance-lock.ts";
import { deleteBackup, listBackups, restoreBackup, skippedBackup, type BackupInfo } from "./store.ts";

export const BACKUP_HELP = `backup list|restore ID|delete ID [--json]  # before another version of voxloom up opens the data directory, it copies accounts, Agents, conversations, memory, settings and keys to <data directory>/backups. restore puts them back (voxloom must be stopped) and keeps what it replaces as a new backup; files the Agents made are not part of it and stay as they are`;

function hold(root: string): InstanceLock {
  const running = (pid: number) => new Error(`voxloom is running on ${root} (pid ${pid}); stop it first`);
  let lock: InstanceLock;
  try { lock = acquireInstanceLock(root); } catch (error) { throw error instanceof InstanceLockHeld ? running(error.holder.pid) : error; }
  const endpoint = readEndpointFile(root);
  if (endpoint === null) return lock;
  lock.release();
  throw running(endpoint.pid);
}
const line = (backup: BackupInfo): string =>
  `${backup.id}  ${new Date(backup.at).toISOString()}  ${(backup.bytes / 1e6).toFixed(1)} MB  ${backup.reason === "restore" ? "before a restore" : `before an upgrade from ${backup.from?.version ?? "an older version"}`}`;

export async function runBackup(root: string, args: readonly string[], asJson: boolean): Promise<{ code: number; stdout: string; stderr: string }> {
  const json = asJson || args.includes("--json"), [word, id, ...more] = args.filter(arg => arg !== "--json");
  const answer = (value: unknown, text: string) => ({ code: 0, stdout: json ? JSON.stringify(value) : text, stderr: "" });
  const usage = { code: 2, stdout: "", stderr: `Usage: voxloom ${BACKUP_HELP}` };
  try {
    if (word === "list" && id === undefined) {
      const backups = listBackups(root);
      return answer({ backups, skipped: skippedBackup(root) }, backups.length === 0 ? "No backups" : backups.map(line).join("\n"));
    }
    if ((word !== "restore" && word !== "delete") || id === undefined || more.length > 0) return usage;
    if (word === "delete") { deleteBackup(root, id); return answer({ deleted: id }, `Deleted ${id}`); }
    const lock = hold(root);
    try {
      const { replaced } = await restoreBackup(root, id);
      return answer({ restored: id, replaced: replaced.id }, `Restored ${id}. What it replaced is backup ${replaced.id}`);
    } finally { lock.release(); }
  } catch (error) {
    return { code: 1, stdout: "", stderr: `voxloom backup: ${error instanceof Error ? error.message : String(error)}` };
  }
}
