import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseDwsAuthorizationOutput } from "../src/accounts/personal-tools/auth-protocol.ts";
import {
  createDwsDevicePromptParser, parseDwsGetSelf, parseDwsLoginResult, parseDwsProfileList,
} from "../src/accounts/personal-tools/dws-protocol.ts";

// Sanitised real capture of DWS v1.0.62 (70323e14) from 2026-10-05; see tests/fixtures/dws-1.0.62/README.md.
const read = (name: string) => readFileSync(new URL(`./fixtures/dws-1.0.62/${name}`, import.meta.url), "utf8");

const BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const UMT = "SYNTHETICcallerUmt0123456789abcdef";
const CHALLENGE = {
  userCode: "WXYZ-1234",
  verificationUrl: `${BASE}?caller=dws&callerUmt=${UMT}`,
  verificationCompleteUrl: `${BASE}?caller=dws&callerUmt=${UMT}&user_code=WXYZ-1234`,
  expiresInSeconds: 900,
  pollIntervalSeconds: 5,
};

describe("real DWS 1.0.62 trace", () => {
  test("version output is v1.0.62 commit 70323e14", () => {
    const text = read("00-version.txt");
    expect(text).toMatch(/^Version:\s+v1\.0\.62$/mu);
    expect(text).toMatch(/^Commit:\s+70323e14$/mu);
    // The code pins the bare "1.0.62" as a configuration string and never compares it with `dws version` output.
    expect(text.includes("1.0.62")).toBe(true);
  });

  test("device prompt parses whole, with polling progress and Step 3/4", () => {
    const text = read("01-login.stderr.txt");
    expect(text).toContain("polling ... (60s) Authorization successful!");
    expect(text).toContain("Step 3");
    expect(text).toContain("Step 4");
    const parser = createDwsDevicePromptParser();
    parser.push(text);
    expect(parser.failure()).toBeNull();
    expect(parser.challenge()).toEqual(CHALLENGE);
  });

  test("native recovery validates the unboxed device challenge and matching URL fields", () => {
    const text = read("01-login.stderr.txt").split("\n").slice(0, 13).join("\n");
    expect(parseDwsAuthorizationOutput("1.0.62", text)).toEqual(CHALLENGE);
    for (const bad of [
      text.replace(UMT, "different"),
      text.replace("user_code=WXYZ-1234", "user_code=DIFFERENT"),
      text.replace("login.dingtalk.com", "fake.invalid"),
      text.replace("caller=dws", "caller=dws&caller=dws"),
    ]) expect(() => parseDwsAuthorizationOutput("1.0.62", bad)).toThrow("Unsupported authorization contract.");
  });

  test("device prompt parses byte by byte with the same result", () => {
    const parser = createDwsDevicePromptParser();
    for (const char of read("01-login.stderr.txt")) {
      parser.push(char);
      expect(parser.failure()).not.toBe("dws_device_code_renewed");
    }
    expect(parser.failure()).toBeNull();
    expect(parser.challenge()).toEqual(CHALLENGE);
  });

  test("login argv and exit are as captured", () => {
    expect(read("01-login.argv.txt").trim()).toBe("auth login --device --no-browser --format json");
    expect(read("01-login.exit.txt").trim()).toBe("0");
  });

  test("login JSON is ok with corpId and userId", () => {
    expect(parseDwsLoginResult(read("01-login.stdout.json"))).toEqual({ ok: true, corpId: "CORP_A", userId: "USER_A" });
  });

  test("profile list selects the single isCurrent profile", () => {
    const text = read("02-profile-list.stdout.json");
    const raw = JSON.parse(text) as { currentProfile: string; profiles: { isCurrent: boolean; clientId: string }[] };
    expect(raw.currentProfile).toBe("CORP_A:USER_A");
    expect(raw.profiles).toHaveLength(1);
    expect(raw.profiles[0]?.isCurrent).toBe(true);
    const selected = { corpId: "CORP_A", userId: "USER_A", selector: "CORP_A:USER_A",
      organizationName: "<redacted-text-1:S>", userName: "<redacted-text-2:S>" };
    expect(parseDwsProfileList(text)).toEqual({ ok: true, profiles: [selected], selected });
  });

  test("get-self yields exactly the three identity fields", () => {
    const parsed = parseDwsGetSelf(read("03-get-self.stdout.json"), { corpId: "CORP_A", userId: "USER_A" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.identity).toEqual({
      subjectId: "USER_A", organizationId: "CORP_A", displayName: "<redacted-text-2:S>",
    });
    expect(Object.keys(parsed.identity).sort()).toEqual(["displayName", "organizationId", "subjectId"]);
    const serialised = JSON.stringify(parsed);
    for (const leaked of ["<email>", "<phone>", "USER_B", "depts", "orgMasterUserId", "deptName"]) {
      expect(serialised).not.toContain(leaked);
    }
  });

  test("get-self for another user or corp is a mismatch", () => {
    const text = read("03-get-self.stdout.json");
    expect(parseDwsGetSelf(text, { corpId: "CORP_A", userId: "USER_B" })).toEqual({ ok: false, code: "dws_identity_mismatch" });
    expect(parseDwsGetSelf(text, { corpId: "CORP_B", userId: "USER_A" })).toEqual({ ok: false, code: "dws_identity_mismatch" });
  });

  test("auth status exits 0 with authenticated:true", () => {
    // DwsAccountService.check (dws-auth.ts) only tests the exit code of `auth status` (cleanExit) and then relies on
    // get-self for identity; it does not parse the JSON. The exit code is therefore what is asserted for the health path.
    expect(read("04-auth-status.exit.txt").trim()).toBe("0");
    const body = JSON.parse(read("04-auth-status.stdout.json")) as Record<string, unknown>;
    expect(body.authenticated).toBe(true);
    expect(body.success).toBe(true);
    expect(body.corp_id).toBe("CORP_A");
    expect(body.user_id).toBe("USER_A");
  });
});
