import { describe, expect, test } from "bun:test";
import {
  parseA1AuthorizationOutput,
  parseDwsAuthorizationOutput,
  validateA1Callback,
} from "../src/accounts/personal-tools/auth-protocol";

// Entirely synthetic protocol fixtures; no captured credentials or ambient data.
const A1_VERSION = "0.2.72";
const DWS_VERSION = "1.0.62";
const AUTH_BASE = "https://login.alibaba-inc.com/oauth2/auth.htm";
const DEVICE_BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const REDIRECT = "http://127.0.0.1:49152/callback";
const STATE = "SYNTHETIC_STATE_ONLY_+/=:";
const CODE = "SYNTHETIC_CALLBACK_CODE_ONLY_+/=:";
const USER_CODE = "SYNTHETIC-DEVICE-CODE-ONLY";
const PKCE = "SYNTHETIC_PKCE_ONLY_".padEnd(43, "A");
const OUTPUT_ERROR = "Unsupported authorization contract.";
const CALLBACK_ERROR = "Invalid authorization callback.";
const MARKERS = ["SYNTHETIC", "SECRET_MARKER", STATE, CODE, USER_CODE];

function authUrl(overrides: Record<string, string> = {}): string {
  return `${AUTH_BASE}?${new URLSearchParams({
    client_id: "SYNTHETIC_CLIENT_ONLY_+/=:",
    code_challenge: PKCE,
    code_challenge_method: "S256",
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "SYNTHETIC_SCOPE_ONLY:read SYNTHETIC_SCOPE_ONLY:write",
    state: STATE,
    ...overrides,
  })}`;
}

function a1Text(url = authUrl()): string {
  return `Opening browser for BUC login...\nCould not open browser. Please visit:\n${url}\nWaiting for authorization...\n`;
}

function deviceText(options: {
  verification?: string;
  complete?: string;
  code?: string;
  expiry?: string;
  interval?: string;
  width?: number;
} = {}): string {
  const line = (value: string) => `  │  ${value.padEnd(options.width ?? 100)}  │`;
  return [
    "● Step 1: Requesting device authorization code...",
    "",
    `  ╭${"─".repeat(options.width ?? 100)}╮`,
    line("Please open the following link in your browser and enter the authorization code:"),
    line(""),
    line(`link: ${options.verification ?? DEVICE_BASE}`),
    line(`authorization code: ${options.code ?? USER_CODE}`),
    line(""),
    line("Or open the following link:"),
    line(options.complete ?? `${DEVICE_BASE}?user_code=${encodeURIComponent(USER_CODE)}`),
    line(""),
    line(`Authorization code will expire in ${options.expiry ?? "900"} seconds.`),
    `  ╰${"─".repeat(options.width ?? 100)}╯`,
    "",
    "● Step 2: Waiting for user authorization...",
    `  (polling every ${options.interval ?? "5"} seconds)`,
    "",
    "", // Observed merged output ends with two LFs (17 LFs total).
  ].join("\n");
}

function callback(query: Record<string, string> = { state: STATE, code: CODE }): string {
  return `${REDIRECT}?${new URLSearchParams(query)}`;
}

function rejectsSafely(run: () => unknown, message = OUTPUT_ERROR): void {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught instanceof Error).toBe(true);
  if (!(caught instanceof Error)) return;
  for (const marker of MARKERS) expect(caught.message.includes(marker)).toBe(false);
  expect(caught.message).toBe(message);
  expect(Object.hasOwn(caught, "cause")).toBe(false);
}

const challenge = () => parseA1AuthorizationOutput(A1_VERSION, a1Text());

