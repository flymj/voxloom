import type { FixtureBuildRequest, FixtureBuildResult } from "../helpers/isolated-build.ts";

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
if (built.success && request.output === "text") result.outputText = await built.outputs[0]!.text();
process.stdout.write(JSON.stringify(result));
