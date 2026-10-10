import { resolve } from "node:path";

if (process.argv.length !== 4) throw new Error("Expected project root and fixture output directory");
const root = resolve(process.argv[2]!);
const directory = resolve(process.argv[3]!);
const entry = resolve(root, "src/main.ts");
const cli = resolve(root, "src/cli.ts");

// Keep bundler resource ownership outside the test process and its SQLite handles.
for (const behavior of ["exit", "return", "throw", "import-throw"]) {
  const output = resolve(directory, behavior + ".js");
  const built = await Bun.build({ entrypoints: [entry], target: "bun", define: { VOXLOOM_BINARY_MODE: '"compiled"' }, plugins: [{
    name: "entry-import-sentinels",
    setup(build) {
      build.onLoad({ filter: /\/cli\.ts$/ }, args => {
        if (args.path !== cli) return;
        return { loader: "ts", contents: `
          process.stdout.write("cli-imported\\n");
          export async function runCli(args) {
            return { code: 0, stdout: JSON.stringify(args), stderr: "" };
          }
        ` };
      });
      build.onResolve({ filter: /^@aerie\/agent-core\/process-supervision$/ }, () => ({
        path: "supervision", namespace: "entry-fixture",
      }));
      build.onLoad({ filter: /.*/, namespace: "entry-fixture" }, () => ({ loader: "ts", contents: `
        ${behavior === "import-throw" ? 'throw new Error("synthetic-private-import-error");' : 'process.stdout.write("supervision-imported\\n");'}
        export async function runProcessSupervisionRole(role) {
          process.stdout.write("role:" + role + "\\n");
          ${behavior === "exit" ? "process.exit(81);" : behavior === "throw" ? 'throw new Error("synthetic-private-loader-error");' : "return false;"}
        }
      ` }));
    },
  }] });
  if (!built.success) throw new Error("Personal entry fixture build failed");
  if (built.outputs.length !== 1) throw new Error("Personal entry fixture must have one output");
  await Bun.write(output, built.outputs[0]!);
}