describe("observed authorization text contracts", () => {
  test("retains the original A1 URL and opaque decoded private fields", () => {
    const url = authUrl().replaceAll("%3A", "%3a");
    const parsed = parseA1AuthorizationOutput(A1_VERSION, a1Text(url));
    expect(parsed).toEqual({ authorizationUrl: url, redirectUri: REDIRECT, state: STATE });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.keys(parsed).sort()).toEqual(["authorizationUrl", "redirectUri", "state"]);
  });

  test("parses the DWS box as an owner-only device challenge, not success", () => {
    const output = deviceText();
    expect(output.split("\n").length - 1).toBe(17);
    expect(output.endsWith("seconds)\n\n")).toBe(true);
    const parsed = parseDwsAuthorizationOutput(DWS_VERSION, output);
    expect(parsed).toEqual({
      verificationUrl: DEVICE_BASE,
      verificationCompleteUrl: `${DEVICE_BASE}?user_code=${USER_CODE}`,
      userCode: USER_CODE,
      expiresInSeconds: 900,
      pollIntervalSeconds: 5,
    });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.hasOwn(parsed, "authenticated")).toBe(false);
  });

  test("tolerates different box widths and preserves encoded device URL", () => {
    const code = "SYNTHETIC+DEVICE_ONLY";
    const complete = `${DEVICE_BASE}?user_code=SYNTHETIC%2bDEVICE_ONLY`;
    const parsed = parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ code, complete, width: 1 }));
    expect(parsed.userCode).toBe(code);
    expect(parsed.verificationCompleteUrl).toBe(complete);
    // A trailing ASCII space before box padding is padding, not part of the URL.
    expect(deviceText({ verification: `${DEVICE_BASE} ` })).toBe(deviceText());
  });

  test("rejects a long unterminated DWS row within a generous time bound", () => {
    const lines = deviceText({ width: 1 }).split("\n");
    lines[3] = `  │${" ".repeat(4096)}SYNTHETIC_UNTERMINATED_ROW`;
    const malformed = lines.join("\n");
    expect(Buffer.byteLength(malformed) < 16 * 1024).toBe(true);
    const started = performance.now();
    rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, malformed));
    expect(performance.now() - started).toBeLessThan(1000);
  }, 30_000);

  test("keeps both DWS row delimiters and ASCII-only padding mandatory", () => {
    for (const row of [
      "│", "  │  ", "", "  SYNTHETIC  │", "  │  SYNTHETIC",
      "\u00a0│  │", "│  │\u00a0", "│\u00a0│", "│\u2003│", "│││",
      "│\t│", "│\r│", "│\x1b│", "│\u202e│",
    ]) {
      const lines = deviceText({ width: 1 }).split("\n");
      lines[4] = row;
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, lines.join("\n")));
    }
    for (const row of ["││", "  │    │  "]) {
      const lines = deviceText({ width: 1 }).split("\n");
      lines[4] = row;
      expect(parseDwsAuthorizationOutput(DWS_VERSION, lines.join("\n")).userCode).toBe(USER_CODE);
    }
  });

  test("accepts fully completed A1 final lines with or without terminal LF", () => {
    expect(parseA1AuthorizationOutput(A1_VERSION, a1Text().slice(0, -1))).toEqual(challenge());
  });

  test("accepts completed DWS polling lines with only zero, one or two final LFs", () => {
    const completed = deviceText().slice(0, -2);
    for (const count of [0, 1, 2]) {
      expect(parseDwsAuthorizationOutput(DWS_VERSION, completed + "\n".repeat(count))).toEqual({
        verificationUrl: DEVICE_BASE,
        verificationCompleteUrl: `${DEVICE_BASE}?user_code=${USER_CODE}`,
        userCode: USER_CODE,
        expiresInSeconds: 900,
        pollIntervalSeconds: 5,
      });
    }
  });

  test("rejects extra DWS trailing LFs, text, URLs and controls without broad trimming", () => {
    const completed = deviceText().slice(0, -2);
    for (const count of [3, 4, 16, 1024]) {
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, completed + "\n".repeat(count)));
    }
    for (const count of [0, 1, 2]) {
      for (const suffix of [
        " ", "\r", "\t", "\x1b", "\ud800", "\u2028", "\u202e",
        "SYNTHETIC_UNKNOWN_TEXT", "https://synthetic.invalid/SECRET_MARKER\n",
      ]) rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, completed + "\n".repeat(count) + suffix));
    }
  });

  for (const [index, version] of ["", "0.2.71", "0.2.73", "v0.2.72", "0.2.72\n", "SYNTHETIC_SECRET_MARKER"].entries()) {
    test(`rejects an unpinned A1 version case ${index}`, () => {
      rejectsSafely(() => parseA1AuthorizationOutput(version, a1Text()));
    });
  }
  test.each(["1.0.32", "1.0.51", "1.0.52.1", "1.0.57", "1.0.58", "1.0.61", "1.0.63", "1.0.72-rc.1", "1.0.100", "2.0.0"])("DWS %s can use the validated boxed challenge", version => {
    expect(parseDwsAuthorizationOutput(version, deviceText()).userCode).toBe(USER_CODE);
  });

  for (const [index, version] of ["", "v1.0.62", "1.0.62\n", "latest", "SYNTHETIC_SECRET_MARKER"].entries()) {
    test(`rejects an invalid DWS version case ${index}`, () => {
      rejectsSafely(() => parseDwsAuthorizationOutput(version, deviceText()));
    });
  }

  test("rejects JSON wrappers and unknown identity, refresh, status or success envelopes", () => {
    for (const output of [
      JSON.stringify({ stop_reason: "synthetic", exit_code: null, output: a1Text() }),
      JSON.stringify({ stop_reason: "synthetic", exit_code: null, output: deviceText() }),
      JSON.stringify({ success: true, authenticated: false, message: "未登录" }),
      JSON.stringify({ success: true, authenticated: true, token: "SYNTHETIC_SECRET_MARKER" }),
      JSON.stringify({ identity: "SYNTHETIC_SECRET_MARKER" }),
      JSON.stringify({ refresh_token: "SYNTHETIC_SECRET_MARKER" }),
      JSON.stringify({ authorizationUrl: authUrl() }),
      JSON.stringify({ verificationUrl: DEVICE_BASE, userCode: USER_CODE }),
    ]) {
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, output));
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, output));
    }
  });

  test("rejects partial streams, truncated lines, duplicate phases, and extra URLs", () => {
    for (const [parse, version, output] of [
      [parseA1AuthorizationOutput, A1_VERSION, a1Text()],
      [parseDwsAuthorizationOutput, DWS_VERSION, deviceText()],
    ] as const) {
      const lines = output.trimEnd().split("\n");
      for (let i = 1; i < lines.length; i++) {
        rejectsSafely(() => parse(version, lines.slice(0, i).join("\n")));
        rejectsSafely(() => parse(version, lines.slice(i).join("\n")));
      }
      for (const bad of [
        output.slice(0, -4), output + output, `${output}\n`,
        `${output}https://synthetic.invalid/SECRET_MARKER\n`,
        `https://synthetic.invalid/SECRET_MARKER\n${output}`,
        output.replace("authorization", "SYNTHETIC_UNKNOWN_PHASE"),
      ]) rejectsSafely(() => parse(version, bad));
    }
  });

  test("rejects malformed Unicode and every control except LF without normalization", () => {
    const badCharacters = ["\ud800", "\udfff", "\u2028", "\u2029", "\u202e", "\ufeff"];
    for (let i = 0; i <= 0x9f; i++) {
      if ((i < 0x20 && i !== 10) || i >= 0x7f) badCharacters.push(String.fromCharCode(i));
    }
    for (const bad of badCharacters) {
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text().replace("BUC", `BUC${bad}`)));
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText().replace("link:", `link:${bad}`)));
    }
    for (const transform of [
      (text: string) => text.replaceAll("\n", "\r\n"),
      (text: string) => `\x1b[32m${text}\x1b[0m`,
    ]) {
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, transform(a1Text())));
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, transform(deviceText())));
    }
  });

  test("bounds merged output by UTF-8 bytes, including the exact 16 KiB boundary", () => {
    const base = deviceText();
    const valid = base.replace("╮", `╮${" ".repeat(16 * 1024 - Buffer.byteLength(base))}`);
    expect(Buffer.byteLength(valid)).toBe(16 * 1024);
    expect(parseDwsAuthorizationOutput(DWS_VERSION, valid).userCode).toBe(USER_CODE);
    rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, valid.replace("╮", "╮ ")));
    const multibyte = deviceText({ width: 1300 });
    expect(multibyte.length < 16 * 1024).toBe(true);
    expect(Buffer.byteLength(multibyte) > 16 * 1024).toBe(true);
    rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, multibyte));
    rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, "SYNTHETIC".repeat(4096)));
  });
});

