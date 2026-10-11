import { pluginIdSchema } from "../../plugins/model.ts";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import type { PersonalProvider } from "./model.ts";
import { join } from "node:path";
import { assertPersonalPlatformStorageRoot } from "./control-store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface DwsGenerationDirs { dir: string; config: string; keychain: string; home: string; tmp: string }
export interface PersonalCredentialDirs {
  /** `<platformRoot>/personal-auth` */
  readonly root: string;
  /** `<platformRoot>/personal-auth-invocations`: allocation parent for sandbox invocation dirs. */
  readonly invocationRoot: string;
  /** Throws unless the platform root and (if present) the credential root are safe. Creates nothing. */
  assertRootValid(): void;
  ensureInvocationRoot(): string;
  /** Allocate only a fresh empty generation; EEXIST never adopts an old tree. */
  createGenerationDir(userId: string, provider: PersonalProvider, generation: number): void;
  ensureGenerationDir(userId: string, provider: PersonalProvider, generation: number): DwsGenerationDirs;
  removeGenerationDir(userId: string, provider: PersonalProvider, generation: number): boolean;
  removeProviderDirs(userId: string, provider: PersonalProvider): boolean;
}

function invalid(): never { throw new Error("Invalid personal credential directory request"); }
function checkId(userId: unknown): string {
  if (typeof userId !== "string" || !UUID.test(userId)) invalid();
  return userId;
}
function checkGeneration(generation: unknown): number {
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || generation > 999_999_999_999_999) invalid();
  return generation;
}
function checkProvider(provider: unknown): PersonalProvider { const parsed = pluginIdSchema.safeParse(provider); if (!parsed.success) invalid(); return parsed.data; }
function lstatOrNull(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function assertPrivateDir(path: string): void {
  const stat = lstatOrNull(path);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) invalid();
}
/** mkdir (never recursive, never following), then lstat the component: EEXIST is accepted only if it verifies. */
function ensureDir(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertPrivateDir(path);
}

export function createPersonalCredentialDirs(platformRoot: string): PersonalCredentialDirs {
  const root = join(platformRoot, "personal-auth");
  const invocationRoot = join(platformRoot, "personal-auth-invocations");
  const assertRootValid = () => {
    assertPersonalPlatformStorageRoot(platformRoot);
    for (const path of [root, invocationRoot]) if (lstatOrNull(path)) assertPrivateDir(path);
  };
  const ensureRoot = () => { assertPersonalPlatformStorageRoot(platformRoot); ensureDir(root); };
  /**
   * Verifies every existing component down from the root; returns false if one is absent. Ancestors must be private
   * directories. The LAST component is only required to be a real directory we own: a running DWS can recreate its tree
   * with its own umask (e.g. 0755), and that must stay removable.
   */
  const walk = (parts: string[]): string | null => {
    assertRootValid();
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const stat = lstatOrNull(current);
      if (!stat) return null;
      if (index < parts.length - 1) assertPrivateDir(current);
      else if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.()) invalid();
    }
    return current;
  };
  /** Removes a tree of entries we own, whatever their mode. Never follows a symlink; refuses foreign owners. */
  const removeTree = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.uid !== process.getuid?.()) invalid();
    if (!stat.isDirectory()) { unlinkSync(path); return; } // files and symlinks (the link itself)
    if ((stat.mode & 0o700) !== 0o700) chmodSync(path, 0o700);
    for (const name of readdirSync(path)) removeTree(join(path, name));
    rmdirSync(path);
  };
  const remove = (parts: string[]) => {
    const target = walk(parts);
    if (target === null) return false;
    removeTree(target);
    return true;
  };
  return {
    root, invocationRoot, assertRootValid,
    ensureInvocationRoot() { assertPersonalPlatformStorageRoot(platformRoot); ensureDir(invocationRoot); return invocationRoot; },
    createGenerationDir(userId, provider, generation) {
      const id=checkId(userId),p=checkProvider(provider),n=checkGeneration(generation);
      ensureRoot();ensureDir(join(root,id));ensureDir(join(root,id,p));
      // The final mkdir is deliberately exclusive. The caller owns the tree only on success.
      mkdirSync(join(root,id,p,`generation-${n}`),{mode:0o700});
    },
    ensureGenerationDir(userId, provider, generation) {
      const id = checkId(userId); const p = checkProvider(provider); const n = checkGeneration(generation);
      ensureRoot();
      const dir = join(root, id, p, `generation-${n}`);
      for (const path of [join(root, id), join(root, id, p), dir]) ensureDir(path);
      const made = { dir, config: join(dir, "config"), keychain: join(dir, "keychain"), home: join(dir, "home"), tmp: join(dir, "tmp") };
      for (const path of [made.config, made.keychain, made.home, made.tmp]) ensureDir(path);
      return made;
    },
    removeGenerationDir(userId, provider, generation) {
      return remove([checkId(userId), checkProvider(provider), `generation-${checkGeneration(generation)}`]);
    },
    removeProviderDirs(userId, provider) { return remove([checkId(userId), checkProvider(provider)]); },
  };
}
