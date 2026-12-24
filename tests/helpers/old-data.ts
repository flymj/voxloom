import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rebase } from "../../src/migrate/rebase.ts";
import { describeTree, isEngineDatabase, type Manifest } from "../../src/migrate/snapshot.ts";
import { DATA_ORIGIN_FILE } from "../../src/migrate/state.ts";
import { seedDefaultProviderSkills } from "../provider-skills-fixture.ts";

/** Data directories that were filled by released versions; see make.ts there. */
export const OLD_DATA = resolve(import.meta.dir, "../fixtures/old-data");
/** Where make.ts filled them. */
const MADE_AT = "/tmp/voxloom-old-data/data";

/** Makes `target` the data directory in `file`, with the paths in it pointed there. Used by Flybots' scripts/e2e-upgrade.mts too. */
export function unpackOldData(file: string, target: string, modelPort: number): void {
  mkdirSync(target, { recursive: true });
  const root = realpathSync(target), done = Bun.spawnSync(["tar", "-xzf", file, "-C", root]);
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  chmodSync(root, 0o700);
  const entries = describeTree(root), databases = Object.fromEntries(entries.filter(entry => entry.type === "file" && isEngineDatabase(root, entry.path)).map(entry => [entry.path, { rows: {} }]));
  rebase(root, { root: MADE_AT, entries, databases } as unknown as Manifest, root);
  writeFileSync(join(root, DATA_ORIGIN_FILE), JSON.stringify({ path: MADE_AT }));
  // The scripted model listens somewhere else today; the key stays the one that was saved.
  const provisions = join(root, "provisions.json");
  writeFileSync(provisions, readFileSync(provisions, "utf8").replace(/http:\/\/127\.0\.0\.1:\d+/u, `http://127.0.0.1:${modelPort}`));
  seedDefaultProviderSkills(root);
}
