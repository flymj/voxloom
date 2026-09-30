/**
 * Headless real-DOM gate for console interactive flows.
 *
 * The stub-DOM console tests cannot see layout: a form that opens below the
 * fold, or a panel a stylesheet collapses, passes every one of them while a
 * human sees "the button does nothing". This gate drives the real console in
 * a headless Chrome and measures what a human would see.
 *
 * The operator token is read from disk inside this process and typed into the
 * page through CDP; it is never printed, logged or interpolated into a URL.
 * Only geometry, visibility flags and page error text leave the browser.
 *
 * usage: bun scripts/live-console-gate.ts [console-url]
 */
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";

const CONSOLE_URL = process.argv[2] ?? "http://127.0.0.1:47821/";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// An override lets the gate drive a throwaway seeded console instead of the
// operator's real data dir; the token still never leaves this process.
const TOKEN_PATH = process.env.VOXLOOM_CONSOLE_TOKEN_FILE ?? join(process.env.HOME ?? "", ".voxloom", "console-token");

type Finding = Record<string, unknown>;
const findings: Finding[] = [];
const record = (name: string, value: unknown) => findings.push({ name, value });

async function main() {
  const token = (await readFile(TOKEN_PATH, "utf8")).trim();
  const profile = await mkdtemp(join(tmpdir(), "vox-console-gate-"));
  const proc: ChildProcess = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let port = "";
  const deadline = Date.now() + 20_000;
  while (!port && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    port = await readFile(join(profile, "DevToolsActivePort"), "utf8").then((v) => v.split("\n")[0] ?? "").catch(() => "");
  }
  if (!port) throw new Error("headless chrome did not publish a debugging port");
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ webSocketDebuggerUrl?: string; type: string }>;
  const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error("no debuggable page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("cdp socket failed")); });
  let nextId = 1;
  const pending = new Map<number, (value: any) => void>();
  const pageErrors: string[] = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id && pending.has(message.id)) { pending.get(message.id)!(message.result); pending.delete(message.id); return; }
    if (message.method === "Runtime.exceptionThrown") pageErrors.push(String(message.params?.exceptionDetails?.exception?.description ?? message.params?.exceptionDetails?.text ?? "exception").split("\n")[0] ?? "");
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") pageErrors.push(String(message.params.args?.[0]?.value ?? message.params.args?.[0]?.description ?? "console.error").split("\n")[0] ?? "");
  };
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve) => { const id = nextId++; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
  await send("Runtime.enable"); await send("Page.enable"); await send("Log.enable");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (label: string, expression: string, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await evaluate(expression)) return true; await wait(200); }
    throw new Error(`timed out: ${label}`);
  };
  /** Measure an element the way a human experiences it: is any of it inside the viewport? */
  const geometry = (selector: string) => evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return { exists: false };
    const rect = node.getBoundingClientRect();
    return { exists: true, top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height),
      scrollY: Math.round(window.scrollY), innerHeight: window.innerHeight,
      inViewport: rect.top < window.innerHeight && rect.bottom > 0 && rect.height > 0,
      display: getComputedStyle(node).display, visibility: getComputedStyle(node).visibility,
      opacity: getComputedStyle(node).opacity };
  })()`);

  try {
    await send("Page.navigate", { url: CONSOLE_URL });
    await until("auth screen", `!!document.querySelector("#auth-token, .auth-modes")`);
    await evaluate(`(() => { [...document.querySelectorAll(".auth-modes button")].find(b => b.textContent.trim() === "操作者令牌")?.click(); return true; })()`);
    await until("operator token field", `!!document.querySelector("#auth-token")`);
    await evaluate(`(() => { const input = document.querySelector("#auth-token"); input.value = ${JSON.stringify(token)}; input.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#auth-form button[type=submit]")?.click(); return true; })()`);
    await until("authenticated shell", `!!document.querySelector("[data-feature], .primary-nav, .nav")`, 20_000);
    record("login", "operator session established");

    for (const route of ["installations", "knowledge", "library"]) {
      await evaluate(`location.hash = ${JSON.stringify("#" + route)}; true`);
      await wait(900);
      const feature = await evaluate(`document.querySelector("[data-feature]")?.dataset.feature ?? null`);
      record(`route #${route}`, { renderedFeature: feature, pageErrorsSoFar: pageErrors.length });
    }

    await evaluate(`location.hash = "#installations"; true`);
    await until("installations page", `document.querySelector("[data-feature=installations]") !== null`);
    await until("discovery table", `document.querySelector("[data-feature=installations]")?.textContent.includes("已发现会话") ?? false`);
    const head = await geometry("[data-feature=installations] .page-head .buttons .button.primary");
    record("head 绑定新会话 button", head);
    await evaluate(`(() => { [...document.querySelectorAll("[data-feature=installations] button")].find(b => b.textContent.trim() === "绑定新会话")?.click(); return true; })()`);
    await wait(700);
    record("binding dialog after click", await evaluate(`(() => {
      const d = document.querySelector("dialog.form-dialog");
      if (!d) return { exists: false };
      const r = d.getBoundingClientRect();
      return { exists: true, open: d.open, top: Math.round(r.top), height: Math.round(r.height),
        inViewport: r.top < window.innerHeight && r.bottom > 0 && r.height > 0 };
    })()`));
    const form = await geometry("#installation-connectionId");
    record("new-binding form after click", form);
    await evaluate(`(() => { [...document.querySelectorAll("[data-feature=installations] button")].find(b => b.textContent.trim() === "更换绑定")?.click(); return true; })()`);
    await wait(700);
    record("rebind form after click", await geometry("#installation-agentId"));
    record("rebind dialog after click", await evaluate(`(() => { const d = document.querySelector("dialog.form-dialog"); return d ? { open: d.open, inViewport: (() => { const r = d.getBoundingClientRect(); return r.top < window.innerHeight && r.bottom > 0; })() } : { exists: false }; })()`));
    record("kb checkboxes in bind dialog", await evaluate(`document.querySelectorAll("dialog.form-dialog input[type=checkbox][id^='installation-kb-']").length`));
    // A long catalog must stay a scannable block: one line per base, a shared
    // explanation, a filter and a live count — not one stacked field per base.
    record("kb multi-select density in bind dialog", await evaluate(`(() => {
      const dialog = document.querySelector("dialog.form-dialog");
      const grid = dialog?.querySelector("[data-section=kbs] .check-grid");
      if (!dialog || !grid) return { grid: false };
      const cells = [...grid.querySelectorAll(".check-cell")];
      const picked = cells.find(cell => cell.querySelector("input:checked"));
      const plain = cells.find(cell => !cell.querySelector("input:checked"));
      const repos = dialog.querySelector("[data-section=repos]");
      const repoCells = repos ? [...repos.querySelectorAll(".check-cell")] : [];
      return { grid: true, cells: cells.length,
        cellHeights: cells.slice(0, 5).map(cell => Math.round(cell.getBoundingClientRect().height)),
        pickedRowTint: picked ? getComputedStyle(picked).backgroundColor : null,
        plainRowTint: plain ? getComputedStyle(plain).backgroundColor : null,
        gridHeight: Math.round(grid.getBoundingClientRect().height),
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length,
        filter: !!dialog.querySelector("input[type=search]"),
        count: dialog.querySelector("[data-section=kbs] .section-count")?.textContent ?? "",
        sectionHints: [...dialog.querySelectorAll(".form-section > .hint")].filter(node => !node.hidden).length,
        repos: repos ? { cells: repoCells.length,
          cellHeights: repoCells.slice(0, 4).map(cell => Math.round(cell.getBoundingClientRect().height)),
          sectionHeight: Math.round(repos.getBoundingClientRect().height),
          count: repos.querySelector(".section-count")?.textContent ?? "" } : null,
        dialogHeight: Math.round(dialog.getBoundingClientRect().height) };
    })()`));
    // Bring the multi-select into view so the screenshot shows what a human
    // edits, not just the dialog's first screenful.
    await evaluate(`(() => { document.querySelector("dialog.form-dialog [data-section=kbs] .check-grid")?.scrollIntoView({ block: "center" }); return true; })()`);
    await wait(250);
    const dialogShot = await send("Page.captureScreenshot", { format: "png" });
    await Bun.write("/tmp/console-bind-dialog.png", Buffer.from(String(dialogShot.data), "base64"));
    await evaluate(`(() => { document.querySelector("dialog.form-dialog [data-section=repos] .check-grid")?.scrollIntoView({ block: "center" }); return true; })()`);
    await wait(250);
    const reposShot = await send("Page.captureScreenshot", { format: "png" });
    await Bun.write("/tmp/console-bind-repos.png", Buffer.from(String(reposShot.data), "base64"));
    await evaluate(`location.hash = "#workspaces"; true`);
    await wait(900);
    record("workspaces page controls", await evaluate(`(() => ({ createForm: !!document.querySelector("#workspace-create-displayName"), toggleButtons: [...document.querySelectorAll("button")].filter(b => /^(启用|停用) /.test(b.textContent.trim())).length }))()`));

    await evaluate(`location.hash = "#library"; true`);
    await until("library page", `document.querySelector("[data-feature=library]") !== null`);
    await wait(900);
    const libraryText = await evaluate(`document.querySelector("[data-feature=library]")?.textContent.slice(0, 400) ?? ""`);
    record("library page text head", libraryText);
    record("library buttons", await evaluate(`[...document.querySelectorAll("[data-feature=library] button")].map(b => ({ label: b.textContent.trim(), disabled: b.disabled })).slice(0, 12)`));
    record("library editor geometry", await geometry("[data-feature=library] .editor, [data-feature=library] > div:nth-last-child(2)"));

    await evaluate(`location.hash = "#knowledge"; true`);
    await wait(900);
    record("knowledge catalog density", await evaluate(`(() => {
      const table = document.querySelector("[data-feature=knowledge] table");
      if (!table) return { table: false };
      const rows = table.querySelectorAll("tbody tr");
      const rect = table.getBoundingClientRect();
      return { table: true, rows: rows.length, tableHeight: Math.round(rect.height),
        rowHeight: rows[0] ? Math.round(rows[0].getBoundingClientRect().height) : 0 };
    })()`));
    const shot = await send("Page.captureScreenshot", { format: "png" });
    await Bun.write("/tmp/console-knowledge-after.png", Buffer.from(String(shot.data), "base64"));
    record("page errors", pageErrors.slice(0, 8));
  } finally {
    ws.close(); proc.kill("SIGKILL");
    await rm(profile, { recursive: true, force: true });
  }
  console.log(JSON.stringify(findings, null, 1));
}

main().catch((error) => { console.error("gate failed:", (error as Error).message); console.log(JSON.stringify(findings, null, 1)); process.exit(1); });
