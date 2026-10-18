import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, cp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildConsoleBundle } from "../../scripts/lib/console-bundle.ts";
import { setEnabledFeatures, featureOn, pageEnabled } from "../../src/admin/console/client/core/features.ts";
import { canonicalHash, parseRoute } from "../../src/admin/console/client/core/routes.ts";
import { createEditor } from "../../src/admin/console/client/core/editor.ts";
import { emptyAgentDraft, type AgentDraft } from "../../src/admin/console/client/features/agents/model.ts";
import { TestNode, featureHarness, flush } from "./support/feature-harness.ts";

afterEach(() => setEnabledFeatures(undefined));

describe("client feature list", () => {
  test("without a list from the server every feature counts as enabled", () => {
    setEnabledFeatures(undefined);
    expect(featureOn("teams")).toBe(true);
    expect(pageEnabled("targets")).toBe(true);
    setEnabledFeatures([]);
    expect(featureOn("teams")).toBe(false);
    expect(pageEnabled("healthBoards")).toBe(false);
    expect(pageEnabled("settings")).toBe(true);
    setEnabledFeatures(["ops", 7, "routines"]);
    expect(featureOn("ops")).toBe(true);
    expect(featureOn("announcements")).toBe(false);
  });
});

describe("operator routes follow the feature list", () => {
  const land = (hash: string) => canonicalHash(hash, "operator");
  test("a disabled page sends its hash to the root's default page", () => {
    setEnabledFeatures([]);
    expect(land("#teams")).toBe("#access/accounts");
    expect(land("#teams/abc")).toBe("#access/accounts");
    expect(land("#access/teams")).toBe("#access/accounts");
    expect(land("#targets")).toBe("#supply");
    expect(land("#supply/machines")).toBe("#supply");
    expect(land("#ops")).toBe("#health");
    expect(land("#health/boards")).toBe("#health");
    expect(land("#routines")).toBe("#health");
    expect(land("#health/schedules")).toBe("#health");
    expect(land("#announcements")).toBe("#health");
    expect(land("#health/announcements")).toBe("#health");
    expect(parseRoute("#health/runs", "operator")).toMatchObject({ key: "healthRuns" });
  });
  test("R12: the 代码仓库 page is gone with or without the coding-pipeline feature; its old spellings land on 供给", () => {
    for (const enabled of [[], ["coding-pipeline"]] as const) {
      setEnabledFeatures([...enabled]);
      expect(land("#supply/repositories")).toBe("#supply");
      expect(land("#workspaces")).toBe("#supply");
      expect(land("#resources/repositories")).toBe("#supply");
      expect(land("#personal/repositories")).toBe("#supply");
    }
  });
  test("each feature unlocks only its own pages", () => {
    setEnabledFeatures(["teams"]);
    expect(land("#teams")).toBe("#teams");
    expect(land("#health/boards")).toBe("#health");
    setEnabledFeatures(["ops"]);
    expect(land("#health/boards")).toBe("#health/boards");
    expect(land("#supply/machines")).toBe("#supply/machines");
    expect(land("#health/schedules")).toBe("#health");
    setEnabledFeatures(["routines", "announcements"]);
    expect(land("#health/schedules")).toBe("#health/schedules");
    expect(land("#health/announcements")).toBe("#health/announcements");
  });
});

describe("operator Agent editor controls", () => {
  let bundle: Promise<string> | undefined;
  async function editor(features: string[] | undefined, patch: Partial<AgentDraft> = {}) {
    bundle ??= (async () => {
      const root = await mkdtemp(join(tmpdir(), "voxloom-features-editor-"));
      try {
        const client = join(root, "src/admin/console/client");
        await cp(resolve(import.meta.dir, "../../src/admin/console/client"), client, { recursive: true });
        await writeFile(join(client, "entry.ts"), 'import { createAgentEditor } from "./features/agents/view.ts"; import { setEnabledFeatures } from "./core/features.ts"; Object.assign(window, { createAgentEditor, setEnabledFeatures });');
        return (await buildConsoleBundle(root)).js;
      } finally { await rm(root, { recursive: true, force: true }); }
    })();
    const document: any = { activeElement: null };
    document.createElement = (tag: string) => new TestNode(tag.toUpperCase(), document);
    document.createElementNS = (_ns: string, tag: string) => document.createElement(tag);
    document.createTextNode = (text: string) => { const node = new TestNode("#text", document); node.textContent = text; return node; };
    document.body = document.createElement("body");
    const window: any = {};
    new Function("document", "window", await bundle)(document, window);
    window.setEnabledFeatures(features);
    const controller = createEditor<AgentDraft>({ validate: () => null, async save() { throw new Error("unused"); } });
    controller.open({ objectId: "existing", revision: 1, value: { ...emptyAgentDraft(), ...patch } });
    const ui = window.createAgentEditor(controller.view(), { options: [], efforts: {} }, "", {
      change() {}, save() {}, back() {}, reload() {}, reloadModels() {}, operator: true,
    });
    document.body.append(ui.node);
    return { has: (id: string) => document.body.querySelector("#" + id) !== null, kindValues: () => (document.body.querySelector("#field-kind")?.options ?? []).map((option: TestNode) => option.value) };
  }

  test("QCA, A2A, publish and chat-access controls are absent when their features are off", async () => {
    const h = await editor([]);
    expect(h.has("field-kind")).toBe(false);
    expect(h.has("field-a2aPublished")).toBe(false);
    expect(h.has("field-pzoneAccess")).toBe(false);
  });
  test("each control returns with its own feature", async () => {
    const qca = await editor(["qca"]);
    expect(qca.kindValues()).toEqual(["local", "qca"]);
    expect(qca.has("field-a2aPublished")).toBe(false);
    const a2a = await editor(["a2a"]);
    expect(a2a.kindValues()).toEqual(["local", "a2a"]);
    expect(a2a.has("field-a2aPublished")).toBe(true);
    expect((await editor(["channel:pzone"])).has("field-pzoneAccess")).toBe(true);
  });
  test("an Agent that already uses a hidden feature keeps its control so it can be edited away", async () => {
    const h = await editor([], { pzoneAccess: "registered", a2aPublished: true });
    expect(h.has("field-pzoneAccess")).toBe(true);
    expect(h.has("field-a2aPublished")).toBe(true);
  });
  test("all features shows everything", async () => {
    const h = await editor(undefined);
    expect(h.kindValues()).toEqual(["local", "qca", "a2a"]);
    expect(h.has("field-a2aPublished")).toBe(true);
    expect(h.has("field-pzoneAccess")).toBe(true);
  });
});

describe("需要处理 notice", () => {
  const health = (extra: Record<string, unknown>) => ({ generatedAt: 1, accounts: 1, truncated: false, unknown: [], rooms: { pending: 0 }, exceptions: [], ...extra });
  async function open(payload: unknown) {
    const h = await featureHarness("./features/health/index.ts", "createHealthPage", async path => path === "/platform/health" ? payload : { accounts: [] }, true, ["exceptions"]);
    await h.page.refresh(); await flush(); return h;
  }
  test("shows one line when storage holds rows of disabled features", async () => {
    const h = await open(health({ disabledFeatureData: { connections: 2, installations: 1, agents: 3 } }));
    expect(h.page.node.textContent).toContain("本构建未启用功能的数据（连接 2、会话 1、Agent 3）");
    h.dispose();
  });
  test("says nothing when there is none", async () => {
    const h = await open(health({ disabledFeatureData: { connections: 0, installations: 0, agents: 0 } }));
    expect(h.page.node.textContent).not.toContain("本构建未启用");
    h.dispose();
  });
});
