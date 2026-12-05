import { describe, expect, test } from "bun:test";
import {
  createDwsDevicePromptParser, parseDwsGetSelf, parseDwsLoginResult, parseDwsProfileList,
  type DwsDeviceChallenge,
} from "../src/accounts/personal-tools/dws-protocol.ts";

const BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const CODE = "ABCD-EFGH";
const COMPLETE = `${BASE}?user_code=${CODE}`;
const MANUAL = BASE;

// Layout from docs/superpowers/handoffs/2026-10-05/task3-dws-1.0.62-source-report.md lines 27-42
// (source-derived, synthetic; not captured output).
function prompt(o: { code?: string; complete?: string; manual?: string; expire?: string | null; poll?: string; eol?: string } = {}): string {
  const eol = o.eol ?? "\n";
  const expire = o.expire === undefined ? "5" : o.expire;
  return [
    "● Step 1: Requesting device authorization code...", "",
    `  authorization code: ${o.code ?? CODE}`,
    ...(expire === null ? [] : [`  Authorization code will expire in ${expire} seconds.`]), "",
    "  Authorization link (code included):", o.complete ?? COMPLETE, "",
    "  Link for entering the code manually:", o.manual ?? MANUAL, "",
    "● Step 2: Waiting for user authorization...", `  (polling every ${o.poll ?? "2"} seconds)`, "", "",
  ].join(eol);
}
function feed(text: string, size = text.length) {
  const parser = createDwsDevicePromptParser();
  for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
  return parser;
}
const GOOD: DwsDeviceChallenge = {
  userCode: CODE, verificationUrl: MANUAL, verificationCompleteUrl: COMPLETE, expiresInSeconds: 5, pollIntervalSeconds: 2,
};

