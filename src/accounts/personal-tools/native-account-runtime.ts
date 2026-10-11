import type { PluginLaunchRequest } from "../../plugins/account-host.ts";
import { agentRun } from "@aerie/agent-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPersonalCredentialDirs } from "./credential-dirs.ts";
import { verifyDwsBinary } from "./dws-binary.ts";
import { PersonalProcessHost } from "./process-host.ts";
import { runtimeProcessGroupId } from "./process-evidence.ts";
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalProcessSupervisor } from "./process-host.ts";
export type NativeAccountProvider = "a1" | "github";

/** Native CLI processes keep credentials on the host, under one user's exact generation. */
export function createNativeAccountRuntime(options: { platformRoot: string; store: PersonalControlStore; provider: NativeAccountProvider; env?: Record<string, string | undefined>; supervisor?: PersonalProcessSupervisor }) {
  const env = options.env ?? process.env;
  const prefix = options.provider === "a1" ? "A1" : "GH";
  const dirs = createPersonalCredentialDirs(options.platformRoot);
  const binary = () => verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: env[`VOXLOOM_${prefix}_BINARY`], VOXLOOM_DWS_SHA256: env[`VOXLOOM_${prefix}_SHA256`] } });
  const readiness = () => {
    if (env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX === "required") return { ready: false, runMode: "sandboxed" as const, reason: `${options.provider}_sandbox_unavailable` };
    const result = binary();
    try { dirs.assertRootValid(); } catch { return { ready: false, runMode: "unsandboxed" as const, reason: `${options.provider}_credential_root_invalid` }; }
    return { ready: result.ok, runMode: "unsandboxed" as const, reason: result.ok ? null : result.reason.replace(/^dws_/, `${options.provider}_`) };
  };
  let service: agentRun.ProcessControlService | undefined;
  const owned = () => service ??= new agentRun.ProcessControlService();
  const supervisor = options.supervisor ?? {
    start: (start: Parameters<PersonalProcessSupervisor["start"]>[0]) => owned().start(start),
    wait: (id: string, wait: Parameters<PersonalProcessSupervisor["wait"]>[1]) => owned().wait(id, wait),
    terminate: (id: string, run: string) => owned().terminate(id, run),
    processGroupId: (id: string) => runtimeProcessGroupId(owned(), id),
  };
  const host = new PersonalProcessHost({ store: options.store, supervisor, assertReady: () => {
    // Exact selected executable verification belongs to the captured launch port.
    dirs.assertRootValid();
    if(env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX === "required") throw new Error(`${options.provider}_sandbox_unavailable`);
  } });
  const environment = (userId: string, generation: number) => {
    const paths = dirs.ensureGenerationDir(userId, options.provider, generation);
    // A1 uses the platform browser launcher. A failing private launcher makes it print
    // its native authorization URL instead of opening a browser on the server.
    const bin = join(paths.dir, "bin"); mkdirSync(bin, { mode: 0o700, recursive: true });
    for (const launcher of ["open", "xdg-open", "x-www-browser", "www-browser"]) writeFileSync(join(bin, launcher), "#!/voxloom-browser-disabled\n", { mode: 0o700 });
    const common = { HOME: paths.home, TMPDIR: paths.tmp, PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, LANG: "en_US.UTF-8", BROWSER: "/voxloom-browser-disabled", XDG_CONFIG_HOME: paths.config };
    if (options.provider === "a1") {
      const a1 = join(paths.dir, "a1"); mkdirSync(a1, { mode: 0o700, recursive: true });
      return { ...common, A1_CONFIG_DIR: a1, A1_AUTH_PROVIDER: "buc", A1_NO_UPDATE_CHECK: "1", A1_NO_TELEMETRY: "1" };
    }
    return { ...common, GH_CONFIG_DIR: paths.config, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1" };
  };
  const prepareCaptured = (request:PluginLaunchRequest) => {
    if(request.pluginId!==options.provider)throw Error("Plugin launch mismatch");
    const executable=request.dependencies.cli;
    if(!executable?.executable)throw Error("Plugin executable unavailable");
    return {command:[executable.path,...request.argv],environment:environment(request.userId,request.generation),cwd:join(dirs.root,request.userId,request.pluginId,`generation-${request.generation}`,"home")};
  };
  return { dirs, host, binary, readiness, environment, prepareCaptured, provider: options.provider, shutdown: async () => { await service?.shutdown(); } };
}
export type NativeAccountRuntime = ReturnType<typeof createNativeAccountRuntime>;
