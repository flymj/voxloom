import { resolve } from "node:path";
import { CONSOLE_HTML, CONSOLE_CSS, CONSOLE_JS } from "../src/admin/console/generated.ts";
import { checkConsoleBundle } from "./build-console.ts";
import { startConsolePreview } from "./lib/console-preview.ts";

export function parsePreviewOptions(args: readonly string[]): { upstream: string; port: number } {
  const result = { upstream: "http://127.0.0.1:47821", port: 47825 };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!key || !value || !["--port", "--upstream"].includes(key) || seen.has(key)) throw new Error("Usage: bun run console:preview [--port PORT] [--upstream http://127.0.0.1:PORT]");
    seen.add(key);
    if (key === "--port") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("Preview port must be between 1 and 65535.");
      result.port = Number(value);
    } else result.upstream = value;
  }
  return result;
}

if (import.meta.main) {
  try {
    const options = parsePreviewOptions(process.argv.slice(2));
    await checkConsoleBundle(resolve(import.meta.dir, ".."));
    const server = await startConsolePreview({ ...options, assets: { html: CONSOLE_HTML, css: CONSOLE_CSS, js: CONSOLE_JS } });
    console.log(`VoxLoom V2 preview: ${server.origin}/`);
    console.log(`Existing local Console: ${new URL(options.upstream).origin}/`);
    const close = async () => { await server.stop(); process.exit(0); };
    process.on("SIGINT", () => void close());
    process.on("SIGTERM", () => void close());
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to start the local Console preview.");
    process.exitCode = 1;
  }
}
