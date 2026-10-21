/** Offline operator recovery only. No runtime alias, implicit search, credential access or service restart. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
const digest = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const relativePath = z.string().min(1).max(1024).regex(/^[A-Za-z0-9._/-]+$/u).refine(p => !isAbsolute(p) && p.split("/").every(x => x !== "" && x !== "." && x !== ".."));
const schema = z.object({
  sourceProject: z.string(), sourceSkill: z.string(), expectedSkillSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  legacyReference: z.string().regex(/^\/(?:[^\s`'"\\\u0000-\u001f]+)$/u),
  workspaceRoot: z.string(), projectRelativePath: relativePath, skillStagingDirectory: z.string(),
  files: z.array(z.object({ path: relativePath, sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict()).min(1).max(10_000),
}).strict();
function fail(reason: string): never { throw Error(`legacy_project_${reason}`); }
function safe(path: string, mustExist = true): void {
  if (!isAbsolute(path) || resolve(path) !== path) fail("path_invalid");
  let current = path;
  for (;;) {
    try { if (lstatSync(current).isSymbolicLink()) fail("path_invalid"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (current === dirname(current)) break;
    current = dirname(current);
  }
  if (mustExist && (!existsSync(path) || realpathSync(path) !== path)) fail("path_invalid");
}
function nested(a: string, b: string): boolean { const s = relative(a, b); return s === "" || (!isAbsolute(s) && s !== ".." && !s.startsWith(`..${sep}`)); }
function listing(root: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const name of readdirSync(join(root, prefix))) {
    const p = prefix ? `${prefix}/${name}` : name, physical = join(root, p), stat = lstatSync(physical);
    if (stat.isSymbolicLink()) fail("path_invalid");
    if (stat.isDirectory()) { if (name !== "__pycache__") files.push(...listing(root, p)); }
    else if (stat.isFile()) files.push(p);
    else fail("path_invalid");
  }
  return files.sort();
}
export function recoverLegacyProject(input: unknown, options: { apply?: boolean; servicesStopped?: boolean } = {}): {
  mode: "dry_run" | "applied"; projectPath: string; skillPackagePath: string; files: number;
} {
  const parsed = schema.safeParse(input); if (!parsed.success) fail("manifest_invalid");
  const m = parsed.data;
  if (options.apply && options.servicesStopped !== true) fail("services_must_be_stopped");
  safe(m.sourceProject); safe(m.sourceSkill); safe(m.workspaceRoot); safe(m.skillStagingDirectory, false);
  if (!lstatSync(m.sourceProject).isDirectory() || !lstatSync(m.workspaceRoot).isDirectory()) fail("path_invalid");
  const target = join(m.workspaceRoot, m.projectRelativePath), stage = m.skillStagingDirectory;
  safe(target, false);
  // Source, target and staging must not overlap: an import cannot rewrite its own evidence.
  for (const [a, b] of [[m.sourceProject, target], [m.sourceProject, stage], [m.sourceSkill, target], [m.sourceSkill, stage], [target, stage]]) {
    if (nested(a!, b!) || nested(b!, a!)) fail("path_invalid");
  }
  const paths = m.files.map(f => f.path).sort();
  if (new Set(paths).size !== paths.length || JSON.stringify(listing(m.sourceProject)) !== JSON.stringify(paths)) fail("file_manifest_mismatch");
  let bytes = 0;
  const contents = new Map<string, Buffer>();
  for (const file of m.files) {
    const path = join(m.sourceProject, file.path); safe(path);
    bytes += lstatSync(path).size; if (bytes > 32 * 1024 * 1024) fail("size_limit");
    const content = readFileSync(path); if (digest(content) !== file.sha256) fail("digest_mismatch"); contents.set(file.path, content);
  }
  const skillBytes = readFileSync(m.sourceSkill);
  if (digest(skillBytes) !== m.expectedSkillSha256) fail("digest_mismatch");
  const skill = skillBytes.toString("utf8");
  // Only an explicitly evidenced literal is replaced; do not guess which other absolute paths mean the same project.
  const escaped = m.legacyReference.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const reference = new RegExp(escaped + "(?=$|\\s|/|\\x60|\\x22|\\x27|\\)|\\])", "gu");
  if (!reference.test(skill)) fail("reference_missing");
  reference.lastIndex = 0;
  const repaired = Buffer.from(skill.replace(reference, () => `./${m.projectRelativePath}`));
  const checkTarget = (path: string, expected: Map<string, Buffer>): void => {
    safe(path, false); if (!existsSync(path)) return;
    if (!lstatSync(path).isDirectory() || JSON.stringify(listing(path)) !== JSON.stringify([...expected.keys()].sort())) fail("conflict");
    for (const [file, content] of expected) { const p = join(path, file); safe(p); if (digest(readFileSync(p)) !== digest(content)) fail("conflict"); }
  };
  const skillContents = new Map([["SKILL.md", repaired]]);
  checkTarget(target, contents); checkTarget(stage, skillContents);
  if (options.apply) {
    // Recheck live evidence before the first mutation. Sources and existing targets are never overwritten.
    if (JSON.stringify(listing(m.sourceProject)) !== JSON.stringify(paths)) fail("file_manifest_mismatch");
    for (const file of m.files) if (digest(readFileSync(join(m.sourceProject, file.path))) !== file.sha256) fail("digest_mismatch");
    if (digest(readFileSync(m.sourceSkill)) !== m.expectedSkillSha256) fail("digest_mismatch");
    for (const [directory, files] of [[target, contents], [stage, skillContents]] as const) {
      if (existsSync(directory)) { checkTarget(directory, files); continue; }
      safe(directory, false); mkdirSync(directory, { recursive: true, mode: 0o700 });
      for (const [file, content] of files) { const p = join(directory, file); mkdirSync(dirname(p), { recursive: true, mode: 0o700 }); writeFileSync(p, content, { flag: "wx", mode: directory === target && (lstatSync(join(m.sourceProject, file)).mode & 0o111) !== 0 ? 0o700 : 0o600 }); }
      checkTarget(directory, files);
    }
  }
  return { mode: options.apply ? "applied" : "dry_run", projectPath: target, skillPackagePath: stage, files: contents.size };
}
