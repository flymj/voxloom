// Vivarium consumer contract. Keep vendored copies byte-identical.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

const pending = new Map();
const MAX_BLOB = 64 * 1024 * 1024;

function git(repo, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", repo, ...args], {
      encoding: "buffer", timeout: 120000, maxBuffer: MAX_BLOB + 1048576,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:ssh:https" },
    }, (error, stdout) => error ? reject(new Error("Marketplace Git operation failed: " + args[0], { cause: error })) : resolve(stdout));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function relativePath(value) {
  if (typeof value !== "string") throw new Error("Missing package path");
  const cleaned = value.replace(/^\.\//, "");
  if (!cleaned || /[\\:\x00-\x1f]/u.test(cleaned) || cleaned.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase()))) {
    throw new Error("Invalid package path");
  }
  return cleaned;
}

function validateSearchFields(record) {
  for (const field of ["aliases", "taskWords"]) {
    if (record[field] !== undefined && (!Array.isArray(record[field]) || record[field].some(v => typeof v !== "string"))) {
      throw new Error("Invalid marketplace search metadata");
    }
  }
}

function parseCatalog(bytes) {
  const catalog = JSON.parse(bytes.toString("utf8"));
  if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.packages)) throw new Error("Unsupported Vivarium catalog");
  const seen = new Set();
  for (const pkg of catalog.packages) {
    if (typeof pkg?.packageId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(pkg.packageId) || seen.has(pkg.packageId) ||
        (typeof pkg.version !== "string" && !(pkg.kind === "tui-plugin" && pkg.version === null)) || !Array.isArray(pkg.entries) || pkg.entries.some(e => typeof e?.entryId !== "string")) {
      throw new Error("Invalid or duplicate marketplace package");
    }
    relativePath(pkg.path);
    validateSearchFields(pkg);
    const entries = new Set();
    for (const entry of pkg.entries) {
      if (entries.has(entry.entryId)) throw new Error("Duplicate marketplace entry");
      entries.add(entry.entryId);
      validateSearchFields(entry);
      if (entry.installPath !== undefined) relativePath(entry.installPath);
    }
    if (pkg.components !== undefined && (!Array.isArray(pkg.components) || pkg.components.some(c => typeof c !== "string"))) {
      throw new Error("Invalid marketplace components");
    }
    seen.add(pkg.packageId);
  }
  return catalog;
}

