import { describe, expect, test } from "bun:test";

import { PublicPathPolicy } from "../src/presentation/public-path-policy.ts";
import { PublicStreamProjector } from "../src/presentation/public-stream-projector.ts";

describe("public path policy", () => {
  const policy = new PublicPathPolicy({
    roots: [
      { path: "/Users/fly/work/project", displayName: "Project" },
      { path: "C:\\work\\project", displayName: "Project" },
    ],
  });

  test("normalizes known repository descendants and hides every other absolute path", () => {
    const input = [
      "修改 /Users/fly/work/project/src/app.ts",
      "日志 /private/var/tmp/secret.log:12:4",
      "Windows C:\\Users\\fly\\token.txt",
      "UNC \\\\server\\share\\private.txt",
      "链接 [源码](file:///Users/fly/work/project/src/main.ts)",
      "安全链接 https://example.com/docs/path?q=1",
      "token=super-secret",
    ].join("\n");
    const output = policy.sanitize(input);

    expect(output).toContain("src/app.ts");
    expect(output).toContain("src/main.ts");
    expect(output).toContain("https://example.com/docs/path?q=1");
    expect(output).not.toContain("/Users/fly");
    expect(output).not.toContain("/private/var");
    expect(output).not.toContain("C:\\Users");
    expect(output).not.toContain("\\\\server");
    expect(output).not.toContain("super-secret");
    expect(output.match(/\[本地路径已隐藏\]/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("sanitizes structured values recursively and removes terminal controls", () => {
    expect(policy.sanitizeValue({
      path: "/Users/fly/work/project/test/a.ts",
      "/private/key/path": "value",
      nested: ["at /opt/service/index.js\u001b[31m", "relative/file.ts"],
    } as Record<string, unknown>)).toEqual({
      path: "test/a.ts",
      "[本地路径已隐藏]": "value",
      nested: ["at [本地路径已隐藏]", "relative/file.ts"],
    });
    expect(() => policy.assertSafe("/home/user/private.txt")).toThrow(
      "unsafe local path",
    );
    expect(() => policy.assertSafe("relative/file.ts")).not.toThrow();
  });

  test("hides multi-slash POSIX paths without damaging web URLs", () => {
    const output = policy.sanitize(
      "private //tmp/private/worktree/src/a.ts and https://example.com//docs",
    );
    expect(output).toContain("[本地路径已隐藏]");
    expect(output).not.toContain("//tmp/private");
    expect(output).toContain("https://example.com//docs");
  });

  test("truncates long Unicode output only at code-point boundaries", () => {
    const output = policy.sanitize("你".repeat(200_000));
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(512 * 1024);
    expect(output.endsWith("�")).toBe(false);
  });
});

test("public stream projector does not leak an absolute path split across chunks", () => {
  const projector = new PublicStreamProjector(new PublicPathPolicy({
    roots: [{ path: "/Users/name/project", displayName: "Project" }],
  }));

  expect(projector.push("查看 /Us")).toBe("查看 ");
  expect(projector.push("ers/name/project/src/a.ts")).toBe("");
  expect(projector.push("\n下一行")).toBe("src/a.ts\n下一行");
  expect(projector.finish()).toBe("");
});

test("public stream projector closes every Windows, UNC, and secret split boundary", () => {
  const cases = [
    { text: "see C:\\Users\\name\\secret.txt", forbidden: "C:\\Users" },
    { text: "see c:\\Users\\name\\secret.txt", forbidden: "c:\\Users" },
    { text: "see \\\\server\\share\\secret.txt", forbidden: "\\\\server" },
    { text: "token=channel-secret-value", forbidden: "channel-secret-value" },
    { text: "credential channel-secret-value", forbidden: "channel-secret-value" },
    { text: "ticket=aVERY-LONG-SECRET tail", forbidden: "aVERY-LONG-SECRET" },
    { text: "access_token=dynamic-access tail", forbidden: "dynamic-access" },
    { text: "sessionWebhook=https://private.example/hook tail", forbidden: "private.example" },
    { text: "processQueryKey=query-secret tail", forbidden: "query-secret" },
    { text: "Authorization: Bearer dynamic-bearer tail", forbidden: "dynamic-bearer" },
    { text: "connect wss://stream.example/path?ticket=socket-secret tail", forbidden: "stream.example" },
  ];
  for (const item of cases) {
    for (let split = 1; split < item.text.length; split += 1) {
      const projector = new PublicStreamProjector(new PublicPathPolicy({
        knownSecrets: ["channel-secret-value"],
      }));
      const first = projector.push(item.text.slice(0, split));
      const second = projector.push(item.text.slice(split));
      const output = `${first}${second}${projector.finish()}`;
      expect(output).not.toContain(item.forbidden);
      expect(output).not.toContain("secret-value");
    }
  }
});
