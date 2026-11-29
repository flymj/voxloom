import { NATIVE_CLI_FALLTHROUGH_ENV_DENY } from "../executor/native-cli-contract.ts";
import { LLM_PROXY_ENVIRONMENT } from "./model-proxy-contract.ts";

/**
 * The embedded Runtime's managed processes inherit this process's environment.
 * Credentials the host itself needs are therefore moved out of `process.env`
 * into a private map while the Runtime runs; host code reads them through
 * {@link sealedSecret}.
 */
export const SHELL_SECRET_ENV_NAMES: readonly string[] = Object.freeze([
  LLM_PROXY_ENVIRONMENT.token,
  "VOXLOOM_QCA_PAT",
  "VOXLOOM_BRAVE_API_KEY",
  "VOXLOOM_EXA_API_KEY",
  ...NATIVE_CLI_FALLTHROUGH_ENV_DENY,
]);

export const SHELL_SECRET_ENV_SUFFIXES = ["_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD", "_PAT", "_CREDENTIALS"] as const;

const NEVER_SEALED_SUFFIXES = ["_FILE", "_URL", "_DIR", "_PATH"] as const;

const sealedValues = new Map<string, string>();
let sealed = false;

function shouldSeal(name: string, hostEnv = false): boolean {
  const upper = name.toUpperCase();
  if (NEVER_SEALED_SUFFIXES.some((suffix) => upper.endsWith(suffix))) return false;
  if (hostEnv && !upper.startsWith("VOXLOOM_") && !upper.startsWith("FLYBOTS_") && !upper.startsWith("AERIE_")) {
    return false;
  }
  if (SHELL_SECRET_ENV_NAMES.includes(upper)) return true;
  return SHELL_SECRET_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix));
}

/** Moves secret-looking variables out of `env` into the private map; returns the sealed names. */
export function sealShellSecrets(env: NodeJS.ProcessEnv = process.env, options?: { hostEnv?: boolean }): string[] {
  const names: string[] = [];
  const hostEnv = options?.hostEnv === true;
  for (const name of Object.keys(env)) {
    const value = env[name];
    if (value === undefined || !shouldSeal(name, hostEnv)) continue;
    sealedValues.set(name, value);
    delete env[name];
    names.push(name);
  }
  sealed = true;
  return names;
}

/** Sealed value if any, otherwise the live environment value. */
export function sealedSecret(name: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return sealedValues.get(name) ?? env[name];
}

/** Restores sealed variables that are not set again and forgets the private map. */
export function unsealShellSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of sealedValues) {
    if (env[name] === undefined) env[name] = value;
  }
  sealedValues.clear();
  sealed = false;
}

export function shellSecretsSealed(): boolean {
  return sealed;
}
