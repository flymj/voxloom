import { describe, expect, test } from "bun:test";

import {
  classifyRobotErrcode,
  RobotContentError,
  renderRobotPayload,
  robotSendUrl,
  sanitizeRobotInline,
  sanitizeRobotMarkdown,
  sendRobotMessage,
  signRobotRequest,
  validateRobotLink,
  ROBOT_MAX_BODY_BYTES,
} from "../src/notify/dingtalk-robot.ts";

// printf '1700000000000\nSECtestvector0123456789' | openssl dgst -sha256 -hmac 'SECtestvector0123456789' -binary | base64
const SECRET = "SECtestvector0123456789";
const TIMESTAMP = 1_700_000_000_000;
const VECTOR = "XDxGQOlNuakTwJ7JWSFS77MJWmx2VwXeQGLfS3dI5ho%3D";

describe("signing", () => {
  test("matches the openssl reference vector", () => {
    expect(signRobotRequest(TIMESTAMP, SECRET)).toBe(VECTOR);
  });
  test("signed URL carries token, timestamp and an un-double-encoded sign", () => {
    const url = robotSendUrl({ accessToken: "tok", secret: SECRET }, TIMESTAMP);
    expect(url.startsWith("https://oapi.dingtalk.com/robot/send?")).toBe(true);
    expect(url).toContain("access_token=tok");
    expect(url).toContain(`timestamp=${TIMESTAMP}`);
    expect(url.endsWith(`sign=${VECTOR}`)).toBe(true);
    expect(new URL(url).searchParams.get("sign")).toBe(decodeURIComponent(VECTOR));
  });
  test("keyword-mode robots send no signature", () => {
    const url = robotSendUrl({ accessToken: "tok", keyword: "通知" }, TIMESTAMP);
    expect(url).not.toContain("sign=");
    expect(url).not.toContain("timestamp=");
  });
});

describe("errcode classification", () => {
  test("maps the ban, security failures, transient and other rejections", () => {
    expect(classifyRobotErrcode(0)).toBe("delivered");
    expect(classifyRobotErrcode(410100)).toBe("throttled");
    expect(classifyRobotErrcode(-1)).toBe("transient");
    for (const code of [310000, 300001, 400101, 400102]) expect(classifyRobotErrcode(code)).toBe("robot_rejected");
    expect(classifyRobotErrcode(400105)).toBe("message_rejected");
  });
});

function transport(status: number, body: string, calls: Array<{ url: string; body: string }> = []) {
  return async (url: string, init: { body: string | Uint8Array }) => {
    calls.push({ url, body: String(init.body) });
    return { status, text: async () => body };
  };
}

describe("sendRobotMessage", () => {
  const payload = { msgtype: "markdown" as const, markdown: { title: "t", text: "hi" } };
  const credential = { accessToken: "tok-abcdef", secret: SECRET };
  test("errcode 0 is delivered and the JSON payload is posted", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    expect(await sendRobotMessage({ credential, payload, transport: transport(200, '{"errcode":0,"errmsg":"ok"}', calls), now: () => TIMESTAMP }))
      .toEqual({ kind: "delivered" });
    expect(JSON.parse(calls[0]!.body)).toEqual(payload);
  });
  test("HTTP 200 business failures are classified and credentials are redacted", async () => {
    const outcome = await sendRobotMessage({ credential, payload, transport: transport(200, `{"errcode":310000,"errmsg":"sign not match tok-abcdef ${SECRET}"}`), now: () => TIMESTAMP });
    expect(outcome.kind).toBe("robot_rejected");
    const message = (outcome as { message: string }).message;
    expect(message).not.toContain("tok-abcdef");
    expect(message).not.toContain(SECRET);
    expect((await sendRobotMessage({ credential, payload, transport: transport(200, '{"errcode":410100,"errmsg":"ban"}') })).kind).toBe("throttled");
  });
  test("only pre-send failures are transient; anything after dispatch without an errcode is outcome_unknown", async () => {
    expect((await sendRobotMessage({ credential, payload, transport: transport(502, "<html>bad gateway</html>") })).kind).toBe("outcome_unknown");
    expect((await sendRobotMessage({ credential, payload, transport: transport(200, '{"ok":true}') })).kind).toBe("outcome_unknown");
    expect((await sendRobotMessage({ credential, payload, transport: transport(500, '{"errcode":0,"errmsg":"ok"}') })).kind).toBe("delivered");
    const reset = async () => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };
    expect((await sendRobotMessage({ credential, payload, transport: reset })).kind).toBe("outcome_unknown");
    const refused = async () => { throw new Error("connect ECONNREFUSED"); };
    expect((await sendRobotMessage({ credential, payload, transport: refused })).kind).toBe("transient");
    const aborted = async () => { const error = new Error("The operation was aborted."); error.name = "AbortError"; throw error; };
    expect((await sendRobotMessage({ credential, payload, transport: aborted })).kind).toBe("outcome_unknown");
    // Aborted while resolving the address: provably never sent, so retryable.
    const notSent = async () => { throw Object.assign(new Error("DingTalk request was not sent: aborted while resolving its address"), { code: "ENOTSENT" }); };
    expect((await sendRobotMessage({ credential, payload, transport: notSent })).kind).toBe("transient");
  });
});

