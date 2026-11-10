import { lstatSync, realpathSync } from "node:fs";

interface Metadata {
  uid: number; mode: number; nlink: number;
  isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean;
}
interface CredentialFilesystem { lstat(path: string): Metadata; realpath(path: string): string }
interface CredentialEnvironment { platform?: string | undefined; directory?: string | undefined; filesystem?: CredentialFilesystem }

/** Admit only systemd's root-owned, readonly delivery of this unit's link credential. */
export function isSystemdLinkCredential(file: string, environment: CredentialEnvironment = {}): boolean {
  const platform = environment.platform ?? process.platform;
  const directory = environment.directory ?? process.env.CREDENTIALS_DIRECTORY;
  if (platform !== "linux" || directory === undefined || !/^\/run\/credentials\/[A-Za-z0-9:_.@\\-]+\.service$/u.test(directory) || file !== directory + "/link-secret") return false;
  const filesystem = environment.filesystem ?? { lstat: lstatSync, realpath: realpathSync };
  try {
    for (const path of ["/", "/run", "/run/credentials", directory]) {
      const stat = filesystem.lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || filesystem.realpath(path) !== path) return false;
    }
    const stat = filesystem.lstat(file), mode = stat.mode & 0o7777;
    return !stat.isSymbolicLink() && stat.isFile() && stat.uid === 0 && stat.nlink === 1 && (mode === 0o400 || mode === 0o440) && filesystem.realpath(file) === file;
  } catch { return false; }
}
