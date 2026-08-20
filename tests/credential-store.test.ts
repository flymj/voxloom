import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CredentialStore,
  readInjectedDingTalkSecret,
  redact,
} from "../src/secrets/credential-store.ts";

const roots: string[] = [];

afterEach(() => {
  delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("writes credentials and their directory with owner-only permissions", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const path = join(root, "private", "credentials.json");
  const store = CredentialStore.open(path);

  const generation = store.putDingTalkSecret("dingtalk/c1", "super-secret");

  expect(generation).toBe(1);
  expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(store.getDingTalkSecret("dingtalk/c1")).toEqual({
    value: "super-secret",
    generation: 1,
  });
});

test("increments the generation when a secret is rotated", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));

  expect(store.putDingTalkSecret("dingtalk/c1", "first")).toBe(1);
  expect(store.putDingTalkSecret("dingtalk/c1", "second")).toBe(2);
  expect(store.getDingTalkSecret("dingtalk/c1")).toEqual({
    value: "second",
    generation: 2,
  });
});

test("reads non-empty environment injection without persisting it", () => {
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = " injected-secret ";

  expect(readInjectedDingTalkSecret()).toBe("injected-secret");
});

test("redacts values recursively and replaces longer secrets first", () => {
  expect(
    redact(
      {
        token: "abcdef",
        nested: ["prefix-abcdef-suffix", { safe: "abc" }],
      },
      ["abc", "abcdef"],
    ),
  ).toEqual({
    token: "[REDACTED]",
    nested: ["prefix-[REDACTED]-suffix", { safe: "[REDACTED]" }],
  });
});