describe("DWS device prompt parser", () => {
  test("parses the unboxed official layout", () => {
    const parser = feed(prompt());
    expect(parser.failure()).toBeNull();
    expect(parser.challenge()).toEqual(GOOD);
  });
  test("is null until the whole prompt is seen", () => {
    const parser = feed(prompt().split("● Step 2")[0] ?? "");
    expect(parser.challenge()).toBeNull();
    expect(parser.failure()).toBeNull();
  });
  test("tolerates CRLF", () => {
    expect(feed(prompt({ eol: "\r\n" })).challenge()).toEqual(GOOD);
  });
  test("strips ANSI colour codes", () => {
    const colored = prompt().split("\n").map(line => line === "" ? line : `\u001b[1;36m${line}\u001b[0m`).join("\n");
    expect(feed(colored).challenge()).toEqual(GOOD);
  });
  test.each([1, 2, 3, 7])("tolerates chunk splits of %d chars", size => {
    const colored = prompt({ eol: "\r\n" }).replace("● Step 2", "\u001b[32m● Step 2\u001b[0m");
    expect(feed(colored, size).challenge()).toEqual(GOOD);
  });
  test("accepts caller and callerUmt params and :443", () => {
    const complete = `https://login.dingtalk.com:443/oauth2/device/verify.htm?user_code=${CODE}&caller=dws&callerUmt=abc%2Fdef`;
    const manual = `${BASE}?caller=dws&callerUmt=abc`;
    const challenge = feed(prompt({ complete, manual })).challenge();
    expect(challenge?.verificationCompleteUrl).toBe(complete);
    expect(challenge?.verificationUrl).toBe(manual);
  });
  test("manual URL may carry the same user_code", () => {
    expect(feed(prompt({ manual: COMPLETE })).challenge()?.verificationUrl).toBe(COMPLETE);
  });
  test("missing expiry clamps to 900", () => {
    expect(feed(prompt({ expire: null })).challenge()?.expiresInSeconds).toBe(900);
  });
  test("accepts bounds and rejects out of range numbers", () => {
    expect(feed(prompt({ expire: "900", poll: "30" })).challenge()).toMatchObject({ expiresInSeconds: 900, pollIntervalSeconds: 30 });
    for (const bad of [{ expire: "0" }, { expire: "901" }, { poll: "0" }, { poll: "31" }]) {
      const parser = feed(prompt(bad));
      expect(parser.challenge()).toBeNull();
      expect(parser.failure()).toBe("dws_prompt_invalid");
    }
  });
  test("rejects invalid user codes", () => {
    for (const code of ["AB CD", "x".repeat(129), "é-code"]) {
      const parser = feed(prompt({ code }));
      expect(parser.challenge()).toBeNull();
      expect(parser.failure()).toBe("dws_prompt_invalid");
    }
    expect(feed(prompt({ code: "x".repeat(128), complete: `${BASE}?user_code=${"x".repeat(128)}`, manual: MANUAL })).challenge()?.userCode).toHaveLength(128);
  });
  test("ignores unknown lines", () => {
    expect(feed("hello\nnoise: 1\n" + prompt() + "later noise\n").challenge()).toEqual(GOOD);
  });

  const badUrls: [string, string][] = [
    ["other host", `https://login.example.com/oauth2/device/verify.htm?user_code=${CODE}`],
    ["lookalike host", `https://login.dingtalk.com.evil.test/oauth2/device/verify.htm?user_code=${CODE}`],
    ["other path", `https://login.dingtalk.com/oauth2/device/other.htm?user_code=${CODE}`],
    ["dot segment path", `https://login.dingtalk.com/oauth2/device/../device/verify.htm?user_code=${CODE}`],
    ["http", `http://login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}`],
    ["userinfo", `https://u:p@login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}`],
    ["other port", `https://login.dingtalk.com:8443/oauth2/device/verify.htm?user_code=${CODE}`],
    ["fragment", `${COMPLETE}#x`],
    ["backslash", `https://login.dingtalk.com\\@evil.test/oauth2/device/verify.htm?user_code=${CODE}`],
    ["duplicate user_code", `${COMPLETE}&user_code=${CODE}`],
    ["duplicate caller", `${COMPLETE}&caller=dws&caller=dws`],
    ["unknown key", `${COMPLETE}&redirect=x`],
    ["mismatched user_code", `${BASE}?user_code=OTHER-CODE`],
    ["missing user_code", `${BASE}?caller=dws`],
    ["empty query", `${BASE}?`],
    ["bad percent", `${COMPLETE}&caller=%zz`],
    ["spaces", `${COMPLETE} x`],
  ];
  test.each(badUrls)("rejects a complete URL with %s", (_name, url) => {
    const parser = feed(prompt({ complete: url }));
    expect(parser.challenge()).toBeNull();
    expect(parser.failure()).toBe("dws_prompt_invalid");
  });
  test("rejects a manual URL with a mismatched user_code or a bad host", () => {
    for (const manual of [`${BASE}?user_code=OTHER`, "https://evil.test/oauth2/device/verify.htm", `${BASE}#f`]) {
      const parser = feed(prompt({ manual }));
      expect(parser.challenge()).toBeNull();
      expect(parser.failure()).toBe("dws_prompt_invalid");
    }
  });

  test("a second Step 1 block fails and keeps the first challenge", () => {
    const parser = feed(prompt() + prompt({ code: "ZZZZ-9999", complete: `${BASE}?user_code=ZZZZ-9999` }));
    expect(parser.failure()).toBe("dws_device_code_renewed");
    expect(parser.challenge()).toEqual(GOOD);
  });
  test("a second identical Step 1 block is still a renewal", () => {
    const parser = feed(prompt() + prompt());
    expect(parser.failure()).toBe("dws_device_code_renewed");
    expect(parser.challenge()).toEqual(GOOD);
  });
  test("a changed code or URL after the challenge is a renewal", () => {
    const parser = feed(prompt() + "  authorization code: NEW-CODE\n");
    expect(parser.failure()).toBe("dws_device_code_renewed");
    expect(parser.challenge()).toEqual(GOOD);
    const parser2 = feed(prompt() + `  Authorization link (code included):\n${BASE}?user_code=${CODE}&caller=dws\n`);
    expect(parser2.failure()).toBe("dws_device_code_renewed");
    expect(parser2.challenge()).toEqual(GOOD);
  });
  test("oversize input fails", () => {
    const parser = createDwsDevicePromptParser();
    parser.push("noise ".repeat(20_000));
    expect(parser.failure()).toBe("dws_prompt_oversize");
    expect(parser.challenge()).toBeNull();
    parser.push(prompt());
    expect(parser.challenge()).toBeNull();
  });
  test("oversize with no newline in a single line also fails", () => {
    const parser = createDwsDevicePromptParser();
    for (let i = 0; i < 70; i += 1) parser.push("x".repeat(1024));
    expect(parser.failure()).toBe("dws_prompt_oversize");
  });
  test("failure never echoes input", () => {
    const parser = feed(prompt({ code: "SECRET CODE" }));
    expect(parser.failure()).toBe("dws_prompt_invalid");
    expect(JSON.stringify(parser.failure())).not.toContain("SECRET");
  });
});

