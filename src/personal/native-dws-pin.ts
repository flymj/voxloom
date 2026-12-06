import { openSync, closeSync, readSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { verifyFixedFile } from "../accounts/personal-tools/dws-binary.ts";

export interface PersonalDwsPin { ownerAccountId: string; path: string; sha256: string }

/** Only 'up' with a supervised host executor can issue this grant. A shell dispatcher
 * would pin the wrapper but leave the executable it launches outside the pin. */
export function personalDwsPin(options: {
  enabled: boolean; hostEnv: boolean; ownerAccountId: string; path: string;
  home?: string; platform?: NodeJS.Platform;
}): PersonalDwsPin | undefined {
  const platform = options.platform ?? process.platform;
  if (!options.enabled || !options.hostEnv || !options.ownerAccountId || !["darwin","linux"].includes(platform)) return;
  const signatures = platform === "linux" ? ["7f454c46"] : ["feedface","feedfacf","cefaedfe","cffaedfe","cafebabe","bebafeca","cafebabf","bfbafeca"];
  const directories = new Set([...options.path.split(delimiter), join(options.home ?? homedir(), ".local", "bin")]);
  for (const directory of directories) {
    if (!isAbsolute(directory) || directory.split("/").some(name => name === "native-cli-bin" || name === "plugin-command-bins" || name === "dws-gate-bin" || name === "dws-gate-bins")) continue;
    let path: string;
    try { path = realpathSync(join(directory, "dws")); } catch { continue; }
    const pin = verifyFixedFile({path, executable:true, canonical:true});
    if (!pin.ok) return;
    try {
      const fd = openSync(path, "r");
      try {
        const magic = Buffer.alloc(4);
        if (readSync(fd, magic, 0, 4, 0) !== 4 || !signatures.includes(magic.toString("hex"))) continue;
      } finally { closeSync(fd); }
    } catch { return; }
    return {ownerAccountId:options.ownerAccountId, path:pin.path, sha256:pin.sha256};
  }
}
