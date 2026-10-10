import { expect, test } from "bun:test";

import {
  DingTalkNotSentError,
  createDingTalkFetch,
  fetchDingTalkAccessToken,
  DINGTALK_TOKEN_URL,
} from "../src/channels/dingtalk/ipv4-transport.ts";

test("rewrites the connect address to the IPv4 record while preserving Host", async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; tls?: { servername?: string } | undefined }> = [];
  const transport = createDingTalkFetch(
    (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        headers: init.headers as Record<string, string>,
        tls: (init as { tls?: { servername?: string } }).tls,
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    async () => "106.11.43.136",
  );

  await transport("https://api.dingtalk.com/v1.0/robot/groupMessages/send", {
    method: "POST",
    headers: { "x-acs-dingtalk-access-token": "token" },
    body: "{}",
  });

  expect(seen).toEqual([
    {
      url: "https://106.11.43.136/v1.0/robot/groupMessages/send",
      headers: {
        "x-acs-dingtalk-access-token": "token",
        host: "api.dingtalk.com",
      },
      tls: { servername: "api.dingtalk.com" },
    },
  ]);
});

test("falls back to the original URL when IPv4 resolution fails", async () => {
  const seen: string[] = [];
  const transport = createDingTalkFetch(
    (async (url: string) => {
      seen.push(url);
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    async () => null,
  );
  await transport("https://api.dingtalk.com/x", {
    method: "POST",
    headers: {},
    body: "{}",
  });
  expect(seen).toEqual(["https://api.dingtalk.com/x"]);
});

test("fetches an access token through the transport", async () => {
  const seen: Array<{ url: string; body: string }> = [];
  const token = await fetchDingTalkAccessToken(
    { clientId: "app-key", clientSecret: "app-secret" },
    async (url, init) => {
      seen.push({ url, body: init.body.toString() });
      return {
        status: 200,
        text: async () => JSON.stringify({ accessToken: "token-1" }),
      };
    },
  );
  expect(token).toBe("token-1");
  expect(seen[0]!.url).toBe(DINGTALK_TOKEN_URL);
  expect(JSON.parse(seen[0]!.body)).toEqual({
    appKey: "app-key",
    appSecret: "app-secret",
  });
});

test("rejects a failed token response without leaking credentials", async () => {
  await expect(
    fetchDingTalkAccessToken(
      { clientId: "app-key", clientSecret: "app-secret" },
      async () => ({ status: 403, text: async () => "{\"code\":\"denied\"}" }),
    ),
  ).rejects.toThrow("status 403");
});

test("an abort while DNS is still resolving means the request is never sent", async () => {
  let resolveDns!: (address: string) => void;
  const seen: string[] = [];
  const transport = createDingTalkFetch(
    (async (url: string) => { seen.push(url); return new Response("{}", { status: 200 }); }) as typeof fetch,
    () => new Promise<string>((resolve) => { resolveDns = resolve; }),
  );
  const controller = new AbortController();
  const call = transport("https://oapi.dingtalk.com/robot/send", { method: "POST", headers: {}, body: "{}", signal: controller.signal });
  controller.abort();
  await expect(call).rejects.toBeInstanceOf(DingTalkNotSentError);
  resolveDns("106.11.43.136");
  await Bun.sleep(5);
  expect(seen).toEqual([]);
});

test("the transport deadline covers DNS resolution", async () => {
  const seen: string[] = [];
  let resolveDns!: (address: string) => void;
  const transport = createDingTalkFetch(
    (async (url: string) => { seen.push(url); return new Response("{}", { status: 200 }); }) as typeof fetch,
    () => new Promise<string>((resolve) => { resolveDns = resolve; }),
    20,
  );
  await expect(transport("https://oapi.dingtalk.com/robot/send", { method: "POST", headers: {}, body: "{}" }))
    .rejects.toMatchObject({ code: "ENOTSENT" });
  resolveDns("106.11.43.136");
  await Bun.sleep(5);
  expect(seen).toEqual([]);
});