describe("DWS login result", () => {
  test("success with identity", () => {
    expect(parseDwsLoginResult('{"success":true,"authenticated":true,"corp_id":"ding1","user_id":"u1","message":"ok"}\n'))
      .toEqual({ ok: true, corpId: "ding1", userId: "u1" });
  });
  test("success may omit user_id", () => {
    expect(parseDwsLoginResult('{"success":true,"corp_id":"ding1"}')).toEqual({ ok: true, corpId: "ding1" });
    expect(parseDwsLoginResult('{"success":true}')).toEqual({ ok: true });
  });
  test("failure shapes", () => {
    for (const text of ['{"success":false}', '{"success":true,"authenticated":false}', "{}", '{"authenticated":true}']) {
      expect(parseDwsLoginResult(text).ok).toBe(false);
    }
  });
  test("non-object or malformed JSON fails with a fixed code", () => {
    for (const text of ["", "null", "[]", '"x"', "{", "not json", '{"success":true,"corp_id":5}', '{"success":true,"user_id":""}']) {
      expect(parseDwsLoginResult(text)).toEqual({ ok: false, code: "dws_login_unparsed" });
    }
  });
  test("ignores camelCase ids and does not echo input", () => {
    expect(parseDwsLoginResult('{"success":true,"corpId":"x","userId":"y"}')).toEqual({ ok: true });
    const result = parseDwsLoginResult('{"secret-token":"abc" nope');
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

const entry = (over: Record<string, unknown> = {}) => ({
  profile: "p", corpId: "ding1", corpName: "Org", userId: "u1", userName: "Ann",
  isPrimary: false, isCurrent: false, isOrgCurrent: false, ...over,
});
describe("DWS profile list", () => {
  test("a single profile", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry()] }));
    expect(result).toEqual({ ok: true, profiles: [{ corpId: "ding1", userId: "u1", selector: "ding1:u1", organizationName: "Org", userName: "Ann" }], selected: { corpId: "ding1", userId: "u1", selector: "ding1:u1", organizationName: "Org", userName: "Ann" } });
  });
  test("multiple with a current marker", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry(), entry({ profile: "q", corpId: "ding2", userId: "u2", isCurrent: true })] }));
    expect(result.ok && result.selected.selector).toBe("ding2:u2");
    expect(result.ok && result.profiles).toHaveLength(2);
  });
  test("currentProfile name selects when entries carry no flag", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, currentProfile: "q", profiles: [entry(), entry({ profile: "q", corpId: "ding2", userId: "u2" })] }));
    expect(result.ok && result.selected.selector).toBe("ding2:u2");
  });
  test("multiple without a marker is ambiguous", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry(), entry({ profile: "q", userId: "u2" })] }));
    expect(result).toEqual({ ok: false, code: "dws_profile_ambiguous" } as const);
  });
  test("two current markers is ambiguous", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry({ isCurrent: true }), entry({ userId: "u2", isCurrent: true })] }));
    expect(result).toEqual({ ok: false, code: "dws_profile_ambiguous" } as const);
  });
  test("empty list, userId-less selected profile and bad JSON are unparsed", () => {
    expect(parseDwsProfileList('{"success":true,"profiles":[]}')).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
    expect(parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry({ userId: undefined })] }))).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
    expect(parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry({ isCurrent: true, userId: undefined }), entry({ userId: "u2" })] }))).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
    expect(parseDwsProfileList("nope")).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
    expect(parseDwsProfileList('{"success":false,"profiles":[]}')).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
    expect(parseDwsProfileList('{"success":true}')).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
  });
  test("selectors containing a colon are rejected", () => {
    const result = parseDwsProfileList(JSON.stringify({ success: true, profiles: [entry({ corpId: "a:b" })] }));
    expect(result).toEqual({ ok: false, code: "dws_profile_unparsed" } as const);
  });
});

