import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A real, minimal package fixture; the host validates it without executing any code. */
export function writePluginPackage(root: string, input: {
  id: string; version?: string; files?: Record<string, string>;
}): string {
  const source = join(root, `${input.id}-${crypto.randomUUID()}`);
  const files = { "skills/guide/SKILL.md": "---\nname: guide\ndescription: Plugin guide\n---\nUse the plugin.\n", ...input.files };
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "plugin.json"), JSON.stringify({
    id: input.id, version: input.version ?? "1.0.0", hostApiVersion: 1,
    display: { name: "Example plugin", description: "An example plugin", icon: "package" },
    configFields: [], auth: null, capabilities: [],
    skills: [{ name: "guide", description: "Plugin guide", entry: "skills/guide/SKILL.md", resources: [] }],
    scripts: [], commands: [], dependencies: [], credentialFormat: "v1",
  }, null, 2));
  for (const [relative, content] of Object.entries(files)) {
    const path = join(source, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return source;
}
