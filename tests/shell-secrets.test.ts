import { afterEach, expect, test } from "bun:test";
import { readProvisionProxyEndpoint } from "../src/accounts/provision-connection.ts";

import {
  SHELL_SECRET_ENV_NAMES, sealShellSecrets, sealedSecret, shellSecretsSealed, unsealShellSecrets,
} from "../src/config/shell-secrets.ts";

afterEach(() => unsealShellSecrets({}));

test("sealing removes secret variables from the environment but keeps them readable", () => {
  const env: NodeJS.ProcessEnv = {
    VOXLOOM_LLM_PROXY_TOKEN: "t1", VOXLOOM_QCA_PAT: "p1", VOXLOOM_BRAVE_API_KEY: "b1", VOXLOOM_EXA_API_KEY: "e1",
    ANTHROPIC_API_KEY: "a1", MY_SERVICE_TOKEN: "m1", DB_PASSWORD: "d1", HOME: "/home/x", PATH: "/usr/bin",
  };
  expect(shellSecretsSealed()).toBe(false);
  const names = sealShellSecrets(env);
  expect(shellSecretsSealed()).toBe(true);
  expect(names.sort()).toEqual(["ANTHROPIC_API_KEY", "DB_PASSWORD", "MY_SERVICE_TOKEN", "VOXLOOM_BRAVE_API_KEY", "VOXLOOM_EXA_API_KEY", "VOXLOOM_LLM_PROXY_TOKEN", "VOXLOOM_QCA_PAT"]);
  expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
  expect(sealedSecret("VOXLOOM_LLM_PROXY_TOKEN", env)).toBe("t1");
  expect(sealedSecret("ANTHROPIC_API_KEY", env)).toBe("a1");
  expect(sealedSecret("HOME", env)).toBe("/home/x");
  expect(sealedSecret("MISSING", env)).toBeUndefined();
  // Sealing again is idempotent and a sealed name stays readable.
  expect(sealShellSecrets(env)).toEqual([]);
  expect(sealedSecret("VOXLOOM_QCA_PAT", env)).toBe("p1");
});

test("unsealing restores the variables and clears the private map", () => {
  const env: NodeJS.ProcessEnv = { VOXLOOM_EXA_API_KEY: "e1", OTHER_SECRET: "o1" };
  sealShellSecrets(env);
  env.OTHER_SECRET = "newer";
  unsealShellSecrets(env);
  expect(shellSecretsSealed()).toBe(false);
  expect(env).toEqual({ VOXLOOM_EXA_API_KEY: "e1", OTHER_SECRET: "newer" });
  expect(sealedSecret("VOXLOOM_EXA_API_KEY", {})).toBeUndefined();
});

test("file, url, dir and path variables are never sealed", () => {
  const env: NodeJS.ProcessEnv = {
    GOOGLE_APPLICATION_CREDENTIALS_FILE: "/f", API_TOKEN_URL: "https://x", TOKEN_DIR: "/d", SECRET_PATH: "/p", NODE_EXTRA_CA_CERTS: "/c",
    GH_TOKEN: "g1",
  };
  expect(sealShellSecrets(env)).toEqual(["GH_TOKEN"]);
  expect(Object.keys(env).sort()).toEqual(["API_TOKEN_URL", "GOOGLE_APPLICATION_CREDENTIALS_FILE", "NODE_EXTRA_CA_CERTS", "SECRET_PATH", "TOKEN_DIR"]);
});

test("the explicit name list covers the host secrets", () => {
  for (const name of ["VOXLOOM_LLM_PROXY_TOKEN", "VOXLOOM_QCA_PAT", "VOXLOOM_BRAVE_API_KEY", "VOXLOOM_EXA_API_KEY", "GITHUB_TOKEN"]) {
    expect(SHELL_SECRET_ENV_NAMES).toContain(name);
  }
});

test("model proxy configuration requires both values and reads the sealed credential", () => {
  const env: NodeJS.ProcessEnv = { VOXLOOM_LLM_PROXY_URL: " http://127.0.0.1:43111/ " };
  expect(readProvisionProxyEndpoint(env)).toBeNull();
  env.VOXLOOM_LLM_PROXY_TOKEN = " parent-token ";
  sealShellSecrets(env);
  expect(env.VOXLOOM_LLM_PROXY_TOKEN).toBeUndefined();
  expect(readProvisionProxyEndpoint(env)).toEqual({ url: "http://127.0.0.1:43111/", token: "parent-token" });
  env.VOXLOOM_LLM_PROXY_URL = "http://127.0.0.1:43222";
  expect(readProvisionProxyEndpoint(env)).toEqual({ url: "http://127.0.0.1:43222", token: "parent-token" });
  env.VOXLOOM_LLM_PROXY_URL = "  ";
  expect(readProvisionProxyEndpoint(env)).toBeNull();
});
