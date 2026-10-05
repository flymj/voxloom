import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeCaptureDir } from "../scripts/dws-capture-sanitize.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const CORP = "ding1234567890abcdef";
const USER = "manager9876";
const CODE = "WXYZ-1234";
const UMT = "umtSecretValue987654";
const ACCESS = "at_0123456789abcdef0123456789abcdef0123";
const RUN = "Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUo";
const NAME = "Zhang Wei Secret Person";
const TITLE = "Quarterly roadmap confidential";

function fixture(): { raw: string; out: string } {
  const base = mkdtempSync(join(tmpdir(), "dws-san-"));
  roots.push(base);
  const raw = join(base, "raw"), out = join(base, "out");
  mkdirSync(join(raw, "sub"), { recursive: true });
  writeFileSync(join(raw, "login.stderr.txt"), [
    "● Step 1: Requesting device authorization code...",
    `  authorization code: ${CODE}`,
    "  Authorization code will expire in 600 seconds.",
    `https://login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}&caller=dws&callerUmt=${UMT}`,
    "https://login.dingtalk.com/oauth2/device/verify.htm",
    `Authorization: Bearer ${ACCESS}`,
    `contact zhang@example.com phone 13812345678 run ${RUN}`,
  ].join("\n"));
  writeFileSync(join(raw, "login.stdout.json"), JSON.stringify({
    success: true, corp_id: CORP, user_id: USER, access_token: ACCESS, user_name: NAME, expires_at: "2026-10-06T10:00:00Z",
  }));
  writeFileSync(join(raw, "profile-list.stdout.json"), JSON.stringify({
    success: true, currentProfile: `${CORP}:${USER}`,
    profiles: [{ profile: `${CORP}:${USER}`, corpId: CORP, userId: USER, corpName: "Acme Corp Ltd", userName: NAME, isCurrent: true }],
  }));
  writeFileSync(join(raw, "sub", "search.stdout.json"), JSON.stringify({
    result: [{ title: TITLE, url: `https://alidocs.dingtalk.com/i/nodes/${RUN}`, content: { text: ["inner secret body text"] }, count: 3 }],
  }));
  writeFileSync(join(raw, "get-self.argv.txt"), `dws --profile ${CORP}:${USER} contact user get-self --format json\nexit=0\n`);
  writeFileSync(join(raw, "broken.stdout.json"), `{"userName": "${NAME}", "token": "${ACCESS}", oops`);
  return { raw, out };
}
const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");
function allOutput(dir: string): string {
  const parts: string[] = [];
  const visit = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) visit(p); else parts.push(readFileSync(p, "utf8")); } };
  visit(dir);
  return parts.join("\n");
}

test("no original secret survives in any output file", () => {
  const { raw, out } = fixture();
  sanitizeCaptureDir(raw, out);
  const text = allOutput(out);
  for (const secret of [CORP, USER, CODE, UMT, ACCESS, RUN, NAME, TITLE, "zhang@example.com", "13812345678", "Acme Corp Ltd", "inner secret body text"]) {
    expect(text.includes(secret)).toBe(false);
  }
  expect(/[A-Za-z0-9_+=-]{32,}/.test(text)).toBe(false);
});

test("JSON structure and key names are kept, text keys are redacted with a length class", () => {
  const { raw, out } = fixture();
  sanitizeCaptureDir(raw, out);
  const login = JSON.parse(read(out, "login.stdout.json"));
  expect(Object.keys(login)).toEqual(["success", "corp_id", "user_id", "access_token", "user_name", "expires_at"]);
  expect(login.success).toBe(true);
  expect(login.expires_at).toBe("2026-10-06T10:00:00Z");
  expect(login.user_name).toMatch(/^<redacted-text-\d+:[SMLX]>$/);
  expect(login.access_token).toMatch(/^<token-\d+>$/);
  const search = JSON.parse(read(out, "sub/search.stdout.json"));
  expect(Object.keys(search.result[0])).toEqual(["title", "url", "content", "count"]);
  expect(search.result[0].title).toMatch(/^<redacted-text-\d+:[SMLX]>$/);
  expect(search.result[0].content.text[0]).toMatch(/^<redacted-text-\d+:[SMLX]>$/);
  expect(search.result[0].count).toBe(3);
  expect(search.result[0].url.startsWith("https://alidocs.dingtalk.com/i/nodes/")).toBe(true);
});

test("ids are consistent across files, selectors and stderr", () => {
  const { raw, out } = fixture();
  const summary = sanitizeCaptureDir(raw, out);
  const login = JSON.parse(read(out, "login.stdout.json"));
  const list = JSON.parse(read(out, "profile-list.stdout.json"));
  expect(login.corp_id).toBe("CORP_A");
  expect(login.user_id).toBe("USER_A");
  expect(list.profiles[0].corpId).toBe("CORP_A");
  expect(list.profiles[0].userId).toBe("USER_A");
  expect(list.profiles[0].profile).toBe("CORP_A:USER_A");
  expect(list.currentProfile).toBe("CORP_A:USER_A");
  expect(read(out, "get-self.argv.txt")).toContain("--profile CORP_A:USER_A contact user get-self");
  expect(summary.corpIds).toBe(1);
  expect(summary.userIds).toBe(1);
});

test("stderr prompt keeps its shape with stable placeholders", () => {
  const { raw, out } = fixture();
  sanitizeCaptureDir(raw, out);
  const stderr = read(out, "login.stderr.txt");
  expect(stderr).toContain("● Step 1: Requesting device authorization code...");
  expect(stderr).toContain("authorization code: USERCODE_A");
  expect(stderr).toContain("user_code=USERCODE_A&caller=dws&callerUmt=");
  expect(stderr).toContain("https://login.dingtalk.com/oauth2/device/verify.htm\n");
  expect(stderr).toContain("<email>");
  expect(stderr).toContain("<phone>");
});

test("invalid JSON is line-redacted, never copied verbatim", () => {
  const { raw, out } = fixture();
  const summary = sanitizeCaptureDir(raw, out);
  const broken = read(out, "broken.stdout.json");
  expect(broken).not.toContain(NAME);
  expect(broken).not.toContain(ACCESS);
  expect(broken).toContain("oops");
  expect(summary.fallbackFiles).toBeGreaterThanOrEqual(2);
});

test("binary files are skipped and the output directory must be empty", () => {
  const { raw, out } = fixture();
  writeFileSync(join(raw, "core.bin"), Buffer.from([1, 0, 2, 3]));
  const summary = sanitizeCaptureDir(raw, out);
  expect(summary.skippedFiles).toEqual(["core.bin"]);
  expect(readdirSync(out)).not.toContain("core.bin");
  expect(() => sanitizeCaptureDir(raw, out)).toThrow("empty");
  expect(() => sanitizeCaptureDir(raw, join(raw, "nested"))).toThrow("overlap");
});

test("a second distinct organisation and user get distinct placeholders", () => {
  const { raw, out } = fixture();
  writeFileSync(join(raw, "other.json"), JSON.stringify({ corpId: "dingOTHERcorp0001", userId: "zzOtherUser77" }));
  sanitizeCaptureDir(raw, out);
  const other = JSON.parse(read(out, "other.json"));
  expect(other.corpId).toBe("CORP_B");
  expect(other.userId).toBe("USER_B");
});
