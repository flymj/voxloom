import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fixture } from "./agent-api-fixture.ts";

test.each([undefined, "original-account"])("worker startup failure restores account env (%s) and cleans up the fixture", async (account) => {
  const original = process.env.VOXLOOM_ACCOUNT_ID;
  const startupError = new Error("second worker could not start");
  const workerAccounts: Array<string | undefined> = [];
  const roots: string[] = [];
  const stopped: Array<string | undefined> = [];
  try {
    if (account === undefined) delete process.env.VOXLOOM_ACCOUNT_ID;
    else process.env.VOXLOOM_ACCOUNT_ID = account;

    await expect(fixture({
      async startWorker({ paths }) {
        workerAccounts.push(process.env.VOXLOOM_ACCOUNT_ID);
        roots.push(resolve(paths.root, "../../.."));
        if (workerAccounts.length === 2) throw startupError;
        return {
          origin: "http://127.0.0.1:1",
          token: "fixture-worker-token",
          async stop() { stopped.push(process.env.VOXLOOM_ACCOUNT_ID); },
        };
      },
    })).rejects.toBe(startupError);
    expect(workerAccounts).toHaveLength(2);
    for (const workerAccount of workerAccounts) {
      expect(workerAccount).toEqual(expect.any(String));
      expect(workerAccount).not.toBe(account);
    }
    expect(workerAccounts[0]).not.toBe(workerAccounts[1]);
    expect(process.env.VOXLOOM_ACCOUNT_ID).toBe(account);
    expect(stopped).toEqual([account]);
    expect(roots).toHaveLength(2);
    for (const root of roots) expect(existsSync(root)).toBe(false);
  } finally {
    if (original === undefined) delete process.env.VOXLOOM_ACCOUNT_ID;
    else process.env.VOXLOOM_ACCOUNT_ID = original;
  }
});
