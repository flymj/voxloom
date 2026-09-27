import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CredentialStore } from "../src/secrets/credential-store.ts";
import {
  notifyRobotSecretRef,
  parseRobotAccessToken,
  parseRobotCredential,
  robotCredentialDocument,
} from "../src/notify/robot-credentials.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const TOKEN = "112679bdcac3ad8e0eb8073035a2a7bb";
const SECRET = "SECc40147fdb1ea7808c620b50c15f10eaf";

test("references are server-derived and namespaced", () => {
  expect(notifyRobotSecretRef("0f8e2a8c-1111-4222-8333-944455556666")).toBe("notify-robot:0f8e2a8c-1111-4222-8333-944455556666");
  expect(() => notifyRobotSecretRef("../escape")).toThrow();
  expect(() => notifyRobotSecretRef("dingtalk:other")).toThrow();
});

test("webhook URLs and bare tokens both yield the access token", () => {
  expect(parseRobotAccessToken(`https://oapi.dingtalk.com/robot/send?access_token=${TOKEN}`)).toBe(TOKEN);
  expect(parseRobotAccessToken(TOKEN)).toBe(TOKEN);
  expect(() => parseRobotAccessToken("https://evil.example.com/robot/send?access_token=x")).toThrow();
  expect(() => parseRobotAccessToken("has spaces in it")).toThrow();
});

test("documents round-trip per security mode and reject incomplete input", () => {
  expect(parseRobotCredential(robotCredentialDocument({ mode: "sign", accessToken: TOKEN, secret: SECRET })))
    .toEqual({ accessToken: TOKEN, secret: SECRET });
  expect(parseRobotCredential(robotCredentialDocument({ mode: "keyword", accessToken: TOKEN, keyword: "发布通知" })))
    .toEqual({ accessToken: TOKEN, keyword: "发布通知" });
  expect(() => robotCredentialDocument({ mode: "sign", accessToken: TOKEN })).toThrow("SEC");
  expect(() => robotCredentialDocument({ mode: "keyword", accessToken: TOKEN })).toThrow("keyword");
  expect(() => parseRobotCredential("not json")).toThrow();
  expect(() => parseRobotCredential(JSON.stringify({ schemaVersion: 2, accessToken: TOKEN }))).toThrow();
});

test("the credential store redacts each structured field, not only the whole document", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-robot-cred-")); roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));
  store.putDingTalkSecret(notifyRobotSecretRef("0f8e2a8c-1111-4222-8333-944455556666"),
    robotCredentialDocument({ mode: "sign", accessToken: TOKEN, secret: SECRET }));
  const secrets = store.redactionSecrets();
  expect(secrets).toContain(TOKEN);
  expect(secrets).toContain(SECRET);
});
