import { isExtraDwsSlot } from "../../plugins/account-slot.ts";
import { dwsCliContract } from "./dws-cli-contract.ts";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import { isProxy } from "node:util/types";

/** Trusted host selections only: never accept paths, executables or versions from a public/model API. */
export type PersonalProviderEnvironmentInput = {
  readonly version: string;
  readonly authRoot: string;
} & (
  | { readonly executable: "a1" | "dws"; readonly a1Binary?: never }
  | { readonly executable: "acode"; readonly a1Binary: string }
);

const VERSIONS = { a1: "0.2.72", acode: "1.4.7", dws: "1.0.62" } as const;
const INPUT_KEYS = new Set(["executable", "version", "authRoot", "a1Binary"]);
const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f"\\();]/;
function invalid(): never { throw new Error("Invalid personal provider environment input or filesystem layout"); }
function unsupported(): never { throw new Error("Unsupported personal provider environment"); }

function hostInput(input: unknown): PersonalProviderEnvironmentInput {
  if (!input || typeof input !== "object" || isProxy(input) || Array.isArray(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const values: Record<string, string> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !INPUT_KEYS.has(key)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
    if (!descriptor.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") invalid();
    values[key] = descriptor.value;
  }
  const { executable, version, authRoot, a1Binary } = values;
  if (executable === undefined || version === undefined || authRoot === undefined) invalid();
  if (executable !== "a1" && executable !== "acode" && executable !== "dws") unsupported();
  if (executable === "acode" ? a1Binary === undefined : a1Binary !== undefined) invalid();
  if (executable === "dws") {
    if (dwsCliContract(version) === undefined) unsupported();
  } else if (version !== VERSIONS[executable]) {
    unsupported();
  }
  return executable === "acode" ? { executable, version, authRoot, a1Binary: a1Binary! } : { executable, version, authRoot };
}

function canonical(path: string, kind: "directory" | "binary") {
  if (path.length > 4096 || !path.isWellFormed() || UNSAFE_PATH.test(path) || !isAbsolute(path)
    || path === "/" || path.endsWith("/") || normalize(path) !== path) invalid();
  const uid = process.getuid?.();
  if (uid === undefined) unsupported();
  try {
    // Walk top-down: do not follow a symlinked ancestor to inspect the leaf.
    const components = path.split("/");
    let current = "/";
    for (let index = 0; index < components.length; index++) {
      if (index) current = join(current, components[index]!);
      const final = index === components.length - 1;
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (final && kind === "binary" ? !stat.isFile() : !stat.isDirectory())) invalid();
      // Auth directories may live beneath shared mounts; executable verification retains its separate policy.
      if (kind === 'binary' || final) {
        if (stat.uid !== 0 && stat.uid !== uid) invalid();
        if ((stat.mode & 0o022) !== 0 && !(!final && stat.uid === 0 && (stat.mode & 0o1000) !== 0)) invalid();
      }
      if (final && kind === "directory" && (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700)) invalid();
      if (final && kind === "binary" && (stat.nlink !== 1 || !(stat.mode & 0o111) || (stat.mode & 0o6000) !== 0)) invalid();
    }
    if (realpathSync(path) !== path) invalid();
    if (kind === "binary") accessSync(path, constants.X_OK);
  } catch { invalid(); } // No filesystem paths, input values, or OS errors escape.
}

/**
 * Static contract from local binary/source observations, NOT live conformance.
 * DWS 1.0.62 was inspected on Darwin; connected refresh and Linux remain unverified.
 * The host must separately verify executable versions, including a1Binary 0.2.72
 * for acode, and protect trusted paths against ACL access/substitution/rename races.
 * Each call checks path metadata only, not readiness or OS containment. No CLI,
 * auth/credential reads, descendant scan, directory creation or mode repair occurs.
 * The credential manager must create reviewed private auth subdirectories before execution.
 * Host merges ONLY these nonsecret overrides into isolation's fresh environment
 * and spawns in replace mode; isolation supplies the empty temporary HOME/cwd.
 */
export function preparePersonalProviderEnvironment(input: PersonalProviderEnvironmentInput): Readonly<Record<string, string>> {
  input = hostInput(input);
  const suffix = /\/[A-Za-z0-9_-]{1,128}\/([a-z][a-z0-9-]{0,63})\/generation-([1-9][0-9]*)$/.exec(input.authRoot);
  if (!suffix || (input.executable === "dws" ? suffix[1] !== "dws" && !isExtraDwsSlot(suffix[1]!) : suffix[1] !== "a1") || !Number.isSafeInteger(Number(suffix[2]))) invalid();
  canonical(input.authRoot, "directory");
  if (input.executable === "acode") {
    if (/^ncs(?:[._-]|$)/i.test(basename(input.a1Binary))) invalid();
    canonical(input.a1Binary, "binary");
  }
  const environment: Record<string, string> = Object.create(null);
  if (input.executable === "dws") {
    // DWS appends dws-cli internally: file-DEK/encrypted entries live under R/keychain/dws-cli.
    Object.assign(environment, {
      DWS_CONFIG_DIR: input.authRoot + "/config",
      DWS_KEYCHAIN_DIR: input.authRoot + "/keychain", DWS_DISABLE_KEYCHAIN: "1",
    });
  } else {
    Object.assign(environment, {
      A1_CONFIG_DIR: input.authRoot + "/a1", A1_AUTH_PROVIDER: "buc",
      A1_NO_UPDATE_CHECK: "1", A1_NO_TELEMETRY: "1",
    });
    // acode's auth reader ignores A1_CONFIG_DIR; explicitly align it with a1's writer.
    if (input.executable === "acode") Object.assign(environment, {
      ACODE_A1_AUTH_FILE: input.authRoot + "/a1/auth.yaml",
      ACODE_A1_BIN: input.a1Binary, ACODE_UPDATER: "false",
    });
  }
  return Object.freeze(environment);
}