const officialBaseAttacks = (base: string) => [
  base.replace("https:", "http:"), base.replace("https:", "HTTPS:"),
  base.replace("https://", "https://SYNTHETIC_SECRET_MARKER@"),
  base.replace(".com/", ".com:444/"), base.replace(".com/", ".com:0443/"),
  base.replace(".com/", ".com./"), base.replace(".com/", ".com.synthetic.invalid/"),
  base.replace("login.", "LOGIN."), base.replace("login.", "%6cogin."),
  base.replace("/oauth2/", "/other/../oauth2/"), base.replace("/oauth2/", "/oauth2/./"),
  base.replace("/oauth2/", "/%6fauth2/"), base.replace("/oauth2/", "\\oauth2/"),
  base.replace("/oauth2/", "//oauth2/"), `${base}/`, `${base}#SYNTHETIC_SECRET_MARKER`,
  `${base} /SYNTHETIC`, base.replace("https://", "https:///"),
];

describe("A1 URL and PKCE validation", () => {
  test("rejects raw official URL normalization tricks before trusting URL parsing", () => {
    for (const badBase of officialBaseAttacks(AUTH_BASE)) {
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl().replace(AUTH_BASE, badBase))));
    }
  });

  test("requires exactly one of every approved query key", () => {
    const entries = [...new URL(authUrl()).searchParams.entries()];
    for (const [key, value] of entries) {
      const missing = new URLSearchParams(entries.filter(([name]) => name !== key));
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(`${AUTH_BASE}?${missing}`)));
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(`${authUrl()}&${key}=${encodeURIComponent(value)}`)));
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl({ [key]: "" }))));
    }
    for (const suffix of ["&unknown=SYNTHETIC_SECRET_MARKER", "&", "&state", "#", "#SYNTHETIC", "&st%61te=SYNTHETIC"]) {
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl() + suffix)));
    }
  });

  test("requires bounded sensible opaque fields and S256 PKCE code flow", () => {
    for (const overrides of [
      { response_type: "token" }, { code_challenge_method: "plain" },
      { code_challenge: "SYNTHETIC_SHORT" }, { code_challenge: "A".repeat(129) },
      { code_challenge: `${PKCE.slice(1)}=` }, { code_challenge: `${PKCE.slice(1)}+` },
      { client_id: "SYNTHETIC SECRET_MARKER" }, { client_id: "S".repeat(1025) },
      { state: "S".repeat(1025) }, { state: "SYNTHETIC\nSECRET_MARKER" },
      { scope: "S".repeat(2049) }, { scope: " SYNTHETIC" }, { scope: "SYNTHETIC  SCOPE" },
      { state: "SYNTHETIC\u202eSECRET_MARKER" }, { state: "SYNTHETIC\x00SECRET_MARKER" },
    ]) rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl(overrides))));
  });

  test("rejects malformed percent escapes and encoded malformed UTF-8", () => {
    for (const bad of ["%", "%0", "%GG", "%C0%AF", "%ED%A0%80", "%FF", "%00", "%0d", "%0A", "%20"]) {
      const url = authUrl().replace(/state=[^&]+/, `state=SYNTHETIC_SECRET_MARKER${bad}`);
      rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(url)));
    }
  });

  test("allows canonical boundary listener ports, never aliases or normalization", () => {
    for (const port of [1, 80, 65535]) {
      const redirect = `http://127.0.0.1:${port}/callback`;
      const parsed = parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl({ redirect_uri: redirect })));
      expect(parsed.redirectUri).toBe(redirect);
      expect(validateA1Callback(parsed, `${redirect}?${new URLSearchParams({ state: STATE, code: CODE })}`)).toEqual({ state: STATE, code: CODE });
    }
    for (const redirect of [
      "http://127.0.0.1:0/callback", "http://127.0.0.1:65536/callback", "http://127.0.0.1:049152/callback",
      "http://127.0.0.1:+80/callback", "http://127.0.0.1/callback", "http://localhost:49152/callback",
      "http://2130706433:49152/callback", "http://127.1:49152/callback", "http://0x7f000001:49152/callback",
      "http://0177.0.0.1:49152/callback", "http://[::1]:49152/callback", "http://127.0.0.2:49152/callback",
      "http://169.254.169.254:49152/callback", "http://synthetic.invalid:49152/callback",
      REDIRECT.replace("http:", "https:"), REDIRECT.replace("http:", "HTTP:"),
      REDIRECT.replace("/callback", "/x/../callback"), REDIRECT.replace("/callback", "/%63allback"),
      REDIRECT.replace("/callback", "//callback"), REDIRECT.replace("/callback", "\\callback"),
      REDIRECT.replace("127.0.0.1", "SYNTHETIC_SECRET_MARKER@127.0.0.1"),
      `${REDIRECT}/`, `${REDIRECT}?`, `${REDIRECT}#`, `${REDIRECT} `,
    ]) rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl({ redirect_uri: redirect }))));
  });
});

