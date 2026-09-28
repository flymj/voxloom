import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildConsoleBundle, serializeConsoleBundle } from "./lib/console-bundle.ts";

export async function checkConsoleBundle(projectRoot: string): Promise<void> {
  const expected = Buffer.from(serializeConsoleBundle(await buildConsoleBundle(projectRoot)), "utf8");
  const target = join(projectRoot, "src/admin/console/generated.ts");
  let actual: Buffer;
  try {
    actual = await readFile(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`Console generated bundle is missing: ${target}. Run bun run console:build.`, { cause: error });
  }
  if (!actual.equals(expected)) {
    throw new Error(`Console generated bundle is stale: ${target}. Run bun run console:build.`);
  }
}

export async function writeConsoleBundle(projectRoot: string): Promise<void> {
  const source = serializeConsoleBundle(await buildConsoleBundle(projectRoot));
  const target = join(projectRoot, "src/admin/console/generated.ts");
  const temporary = `${target}.${randomUUID()}.tmp`;
  // Open exclusively before cleanup ownership begins; never remove someone else's file.
  const file = await open(temporary, "wx");
  try {
    try {
      await file.writeFile(source, "utf8");
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || (args[0] !== "--check" && args[0] !== "--write")) {
    console.error("Usage: bun scripts/build-console.ts --check | --write");
    process.exitCode = 1;
  } else {
    try {
      const projectRoot = resolve(import.meta.dir, "..");
      if (args[0] === "--check") await checkConsoleBundle(projectRoot);
      else await writeConsoleBundle(projectRoot);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