async function readCatalog(source, cacheDir, refresh) {
  const store = path.join(cacheDir, createHash("sha256").update(source).digest("hex"));
  await mkdir(store, { recursive: true, mode: 0o700 });
  await git(store, ["init", "--bare", "--quiet"]);
  const head = "refs/vivarium/catalog";
  const read = async ref => {
    const revision = (await git(store, ["rev-parse", "--verify", ref + "^{commit}"])).toString().trim();
    const catalog = parseCatalog(await git(store, ["show", revision + ":catalog.json"]));
    return { source, cacheDir, revision, catalog };
  };
  const previous = await git(store, ["rev-parse", "--verify", head]).then(buf => buf.toString().trim(), () => "");
  if (!refresh && previous) return read(previous);
  // Fetch into a unique ref so concurrent requests consume the revision they fetched.
  const ref = "refs/vivarium/fetch/" + randomUUID();
  try {
    await git(store, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", source, "HEAD:" + ref]);
    const result = await read(ref);
    try {
      await git(store, ["update-ref", head, result.revision, previous]);
      return result;
    } catch (error) {
      // Another process may have published while this fetch was in flight.
      const current = await read(head);
      if (current.revision === previous) throw error;
      return current;
    }
  } finally {
    await git(store, ["update-ref", "-d", ref]).catch(() => {});
  }
}

export async function loadCatalog(source, { cacheDir, refresh = false }) {
  if (typeof source !== "string" || !source || source.startsWith("-") || /[\x00-\x1f]/u.test(source)) throw new Error("Invalid marketplace source");
  if (!path.isAbsolute(source) && !source.startsWith("https://") && !source.startsWith("ssh://") && !/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(source)) {
    throw new Error("Choose an absolute Git checkout, HTTPS or SSH marketplace source");
  }
  cacheDir = path.resolve(cacheDir);
  const key = JSON.stringify([source, cacheDir, refresh]);
  if (!pending.has(key)) pending.set(key, readCatalog(source, cacheDir, refresh).finally(() => pending.delete(key)));
  return pending.get(key);
}

function normalizeSearch(value) {
  return value.toLowerCase().trim().replace(/\s+/gu, " ");
}

function searchRank(query, pkg, entry) {
  if (!query) return 7;
  const entryId = entry?.entryId ?? "";
  const qualified = entry ? pkg.packageId + "/" + entryId : "";
  const packageNames = [pkg.packageId, pkg.displayName ?? ""];
  const terms = [
    ...(entry?.aliases ?? []), ...(entry?.taskWords ?? []),
    ...(pkg.aliases ?? []), ...(pkg.taskWords ?? []),
  ];
  const descriptions = [entry?.description ?? "", pkg.description ?? ""];
  const names = [qualified, entryId, ...packageNames];
  const groups = [
    [qualified], [entryId], packageNames, terms, names.concat(terms), descriptions,
  ];
  const rank = groups.findIndex((fields, index) => fields
    .map(normalizeSearch)
    .some(field => index < 4 ? field === query : field.includes(query)));
  if (rank >= 0) return rank;
  const fields = [...names, ...terms, ...descriptions].map(normalizeSearch);
  return query.split(" ").every(word => fields.some(field => field.includes(word))) ? 6 : -1;
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function searchCatalogEntries(catalog, query = "") {
  query = normalizeSearch(query);
  const matches = [];
  for (const pkg of catalog.packages) {
    for (const entry of pkg.entries) {
      const rank = searchRank(query, pkg, entry);
      if (rank >= 0) matches.push({ pkg, entry, rank });
    }
  }
  return matches.sort((a, b) => a.rank - b.rank || compareIds(a.pkg.packageId, b.pkg.packageId) ||
    compareIds(a.entry.entryId, b.entry.entryId)).map(({ pkg, entry }) => ({ pkg, entry }));
}

export function searchCatalog(catalog, query = "") {
  query = normalizeSearch(query);
  const matches = [];
  for (const pkg of catalog.packages) {
    const ranks = [searchRank(query, pkg), ...pkg.entries.map(entry => searchRank(query, pkg, entry))];
    const rank = Math.min(...ranks.filter(rank => rank >= 0));
    if (Number.isFinite(rank)) matches.push({ pkg, rank });
  }
  return matches.sort((a, b) => a.rank - b.rank || compareIds(a.pkg.packageId, b.pkg.packageId)).map(({ pkg }) => pkg);
}

export async function materializePackage(snapshot, packageId, destination) {
  const pkg = snapshot.catalog.packages.find(p => p.packageId === packageId);
  if (!pkg || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot.revision)) throw new Error("Unknown marketplace package or revision");
  const store = path.join(snapshot.cacheDir, createHash("sha256").update(snapshot.source).digest("hex"));
  const tree = snapshot.revision + ":" + relativePath(pkg.path);
  const list = await git(store, ["ls-tree", "-rlz", tree]);
  const entries = list.toString("utf8").split("\0").filter(Boolean).map(line => {
    const m = /^(100644|100755|120000) blob ([0-9a-f]+) +([0-9]+)\t(.+)$/u.exec(line);
    if (!m || Number(m[3]) > MAX_BLOB) throw new Error("Unsupported marketplace tree entry");
    return { mode: m[1], oid: m[2], size: Number(m[3]), name: relativePath(m[4]) };
  });
  if (!entries.length) throw new Error("Empty marketplace package");
  await mkdir(destination, {mode: 0o700});
  try {
    const root = await realpath(destination);
    const links = [];
    let offset = 0;
    while (offset < entries.length) {
      let end = offset, size = 0;
      do { size += entries[end++].size; } while (end < entries.length && end - offset < 256 && size + entries[end].size < 8 * 1024 * 1024);
      const batch = entries.slice(offset, end);
      const data = await git(store, ["cat-file", "--batch"], batch.map(e => e.oid).join("\n") + "\n");
      let cursor = 0;
      for (const entry of batch) {
        const nl = data.indexOf(10, cursor);
        if (data.toString("ascii", cursor, nl) !== entry.oid + " blob " + entry.size) throw new Error("Incomplete Git object");
        const bytes = data.subarray(nl + 1, nl + 1 + entry.size);
        cursor = nl + entry.size + 2;
        const file = path.join(root, entry.name);
        await mkdir(path.dirname(file), {recursive: true});
        if (entry.mode === "120000") {
          const target = bytes.toString("utf8");
          if (path.isAbsolute(target) || /[\\:\x00-\x1f]/u.test(target)) throw new Error("Unsupported package symlink");
          links.push({file,target});
        } else {
          await writeFile(file, bytes, {flag:"wx"});
          await chmod(file, entry.mode === "100755" ? 0o755 : 0o644);
        }
      }
      offset = end;
    }
    for (const link of links) await symlink(link.target, link.file);
    for (const link of links) {
      const target = await realpath(link.file);
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error("Package symlink escapes its root");
    }
  } catch (error) {
    await rm(destination, {recursive: true, force: true});
    throw error;
  }
}
