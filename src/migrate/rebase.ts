// A data directory holds a few absolute paths into itself. When it lands on another path, those are pointed at the new
// one. Text the person or the Agent wrote, journals and signed events are never touched: identities derived from the old
// path stay valid through `control/data-origin.json` (state.ts).
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Manifest } from "./snapshot.ts";

const PATH_COLUMN = /(?:^|_)(?:path|root|cwd|dir|directory)$/u;
/** Columns that hold JSON with such paths inside. */
const JSON_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [["steering_resource_snapshots", "payload"], ["execution_targets", "path_scopes_json"]];
const JSON_FILES = /(?:^|\/)runtime\/workspace\/coding-workspace\.json$/u;
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export function movePath(value: string, from: string, to: string): string {
  return value === from || value.startsWith(`${from}/`) ? to + value.slice(from.length) : value;
}

function moveJson(value: unknown, from: string, to: string): unknown {
  if (typeof value === "string") return movePath(value, from, to);
  if (Array.isArray(value)) return value.map(item => moveJson(item, from, to));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, moveJson(item, from, to)]));
  return value;
}

function rebaseDatabase(file: string, from: string, to: string): void {
  const db = new Database(file, { readwrite: true, strict: true });
  try {
    db.transaction(() => {
      const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      for (const { name: table } of tables) {
        for (const { name: column } of db.query(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string }>) {
          const target = `${quote(table)} SET ${quote(column)}`;
          if (PATH_COLUMN.test(column)) {
            db.query(`UPDATE ${target} = $to || substr(${quote(column)}, length($from) + 1) WHERE typeof(${quote(column)}) = 'text' AND (${quote(column)} = $from OR substr(${quote(column)}, 1, length($from) + 1) = $from || '/')`).run({ from, to });
          } else if (JSON_COLUMNS.some(([t, c]) => t === table && c === column)) {
            const rows = db.query(`SELECT DISTINCT ${quote(column)} AS value FROM ${quote(table)} WHERE typeof(${quote(column)}) = 'text'`).all() as Array<{ value: string }>;
            for (const { value } of rows) {
              const next = JSON.stringify(moveJson(JSON.parse(value), from, to));
              if (next !== JSON.stringify(JSON.parse(value))) db.query(`UPDATE ${target} = $next WHERE ${quote(column)} = $value`).run({ next, value });
            }
          }
        }
      }
    }).immediate();
  } finally { db.close(); }
}

/** `data` is the unpacked copy; `to` is where it is about to be moved. */
export function rebase(data: string, manifest: Manifest, to: string): void {
  const from = manifest.root;
  if (from === to) return;
  for (const path of Object.keys(manifest.databases)) rebaseDatabase(join(data, path), from, to);
  for (const entry of manifest.entries) {
    const file = join(data, entry.path);
    if (entry.type === "link") {
      const target = movePath(entry.target, from, to);
      if (target !== readlinkSync(file)) { unlinkSync(file); symlinkSync(target, file); }
    } else if (entry.type === "file" && JSON_FILES.test(entry.path)) {
      writeFileSync(file, `${JSON.stringify(moveJson(JSON.parse(readFileSync(file, "utf8")), from, to), null, 2)}\n`);
    } else if (entry.type === "file" && (basename(entry.path) === ".git" || /\/worktrees\/[^/]+\/gitdir$/u.test(entry.path))) {
      // A linked git worktree and its repository point at each other with absolute paths.
      const text = readFileSync(file, "utf8"), prefix = text.startsWith("gitdir: ") ? "gitdir: " : "";
      const next = prefix + movePath(text.slice(prefix.length), from, to);
      if (next !== text) writeFileSync(file, next);
    }
  }
}

/** Folders outside the data directory that the engine was told to work in and that do not exist on this computer. */
export function missingFolders(root: string, manifest: Manifest): string[] {
  const missing = new Set<string>();
  for (const path of Object.keys(manifest.databases)) {
    if (basename(path) !== "registry.sqlite") continue;
    const db = new Database(join(root, path), { readonly: true });
    try {
      for (const table of ["coding_workspaces", "workspace_pools"]) {
        if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) === null) continue;
        for (const { root_path } of db.query(`SELECT root_path FROM ${table}`).all() as Array<{ root_path: string }>) {
          if (!existsSync(root_path) || !lstatSync(root_path).isDirectory()) missing.add(root_path);
        }
      }
    } finally { db.close(); }
  }
  return [...missing].sort();
}