const EXPECTED = { corpId: "ding1", userId: "u1" };
const ME = { orgUserName: "Ann", corpId: "ding1", userId: "u1", orgName: "Org" };
const OK = { ok: true, identity: { subjectId: "u1", displayName: "Ann", organizationId: "ding1" } } as const;
describe("DWS get-self", () => {
  test.each([
    ["result array of orgEmployeeModel (report 87)", { result: [{ orgEmployeeModel: ME }] }],
    ["result object", { result: ME }],
    ["result object with orgEmployeeModel", { result: { orgEmployeeModel: ME } }],
    ["data object", { data: ME }],
    ["flat", ME],
    ["userid alias", { result: { ...ME, userId: undefined, userid: "u1" } }],
    ["user_id alias", { data: { ...ME, userId: undefined, user_id: "u1" } }],
    ["orgUserId alias", { result: [{ orgEmployeeModel: { ...ME, userId: undefined, orgUserId: "u1" } }] }],
  ])("accepts %s", (_name, body) => {
    expect(parseDwsGetSelf(JSON.stringify(body), EXPECTED)).toEqual(OK);
  });
  test("name aliases and fallback", () => {
    expect(parseDwsGetSelf(JSON.stringify({ result: { ...ME, orgUserName: undefined, name: "Bo" } }), EXPECTED)).toMatchObject({ ok: true, identity: { displayName: "Bo" } });
    expect(parseDwsGetSelf(JSON.stringify({ result: { ...ME, orgUserName: undefined } }), { ...EXPECTED, userName: "Cy" })).toMatchObject({ ok: true, identity: { displayName: "Cy" } });
    expect(parseDwsGetSelf(JSON.stringify({ result: { ...ME, orgUserName: undefined } }), EXPECTED)).toMatchObject({ ok: true, identity: { displayName: "u1" } });
  });
  test("picks the expected corp among several entries", () => {
    const body = { result: [{ orgEmployeeModel: { ...ME, corpId: "ding9", userId: "u9" } }, { orgEmployeeModel: ME }] };
    expect(parseDwsGetSelf(JSON.stringify(body), EXPECTED)).toEqual(OK);
  });
  test("mismatches", () => {
    const mismatch = { ok: false, code: "dws_identity_mismatch" } as const;
    expect(parseDwsGetSelf(JSON.stringify({ result: { ...ME, userId: "u2" } }), EXPECTED)).toEqual(mismatch);
    expect(parseDwsGetSelf(JSON.stringify({ result: { ...ME, corpId: "ding2" } }), EXPECTED)).toEqual(mismatch);
    expect(parseDwsGetSelf(JSON.stringify({ result: [{ orgEmployeeModel: { ...ME, corpId: "x" } }, { orgEmployeeModel: { ...ME, corpId: "y" } }] }), EXPECTED)).toEqual(mismatch);
  });
  test("unparsed shapes", () => {
    const unparsed = { ok: false, code: "dws_identity_unparsed" } as const;
    for (const body of [{}, { result: [] }, { result: "x" }, { items: [ME] }, { result: { corpId: "ding1" } }, { result: { userId: "u1" } },
      { result: { ...ME, userid: "other" } }, { result: { ...ME, unionId: "u1", userId: undefined } }, { result: { ...ME, userId: 5 } }]) {
      expect(parseDwsGetSelf(JSON.stringify(body), EXPECTED)).toEqual(unparsed);
    }
    for (const text of ["", "nope", "null", "[]"]) expect(parseDwsGetSelf(text, EXPECTED)).toEqual(unparsed);
  });
  test("errors never echo input", () => {
    const text = JSON.stringify({ result: { ...ME, userId: "SECRET-USER" } });
    expect(JSON.stringify(parseDwsGetSelf(text, EXPECTED))).not.toContain("SECRET");
  });
});
