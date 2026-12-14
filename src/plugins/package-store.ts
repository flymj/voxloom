import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { parsePluginDefinition } from "./manifest.ts";
import { PLUGIN_INVENTORY_FILE, pluginDigestSchema, pluginRelativePathSchema, storedPluginPackageSchema, type PluginDefinition, type PluginPackageRef, type StoredPluginPackage } from "./model.ts";

const fileEntrySchema = z.object({ path: pluginRelativePathSchema, kind: z.literal("file"), mode: z.union([z.literal(0o444), z.literal(0o555)]), sha256: pluginDigestSchema }).strict();
const directoryEntrySchema = z.object({ path: z.union([z.literal(""), pluginRelativePathSchema]), kind: z.literal("directory"), mode: z.literal(0o555) }).strict();
const inventorySchema = z.object({ format: z.literal(1), entries: z.array(z.discriminatedUnion("kind", [fileEntrySchema, directoryEntrySchema])) }).strict();
type InventoryEntry = z.infer<typeof inventorySchema>["entries"][number];
interface Snapshot { entries: InventoryEntry[]; files: Map<string, Buffer> }
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const digestOf = (entries: InventoryEntry[]): string => sha256(JSON.stringify(entries));
const comparePaths = (a: InventoryEntry, b: InventoryEntry): number => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}
async function directoryRoot(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Plugin directory must be a real directory: ${path}`);
  return realpath(path);
}

/** Read through non-following handles and check real paths before and after every file read. */
async function readRegularFile(root: string, path: string): Promise<{ bytes: Buffer; mode: number }> {
  const full = join(root, path);
  const before = await lstat(full);
  if (!before.isFile() || before.nlink !== 1 || await realpath(full) !== full) throw new Error(`Plugin resource is not a single-link regular file: ${path}`);
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`Plugin resource changed while opening: ${path}`);
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(full);
    if (after.size !== bytes.length || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || current.dev !== opened.dev || current.ino !== opened.ino || !current.isFile() || current.nlink !== 1
      || await realpath(full) !== full) throw new Error(`Plugin resource changed while reading: ${path}`);
    return { bytes, mode: opened.mode & 0o7777 };
  } finally { await handle.close(); }
}

async function snapshot(root: string, stored: boolean): Promise<Snapshot> {
  const entries: InventoryEntry[] = []; const files = new Map<string, Buffer>();
  async function walk(path: string): Promise<void> {
    const full = join(root, path); const stat = await lstat(full);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(full) !== full) throw new Error(`Linked plugin directory: ${path}`);
    if (stored && (stat.mode & 0o7777) !== 0o555) throw new Error(`Stored plugin directory mode changed: ${path}`);
    entries.push({ path, kind: "directory", mode: 0o555 });
    for (const name of (await readdir(full)).sort()) {
      const child = path ? `${path}/${name}` : name;
      if (child === PLUGIN_INVENTORY_FILE) {
        if (stored) continue;
        throw new Error(`Reserved plugin resource: ${child}`);
      }
      pluginRelativePathSchema.parse(child);
      const childStat = await lstat(join(root, child));
      if (childStat.isDirectory() && !childStat.isSymbolicLink()) await walk(child);
      else {
        const { bytes, mode } = await readRegularFile(root, child);
        const intendedMode = mode & 0o111 ? 0o555 : 0o444;
        if (stored && mode !== intendedMode) throw new Error(`Stored plugin resource mode changed: ${child}`);
        entries.push({ path: child, kind: "file", mode: intendedMode, sha256: sha256(bytes) }); files.set(child, bytes);
      }
    }
  }
  await walk(""); entries.sort(comparePaths); return { entries, files };
}

function definitionFrom(content: Snapshot): PluginDefinition {
  const manifest = content.files.get("plugin.json");
  if (!manifest) throw new Error("Plugin package requires plugin.json");
  const definition = parsePluginDefinition(JSON.parse(manifest.toString("utf8")));
  const paths = [
    ...definition.skills.flatMap(skill => [skill.entry, ...skill.resources]), ...definition.scripts,
    ...definition.commands.map(command => command.adapter), ...(definition.auth ? [definition.auth.adapter] : []),
    ...(definition.taskConnector ? [definition.taskConnector.adapter] : []),
  ];
  for (const path of paths) if (!content.files.has(path)) throw new Error(`Missing declared plugin resource: ${path}`);
  for (const dependency of definition.dependencies) {
    if (dependency.source !== "package") continue; // Activation validates administrator assets, not package staging.
    const entry = content.entries.find(item => item.kind === "file" && item.path === dependency.path);
    if (!entry || entry.kind !== "file" || entry.sha256 !== dependency.sha256) throw new Error(`Missing or changed plugin dependency: ${dependency.id}`);
    if (dependency.executable && entry.mode !== 0o555) throw new Error(`Plugin dependency is not executable: ${dependency.id}`);
  }
  return definition;
}

async function loadPackage(root: string, expectedDigest: string): Promise<StoredPluginPackage> {
  const canonical = await directoryRoot(root);
  if (canonical !== resolve(root)) throw new Error("Stored plugin root contains links");
  const metadata = await readRegularFile(canonical, PLUGIN_INVENTORY_FILE);
  if (metadata.mode !== 0o444) throw new Error("Stored plugin inventory mode changed");
  const inventory = inventorySchema.parse(JSON.parse(metadata.bytes.toString("utf8")));
  if (digestOf(inventory.entries) !== expectedDigest) throw new Error("Plugin inventory digest mismatch");
  const content = await snapshot(canonical, true);
  if (JSON.stringify(content.entries) !== JSON.stringify(inventory.entries)) throw new Error("Plugin resource inventory mismatch");
  const definition = definitionFrom(content);
  return { ref: { pluginId: definition.id, version: definition.version, digest: expectedDigest }, definition, root: canonical };
}

/** Same inventory/manifest contract for synchronous SQLite critical sections (retain, activation, GC fencing). */
export function verifyPluginPackageSync(pkg: StoredPluginPackage): void {
  const expected = storedPluginPackageSchema.parse(pkg);
  const root = expected.root;
  if (realpathSync(root) !== resolve(root) || !lstatSync(root).isDirectory()) throw new Error("Stored plugin root contains links");
  const read = (path: string): {bytes: Buffer; mode: number} => {
    const full = join(root, path); const before = lstatSync(full);
    if (!before.isFile() || before.nlink !== 1 || realpathSync(full) !== full) throw new Error(`Invalid plugin resource: ${path}`);
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`Plugin resource changed: ${path}`);
      const bytes = readFileSync(fd); const after = fstatSync(fd); const current = lstatSync(full);
      if (after.size !== bytes.length || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
        || current.dev !== opened.dev || current.ino !== opened.ino || !current.isFile() || current.nlink !== 1
        || realpathSync(full) !== full) throw new Error(`Plugin resource changed: ${path}`);
      return {bytes, mode: opened.mode & 0o7777};
    } finally {closeSync(fd);}
  };
  const metadata = read(PLUGIN_INVENTORY_FILE);
  if (metadata.mode !== 0o444) throw new Error("Stored plugin inventory mode changed");
  const inventory = inventorySchema.parse(JSON.parse(metadata.bytes.toString("utf8")));
  if (digestOf(inventory.entries) !== expected.ref.digest) throw new Error("Plugin inventory digest mismatch");
  const content: Snapshot = {entries: [], files: new Map()};
  const walk = (path: string): void => {
    const full = join(root,path); const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(full) !== full || (stat.mode & 0o7777) !== 0o555) throw new Error(`Stored plugin directory changed: ${path}`);
    content.entries.push({path, kind:"directory", mode:0o555});
    for (const name of readdirSync(full).sort()) {
      const child = path ? `${path}/${name}` : name;
      if (child === PLUGIN_INVENTORY_FILE) continue;
      pluginRelativePathSchema.parse(child);
      const stat = lstatSync(join(root,child));
      if (stat.isDirectory() && !stat.isSymbolicLink()) walk(child);
      else {
        const {bytes,mode} = read(child); const intendedMode = mode & 0o111 ? 0o555 : 0o444;
        if (mode !== intendedMode) throw new Error(`Stored plugin resource mode changed: ${child}`);
        content.entries.push({path:child,kind:"file",mode:intendedMode,sha256:sha256(bytes)}); content.files.set(child,bytes);
      }
    }
  };
  walk(""); content.entries.sort(comparePaths);
  if (JSON.stringify(content.entries) !== JSON.stringify(inventory.entries)) throw new Error("Plugin resource inventory mismatch");
  const definition = definitionFrom(content);
  if (definition.id !== expected.ref.pluginId || definition.version !== expected.ref.version || JSON.stringify(definition) !== JSON.stringify(expected.definition)) {
    throw new Error("Plugin package reference or definition mismatch");
  }
}

export async function verifyPluginPackage(pkg: StoredPluginPackage): Promise<void> {
  const expected = storedPluginPackageSchema.parse(pkg);
  const actual = await loadPackage(expected.root, expected.ref.digest);
  if (JSON.stringify(actual.ref) !== JSON.stringify(expected.ref) || JSON.stringify(actual.definition) !== JSON.stringify(expected.definition)) {
    throw new Error("Plugin package reference or definition mismatch");
  }
}

/** Publish a fully verified copy by one rename; an existing version is never replaced. */
export async function stagePluginPackage(sourceDir: string, packagesRoot: string, validateIdentity?: (ref: PluginPackageRef) => void): Promise<StoredPluginPackage> {
  const source = await directoryRoot(sourceDir);
  if (within(source, resolve(packagesRoot))) throw new Error("Plugin store cannot be inside its source package");
  const content = await snapshot(source, false);
  const definition = definitionFrom(content); const digest = digestOf(content.entries);
  // The registry can reject a historical ID/version rewrite before publishing any assets.
  validateIdentity?.({pluginId: definition.id, version: definition.version, digest});
  await mkdir(packagesRoot, { recursive: true }); const packages = await directoryRoot(packagesRoot);
  if (within(source, packages)) throw new Error("Plugin store cannot be inside its source package");
  const parent = join(packages, definition.id); await mkdir(parent, { recursive: true });
  if (await directoryRoot(parent) !== parent) throw new Error("Plugin version parent contains links");
  const destination = join(parent, definition.version);
  async function existing(): Promise<StoredPluginPackage> {
    if (await directoryRoot(destination) !== destination) throw new Error("Plugin version contains links");
    const digests = await readdir(destination);
    if (digests.length !== 1 || digests[0] !== digest) throw new Error("Plugin version already contains a different or invalid digest");
    const pkg = await loadPackage(join(destination, digest), digest);
    if (pkg.ref.pluginId !== definition.id || pkg.ref.version !== definition.version) throw new Error("Stored plugin identity mismatch");
    return pkg;
  }
  let destinationExists = false;
  try { await lstat(destination); destinationExists = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (destinationExists) return existing();
  const temporary = await mkdtemp(join(parent, ".stage-"));
  const temporaryRoot = join(temporary, digest);
  try {
    await mkdir(temporaryRoot);
    for (const entry of content.entries) if (entry.kind === "directory" && entry.path) await mkdir(join(temporaryRoot, entry.path), { recursive: true });
    for (const entry of content.entries) if (entry.kind === "file") {
      await writeFile(join(temporaryRoot, entry.path), content.files.get(entry.path)!, { flag: "wx", mode: entry.mode });
      await chmod(join(temporaryRoot, entry.path), entry.mode);
    }
    await writeFile(join(temporaryRoot, PLUGIN_INVENTORY_FILE), JSON.stringify({ format: 1, entries: content.entries }), { flag: "wx", mode: 0o444 });
    await chmod(join(temporaryRoot, PLUGIN_INVENTORY_FILE), 0o444);
    for (const entry of [...content.entries].reverse()) if (entry.kind === "directory") await chmod(join(temporaryRoot, entry.path), 0o555);
    await loadPackage(temporaryRoot, digest);
    // Publish the entire version container so distinct digests cannot race into one version.
    // Freeze the version container only after rename: macOS <= 26.3 rejects renaming a 0o555 directory with EACCES.
    let published = false;
    try {
      await rename(temporary, destination);
      published = true;
    }
    catch (error) {
      // macOS reports EACCES when the concurrent winner's directory is read-only.
      if (!["EEXIST", "ENOTEMPTY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      try { await lstat(destination); }
      catch { throw error; }
      return await existing();
    }
    if (published) await chmod(destination, 0o555);
    return await existing();
  } finally {
    // Read-only staged directories need their owner write bit restored before cleanup.
    await chmod(temporary, 0o755).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    for (const entry of content.entries) if (entry.kind === "directory") {
      await chmod(join(temporaryRoot, entry.path), 0o755).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    }
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Prebuilt trusted bytes use the exact directory inventory, digest and verifier used by directory install. */
export interface EmbeddedPluginPackage {
    files: Record<string, {
        text: string;
        executable: boolean;
    }>;
}
export function stageEmbeddedPluginPackageSync(asset: EmbeddedPluginPackage, packagesRoot: string): StoredPluginPackage {
    const content: Snapshot = { entries: [{ path: '', kind: 'directory', mode: 0o555 }], files: new Map() };
    const directories = new Set<string>(['']);
    for (const [path, file] of Object.entries(asset.files)) {
        pluginRelativePathSchema.parse(path);
        content.files.set(path, Buffer.from(file.text));
        content.entries.push({ path, kind: 'file', mode: file.executable ? 0o555 : 0o444, sha256: sha256(file.text) });
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++)
            directories.add(parts.slice(0, i).join('/'));
    }
    for (const path of [...directories].filter(Boolean))
        content.entries.push({ path, kind: 'directory', mode: 0o555 });
    content.entries.sort(comparePaths);
    const definition = definitionFrom(content), digest = digestOf(content.entries);
    mkdirSync(packagesRoot, { recursive: true });
    if (realpathSync(packagesRoot) !== resolve(packagesRoot))
        throw Error('Plugin store contains links');
    const parent = join(packagesRoot, definition.id);
    mkdirSync(parent, { recursive: true });
    if (realpathSync(parent) !== parent)
        throw Error('Plugin parent contains links');
    const destination = join(parent, definition.version), pkg = { ref: { pluginId: definition.id, version: definition.version, digest }, definition, root: join(destination, digest) };
    const existing = () => { if (realpathSync(destination) !== destination || readdirSync(destination).length !== 1 || readdirSync(destination)[0] !== digest)
        throw Error('Plugin version already contains a different or invalid digest'); verifyPluginPackageSync(pkg); return pkg; };
    if (existsSync(destination))
        return existing();
    const temporary = mkdtempSync(join(parent, '.stage-')), root = join(temporary, digest);
    try {
        mkdirSync(root);
        for (const path of [...directories].filter(Boolean).sort())
            mkdirSync(join(root, path), { recursive: true });
        for (const entry of content.entries)
            if (entry.kind === 'file') {
                writeFileSync(join(root, entry.path), content.files.get(entry.path)!, { flag: 'wx', mode: entry.mode });
                chmodSync(join(root, entry.path), entry.mode);
            }
        writeFileSync(join(root, PLUGIN_INVENTORY_FILE), JSON.stringify({ format: 1, entries: content.entries }), { flag: 'wx', mode: 0o444 });
        chmodSync(join(root, PLUGIN_INVENTORY_FILE), 0o444);
        for (const path of [...directories].sort().reverse())
            chmodSync(join(root, path), 0o555);
        verifyPluginPackageSync({ ...pkg, root });
        // Freeze the version container only after rename: macOS <= 26.3 rejects renaming a 0o555 directory with EACCES.
        let published = false;
        try {
            renameSync(temporary, destination);
            published = true;
        }
        catch (e) {
            if (!existsSync(destination))
                throw e;
        }
        if (published)
            chmodSync(destination, 0o555);
        return existing();
    }
    finally {
        if (existsSync(temporary)) {
            chmodSync(temporary, 0o700);
            for (const path of directories)
                if (existsSync(join(root, path)))
                    chmodSync(join(root, path), 0o700);
            rmSync(temporary, { recursive: true, force: true });
        }
    }
}
