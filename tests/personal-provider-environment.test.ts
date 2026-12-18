import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { preparePersonalProviderEnvironment, type PersonalProviderEnvironmentInput } from "../src/accounts/personal-tools/provider-environment.ts";

function prepare(input: unknown): Readonly<Record<string, string>> {
  return preparePersonalProviderEnvironment(input as PersonalProviderEnvironmentInput);
}
const INVALID = /^Invalid personal provider environment input or filesystem layout$/;
const UNSUPPORTED = /^Unsupported personal provider environment$/;
function rejects(input: unknown, message = INVALID) {
  expect(() => prepare(input)).toThrow(message);
}

const roots: string[] = [];
const fixtureParent = realpathSync("/tmp"); // Canonical root-owned sticky parent; never consult HOME/TMPDIR.
function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}
function fixture() {
  const root = mkdtempSync(join(fixtureParent, ".personal-provider-environment-"));
  roots.push(root);
  const a1Root = directory(join(root, "personal-auth", "Account_1-", "a1", "generation-1"));
  const dwsRoot = directory(join(root, "personal-auth", "Account_1-", "dws", "generation-1"));
  const a1Binary = join(directory(join(root, "bin")), "a1");
  writeFileSync(a1Binary, "synthetic executable fixture; never run\n", { mode: 0o700 });
  return { root, a1Root, dwsRoot, a1Binary };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function exactKeys(environment: Readonly<Record<string, string>>, expected: string[]) {
  expect(Reflect.ownKeys(environment).sort()).toEqual(expected.sort());
}

describe("personal provider environment: pinned STATIC contract, not CLI conformance", () => {
  test("a1 0.2.72 redirects the config/auth root and explicitly selects BUC", () => {
    const f = fixture();
    const environment = prepare({ executable: "a1", version: "0.2.72", authRoot: f.a1Root });
    exactKeys(environment, ["A1_CONFIG_DIR", "A1_AUTH_PROVIDER", "A1_NO_UPDATE_CHECK", "A1_NO_TELEMETRY"]);
    expect(environment).toEqual({
      A1_CONFIG_DIR: join(f.a1Root, "a1"), A1_AUTH_PROVIDER: "buc",
      A1_NO_UPDATE_CHECK: "1", A1_NO_TELEMETRY: "1",
    });
  });

  test("acode 1.4.7 aligns its independent auth reader with the pinned a1 writer", () => {
    const f = fixture();
    const environment = prepare({ executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary });
    exactKeys(environment, ["A1_CONFIG_DIR", "A1_AUTH_PROVIDER", "A1_NO_UPDATE_CHECK", "A1_NO_TELEMETRY", "ACODE_A1_AUTH_FILE", "ACODE_A1_BIN", "ACODE_UPDATER"]);
    expect(environment).toEqual({
      A1_CONFIG_DIR: join(f.a1Root, "a1"), A1_AUTH_PROVIDER: "buc",
      A1_NO_UPDATE_CHECK: "1", A1_NO_TELEMETRY: "1",
      ACODE_A1_AUTH_FILE: join(f.a1Root, "a1", "auth.yaml"), ACODE_A1_BIN: f.a1Binary, ACODE_UPDATER: "false",
    });
    expect(environment.ACODE_A1_AUTH_FILE).toBe(join(environment.A1_CONFIG_DIR!, "auth.yaml"));
  });

  test("dws 1.0.62 separates profiles from its file-DEK base", () => {
    const f = fixture();
    const environment = prepare({ executable: "dws", version: "1.0.62", authRoot: f.dwsRoot });
    exactKeys(environment, ["DWS_CONFIG_DIR", "DWS_KEYCHAIN_DIR", "DWS_DISABLE_KEYCHAIN"]);
    expect(environment).toEqual({
      DWS_CONFIG_DIR: join(f.dwsRoot, "config"),
      DWS_KEYCHAIN_DIR: join(f.dwsRoot, "keychain"), DWS_DISABLE_KEYCHAIN: "1",
    });
  });

  test("DWS profile roots accept exact managed slots and cannot be used by other executables", () => {
    const f = fixture(), account = dirname(dirname(f.dwsRoot));
    const slot = "dws-11111111-1111-4111-8111-111111111111";
    const root = directory(join(account,slot,"generation-7"));
    expect(prepare({ executable:"dws", version:"1.0.62", authRoot:root }).DWS_CONFIG_DIR).toBe(join(root,"config"));
    rejects({ executable:"a1", version:"0.2.72", authRoot:root });
    for (const other of ["dws-alternate",slot.toUpperCase(),slot.replace("4111","3111"),slot.replace("8111","0111")])
      rejects({ executable:"dws", version:"1.0.62", authRoot:directory(join(account,other,"generation-7")) });
  });

  test("dws file-DEK expected internal root is R/keychain/dws-cli (no DWS execution)", () => {
    const f = fixture();
    const environment = prepare({ executable: "dws", version: "1.0.62", authRoot: f.dwsRoot });
    // Static Darwin binary observation: the provider appends dws-cli to this base.
    expect(join(environment.DWS_KEYCHAIN_DIR!, "dws-cli")).toBe(join(f.dwsRoot, "keychain", "dws-cli"));
    expect(environment.DWS_KEYCHAIN_DIR === environment.DWS_CONFIG_DIR).toBe(false);
  });

  test("excludes synthetic ambient tokens, sockets, loader flags and isolation-owned variables", () => {
    const f = fixture();
    const originalEnvironment = process.env; // Save only the reference, never enumerate/read real values.
    try {
      process.env = {
        TOKEN: "synthetic-token", SSH_AUTH_SOCK: "synthetic-socket", NODE_OPTIONS: "synthetic-loader",
        HOME: "synthetic-home", TMPDIR: "synthetic-tmp", PATH: "synthetic-path", A1_AUTH_PROVIDER: "ncs",
      };
      for (const [input, count] of [
        [{ executable: "a1", version: "0.2.72", authRoot: f.a1Root }, 4],
        [{ executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary }, 7],
        [{ executable: "dws", version: "1.0.62", authRoot: f.dwsRoot }, 3],
      ] as const) {
        const environment = prepare(input);
        expect(Reflect.ownKeys(environment).length).toBe(count);
        for (const key of ["TOKEN", "SSH_AUTH_SOCK", "NODE_OPTIONS", "HOME", "TMP", "TMPDIR", "PATH"]) {
          expect(key in environment).toBe(false);
        }
        expect(Object.values(environment).some((value) => value.startsWith("synthetic-") || value === "ncs")).toBe(false);
      }
    } finally { process.env = originalEnvironment; }
  });

  test("returns fresh frozen own-data records that cannot poison later calls", () => {
    const f = fixture();
    const input = { executable: "a1", version: "0.2.72", authRoot: f.a1Root };
    const first = prepare(input);
    const second = prepare(input);
    expect(first === second).toBe(false);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(second)).toBe(true);
    expect(Object.getPrototypeOf(first)).toBeNull();
    expect(Reflect.set(first, "A1_CONFIG_DIR", "synthetic-poison")).toBe(false);
    expect(Reflect.defineProperty(first, "TOKEN", { value: "synthetic-poison" })).toBe(false);
    expect(Reflect.deleteProperty(first, "A1_AUTH_PROVIDER")).toBe(false);
    expect(Reflect.setPrototypeOf(first, { TOKEN: "synthetic-poison" })).toBe(false);
    input.authRoot = f.dwsRoot;
    expect(first.A1_CONFIG_DIR).toBe(join(f.a1Root, "a1"));
    expect(prepare({ ...input, authRoot: f.a1Root })).toEqual(second);
    for (const key of Object.keys(first)) {
      const descriptor = Object.getOwnPropertyDescriptor(first, key)!;
      expect({ data: "value" in descriptor, enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable })
        .toEqual({ data: true, enumerable: true, writable: false, configurable: false });
    }
  });

  test("does not create auth subdirectories, inspect credential contents, or repair modes", () => {
    const f = fixture();
    for (const input of [
      { executable: "a1", version: "0.2.72", authRoot: f.a1Root },
      { executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary },
      { executable: "dws", version: "1.0.62", authRoot: f.dwsRoot },
    ]) {
      prepare(input);
      expect(readdirSync(input.authRoot)).toEqual([]);
      expect(lstatSync(input.authRoot).mode & 0o7777).toBe(0o700);
    }
    // A deliberately unreadable synthetic leaf is not opened by this path-mapping layer.
    const leaf = join(f.a1Root, "synthetic-unreadable");
    writeFileSync(leaf, "synthetic-only", { mode: 0o000 });
    prepare({ executable: "a1", version: "0.2.72", authRoot: f.a1Root });
    expect(lstatSync(leaf).mode & 0o7777).toBe(0);
    expect(readdirSync(f.a1Root)).toEqual(["synthetic-unreadable"]);
  });

  test("rejects unsupported executables and invalid versions while accepting any valid DWS release", () => {
    const f = fixture();
    for (const executable of ["ncs", "A1", "other", "__proto__", "constructor", "toString"]) {
      rejects({ executable, version: "0.2.72", authRoot: f.a1Root }, UNSUPPORTED);
    }
    for (const [executable, version] of [["a1", "0.2.72"], ["acode", "1.4.7"]] as const) {
      for (const wrong of ["", "latest", "v" + version, version + " ", version + "-beta", "9.9.9"]) {
        rejects({ executable, version: wrong, authRoot: f.a1Root,
          ...(executable === "acode" ? { a1Binary: f.a1Binary } : {}) }, UNSUPPORTED);
      }
    }
    for (const validDws of ["1.0.32", "1.0.52.1", "1.0.62", "1.0.67", "1.0.72", "1.0.72-rc.1", "2.0.0"]) {
      expect(prepare({ executable: "dws", version: validDws, authRoot: f.dwsRoot }).DWS_CONFIG_DIR).toBe(join(f.dwsRoot, "config"));
    }
    for (const wrongDws of ["", "latest", "v1.0.62", "1.0.62 ", "1.0.62\n"]) {
      rejects({ executable: "dws", version: wrongDws, authRoot: f.dwsRoot }, UNSUPPORTED);
    }
  });

  test("requires a1Binary only for acode; accepts no extra a1 version parameter", () => {
    const f = fixture();
    rejects({ executable: "acode", version: "1.4.7", authRoot: f.a1Root });
    for (const executable of ["a1", "dws"]) {
      for (const a1Binary of [undefined, f.a1Binary]) {
        rejects({ executable, version: executable === "a1" ? "0.2.72" : "1.0.62", authRoot: executable === "a1" ? f.a1Root : f.dwsRoot, a1Binary });
      }
    }
    rejects({ executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary, a1Version: "0.2.72" });
  });

  test("rejects wrong shapes, missing/inherited/non-enumerable fields and symbols", () => {
    const f = fixture();
    const valid = { executable: "a1", version: "0.2.72", authRoot: f.a1Root };
    for (const input of [null, undefined, true, 1, "a1", [], () => valid, new Date(), Object.create(valid)]) rejects(input);
    for (const key of Object.keys(valid)) {
      const missing: Record<string, unknown> = { ...valid };
      delete missing[key];
      rejects(missing);
      rejects(Object.defineProperty({ ...valid }, key, { enumerable: false }));
      for (const value of [undefined, null, 1, {}, new String("synthetic")]) rejects({ ...valid, [key]: value });
    }
    rejects({ ...valid, [Symbol("extra")]: "synthetic" });
    rejects(Object.defineProperty({ ...valid }, "hidden", { value: "synthetic" }));
    // Ordinary frozen and null-prototype host records still carry the exact own-data shape.
    expect(prepare(Object.freeze({ ...valid }))).toEqual(prepare(Object.assign(Object.create(null), valid)));
  });

  test("rejects unknown fields and accessors without evaluating any getter or coercion", () => {
    const f = fixture();
    const valid = { executable: "a1", version: "0.2.72", authRoot: f.a1Root };
    let evaluations = 0;
    const trap = () => { evaluations++; throw new Error("synthetic-value-must-not-leak"); };
    for (const key of ["env", "environment", "baseEnvironment", "config", "profile", "token", "argv", "platform", "HOME", "__proto__", "toJSON"]) {
      rejects(Object.defineProperty({ ...valid }, key, { value: "synthetic", enumerable: true }));
      rejects(Object.defineProperty({ ...valid }, key, { get: trap, enumerable: true }));
    }
    for (const key of ["executable", "version", "authRoot", "a1Binary"]) {
      rejects(Object.defineProperty({ ...valid }, key, { get: trap, enumerable: true }));
      rejects(Object.defineProperty({ ...valid }, key, { set: trap, enumerable: true }));
      rejects({ ...valid, [key]: { toString: trap, [Symbol.toPrimitive]: trap } });
    }
    expect(evaluations).toBe(0);
  });

  test("rejects proxies, revoked proxies and proxy prototypes without triggering traps", () => {
    const f = fixture();
    const valid = { executable: "a1", version: "0.2.72", authRoot: f.a1Root };
    let evaluations = 0;
    const trap = () => { evaluations++; throw new Error("synthetic-proxy-must-not-leak"); };
    const handler = { get: trap, has: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap };
    const proxy = new Proxy(valid, handler);
    rejects(proxy);
    rejects(Object.create(proxy));
    const revoked = Proxy.revocable(valid, handler);
    revoked.revoke();
    rejects(revoked.proxy);
    for (const key of ["executable", "version", "authRoot", "a1Binary"]) rejects({ ...valid, [key]: proxy });
    expect(evaluations).toBe(0);
  });

  test("rejects the other provider's root and roots without the exact suffix", () => {
    const f = fixture();
    rejects({ executable: "a1", version: "0.2.72", authRoot: f.dwsRoot });
    rejects({ executable: "acode", version: "1.4.7", authRoot: f.dwsRoot, a1Binary: f.a1Binary });
    rejects({ executable: "dws", version: "1.0.62", authRoot: f.a1Root });
    for (const authRoot of [f.root, dirname(f.a1Root), directory(join(f.root, "account", "acode", "generation-1")), directory(join(f.a1Root, "extra"))]) {
      rejects({ executable: "a1", version: "0.2.72", authRoot });
    }
  });

  test("bounds ASCII account identifiers and requires canonical positive safe generations", () => {
    const f = fixture();
    for (const account of ["x", "A_-09", "a".repeat(128)]) {
      for (const generation of ["1", "42", String(Number.MAX_SAFE_INTEGER)]) {
        const authRoot = directory(join(f.root, account, "a1", "generation-" + generation));
        expect(prepare({ executable: "a1", version: "0.2.72", authRoot }).A1_CONFIG_DIR).toBe(join(authRoot, "a1"));
      }
    }
    for (const account of ["a".repeat(129), "not.ascii.id", "space id", "用户", "á"] ) {
      rejects({ executable: "a1", version: "0.2.72", authRoot: directory(join(f.root, account, "a1", "generation-1")) });
    }
    for (const generation of ["0", "01", "-1", "+1", "1.0", "1e3", "9007199254740992", "99999999999999999", ""]) {
      rejects({ executable: "a1", version: "0.2.72", authRoot: directory(join(f.root, "account", "a1", "generation-" + generation)) });
    }
  });

  test("rejects noncanonical, relative, missing, control-character and traversal roots", () => {
    const f = fixture();
    for (const authRoot of ["relative", "", "/", f.a1Root + "/", f.a1Root + "/../generation-1", f.a1Root + "/./",
      f.a1Root.replace("/personal-auth/", "//personal-auth/"), join(dirname(f.a1Root), "generation-2"),
      f.a1Root + "\u0000", "/" + "x".repeat(4096),
      directory(join(f.root, "bad\nparent", "account", "a1", "generation-1")),
      directory(join(f.root, "bad\\parent", "account", "a1", "generation-1")),
      directory(join(f.root, 'bad"parent', "account", "a1", "generation-1")),
    ]) rejects({ executable: "a1", version: "0.2.72", authRoot });
  });

  test("rejects symlinked roots and ancestors, and non-directory root leaves", () => {
    const f = fixture();
    const linkedRoot = join(dirname(f.a1Root), "generation-2");
    symlinkSync(f.a1Root, linkedRoot);
    const alias = join(f.root, "alias");
    symlinkSync(join(f.root, "personal-auth"), alias);
    const fileRoot = join(dirname(f.a1Root), "generation-3");
    linkSync(f.a1Binary, fileRoot);
    for (const authRoot of [linkedRoot, join(alias, "Account_1-", "a1", "generation-1"), fileRoot]) {
      rejects({ executable: "a1", version: "0.2.72", authRoot });
    }
  });

  test("requires exactly private 0700 final roots without changing their permissions", () => {
    const f = fixture();
    for (const mode of [0o755, 0o711, 0o750, 0o770, 0o777]) {
      chmodSync(f.a1Root, mode);
      expect(lstatSync(f.a1Root).mode & 0o7777).toBe(mode);
      rejects({ executable: "a1", version: "0.2.72", authRoot: f.a1Root });
      expect(lstatSync(f.a1Root).mode & 0o7777).toBe(mode);
    }
  });

  test("allows shared auth directory ancestors while preserving executable path checks", () => {
    const f = fixture();
    expect(lstatSync(fixtureParent).uid).toBe(0);
    expect(lstatSync(fixtureParent).mode & 0o1000).toBe(0o1000);
    for (const mode of [0o720, 0o702, 0o777]) {
      chmodSync(f.root, mode);
      expect(lstatSync(f.root).mode & 0o7777).toBe(mode);
      expect(prepare({ executable: "a1", version: "0.2.72", authRoot: f.a1Root }).A1_AUTH_PROVIDER).toBe('buc');
      rejects({ executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary });
      expect(lstatSync(f.root).mode & 0o7777).toBe(mode);
    }
    chmodSync(f.root, 0o755); // Non-writable shared ancestors are allowed, final root remains private.
    expect(prepare({ executable: "a1", version: "0.2.72", authRoot: f.a1Root }).A1_AUTH_PROVIDER).toBe("buc");
  });

  test.skipIf(typeof process.getuid !== "function")("rejects roots owned by a different host uid (simulated uid; no chown)", () => {
    const originalGetuid = process.getuid;
    if (typeof originalGetuid !== "function") return;
    const f = fixture();
    try {
      const uid = originalGetuid();
      process.getuid = () => uid + 1;
      rejects({ executable: "a1", version: "0.2.72", authRoot: f.a1Root });
    } finally { process.getuid = originalGetuid; }
  });

  test("requires an explicit canonical existing regular executable a1 binary, never env lookup", () => {
    const f = fixture();
    const input = { executable: "acode", version: "1.4.7", authRoot: f.a1Root };
    for (const a1Binary of [undefined, null, "", "a1", "./a1", f.root, join(f.root, "missing"), f.a1Binary + "/",
      dirname(f.a1Binary) + "/./a1", dirname(f.a1Binary) + "/../bin/a1", f.a1Binary + "\u0000", "${ACODE_A1_BIN}"]) {
      rejects({ ...input, a1Binary });
    }
    for (const mode of [0o600, 0o720, 0o702, ...(process.getuid?.() === 0 ? [] : [0o610])]) {
      chmodSync(f.a1Binary, mode);
      expect(lstatSync(f.a1Binary).mode & 0o7777).toBe(mode);
      rejects({ ...input, a1Binary: f.a1Binary });
      expect(lstatSync(f.a1Binary).mode & 0o7777).toBe(mode);
    }
  });

  test("rejects NCS executable names, binary links, and writable binary ancestors", () => {
    const f = fixture();
    const input = { executable: "acode", version: "1.4.7", authRoot: f.a1Root };
    for (const name of ["ncs", "NCS", "ncs.sh", "ncs-helper", "ncs_helper"]) {
      const a1Binary = join(dirname(f.a1Binary), name);
      writeFileSync(a1Binary, "synthetic; never run", { mode: 0o700 });
      rejects({ ...input, a1Binary });
    }
    const linkedBinary = join(f.root, "linked-a1");
    symlinkSync(f.a1Binary, linkedBinary);
    const linkedParent = join(f.root, "linked-bin");
    symlinkSync(dirname(f.a1Binary), linkedParent);
    rejects({ ...input, a1Binary: linkedBinary });
    rejects({ ...input, a1Binary: join(linkedParent, "a1") });
    chmodSync(dirname(f.a1Binary), 0o777);
    rejects({ ...input, a1Binary: f.a1Binary });
    chmodSync(dirname(f.a1Binary), 0o700);
    const hardlinkedBinary = join(f.root, "hardlinked-a1");
    linkSync(f.a1Binary, hardlinkedBinary);
    rejects({ ...input, a1Binary: hardlinkedBinary });
    rejects({ ...input, a1Binary: f.a1Binary });
  });

  test("rejects special-mode roots/binaries and user-owned sticky ancestors (synthetic stat metadata)", () => {
    const f = fixture();
    const input = { executable: "acode", version: "1.4.7", authRoot: f.a1Root, a1Binary: f.a1Binary };
    // This runner strips special bits during chmodSync. Do not claim physical
    // special-bit coverage or use a CLI/privilege operation to manufacture it.
    const originalLstat = fs.lstatSync;
    let target = "", mode = 0;
    const statSpy = spyOn(fs, "lstatSync").mockImplementation(((path: string) => {
      const stat = originalLstat(path);
      if (path === target) stat.mode = (stat.mode & ~0o7777) | mode;
      return stat;
    }) as typeof fs.lstatSync);
    try {
      const cases: [string, number][] = [
        [f.a1Root, 0o1700], [f.a1Root, 0o2700], [f.a1Binary, 0o4700], [f.a1Binary, 0o2700],
      ];
      if (process.getuid?.() !== 0) cases.push([f.root, 0o1777]);
      for ([target, mode] of cases) rejects(input);
    } finally { statSpy.mockRestore(); }
  });
});
