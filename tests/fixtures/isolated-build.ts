import type { FixtureBuildRequest, FixtureBuildResult } from "../helpers/isolated-build.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const request = JSON.parse(await Bun.stdin.text()) as FixtureBuildRequest;
const built = await Bun.build({
  ...request.config,
  plugins: request.plugins.map(plugin => ({ name: plugin.name, setup(build) {
    for (const rule of plugin.rules) {
      const filter = new RegExp(rule.filter);
      const options = rule.namespace === undefined ? { filter } : { filter, namespace: rule.namespace };
      if (rule.kind === "onLoad") build.onLoad(options, () => ({ ...rule.result }));
      else build.onResolve(options, () => ({ ...rule.result }));
    }
  } })),
});
const result: FixtureBuildResult = { success: built.success, logs: built.logs.map(String) };
// Bun's compiled Mach-O may retain an invalid signature. Match the shipped
// build's ad-hoc signing before relocation, hashing or execution by a fixture.
const compile = request.config.compile;
if (built.success && process.platform === "darwin" && typeof compile === "object" && compile !== null && typeof compile.outfile === "string") {
  // The default identifier uses Bun's stable Mach-O UUID and the basename
  // (often just "built") across different fixture payloads. Give each payload
  // its own signing identity before relocation and loader qualification.
  const digest = createHash("sha256").update(readFileSync(compile.outfile)).digest("hex");
  const signed = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", `org.voxloom.fixture.${digest}`, compile.outfile], { stdout: "pipe", stderr: "pipe" });
  if (signed.exitCode !== 0) {
    result.success = false;
    result.logs.push(`Cannot sign compiled fixture: ${signed.stderr.toString().trim()}`);
  } else {
    const verified = Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", compile.outfile], { stdout: "pipe", stderr: "pipe" });
    if (verified.exitCode !== 0) {
      result.success = false;
      result.logs.push(`Cannot verify compiled fixture: ${verified.stderr.toString().trim()}`);
    }
  }
}
if (built.success && request.output === "text") result.outputText = await built.outputs[0]!.text();
process.stdout.write(JSON.stringify(result));
