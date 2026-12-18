import { openSync, closeSync, readSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { verifyFixedFile } from "../accounts/personal-tools/dws-binary.ts";

export interface PersonalDwsPin { ownerAccountId: string; path: string; sha256: string }

const SHIM_SEGMENTS = new Set(["native-cli-bin", "plugin-command-bins", "dws-gate-bin", "dws-gate-bins"]);

function hasShimSegment(path: string): boolean {
  return path.split("/").some(name => SHIM_SEGMENTS.has(name));
}

function hasSupportedExecutableHeader(filePath: string, signatures: readonly string[], allowShebang: boolean): boolean {
  const fd = openSync(filePath, "r");
  try {
    const magic = Buffer.alloc(4);
    const bytesRead = readSync(fd, magic, 0, 4, 0);
    if (allowShebang && bytesRead >= 2 && magic[0] === 0x23 && magic[1] === 0x21) return true; // "#!" script
    return bytesRead === 4 && signatures.includes(magic.toString("hex"));
  } finally {
    closeSync(fd);
  }
}

/** Only 'up' with a supervised host executor can issue this grant. Auto-discovery skips shell
 * dispatchers on PATH; an explicit `binary` (`VOXLOOM_DWS_BINARY` / `--dws-binary`) pins a
 * verified native binary or `#!` executable script directly and never silently falls back to PATH. */
export function personalDwsPin(options: {
  enabled: boolean; hostEnv: boolean; ownerAccountId: string; path: string;
  binary?: string | undefined;
  home?: string; platform?: NodeJS.Platform;
}): PersonalDwsPin | undefined {
  const platform = options.platform ?? process.platform;
  if (!options.enabled || !options.hostEnv || !options.ownerAccountId || !["darwin","linux"].includes(platform)) return;
  const signatures = platform === "linux" ? ["7f454c46"] : ["feedface","feedfacf","cefaedfe","cffaedfe","cafebabe","bebafeca","cafebabf","bfbafeca"];
  const explicit = options.binary?.trim();
  if (explicit !== undefined && explicit !== "") {
    if (!isAbsolute(explicit) || hasShimSegment(explicit)) return;
    let resolved: string;
    try { resolved = realpathSync(explicit); } catch { return; }
    if (hasShimSegment(resolved)) return;
    const pin = verifyFixedFile({ path: resolved, executable: true, canonical: true });
    if (!pin.ok) return;
    try {
      if (!hasSupportedExecutableHeader(pin.path, signatures, true)) return;
    } catch { return; }
    return { ownerAccountId: options.ownerAccountId, path: pin.path, sha256: pin.sha256 };
  }
  const directories = new Set([...options.path.split(delimiter), join(options.home ?? homedir(), ".local", "bin")]);
  for (const directory of directories) {
    if (!isAbsolute(directory) || hasShimSegment(directory)) continue;
    let path: string;
    try { path = realpathSync(join(directory, "dws")); } catch { continue; }
    const pin = verifyFixedFile({path, executable:true, canonical:true});
    if (!pin.ok) return;
    try {
      if (!hasSupportedExecutableHeader(path, signatures, false)) continue;
    } catch { return; }
    return {ownerAccountId:options.ownerAccountId, path:pin.path, sha256:pin.sha256};
  }
}