describe("DWS device URL validation", () => {
  test("rejects spoofed or normalized URLs in either URL row", () => {
    for (const bad of officialBaseAttacks(DEVICE_BASE)) {
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ verification: bad })));
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ complete: `${bad}?user_code=${USER_CODE}` })));
    }
  });

  test("requires a query-free first URL and a unique matching device code", () => {
    for (const verification of [`${DEVICE_BASE}?`, `${DEVICE_BASE}?user_code=${USER_CODE}`, `${DEVICE_BASE}#`]) {
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ verification })));
    }
    for (const complete of [
      DEVICE_BASE, `${DEVICE_BASE}?`, `${DEVICE_BASE}?user_code=`,
      `${DEVICE_BASE}?user_code=SYNTHETIC_OTHER`,
      `${DEVICE_BASE}?user_code=${USER_CODE}&user_code=${USER_CODE}`,
      `${DEVICE_BASE}?user_code=${USER_CODE}&unknown=SYNTHETIC_SECRET_MARKER`,
      `${DEVICE_BASE}?user_code=${USER_CODE}&user%5fcode=${USER_CODE}`,
      `${DEVICE_BASE}?user_code=${USER_CODE}%`, `${DEVICE_BASE}?user_code=${USER_CODE}%ED%A0%80`,
      `${DEVICE_BASE}?user_code=${USER_CODE}#`,
    ]) rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ complete })));
    for (const code of ["", `${USER_CODE} SYNTHETIC_OTHER`, "S".repeat(129)]) {
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ code, complete: `${DEVICE_BASE}?user_code=${encodeURIComponent(code)}` })));
    }
  });

  test("rejects extra URL rows and ambiguous displayed codes", () => {
    const text = deviceText();
    for (const bad of [
      text.replace(`link: ${DEVICE_BASE}`, `link: ${DEVICE_BASE} ${DEVICE_BASE}`),
      text.replace(`authorization code: ${USER_CODE}`, `authorization code: ${USER_CODE} ${USER_CODE}`),
      text.replace("Or open the following link:", `Or open the following link: ${DEVICE_BASE}`),
      text.replace("Or open the following link:", `authorization code: ${USER_CODE}`),
      text.replace("╰", "╭"),
    ]) rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, bad));
  });

  test("extracts only bounded positive integral timing fields", () => {
    const parsed = parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ expiry: "600", interval: "10" }));
    expect(parsed.expiresInSeconds).toBe(600);
    expect(parsed.pollIntervalSeconds).toBe(10);
    for (const value of ["0", "-1", "01", "1.5", "1e3", "Infinity", "999999999999999999999"]) {
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ expiry: value })));
      rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ interval: value })));
    }
    rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, deviceText({ expiry: "5", interval: "6" })));
  });
});

