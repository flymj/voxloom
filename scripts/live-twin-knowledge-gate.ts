/**
 * Real-Chrome gate for the generated Console's per-twin knowledge editor.
 * All API responses are isolated in the page; no production service or external
 * network is used. Geometry and interaction evidence are printed as JSON.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { CONSOLE_HTML, CONSOLE_CSS, CONSOLE_JS } from "../src/admin/console/generated.ts";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const twinId = "aaaaaaaa-1111-4111-8111-111111111111";
const owner = "user_test";
const instance = {
  id: twinId, name: "工作助手", agentId: "agent-a", enabled: false, revision: 7,
  defaultAliases: ["work"], archivedAt: null, bindingCount: 0, state: null,
  observer: { organizationId: "org", subjectId: "self", generation: 1 }, knowledge: { mode: "inherit" },
};
const kbs = ["kb_a", "kb_b", "kb_c"].map((ref, index) => ({
  ref, source: "self", sourceId: "self", label: "本账号", kbId: ref,
  name: `知识 ${String.fromCharCode(65 + index)}`, queryable: true, docs: 1,
}));
const agents = [{ ownerAccountId: owner, kind: "local", agentId: "agent-a", name: "Agent A" }];
const base = "/api/auth/v1/personal-digital-twins";

function fixtureSource(): string {
  return `(() => {
    const state = { config: ${JSON.stringify(instance)}, writes: [], unexpected: [] };
    window.__twinGate = state;
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    const resources = () => ({
      skills: [], plugins: [], mcp: [],
      knowledge: {
        agentRevision: 11, agentRefs: ["kb_a", "kb_b"], selection: state.config.knowledge,
        selectedRefs: state.config.knowledge.mode === "inherit" ? ["kb_a", "kb_b"] : state.config.knowledge.kbRefs,
        catalog: { status: "ready", kbs: ${JSON.stringify(kbs)}, sourceVersions: { self: "${"a".repeat(64)}" } },
      },
    });
    window.fetch = async (input, init = {}) => {
      const raw = typeof input === "string" ? input : input.url;
      const url = new URL(raw, location.origin), path = url.pathname, method = String(init.method ?? (typeof input === "object" ? input.method : "GET")).toUpperCase();
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      if (path === "/api/auth/v1/login" && method === "POST") return json({ user: { userId: ${JSON.stringify(owner)} } });
      if (path === "/api/admin/v1/session") return json({ operator: false, user: { userId: ${JSON.stringify(owner)}, username: "alice", displayName: "Alice", enabled: true }, features: [] });
      if (path === "/api/auth/v1/agents") return json(${JSON.stringify(agents)});
      if (path === "/api/auth/v1/plugins") return json([]);
      if (path === "/api/auth/v1/personal-tasks/summary") return json({ all: 0, attention: 0, running: 0, done: 0, rehearsal: false });
      if (path === "/api/admin/v1/agents") return json([]);
      if (path === "/api/admin/v1/models") return json({ catalog: {} });
      if (path === "/api/admin/v1/installations") return json([]);
      if (path === ${JSON.stringify(base)}) return json({ instances: [state.config], legacyDefaultId: null });
      if (path === ${JSON.stringify(base + "/" + twinId + "/config")}) {
        if (method === "PATCH") {
          state.writes.push({ path, body });
          state.config = { ...state.config, ...body, revision: state.config.revision + 1 };
          delete state.config.expectedRevision;
          return json(state.config);
        }
        return json(state.config);
      }
      if (path === ${JSON.stringify(base + "/" + twinId + "/groups")}) return json([]);
      if (path === ${JSON.stringify(base + "/" + twinId + "/drafts")}) return json([]);
      if (path === ${JSON.stringify(base + "/" + twinId + "/status")}) return json({ state: "ready", reason: null, coverage: null, history: [], resourceIssues: [], transportScope: "account" });
      if (path === ${JSON.stringify(base + "/" + twinId + "/resources")}) return json(resources());
      state.unexpected.push({ path, method });
      return json({ code: "fixture_not_found", message: "Unexpected isolated fixture request" }, 404);
    };
    location.hash = ${JSON.stringify("#digital-twins/" + twinId)};
  })();`;
}

async function main() {
  const artifacts = await mkdtemp(join(tmpdir(), "vox-twin-knowledge-gate-"));
  const profile = join(artifacts, "profile");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/assets/console.css") return new Response(CONSOLE_CSS, { headers: { "content-type": "text/css; charset=utf-8" } });
    if (path === "/assets/console.js") return new Response(CONSOLE_JS, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (path === "/") return new Response(CONSOLE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("not found", { status: 404 });
  } });
  let proc: ChildProcess | null = null, ws: WebSocket | null = null;
  const findings: Record<string, unknown>[] = [];
  const record = (name: string, value: unknown) => findings.push({ name, value });
  const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
  try {
    proc = spawn(CHROME, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-sync", "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
    let port = "";
    const deadline = Date.now() + 20_000;
    while (!port && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      port = await readFile(join(profile, "DevToolsActivePort"), "utf8").then(value => value.split("\n")[0] ?? "").catch(() => "");
    }
    if (!port) throw new Error("headless Chrome did not publish a debugging port");
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find(target => target.type === "page" && target.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) throw new Error("no debuggable page target");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    const socket = ws;
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("CDP socket failed")); });
    let nextId = 1;
    const pending = new Map<number, (value: any) => void>(), pageErrors: string[] = [];
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data));
      if (message.id && pending.has(message.id)) { pending.get(message.id)!(message.result); pending.delete(message.id); return; }
      if (message.method === "Runtime.exceptionThrown") pageErrors.push(String(message.params?.exceptionDetails?.exception?.description ?? message.params?.exceptionDetails?.text ?? "exception").split("\n")[0] ?? "");
      if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") pageErrors.push(String(message.params.args?.[0]?.value ?? message.params.args?.[0]?.description ?? "console.error").split("\n")[0] ?? "");
    };
    const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>(resolve => { const id = nextId++; pending.set(id, resolve); ws!.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (label: string, expression: string, ms = 15_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await evaluate(expression)) return; await wait(150); }
      const body = await evaluate(`document.body?.textContent?.slice(0, 1200) ?? ""`);
      throw new Error(`timed out: ${label}; body=${JSON.stringify(body)}; errors=${JSON.stringify(pageErrors)}`);
    };
    const click = async (label: string) => evaluate(`(() => { const button = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === ${JSON.stringify(label)}); if (!button) return false; button.click(); return true; })()`);
    await send("Runtime.enable"); await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: fixtureSource() });
    await send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });
    await until("twin knowledge editor", `document.querySelector("#twin-instance-knowledge") !== null`, 20_000);
    await evaluate(`document.querySelector("#twin-instance-knowledge").scrollIntoView({ block: "center" }); true`);
    const geometry = await evaluate(`(() => { const section = document.querySelector("#twin-instance-knowledge"), button = [...section.querySelectorAll("button")].find(node => node.textContent.trim() === "自定义知识库"); const rect = button.getBoundingClientRect(); return { sectionVisible: section.getBoundingClientRect().height > 0, buttonVisible: rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight, text: section.textContent }; })()`);
    assert(geometry.sectionVisible && geometry.buttonVisible, "custom knowledge control is not visible in the real viewport");
    assert(geometry.text.includes("知识 A") && geometry.text.includes("知识 B"), "inherit preview does not show current Agent defaults");
    record("inherit controls", geometry);
    assert(await click("自定义知识库"), "custom knowledge button missing");
    await until("custom picker", `document.querySelectorAll("#twin-instance-knowledge-picker input[name=kb-ref]").length === 3`);
    await evaluate(`(() => { for (const input of document.querySelectorAll("#twin-instance-knowledge-picker input[name=kb-ref]")) { if (input.checked) { input.checked = false; input.dispatchEvent(new Event("change", { bubbles: true })); } } return true; })()`);
    await until("explicit empty selection", `document.querySelector("#twin-instance-knowledge").textContent.includes("此分身不使用知识库")`);
    assert(await click("保存分身"), "save twin button missing");
    await until("empty selection saved", `window.__twinGate.config.knowledge.mode === "custom" && window.__twinGate.config.knowledge.kbRefs.length === 0`);
    const writes = await evaluate(`window.__twinGate.writes`);
    assert(writes.length === 1 && writes[0].body.expectedRevision === 7 && writes[0].body.knowledge.mode === "custom" && writes[0].body.knowledge.kbRefs.length === 0, "custom-empty PATCH did not persist exactly once");
    record("custom empty save", writes);
    assert(await click("恢复跟随 Agent"), "restore inherit button missing");
    await evaluate(`location.hash = "#agents"; true`);
    await wait(500);
    const guard = await evaluate(`(() => ({ hash: location.hash, dialogs: [...document.querySelectorAll("dialog")].map(node => node.textContent), body: document.body.textContent.includes("尚未保存") || document.body.textContent.includes("放弃") }))()`);
    assert(guard.hash === "#digital-twins/" + twinId, `unsaved navigation escaped the twin editor: ${guard.hash}`);
    assert(guard.dialogs.some((text: string) => text.includes("离开数字分身配置") && text.includes("尚未保存")), "unsaved navigation did not show the exact leave confirmation");
    const writesAfterNavigation = await evaluate(`window.__twinGate.writes`);
    assert(writesAfterNavigation.length === 1, "navigation attempt caused an unexpected extra PATCH");
    record("unsaved navigation guard", guard);
    const unexpected = await evaluate(`window.__twinGate.unexpected`);
    assert(unexpected.length === 0, `unexpected isolated API requests: ${JSON.stringify(unexpected)}`);
    assert(pageErrors.length === 0, `browser errors: ${pageErrors.join(" | ")}`);
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    const screenshotPath = join(artifacts, "twin-knowledge-gate.png");
    await Bun.write(screenshotPath, Buffer.from(String(screenshot.data), "base64"));
    record("screenshot", screenshotPath);
    record("page errors", pageErrors);
    console.log(JSON.stringify({ status: "PASS", findings }, null, 2));
  } finally {
    ws?.close(); proc?.kill("SIGKILL"); server.stop(true);
    await rm(profile, { recursive: true, force: true });
  }
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Real-Chrome gate for the generated Console's per-twin knowledge editor.\n\nUsage: bun scripts/live-twin-knowledge-gate.ts\n       bun scripts/live-twin-knowledge-gate.ts --help\n\nWith no arguments, starts an isolated in-page API fixture and local Chrome only.\nChecks inherit controls, custom-empty persistence and exact unsaved-navigation protection.\nNo production service, real account, external network or DingTalk message is used.\nChrome is required at: ${CHROME}\nSanitized JSON evidence and a local screenshot path are printed on success.`);
} else {
  main().catch(error => { console.error(`gate failed: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); });
}
