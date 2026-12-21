import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { Registry } from "../storage/registry.ts";
import { openTenantRegistry } from "./tenant-registry.ts";

type Directory = { path: string; key: string; name: string };
type State = { files: Record<string, number>; totals: Record<string, [number, number]> };
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const day = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function groupDirectories(root: string, registry: Pick<Registry, "listInstallations" | "getDiscovered">) {
  const dirs: Directory[] = [];
  for (const item of registry.listInstallations()) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(item.installationId)) continue;
    const room = registry.getDiscovered(item.connectionId, item.conversationId);
    if (room?.conversationKind !== "group" || room.provider !== item.provider) continue;
    const key = hash(JSON.stringify([room.provider, room.conversationId]));
    dirs.push({ path: join(root, "traces", "installations", item.installationId), key,
      name: room.displayName.trim().slice(0, 100) || "未命名群 " + key.slice(0, 6) });
  }
  return dirs;
}

// Read just the timestamp prefix of each JSONL step. No message, path or
// conversation identifier is stored in the checkpoint or sent to the browser.
export async function groupActivity(paths: VoxLoomPaths, registry: Registry, now = Date.now()) {
  const path = join(paths.root, "group-log-activity-v1.json");
  const today = day(now), oldest = day(now - 369 * 86400000);
  let previous: State = { files: {}, totals: {} };
  const saved = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!missing(error)) throw error; return null; });
  if (saved) {
    try {
      const stat = await saved.stat();
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Invalid group log checkpoint");
      previous = JSON.parse(await saved.readFile("utf8"));
    } finally { await saved.close(); }
  }
  const state: State = { files: {}, totals: {} };
  let count = 0, remaining = 16 * 1024 * 1024, entries = 10000, partial = false;
  for (const [key, pair] of Object.entries(previous.totals)) {
    if (!/^\d{4}-\d\d-\d\d:[a-f0-9]{24}$/.test(key) || key.slice(0, 10) < oldest || key.slice(0, 10) > today) continue;
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    state.totals[key] = pair; count++;
  }
  const names = new Map<string, string>();
  async function scan(dir: Directory) {
    names.set(dir.key, dir.name);
    if (!(await lstat(dir.path)).isDirectory()) { partial = true; return; }
    for await (const entry of await opendir(dir.path)) {
      if (--entries < 0) { partial = true; break; }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = await open(join(dir.path, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1) { partial = true; continue; }
        const id = hash([entry.name, stat.dev, stat.ino, stat.birthtimeMs].join(":"));
        if (state.files[id] !== undefined) continue;
        const offset = previous.files[id] ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > stat.size) { partial = true; continue; }
        state.files[id] = offset;
        if (offset === stat.size) continue;
        if (remaining <= 0) { partial = true; continue; }
        const buf = Buffer.alloc(Math.min(remaining, stat.size - offset));
        const { bytesRead } = await file.read(buf, 0, buf.length, offset);
        remaining -= bytesRead;
        if (offset + bytesRead < stat.size) partial = true;
        let start = 0;
        while (start < bytesRead) {
          const end = buf.indexOf(10, start);
          if (end < 0 || end >= bytesRead) break;
          const prefix = buf.toString("utf8", start, Math.min(start + 80, end));
          const at = Number(/^\{"seq":\d+,"at":(\d{1,15}),/.exec(prefix)?.[1]);
          if (Number.isFinite(at) && day(at) <= today) {
            const date = day(at);
            if (date >= oldest) {
              const key = date + ":" + dir.key;
              if (!state.totals[key] && count >= 10000) { partial = true; break; }
              if (!state.totals[key]) count++;
              const pair = state.totals[key] ??= [0, 0];
              pair[0]++; pair[1] += end + 1 - start;
            }
          } else {
            partial = true;
            if (Number.isFinite(at) && at <= now + 60000) break;
          }
          start = end + 1;
        }
        state.files[id] = offset + start;
      } finally { await file.close(); }
    }
  }
  async function visit(root: string, owner?: string) {
    try {
      for (const folder of [root, join(root, "traces"), join(root, "traces", "installations")]) {
        if (!(await lstat(folder)).isDirectory()) { partial = true; return; }
      }
      const tenant = owner ? openTenantRegistry(paths, owner).registry : registry;
      if (!tenant) { partial = true; return; }
      let dirs: Directory[];
      try { dirs = groupDirectories(root, tenant); }
      finally { if (owner) tenant.close(); }
      for (const dir of dirs) {
        if (--entries < 0) { partial = true; break; }
        try { await scan(dir); } catch (error) { if (!missing(error)) partial = true; }
      }
    } catch (error) { if (!missing(error)) partial = true; }
  }
  await visit(paths.root);
  const users = join(paths.root, "users");
  const base = await lstat(users).catch(error => { if (!missing(error)) partial = true; return null; });
  if (base?.isDirectory()) {
    for (const user of registry.accounts().listUsers()) {
      if (!user.enabled || !/^[a-f0-9-]{36}$/.test(user.userId)) continue;
      if (--entries < 0) { partial = true; break; }
      await visit(join(users, user.userId), user.userId);
    }
  }
  // Keep recent offsets even if an account is temporarily disabled or its
  // registry is unavailable. Never allow old cursors to crowd out live files.
  let spare = 10000 - Object.keys(state.files).length;
  for (const [id, offset] of Object.entries(previous.files)) {
    if (!spare || state.files[id] !== undefined) continue;
    if (/^[a-f0-9]{24}$/.test(id) && Number.isSafeInteger(offset) && offset >= 0) {
      state.files[id] = offset;
      spare--;
    }
  }
  const serialized = JSON.stringify(state);
  if (Object.keys(state.files).length > 10000 || serialized.length > 2 * 1024 * 1024) throw new Error("Group log budget exceeded");
  if (serialized !== JSON.stringify(previous)) {
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, serialized, { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } finally { await unlink(temp).catch(() => {}); }
  }
  const rows = Object.entries(state.totals).map(([key, [count, bytes]]) => {
    const id = key.slice(11);
    return { date: key.slice(0, 10), id, name: names.get(id) ?? "历史群 " + id.slice(0, 6), count, bytes };
  });
  return { rows, partial };
}
