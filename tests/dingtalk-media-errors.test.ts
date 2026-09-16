import { expect, test } from "bun:test";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import { fetchDingTalkMessageFile } from "../src/channels/dingtalk/media.ts";
import { InboundMediaError } from "../src/media/inbound-media-error.ts";

const input = { accessToken: "secret-token", robotCode: "robot", downloadCode: "secret-code" };

test("DingTalk HTTP OSS media links upgrade to HTTPS without changing signed path or query", async () => {
  const raw = "http://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/image%2Fname.jpg?Signature=a%2Fb%2Bc%3D&Expires=123&x=first&x=second";
  const api = new DingTalkOpenApi(async () => ({ status: 200, text: async () => JSON.stringify({ downloadUrl: raw }) }));
  expect(await api.downloadMessageFile(input)).toBe(raw.replace("http:", "https:"));
});

test("a default HTTP port on an OSS media link upgrades to the default HTTPS port", async () => {
  const api = new DingTalkOpenApi(async () => ({ status: 200, text: async () => JSON.stringify({
    downloadUrl: "http://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com:80/image.jpg?Signature=a%2Bb%3D",
  }) }));
  expect(await api.downloadMessageFile(input)).toBe("https://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/image.jpg?Signature=a%2Bb%3D");
});

test("HTTP media upgrade rejects non-public-OSS hosts, credentials, nondefault ports and other schemes", async () => {
  for (const raw of [
    "http://files.example/image.jpg",
    "http://bucket.oss-cn-hangzhou-internal.aliyuncs.com/image.jpg",
    "http://bucket.oss-cn-hangzhou.aliyuncs.com.evil.example/image.jpg",
    "http://user:secret@bucket.oss-cn-hangzhou.aliyuncs.com/image.jpg",
    "http://bucket.oss-cn-hangzhou.aliyuncs.com:8080/image.jpg",
    "ftp://bucket.oss-cn-hangzhou.aliyuncs.com/image.jpg",
    "file:///tmp/image.jpg",
  ]) {
    const api = new DingTalkOpenApi(async () => ({ status: 200, text: async () => JSON.stringify({ downloadUrl: raw }) }));
    await expect(api.downloadMessageFile(input)).rejects.toMatchObject({ stage: "download_url", reason: "invalid_response" });
  }
});

test("message file URL exchange retries transient server errors with bounded backoff", async () => {
  let requests = 0;
  const delays: number[] = [];
  const api = new DingTalkOpenApi(async () => {
    requests++;
    return requests < 3
      ? { status: 500, text: async () => JSON.stringify({ code: "unknownError", message: "未知错误" }) }
      : { status: 200, text: async () => JSON.stringify({ downloadUrl: "https://files.example/image?signature=secret" }) };
  }, { waitForDownloadRetry: async delay => { delays.push(delay); } });
  expect(await api.downloadMessageFile(input)).toBe("https://files.example/image?signature=secret");
  expect(requests).toBe(3);
  expect(delays).toEqual([250, 750]);
});

test("persistent upstream failures preserve safe diagnosis without exposing response text or credentials", async () => {
  let requests = 0;
  const requestId = "a589ceee-09a5-481f-8553-2a4fceac0873";
  const api = new DingTalkOpenApi(async () => {
    requests++;
    return { status: 500, text: async () => JSON.stringify({ code: "unknownError", requestid: requestId, message: "secret-token secret-code https://files.example/?signature=private" }) };
  }, { waitForDownloadRetry: async () => {} });
  let failure: unknown;
  try { await api.downloadMessageFile(input); } catch (error) { failure = error; }
  expect(requests).toBe(3);
  expect(failure).toBeInstanceOf(InboundMediaError);
  expect(failure).toMatchObject({ stage: "download_url", reason: "http_error", status: 500, providerCode: "unknownError", requestId });
  expect(String(failure)).not.toContain("secret");
  expect(JSON.stringify(failure)).not.toContain("private");
});

test("permanent request failures are not retried", async () => {
  let requests = 0;
  const api = new DingTalkOpenApi(async () => { requests++; return { status: 403, text: async () => "{}" }; });
  await expect(api.downloadMessageFile(input)).rejects.toMatchObject({ stage: "download_url", reason: "http_error", status: 403 });
  expect(requests).toBe(1);
});

for (const status of [500, 502, 503, 504, 403]) {
  test(`a non-JSON HTTP ${status} retains its status and correct retry policy`, async () => {
    let requests = 0;
    const api = new DingTalkOpenApi(async () => {
      requests++;
      return { status, text: async () => "<html>upstream gateway error</html>" };
    }, { waitForDownloadRetry: async () => {} });
    await expect(api.downloadMessageFile(input)).rejects.toMatchObject({ stage: "download_url", reason: "http_error", status });
    expect(requests).toBe(status >= 500 ? 3 : 1);
  });
}

test("a successful HTTP response with malformed JSON is an invalid response", async () => {
  const api = new DingTalkOpenApi(async () => ({ status: 200, text: async () => "not json" }));
  await expect(api.downloadMessageFile(input)).rejects.toMatchObject({ stage: "download_url", reason: "invalid_response" });
});

test("signed image download errors keep their stage and discard URL-bearing transport errors", async () => {
  await expect(fetchDingTalkMessageFile("https://files.example/?token=secret", {
    fetch: (async () => { throw new Error("failed https://files.example/?token=secret"); }) as unknown as typeof fetch,
  })).rejects.toMatchObject({ stage: "download_bytes", reason: "network", message: "Inbound media read failed" });
  await expect(fetchDingTalkMessageFile("https://files.example/image", {
    fetch: (async () => new Response("", { status: 503 })) as unknown as typeof fetch,
  })).rejects.toMatchObject({ stage: "download_bytes", reason: "http_error", status: 503 });
});
