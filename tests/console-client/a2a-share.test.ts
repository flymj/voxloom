import { afterEach, expect, test } from "bun:test";
import { openA2aShare, connectionFilename, parseA2aConnection } from "../../src/admin/console/client/features/agents/a2a-share.ts";
import { TestNode, flush } from "./support/feature-harness.ts";

class ShareTestNode extends TestNode {
  override prepend(...nodes: Array<TestNode | string>) {
    const items = nodes.map(item => typeof item === "string" ? this.ownerDocument.createTextNode(item) : item);
    for (const child of items) { child.remove(); child.parentNode = this; }
    this.children = [...items, ...this.children];
  }
  insertBefore(node: TestNode, ref: TestNode | null) {
    node.remove();
    node.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
}

const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};
function stubGlobal(name: string, value: unknown): void {
  if (!(name in savedGlobals)) {
    savedGlobals[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  }
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

afterEach(() => {
  for (const [name, desc] of Object.entries(savedGlobals)) {
    if (desc === undefined) delete (globalThis as Record<string, unknown>)[name];
    else Object.defineProperty(globalThis, name, desc);
    delete savedGlobals[name];
  }
});

function setupDom(options: { clipboard?: { writeText: (text: string) => Promise<void> }; execCopy?: boolean } = {}) {
  const downloads: Array<{ href: string; download: string }> = [];
  const doc: any = {
    activeElement: null,
    execCalls: 0,
    execCommand: (cmd: string) => {
      if (cmd !== "copy") return false;
      doc.execCalls += 1;
      return options.execCopy ?? true;
    },
    createElement(tag: string) {
      const node = new ShareTestNode(tag.toUpperCase(), doc);
      if (tag.toLowerCase() === "a") {
        const origClick = node.click.bind(node);
        node.click = () => {
          downloads.push({ href: (node as any).href ?? "", download: (node as any).download ?? "" });
          origClick();
        };
      }
      return node;
    },
    createTextNode(text: string) {
      const node = new ShareTestNode("#text", doc);
      node.textContent = text;
      return node;
    },
  };
  doc.body = doc.createElement("body");
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  stubGlobal("document", doc);
  stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  stubGlobal("navigator", options.clipboard ? { clipboard: options.clipboard } : {});
  return { doc, downloads };
}

const SAMPLE_CONNECTION = JSON.stringify({
  format: "flybots.a2a.v1",
  name: "我的助手",
  agentUrl: "https://example.test:8443/a2a/agents/agent-1",
  key: "vxk_secret_token",
  pin: "sha256:abc123",
});

const SAMPLE_AGENT = {
  agentId: "agent-1",
  displayName: "Holmes / 助手",
  revision: 3,
  enabled: true,
  kind: "local",
} as never;

test("parseA2aConnection and connectionFilename extract agentUrl and sanitize file names", () => {
  const parsed = parseA2aConnection(SAMPLE_CONNECTION);
  expect(parsed.agentUrl).toBe("https://example.test:8443/a2a/agents/agent-1");
  expect(JSON.parse(parsed.prettyJson)).toEqual(JSON.parse(SAMPLE_CONNECTION));
  expect(connectionFilename("Holmes / 助手: test")).toBe("Holmes-助手-test-a2a-connection.json");
  expect(connectionFilename("   ")).toBe("agent-a2a-connection.json");
});

test("openA2aShare renders QR, visible Agent URL, visible connection JSON, copy buttons, and JSON download", async () => {
  const copied: string[] = [];
  const { doc, downloads } = setupDom({
    clipboard: { writeText: async (text) => { copied.push(text); } },
  });
  const blobTexts: string[] = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  (URL as any).createObjectURL = (blob: Blob) => {
    void blob.text().then((t) => blobTexts.push(t));
    return "blob:a2a-test-1";
  };
  (URL as any).revokeObjectURL = () => {};

  try {
    let closed = false;
    const panel = openA2aShare(
      SAMPLE_AGENT,
      async () => ({ connection: SAMPLE_CONNECTION, qr: "data:image/png;base64,AAA", expiresAt: Date.UTC(2027, 0, 1) }),
      () => { closed = true; },
    );
    await flush();

    // QR image, Agent URL input, and Connection JSON textarea are all immediately visible.
    const qr = doc.body.querySelector("img");
    expect(qr).not.toBeNull();
    expect((qr as any).src).toBe("data:image/png;base64,AAA");

    const urlInput = doc.body.querySelector("#a2a-share-url") as TestNode;
    expect(urlInput).not.toBeNull();
    expect(urlInput.value).toBe("https://example.test:8443/a2a/agents/agent-1");

    const jsonArea = doc.body.querySelector("#a2a-share-connection") as TestNode;
    expect(jsonArea).not.toBeNull();
    expect(jsonArea.value).toBe(SAMPLE_CONNECTION);

    const buttons = doc.body.querySelectorAll("button");
    const copyLinkBtn = buttons.find((b: TestNode) => b.textContent === "复制链接")!;
    const copyConnBtn = buttons.find((b: TestNode) => b.textContent === "复制连接")!;
    const downloadBtn = buttons.find((b: TestNode) => b.textContent === "下载 JSON")!;
    expect(copyLinkBtn).toBeDefined();
    expect(copyConnBtn).toBeDefined();
    expect(downloadBtn).toBeDefined();

    copyLinkBtn.click();
    await flush();
    expect(copied).toEqual(["https://example.test:8443/a2a/agents/agent-1"]);

    copyConnBtn.click();
    await flush();
    expect(copied).toEqual(["https://example.test:8443/a2a/agents/agent-1", SAMPLE_CONNECTION]);

    downloadBtn.click();
    await flush();
    expect(downloads).toEqual([{ href: "blob:a2a-test-1", download: "Holmes-助手-a2a-connection.json" }]);
    expect(JSON.parse(blobTexts[0]!)).toEqual(JSON.parse(SAMPLE_CONNECTION));

    panel.close();
    expect(closed).toBe(true);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test("openA2aShare copies synchronously via execCommand on HTTP intranets and never permanently disables the copy button", async () => {
  // HTTP intranet: navigator.clipboard is undefined.
  const { doc } = setupDom({ execCopy: true });
  const panel = openA2aShare(
    SAMPLE_AGENT,
    async () => ({ connection: SAMPLE_CONNECTION, qr: null, expiresAt: Date.UTC(2027, 0, 1) }),
    () => {},
  );
  await flush();

  const copyBtn = doc.body.querySelectorAll("button").find((b: TestNode) => b.textContent === "复制连接")!;
  copyBtn.click();
  // Synchronous execCommand copy happens immediately inside the click handler (before any microtask).
  expect(doc.execCalls).toBe(1);
  expect(copyBtn.disabled).toBe(false);
  expect(doc.body.querySelector("[role=\"status\"]")?.textContent).toBe("已复制连接。");
  panel.close();

  // When execCommand returns false, button remains enabled and text stays selected with manual copy + download guidance.
  const blocked = setupDom({ execCopy: false });
  const panel2 = openA2aShare(
    SAMPLE_AGENT,
    async () => ({ connection: SAMPLE_CONNECTION, qr: null, expiresAt: Date.UTC(2027, 0, 1) }),
    () => {},
  );
  await flush();
  const copyBtn2 = blocked.doc.body.querySelectorAll("button").find((b: TestNode) => b.textContent === "复制连接")!;
  copyBtn2.click();
  expect(copyBtn2.disabled).toBe(false);
  expect(blocked.doc.body.querySelector("[role=\"status\"]")?.textContent).toContain("下载 JSON");
  panel2.close();
});