describe("pure A1 callback field validation", () => {
  test("returns only frozen decoded code fields, without consuming the challenge", () => {
    const saved = challenge();
    const url = callback();
    const result = validateA1Callback(saved, url);
    expect(result).toEqual({ state: STATE, code: CODE });
    expect(Object.isFrozen(result)).toBe(true);
    expect(validateA1Callback(saved, url)).toEqual(result);
  });

  test("returns safe error callback fields, optionally with a description", () => {
    for (const fields of [
      { state: STATE, error: "access_denied" },
      { state: STATE, error: "access_denied", error_description: "SYNTHETIC denial only + / =" },
    ]) {
      const result = validateA1Callback(challenge(), callback(fields));
      expect(result).toEqual(fields);
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  test("rejects mismatched state, both/neither outcomes and unexpected fields", () => {
    for (const fields of [
      { code: CODE }, { state: STATE }, { state: "SYNTHETIC_OTHER", code: CODE },
      { state: "", code: CODE }, { state: STATE, code: "" }, { state: STATE, error: "" },
      { state: STATE, code: CODE, error: "access_denied" },
      { state: STATE, code: CODE, error_description: "SYNTHETIC_SECRET_MARKER" },
      { state: STATE, error_description: "SYNTHETIC_SECRET_MARKER" },
      { state: STATE, code: CODE, redirect_uri: "https://synthetic.invalid/" },
      { state: STATE, error: "access_denied", error_uri: "https://synthetic.invalid/" },
      { state: STATE, code: "S".repeat(2049) }, { state: STATE, error: "S".repeat(257) },
      { state: STATE, error: "access_denied", error_description: "S".repeat(1025) },
      { state: STATE, error: "access_denied", error_description: "" },
      { state: STATE, error: "access_denied", error_description: "SYNTHETIC\nSECRET_MARKER" },
    ]) rejectsSafely(() => validateA1Callback(challenge(), callback(fields)), CALLBACK_ERROR);
  });

  test("rejects duplicate or malformed callback query fields", () => {
    for (const suffix of [
      `&state=${encodeURIComponent(STATE)}`, `&code=${encodeURIComponent(CODE)}`,
      "&st%61te=SYNTHETIC_SECRET_MARKER", "&", "&unknown=SYNTHETIC_SECRET_MARKER", "#", "#SYNTHETIC",
    ]) rejectsSafely(() => validateA1Callback(challenge(), callback() + suffix), CALLBACK_ERROR);
    const errorUrl = callback({ state: STATE, error: "access_denied", error_description: "SYNTHETIC" });
    for (const suffix of ["&error=access_denied", "&error_description=SYNTHETIC"])
      rejectsSafely(() => validateA1Callback(challenge(), errorUrl + suffix), CALLBACK_ERROR);
    for (const code of ["%", "%2", "%GG", "%C0%AF", "%ED%A0%80", "%FF", "%00", "%0a", "%0d", "%20", "SYNTHETIC+CODE"]) {
      rejectsSafely(() => validateA1Callback(challenge(), `${REDIRECT}?state=${encodeURIComponent(STATE)}&code=${code}`), CALLBACK_ERROR);
    }
  });

  test("rejects arbitrary callback SSRF and normalization tricks using the retained raw origin/path", () => {
    for (const base of [
      "http://localhost:49152/callback", "http://2130706433:49152/callback", "http://127.1:49152/callback",
      "http://127.0.0.1:49153/callback", "http://127.0.0.1:049152/callback", "http://127.0.0.1:0/callback",
      "http://127.0.0.1:65536/callback", "http://[::1]:49152/callback", "http://169.254.169.254/callback",
      "https://synthetic.invalid/callback", "file:///callback", "//127.0.0.1:49152/callback", "/callback",
      REDIRECT.replace("http:", "https:"), REDIRECT.replace("http:", "HTTP:"),
      REDIRECT.replace("127.0.0.1", "SYNTHETIC_SECRET_MARKER@127.0.0.1"),
      REDIRECT.replace("127.0.0.1", "%31%32%37.0.0.1"),
      REDIRECT.replace("/callback", "/x/../callback"), REDIRECT.replace("/callback", "/%63allback"),
      REDIRECT.replace("/callback", "\\callback"), REDIRECT.replace("/callback", "//callback"),
      `${REDIRECT}/`, `${REDIRECT}#SYNTHETIC`, `${REDIRECT} `, ` ${REDIRECT}`, `\n${REDIRECT}`,
    ]) rejectsSafely(() => validateA1Callback(challenge(), callback().replace(REDIRECT, base)), CALLBACK_ERROR);
    const saved = parseA1AuthorizationOutput(A1_VERSION, a1Text(authUrl({ redirect_uri: "http://127.0.0.1:80/callback" })));
    rejectsSafely(() => validateA1Callback(saved, `http://127.0.0.1/callback?state=${encodeURIComponent(STATE)}&code=${CODE}`), CALLBACK_ERROR);
  });

  test("requires a frozen strict own-data challenge and never invokes getters or coercion", () => {
    const saved = challenge();
    let invoked = 0;
    const getter = Object.freeze(Object.defineProperties({}, {
      authorizationUrl: { enumerable: true, get() { invoked++; throw new Error("SYNTHETIC_SECRET_MARKER"); } },
      redirectUri: { enumerable: true, value: REDIRECT }, state: { enumerable: true, value: STATE },
    }));
    const coercible = { toString() { invoked++; throw new Error("SYNTHETIC_SECRET_MARKER"); } };
    for (const bad of [
      null, undefined, [], "SYNTHETIC_SECRET_MARKER", { ...saved }, getter,
      Object.freeze(Object.create(saved)), Object.freeze({ ...saved, extra: "SYNTHETIC_SECRET_MARKER" }),
      Object.freeze({ ...saved, [Symbol("synthetic")]: true }),
      Object.freeze({ ...saved, state: "SYNTHETIC_OTHER" }),
      Object.freeze({ ...saved, redirectUri: REDIRECT.replace("49152", "49153") }),
      Object.freeze({ ...saved, authorizationUrl: "https://synthetic.invalid/" }),
      Object.freeze({ ...saved, state: coercible }),
      Object.freeze({ ...saved, toJSON() { invoked++; throw new Error("SYNTHETIC_SECRET_MARKER"); } }),
      new Proxy(saved, { getPrototypeOf() { invoked++; throw new Error("SYNTHETIC_SECRET_MARKER"); } }),
    ]) rejectsSafely(() => validateA1Callback(bad, callback()), CALLBACK_ERROR);
    rejectsSafely(() => validateA1Callback(saved, coercible as unknown as string), CALLBACK_ERROR);
    rejectsSafely(() => parseA1AuthorizationOutput(A1_VERSION, coercible as unknown as string));
    rejectsSafely(() => parseDwsAuthorizationOutput(DWS_VERSION, coercible as unknown as string));
    expect(invoked).toBe(0);
  });

  test("bounds and validates callback text without coercing malformed input", () => {
    for (const bad of ["S".repeat(16385), callback() + "\ud800", callback() + "\udfff", callback() + "\x1b", callback() + "\r", callback() + "\n", callback() + "\u202e"]) {
      rejectsSafely(() => validateA1Callback(challenge(), bad), CALLBACK_ERROR);
    }
  });
});