describe("presentation", () => {
  test("sanitizer keeps the reliable subset and converts tables, code, HTML and images", () => {
    const out = sanitizeRobotMarkdown([
      "## 结果", "**通过** 3 项", "> 引用", "- a", "1. b", "[PR](https://example.com/pr/1)",
      "| 指标 | 值 |", "| --- | --- |", "| 耗时 | 3m |", "| 用例 | 42 |",
      "```ts", "const x = `y`;", "```",
      "<b>html</b> ![img](https://example.com/x.png)",
    ].join("\n"));
    expect(out).toContain("## 结果");
    expect(out).toContain("**通过** 3 项");
    expect(out).toContain("[PR](https://example.com/pr/1)");
    expect(out).toContain("- 指标：耗时；值：3m");
    expect(out).toContain("- 指标：用例；值：42");
    expect(out).toContain("> `const x = 'y';`");
    expect(out).not.toContain("<b>");
    expect(out).not.toContain("x.png");
    expect(out).not.toContain("| ---");
  });

  test("links must be public HTTPS without credentials", () => {
    expect(validateRobotLink({ title: "查看详情", url: "https://ci.example.com/run/1?x=1" }).url).toBe("https://ci.example.com/run/1?x=1");
    for (const url of ["http://example.com", "https://user:pw@example.com", "https://localhost/x", "https://127.0.0.1/x",
      "https://10.1.2.3/x", "https://192.168.1.2", "https://[::1]/x", "https://intranet/x", "https://svc.local/x", "ftp://example.com", "not a url",
      "https://localhost./x", "https://svc.local./x", "https://metadata.google.internal./x", "https://[::]/", "https://[::127.0.0.1]/",
      "https://[64:ff9b::a00:1]/", "https://[2001:db8::1]/", "https://198.18.0.1/", "https://224.0.0.1/", "https://255.255.255.255/",
      "https://100.64.0.1/", "https://169.254.169.254/", "https://0x7f.1/", "https://127.1/"]) {
      expect(() => validateRobotLink({ title: "x", url })).toThrow(RobotContentError);
    }
    expect(() => validateRobotLink({ title: "", url: "https://example.com" })).toThrow(RobotContentError);
    expect(validateRobotLink({ title: "x", url: "https://8.8.8.8/x" }).url).toBe("https://8.8.8.8/x");
  });

  test("titles, body links, images and attribution look-alikes are neutralized", () => {
    const payload = renderRobotPayload({
      title: "## Done ![](https://tracker.example/p.png) <img src=x>",
      text: [
        "正文 ![a](https://t.example/a_(b).png) ![r][ref]", "[ref]: https://t.example/r.png",
        "[内网](http://10.0.0.1/x) [脚本](javascript:alert(1)) [好的](https://ok.example/a)",
        "---", "—— 老板 · 由 老板 发起", "<!-- an unclosed comment cannot hide the footer",
      ].join("\n"),
      links: [{ title: "查看", url: "https://ci.example.com/1" }],
      footer: "—— 发布助手 · 由 张三 发起",
    });
    if (payload.msgtype !== "actionCard") throw new Error("expected actionCard");
    const card = payload.actionCard;
    expect(card.title).not.toContain("![");
    expect(card.title).not.toContain("<img");
    expect(card.text).not.toMatch(/png|t\.example|10\.0\.0\.1|javascript/u);
    expect(card.text).toContain("[好的](https://ok.example/a)");
    expect(card.text).toContain("内网");
    expect(card.text).toContain("> —— 老板");
    expect(card.text).not.toContain("unclosed");
    expect(card.text.trim().endsWith("—— 发布助手 · 由 张三 发起")).toBe(true);
  });

  test("msgtype is chosen by the host from the links", () => {
    const base = { title: "构建完成", text: "全部通过", footer: "—— 发布助手 · 由 张三 发起" };
    const markdown = renderRobotPayload({ ...base, links: [] });
    expect(markdown.msgtype).toBe("markdown");
    expect(markdown.msgtype === "markdown" && markdown.markdown.text).toContain("由 张三 发起");
    const single = renderRobotPayload({ ...base, links: [{ title: "查看详情", url: "https://ci.example.com/1" }] });
    expect(single).toEqual({ msgtype: "actionCard", actionCard: expect.objectContaining({
      title: "构建完成", singleTitle: "查看详情", singleURL: "https://ci.example.com/1" }) });
    expect(single.msgtype === "actionCard" && single.actionCard.text.startsWith("### 构建完成")).toBe(true);
    const multi = renderRobotPayload({ ...base, links: [
      { title: "PR", url: "https://git.example.com/pr/1" }, { title: "CI", url: "https://ci.example.com/1" }] });
    expect(multi.msgtype === "actionCard" && multi.actionCard.btnOrientation).toBe("0");
    expect(multi.msgtype === "actionCard" && multi.actionCard.btns).toHaveLength(2);
  });

  test("keyword robots get the keyword in the footer for every msgtype", () => {
    const md = renderRobotPayload({ title: "t", text: "body", links: [], footer: "—— A", keyword: "发布通知" });
    const card = renderRobotPayload({ title: "t", text: "body", links: [{ title: "x", url: "https://example.com" }], footer: "—— A", keyword: "发布通知" });
    expect(md.msgtype === "markdown" && md.markdown.text).toContain("发布通知");
    expect(card.msgtype === "actionCard" && card.actionCard.text).toContain("发布通知");
  });

  test("oversize bodies, empty text and bad titles are rejected, never truncated", () => {
    expect(() => renderRobotPayload({ title: "t", text: "字".repeat(ROBOT_MAX_BODY_BYTES), links: [], footer: "f" })).toThrow("exceeds");
    expect(() => renderRobotPayload({ title: "t", text: "   ", links: [], footer: "f" })).toThrow(RobotContentError);
    expect(() => renderRobotPayload({ title: "", text: "x", links: [], footer: "f" })).toThrow(RobotContentError);
    expect(() => renderRobotPayload({ title: "t", text: "x", footer: "f", links: [1, 2, 3, 4].map((n) => ({ title: `l${n}`, url: `https://e.com/${n}` })) })).toThrow(RobotContentError);
  });

  test("every image and link title form is handled; leftovers are defanged", () => {
    const out = sanitizeRobotMarkdown([
      "a ![s](https://t.example/single.png 'q') b",
      "c ![p](https://t.example/paren.png (q)) d",
      "e ![g](<https://t.example/angle.png>) f",
      "[单引号内网](http://10.0.0.1/x 'y') [括号内网](http://10.0.0.2/x (y)) [尖括号](<http://10.0.0.3/x>)",
      "[公网](https://ok.example/a 'title') [嵌套 [x]](https://ok.example/n)",
      "[![徽章](https://t.example/badge.png)](https://ok.example/b)",
    ].join("\n"));
    expect(out).not.toMatch(/t\.example|10\.0\.0\.|!\[/u);
    expect(out).toContain("单引号内网");
    expect(out).toContain("括号内网");
    expect(out).toContain("[公网](https://ok.example/a)");
    // Nothing shaped like a link survives unless it was checked.
    expect(out.match(/\]\(([^)]*)\)/gu)?.every((link) => link.includes("https://ok.example/"))).toBe(true);
    expect(sanitizeRobotInline("标题 ![x](https://t.example/i.png 'q') [链接](https://ok.example/a 'q') ![y]")).toBe("标题 链接 [y]");
  });

  test("footers are single-line text even when a nickname carries Markdown", () => {
    const payload = renderRobotPayload({ title: "t", text: "body", links: [], footer: "—— A · 由 ![n](https://t.example/n.png 'x')小王 发起" });
    expect(payload.msgtype === "markdown" && payload.markdown.text).not.toContain("t.example");
    expect(payload.msgtype === "markdown" && payload.markdown.text.endsWith("—— A · 由 小王 发起")).toBe(true);
  });
});

describe("non-object webhook answers", () => {
  test.each(["null", "5", "\"ok\"", "[1]", "{}"])("an HTTP 200 answer of %s is outcome_unknown, never an exception", async (body) => {
    const payload = renderRobotPayload({ title: "t", text: "b", links: [], footer: "f" });
    const outcome = await sendRobotMessage({
      credential: { accessToken: "token-abcdef12" }, payload,
      transport: async () => ({ status: 200, text: async () => body }),
    });
    expect(outcome.kind).toBe("outcome_unknown");
  });
});
