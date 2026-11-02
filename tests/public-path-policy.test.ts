import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { dirname } from "node:path";

import {
  machinePathRoots,
  resolvePaths,
  setActiveDataDir,
  systemPathRoots,
} from "../src/config/paths.ts";
import {
  DEFAULT_PUBLIC_PATH_POLICY,
  extractFilePathLiterals,
  PublicPathPolicy,
  replyPathPolicy,
} from "../src/presentation/public-path-policy.ts";
import { PublicStreamProjector } from "../src/presentation/public-stream-projector.ts";

describe("public path policy", () => {
  const policy = new PublicPathPolicy({
    roots: [
      { path: "/Users/fly/work/project", displayName: "Project" },
      { path: "C:\\work\\project", displayName: "Project" },
    ],
    allowedPathLiterals: [],
  });

  test("hides filesystem paths while preserving web URLs", () => {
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

    expect(output).not.toContain("src/app.ts");
    expect(output).not.toContain("src/main.ts");
    expect(output).toContain("https://example.com/docs/path?q=1");
    expect(output).not.toContain("/Users/fly");
    expect(output).not.toContain("/private/var");
    expect(output).not.toContain("C:\\Users");
    expect(output).not.toContain("\\\\server");
    expect(output).not.toContain("super-secret");
    expect(output).not.toContain("[本地路径已隐藏]");
    expect(output.match(/本地文件/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("sanitizes structured values recursively and removes terminal controls", () => {
    expect(policy.sanitizeValue({
      path: "/Users/fly/work/project/test/a.ts",
      "/private/key/path": "value",
      nested: ["at /opt/service/index.js\u001b[31m", "relative/file.ts"],
    } as Record<string, unknown>)).toEqual({
      path: "本地文件",
      "本地文件": "value",
      nested: ["at 本地文件", "本地文件"],
    });
    expect(() => policy.assertSafe("/home/user/private.txt")).toThrow(
      "unsafe local path",
    );
    expect(() => policy.assertSafe("relative/file.ts")).toThrow("unsafe local path");
  });

  test("hides multi-slash POSIX paths without damaging web URLs", () => {
    const output = policy.sanitize(
      "private //tmp/private/worktree/src/a.ts and https://example.com//docs",
    );
    expect(output).toContain("本地文件");
    expect(output).not.toContain("//tmp/private");
    expect(output).toContain("https://example.com//docs");
  });

  test("hides unknown absolute paths split by a byte order mark", () => {
    for (const input of [
      "see /opt/third\uFEFFparty/bin/tool",
      "see C:\\third\uFEFFparty\\bin\\tool.exe",
      "see \\\\server\\third\uFEFFparty\\secret.txt",
    ]) {
      const output = policy.sanitize(input);
      const projector = new PublicStreamProjector(policy);
      const streamed = [...input]
        .map((character) => projector.push(character))
        .join("") + projector.finish();
      expect(output).toContain("本地文件");
      expect(output).not.toContain("party");
      expect(streamed).toBe(output);
    }
  });

  test("truncates long Unicode output only at code-point boundaries", () => {
    const output = policy.sanitize("你".repeat(200_000));
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(512 * 1024);
    expect(output.endsWith("\uFFFD")).toBe(false);
  });

  test("the hidden-path phrasing is a fixed point of sanitize", () => {
    const samples = [
      "本地文件",
      "日志 本地文件:12:4",
      "配置见 本地文件，随后继续。",
      "- 证据 本地文件\n- 交付物 本地文件",
    ];
    for (const sample of samples) {
      expect(() => policy.assertSafe(sample)).not.toThrow();
    }
  });
});

describe("public path policy with discloseCodePaths", () => {
  const options = {
    roots: [{ path: "/Users/name/project", displayName: "Project" }],
    systemRoots: ["/Users/name", "/opt/voxloom"],
    knownSecrets: ["channel-secret-value"],
    discloseCodePaths: true,
    allowedPathLiterals: [],
  };
  const policy = new PublicPathPolicy(options);

  test("does not trust paths merely because they are inside a fence", () => {
    const output = policy.sanitize([
      "配置片段：",
      "```",
      "include /etc/nginx/nginx.conf;",
      "source = /Users/name/project/src/a.ts",
      "key = /Users/name/.ssh/id_rsa",
      "state = /opt/voxloom/state.db",
      "token=channel-secret-value",
      "```",
    ].join("\n"));

    expect(output).not.toContain("/etc/nginx/nginx.conf");
    expect(output).not.toContain("src/a.ts");
    expect(output).not.toContain("/Users/name");
    expect(output).not.toContain("/opt/voxloom");
    expect(output).not.toContain("channel-secret-value");
    expect(output.match(/本地文件/g)?.length).toBe(4);
  });

  test("prose outside the fence is still hidden exactly as before", () => {
    const strict = new PublicPathPolicy({
      roots: options.roots,
      systemRoots: options.systemRoots,
      knownSecrets: options.knownSecrets,
      allowedPathLiterals: [],
    });
    const prose = "日志 /etc/nginx/error.log 与 /Users/name/project/src/a.ts";
    expect(policy.sanitize(prose)).toBe(strict.sanitize(prose));
    expect(policy.sanitize(prose)).toContain("本地文件");
    expect(policy.sanitize(prose)).not.toContain("/etc/nginx");
  });

  test("an explicit code context does not grant path disclosure", () => {
    const line = "include /etc/nginx/nginx.conf;";
    expect(policy.sanitize(line, { insideCodeBlock: true })).toBe("include 本地文件;");
    expect(policy.sanitize(line, { insideCodeBlock: false })).toBe("include 本地文件;");
  });

  test("disclosure stays idempotent so assertSafe keeps passing", () => {
    const text = [
      "说明 /Users/name/project/docs/a.md",
      "```",
      "path = /etc/hosts",
      "```",
      "结尾",
    ].join("\n");
    const once = policy.sanitize(text);
    expect(policy.sanitize(once)).toBe(once);
    expect(() => policy.assertSafe(once)).not.toThrow();
  });

  test("does not reinterpret a closing quote as the start of a UNC path", () => {
    const once = policy.sanitize("\"/.\"\\\\server text \"/Users/name/x\"");
    expect(once).toBe("\"本地文件\"\\\\server text \"本地文件\"");
    expect(policy.sanitize(once)).toBe(once);
  });

  test("refuses disclosure without a machine-root floor", () => {
    expect(() => new PublicPathPolicy({
      roots: options.roots,
      discloseCodePaths: true,
    })).toThrow("system path root");
    expect(() => new PublicPathPolicy({ discloseCodePaths: true })).toThrow(
      "system path root",
    );
    expect(() => new PublicPathPolicy({ roots: options.roots })).not.toThrow();
  });

  test("the stream projector agrees with whole-text sanitize at every split", () => {
    const text = [
      "说明 /Users/name/project/docs/a.md",
      "```",
      "include /etc/nginx/nginx.conf;",
      "key = /Users/name/.ssh/id_rsa",
      "```",
      "结尾 /private/var/tmp/x.log",
      "",
    ].join("\n");
    const expected = policy.sanitize(text);
    for (let split = 1; split < text.length; split += 1) {
      const first = new PublicStreamProjector(policy);
      const streamed = `${first.push(text.slice(0, split))}${first.push(text.slice(split))}${first.finish()}`;
      expect(streamed).toBe(expected);

      const second = new PublicStreamProjector(policy);
      const charByChar = text
        .split("")
        .slice(0, split)
        .reduce((accumulator, character) => accumulator + second.push(character), "");
      expect(`${charByChar}${second.finish()}`).not.toContain("/Users/name");
    }
  });

  test("the stream projector preserves inline markup while hiding untrusted paths", () => {
    const text = "运行 `/Users/name/.ssh/id_rsa`，再查看 `/Users/name/project/src/a.ts`";
    const expected = policy.sanitize(text);
    for (let split = 1; split < text.length; split += 1) {
      const projector = new PublicStreamProjector(policy);
      const streamed = `${projector.push(text.slice(0, split))}${projector.push(text.slice(split))}${projector.finish()}`;
      expect(streamed).toBe(expected);
    }
    const projector = new PublicStreamProjector(policy);
    const streamed = [...text]
      .map((character) => projector.push(character))
      .join("") + projector.finish();
    expect(streamed).toBe(expected);
    expect(streamed.match(/`本地文件`/gu)).toHaveLength(2);
    expect(streamed).not.toContain("src/a.ts");
  });

  test("a machine root split across chunks inside a fence never leaks", () => {
    const text = "```\nkey = /Users/name/.ssh/id_rsa\n```";
    for (let split = 1; split < text.length; split += 1) {
      const projector = new PublicStreamProjector(policy);
      const output = `${projector.push(text.slice(0, split))}${projector.push(text.slice(split))}${projector.finish()}`;
      expect(output).not.toContain("/Users/name");
      expect(output).not.toContain("id_rsa");
    }
  });

  test("hides a machine root at every position an invisible character can split it", () => {
    // Zero-width and bidi marks render as nothing in DingTalk, so a smuggled
    // root still reads as the real path unless the matcher looks through it.
    const invisible = [
      "\u200B", // zero width space
      "\u00AD", // soft hyphen
      "\u200F", // right-to-left mark
      "\u202E", // right-to-left override
      "\uFEFF", // byte order mark, which is also \s in JavaScript
      "\u200D", // zero width joiner
      "\u200C", // zero width non-joiner
      "\u2060", // word joiner
    ];
    const target = "/Users/name/.ssh/id_rsa";
    for (const mark of invisible) {
      for (let at = 1; at < target.length; at += 1) {
        const smuggled = `${target.slice(0, at)}${mark}${target.slice(at)}`;
        for (const candidate of [
          policy.sanitize(`密钥在 ${smuggled} 里`),
          policy.sanitize("```\ncat " + smuggled + "\n```"),
          policy.sanitize(smuggled, { insideCodeBlock: true }),
        ]) {
          expect(candidate).not.toContain("id_rsa");
          expect(candidate).not.toContain("/Users");
        }
      }
    }
  });

  test("keeps emoji joiners that are not part of a path", () => {
    const text = "全家福 \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} 和 \u{1F9D1}\u200D\u{1F4BB} 都在";
    expect(policy.sanitize(text)).toBe(text);
  });

  test("hides a machine root spelled with different capitalization", () => {
    for (const candidate of [
      policy.sanitize("```\ncat /Users/Name/.ssh/id_rsa\n```"),
      policy.sanitize("```\ncat /USERS/NAME/.ssh/id_rsa\n```"),
      policy.sanitize("key = \"/Users/NAME/.ssh/id_rsa\""),
    ]) {
      expect(candidate).not.toContain("id_rsa");
    }
  });

  test("matches configured roots only at a whole path segment", () => {
    const closed = new PublicPathPolicy({
      roots: [{ path: "/srv/project", displayName: "Project" }],
      systemRoots: ["/home/dev"],
    });
    const disclosed = new PublicPathPolicy({
      roots: [{ path: "/srv/project", displayName: "Project" }],
      systemRoots: ["/home/dev"],
      discloseCodePaths: true,
      allowedPathLiterals: [],
    });

    expect(closed.sanitize("/home/developer/x")).toBe("本地文件");
    expect(closed.sanitize("/srv/project-other/key.pem")).toBe("本地文件");
    expect(disclosed.sanitize("```\n/home/developer/x\n```"))
      .not.toContain("/home/developer/x");
    expect(disclosed.sanitize("```\n/srv/project-other/key.pem\n```"))
      .not.toContain("/srv/project-other/key.pem");
    expect(disclosed.sanitize("```\n/srv/project/src/a.ts\n```"))
      .not.toContain("src/a.ts");
  });

  test("hides a UNC share inside a fence even when code paths are disclosed", () => {
    const output = policy.sanitize([
      "```",
      "type \\\\srv01\\share\\secret.txt",
      "include /etc/nginx/nginx.conf;",
      "```",
    ].join("\n"));
    expect(output).not.toContain("srv01");
    expect(output).not.toContain("/etc/nginx/nginx.conf");
  });
});

describe("public path policy with trusted knowledge paths", () => {
  const allowed = [
    "/docs/red-zone/install.sh",
    "scripts/setup-claudia-tui.sh",
    "scripts/install-offline.sh",
  ];
  const policy = new PublicPathPolicy({
    roots: [{ path: "/workspace/project", displayName: "Project" }],
    systemRoots: ["/Users/name"],
    knownSecrets: ["secret-value"],
    discloseCodePaths: true,
    allowedPathLiterals: allowed,
  });

  test("preserves exact document paths in prose, tables, inline code, and fences", () => {
    const text = [
      "| 场景 | 脚本/命令 |",
      "| --- | --- |",
      "| 配置 | `source /docs/red-zone/install.sh scripts/setup-claudia-tui.sh` |",
      "```sh",
      "bash scripts/install-offline.sh",
      "```",
    ].join("\n");
    expect(policy.sanitize(text)).toBe(text);
  });

  test("hides untrusted absolute and relative paths regardless of Markdown context", () => {
    const output = policy.sanitize([
      "运行 src/private.ts 和 ../secrets/key.pem",
      "`/workspace/project/internal/config.json`",
      "```",
      "/etc/hosts",
      "```",
    ].join("\n"));
    expect(output).not.toContain("src/private.ts");
    expect(output).not.toContain("../secrets/key.pem");
    expect(output).not.toContain("/workspace/project");
    expect(output).not.toContain("/etc/hosts");
  });

  test("does not authorize descendants and secrets override an allowed literal", () => {
    const secretPolicy = new PublicPathPolicy({
      systemRoots: ["/Users/name"],
      knownSecrets: ["secret-value"],
      discloseCodePaths: true,
      allowedPathLiterals: ["/Users/name/documented.sh", "/docs/secret-value.txt"],
    });
    const output = secretPolicy.sanitize(
      "/Users/name/documented.sh /Users/name/documented.sh/private /docs/secret-value.txt",
    );
    expect(output).toContain("/Users/name/documented.sh");
    expect(output).not.toContain("documented.sh/private");
    expect(output).not.toContain("secret-value");
  });

  test("recognizes document path literals without treating separators or URLs as paths", () => {
    expect(extractFilePathLiterals(
      "source scripts/setup-claudia-tui.sh / scripts/install-offline.sh https://example.com/a/b 1/2 and/or",
    )).toEqual([
      "scripts/setup-claudia-tui.sh",
      "scripts/install-offline.sh",
    ]);
    expect(policy.sanitize("服务启停 / 升级")).toBe("服务启停 / 升级");
  });

  test("streaming and whole-text projection agree for trusted and untrusted paths", () => {
    const text = "运行 `scripts/setup-claudia-tui.sh`，不要显示 `src/private.ts`。";
    const expected = policy.sanitize(text);
    expect(expected).toBe("运行 `scripts/setup-claudia-tui.sh`，不要显示 `本地文件`。");
    for (let split = 1; split < text.length; split += 1) {
      const projector = new PublicStreamProjector(policy);
      expect(`${projector.push(text.slice(0, split))}${projector.push(text.slice(split))}${projector.finish()}`)
        .toBe(expected);
    }
  });
});

test("a workspace root equal in length to a machine root does not expose it", () => {
  // Longest-first ordering is what keeps a nested workspace relativized, so an
  // exact tie has to fall to the hidden root or the floor disappears entirely.
  for (const discloseCodePaths of [false, true]) {
    const policy = new PublicPathPolicy({
      roots: [{ path: "/Users/name", displayName: "Project" }],
      systemRoots: ["/Users/name"],
      discloseCodePaths,
    });
    for (const candidate of [
      policy.sanitize("key = /Users/name/.ssh/id_rsa"),
      policy.sanitize("```\ncat /Users/name/.ssh/id_rsa\n```"),
    ]) {
      expect(candidate).not.toContain("id_rsa");
      expect(candidate).toContain("本地文件");
    }
  }
});

test("public stream projector does not leak an absolute path split across chunks", () => {
  const projector = new PublicStreamProjector(new PublicPathPolicy({
    roots: [{ path: "/Users/name/project", displayName: "Project" }],
    allowedPathLiterals: [],
  }));

  expect(projector.push("查看 /Us")).toBe("查看 ");
  expect(projector.push("ers/name/project/src/a.ts")).toBe("");
  expect(projector.push("\n下一行")).toBe("本地文件\n下一行");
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

describe("system path roots", () => {
  function withPlatformRoot(value: string | undefined, run: () => void): void {
    const previous = process.env.VOXLOOM_PLATFORM_ROOT;
    if (value === undefined) delete process.env.VOXLOOM_PLATFORM_ROOT;
    else process.env.VOXLOOM_PLATFORM_ROOT = value;
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env.VOXLOOM_PLATFORM_ROOT;
      else process.env.VOXLOOM_PLATFORM_ROOT = previous;
    }
  }

  test("floors a data directory that sits outside the home directory", () => {
    withPlatformRoot(undefined, () => {
      const roots = systemPathRoots(resolvePaths("/srv/voxloom-platform", {}));
      expect(roots).toContain("/srv/voxloom-platform");
      expect(roots).toContain(homedir());
      // Every tenant root is <platform root>/users/<accountId>, so flooring the
      // platform root floors every account directory along with it.
      const tenant = "/srv/voxloom-platform/users/6f1c0f7e-0f3a-4b7c-9d2e-1a2b3c4d5e6f";
      expect(roots.some((root) => tenant.startsWith(`${root}/`))).toBe(true);
    });
  });

  test("floors the shared platform root from inside an account worker", () => {
    withPlatformRoot("/srv/voxloom-platform", () => {
      const roots = systemPathRoots(
        resolvePaths("/srv/voxloom-platform/users/acct-1", {}),
      );
      expect(roots).toContain("/srv/voxloom-platform/users/acct-1");
      expect(roots).toContain("/srv/voxloom-platform");
    });
  });

  test("follows the data directory the process was launched with", () => {
    withPlatformRoot(undefined, () => {
      setActiveDataDir("/srv/tenant-worker");
      try {
        // An account worker is spawned with --data-dir <tenant root>, which
        // never reaches the environment. The floor has to follow it anyway, or
        // the tenant root and every project under it stay disclosable.
        expect(systemPathRoots()).toContain("/srv/tenant-worker");
      } finally {
        setActiveDataDir(undefined);
      }
      expect(systemPathRoots()).not.toContain("/srv/tenant-worker");
    });
  });

  test("never floors the filesystem root, which would hide every absolute path", () => {
    withPlatformRoot("/", () => {
      const roots = systemPathRoots(resolvePaths("/srv/voxloom-platform", {}));
      expect(roots).not.toContain("/");
      const policy = new PublicPathPolicy({
        roots: [],
        systemRoots: roots,
        discloseCodePaths: true,
        allowedPathLiterals: ["/etc/nginx/nginx.conf"],
      });
      expect(policy.sanitize("```\nlisten /etc/nginx/nginx.conf;\n```"))
        .toContain("/etc/nginx/nginx.conf");
      expect(policy.sanitize("```\n/srv/voxloom-platform/users/acct-1/projects/app.ts\n```"))
        .not.toContain("/srv/voxloom-platform");
    });
  });

  test("floors workspace pool roots outside the data directory", () => {
    const roots = machinePathRoots({
      listWorkspacePools: () => [
        { rootPath: "/mnt/automation-pool" },
        { rootPath: "/" },
        { rootPath: "relative-pool" },
      ],
    }, resolvePaths("/srv/voxloom-platform", {}));
    const policy = new PublicPathPolicy({
      systemRoots: roots,
      discloseCodePaths: true,
      allowedPathLiterals: ["/mnt/third-party/result.txt"],
    });

    expect(roots).toContain("/mnt/automation-pool");
    expect(roots).not.toContain("/");
    expect(roots).not.toContain("relative-pool");
    expect(policy.sanitize("```\n/mnt/automation-pool/run-1/result.txt\n```"))
      .not.toContain("automation-pool");
    expect(policy.sanitize("```\n/mnt/third-party/result.txt\n```"))
      .toContain("/mnt/third-party/result.txt");
  });

  test("floors the running executable but not the directory it sits in", () => {
    withPlatformRoot(undefined, () => {
      const roots = systemPathRoots(resolvePaths("/srv/voxloom-platform", {}));
      expect(roots).toContain(process.execPath);
      expect(roots).not.toContain(dirname(process.execPath));
      // Flooring the whole install prefix would swallow every third-party path
      // the disclosure option exists to allow, so only the binary is listed.
      const policy = new PublicPathPolicy({
        roots: [],
        systemRoots: ["/opt/voxloom/bin/voxloom"],
        discloseCodePaths: true,
        allowedPathLiterals: ["/opt/voxloom/bin/node"],
      });
      expect(policy.sanitize("```\nwhich voxloom -> /opt/voxloom/bin/voxloom\n```"))
        .not.toContain("/opt/voxloom");
      expect(policy.sanitize("```\nrun /opt/voxloom/bin/node\n```"))
        .toContain("/opt/voxloom/bin/node");
    });
  });
});

describe("reply path policy", () => {
  test("keeps repo-relative code paths readable", () => {
    expect(replyPathPolicy().sanitize("失败点在 src/channels/dingtalk/adapter.ts:501 的 mergeTaskContent"))
      .toContain("src/channels/dingtalk/adapter.ts:501");
    expect(replyPathPolicy().sanitize("本地读取 packages/core/src/index.ts 后确认"))
      .toContain("packages/core/src/index.ts");
  });

  test("still hides machine-local absolute paths", () => {
    const output = replyPathPolicy().sanitize("调用链见 /home/flymj/work/src/a.ts");
    expect(output).toContain("本地文件");
    expect(output).not.toContain("/home/flymj");
  });

  test("keeps prose after a sensitive label but redacts credential-shaped values", () => {
    expect(replyPathPolicy().sanitize("token 刷新失败：access token 过期，ticket 为空"))
      .toBe("token 刷新失败：access token 过期，ticket 为空");
    expect(replyPathPolicy().sanitize("token=AbCdEf1234567890Xyz 已写入"))
      .toBe("token=[REDACTED] 已写入");
    expect(replyPathPolicy().sanitize("Authorization: Bearer abcdefghijklmnop"))
      .not.toContain("abcdefghijklmnop");
    expect(DEFAULT_PUBLIC_PATH_POLICY.sanitize("access token 过期")).not.toBe("access token 过期");
  });

  test("the stream projector agrees with whole-text sanitize at every split", () => {
    const text = "见 src/dispatch/stream-pump.ts:716，绝对路径 /home/flymj/work/a.ts 已隐藏，token=AbCdEf1234567890Xyz";
    const expected = replyPathPolicy().sanitize(text);
    for (let size = 1; size < text.length; size += 1) {
      const projector = new PublicStreamProjector(replyPathPolicy());
      expect(projector.push(text.slice(0, size)) + projector.push(text.slice(size)) + projector.finish())
        .toBe(expected);
    }
  });
});
