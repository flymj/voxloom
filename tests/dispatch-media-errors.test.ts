import { expect, test } from "bun:test";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { InboundMediaError } from "../src/media/inbound-media-error.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("an unknown image failure retains a safe diagnostic without claiming expiry", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => {
    throw new Error("secret-token secret-download-code https://private.example/image?signature=secret-signature");
  };
  const inboxId = fixture.acceptImage("group-a", "unknown-image-error", ["secret-download-code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  const inbox = fixture.registry.getInbox(inboxId)!;
  expect(inbox.status).toBe("completed");
  expect(inbox.lastError).not.toBe("");
  expect(JSON.parse(inbox.lastError)).toMatchObject({
    kind: "inbound_media_failure", stage: "unknown", reason: "unknown", category: "unknown",
  });
  const output = fixture.channel.sent.map(item => item.message.text).join("\n");
  expect(output).toContain("图片暂时无法读取");
  expect(output).not.toContain("过期");
  expect(fixture.runtime.calls).toHaveLength(0);
  for (const secret of ["secret-token", "secret-download-code", "private.example", "secret-signature"]) {
    expect(inbox.lastError + output).not.toContain(secret);
  }
});

test("a download URL server failure persists safe operator details after reopening the registry", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Assistant", "Read images");
  const requestId = "37bd85b4-a51e-48f3-929a-0a1e187730e5";
  fixture.channel.fetchInboundMedia = async () => {
    throw new InboundMediaError({ stage: "download_url", reason: "http_error", status: 500, providerCode: "unknownError", requestId });
  };
  const inboxId = fixture.acceptImage("group-a", "server-error", ["private-code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);
  const root = fixture.workspaceManager.open(installation).paths.root;
  const reopened = Registry.open(join(root, "..", "..", "registry.sqlite"));
  try {
    expect(reopened.getInbox(inboxId)!.lastError).not.toBe("");
    expect(JSON.parse(reopened.getInbox(inboxId)!.lastError)).toMatchObject({
      stage: "download_url", reason: "http_error", status: 500,
      category: "temporary", providerCode: "unknownError", requestId,
    });
  } finally { reopened.close(); }
  const output = fixture.channel.sent.map(item => item.message.text).join("\n");
  expect(output).toContain("服务端暂时");
  expect(output).toContain("500");
  expect(output).not.toContain("过期");
  expect(output).not.toContain(requestId);
});

for (const item of [
  { stage: "download_bytes", reason: "http_error", status: 403, category: "permission", hint: "权限" },
  { stage: "download_url", reason: "http_error", status: 429, category: "temporary", hint: "稍后" },
  { stage: "download_bytes", reason: "too_large", status: null, category: "too_large", hint: "过大" },
  { stage: "download_bytes", reason: "unsupported_format", status: null, category: "unsupported_format", hint: "格式" },
  { stage: "download_bytes", reason: "timeout", status: null, category: "temporary", hint: "超时" },
  { stage: "download_url", reason: "http_error", status: 404, category: "unknown", hint: "未能确认" },
] as const) {
  test(`media failure ${item.reason}/${item.status} yields an evidence-based hint and no raw details`, async () => {
    const fixture = makeDispatchFixture();
    fixture.bind("group-a", "Assistant", "Read images");
    fixture.channel.fetchInboundMedia = async () => {
      throw new InboundMediaError({ ...item, providerCode: "secret-code", requestId: "https://private.example/signed?token=secret" });
    };
    const inboxId = fixture.acceptImage("group-a", "classified-failure", ["private-code"]);
    const dispatcher = new Dispatcher(fixture.dependencies);
    await dispatcher.tick(1_000);
    await dispatcher.tick(1_001);
    expect(fixture.registry.getInbox(inboxId)!.lastError).not.toBe("");
    const diagnostic = JSON.parse(fixture.registry.getInbox(inboxId)!.lastError);
    expect(diagnostic).toMatchObject({ stage: item.stage, category: item.category, status: item.status, providerCode: null, requestId: null });
    const output = fixture.channel.sent.map(sent => sent.message.text).join("\n");
    expect(output).toContain(item.hint);
    expect(output).not.toContain("过期");
    expect(JSON.stringify(diagnostic) + output).not.toContain("secret");
    expect(fixture.runtime.calls).toHaveLength(0);
  });
}

test("attachment validation failures retain a format diagnostic instead of provider text", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "text/html", bytes: new Uint8Array([1]) });
  const inboxId = fixture.acceptImage("group-a", "invalid-format", ["private-code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);
  expect(JSON.parse(fixture.registry.getInbox(inboxId)!.lastError)).toMatchObject({
    stage: "validation", reason: "unsupported_format", category: "unsupported_format",
  });
  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent.map(item => item.message.text).join("\n")).toContain("格式");
});
