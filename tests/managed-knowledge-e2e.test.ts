import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { createConsoleApi, type ApiOptions } from "../src/admin/console/client/core/api.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readTenantKnowLoomEndpoint } from "../src/knowledge/endpoint.ts";
import { Registry } from "../src/storage/registry.ts";
import { featureHarness, flush, type TestNode } from "./console-client/support/feature-harness.ts";

// Explicit source pin, independent of the interpreter's installed editable K.
// No install, user workspace, credentials, provider, model, DWS or deployment.
const REPO_ROOT = resolve(import.meta.dir, "..");
const SERVICE = realpathSync(resolve(import.meta.dir, "fixtures/managed-knowledge-service.py"));
const P = "/knowledge/manage";
const API = "/api/admin/v1";
const CHUNK = 64 * 1024;
function sourcePin() {
  const requested = resolve(REPO_ROOT, process.env.VOXLOOM_TEST_KNOWLOOM_SOURCE ?? "../knowloom");
  if (!existsSync(join(requested, "knowloom", "__init__.py"))) {
    throw new Error(`Offline E2E requires a KnowLoom source checkout at ${requested}. Set VOXLOOM_TEST_KNOWLOOM_SOURCE explicitly; installed editable packages are not a source pin. No install or skip is performed.`);
  }
  const path = realpathSync(requested);
  const git = spawnSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 3000 });
  const revision = git.status === 0 ? git.stdout.trim() : "unversioned-source";
  console.info(`[managed-knowledge-e2e] source=${path} revision=${revision}`);
  return { path, revision };
}
type Session = Awaited<ReturnType<ReturnType<Registry["accounts"]>["register"]>>;
type Observation = { path: string; method: string; body: any; status: number; payload: any };

async function bounded<T>(promise: Promise<T>, label: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until(label: string, condition: () => boolean, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Condition not reached: ${label}`);
    // Condition-based bounded wait, not a fixed delay used as success evidence.
    await new Promise<void>(done => setTimeout(done, 25));
  }
}
function processIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const ps = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "pgid=", "-o", "lstart=", "-o", "command="], {
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 1000,
  });
  if (ps.error) throw new Error("Cannot safely inspect fixture process identity");
  return ps.status === 0 ? ps.stdout.trim() || null : null;
}
type ProcessReceipt = { pid: number; mode: string; identity: string; root: string; candidate: string };
function matchesFixtureProcess(row: ProcessReceipt, current: string | null, root: string, candidate: string): boolean {
  if (!Number.isSafeInteger(row.pid) || row.pid <= 1 || !["child", "worker"].includes(row.mode)
    || row.root !== root || row.candidate !== candidate || !row.identity || !current || current !== row.identity) return false;
  // Both descendants are start_new_session=True. Never signal an inherited
  // process group or a PID that has been recycled since the receipt was written.
  if (Number(current.split(/\s/u)[0]) !== row.pid) return false;
  const invocation = ` -B ${SERVICE} ${row.mode} ${candidate} ${root}`;
  const at = current.indexOf(invocation);
  return at >= 0 && (at + invocation.length === current.length || current[at + invocation.length] === " ");
}
function records(root: string): any[] {
  const path = join(root, "processes.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

async function externalService(root: string, secret: string, candidate: string) {
  const python = process.env.VOXLOOM_TEST_PYTHON ?? Bun.which("python3");
  if (!python) throw new Error("Offline E2E requires an existing Python with KnowLoom dependencies; no installation is performed");
  const home = join(root, "home"); mkdirSync(home, { recursive: true });
  const child: ChildProcessWithoutNullStreams = spawn(python, ["-B", SERVICE, "supervisor", candidate, root], {
    cwd: root, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: `${dirname(python)}:/usr/bin:/bin`, HOME: home, TMPDIR: root,
      PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", LANG: "en_US.UTF-8" },
  });
  // Keep stderr bounded and private. Never print it or a supervisor descriptor.
  child.stderr.resume();
  child.stdin.on("error", () => {}); // Startup failure may close stdin before write.
  const exited = new Promise<void>(done => child.once("close", () => done()));
  let output = "";
  const ready = new Promise<{ port: number; candidate: string }>((yes, no) => {
    child.once("error", () => no(new Error("Unable to start offline Python fixture; set VOXLOOM_TEST_PYTHON to an existing interpreter with KnowLoom dependencies")));
    child.once("exit", () => no(new Error("Offline Python fixture exited before readiness. Check VOXLOOM_TEST_PYTHON dependencies and VOXLOOM_TEST_KNOWLOOM_SOURCE compatibility; no dependencies are installed automatically.")));
    child.stdout.on("data", data => {
      output += String(data);
      if (output.length > 4096) return no(new Error("Unexpected fixture readiness output"));
      if (output.includes("\n")) {
        try { yes(JSON.parse(output.split("\n")[0]!)); } catch { no(new Error("Invalid fixture readiness")); }
      }
    });
  });
  child.stdin.write(JSON.stringify({ token: secret }) + "\n");
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    child.stdin.end();
    try { await bounded(exited, "external supervisor shutdown", 12_000); }
    catch { child.kill("SIGTERM"); try { await bounded(exited, "supervisor terminate", 5000); } catch { child.kill("SIGKILL"); await bounded(exited, "supervisor kill", 3000); } }
    // The ledger is discovery, NOT kill authority. Compare each live process's
    // group, start time and full command to its receipt and this unique root.
    const rows: ProcessReceipt[] = records(root).flatMap(r => r.event === "import" ? [r]
      : r.event === "spawn" ? [{ ...r, pid: r.child_pid, mode: r.kind, identity: r.child_identity }] : []);
    const owned = (row: ProcessReceipt) => matchesFixtureProcess(row, processIdentity(row.pid), root, candidate);
    const signalOwned = (signal: NodeJS.Signals) => {
      for (const row of rows) if (owned(row)) {
        try { process.kill(row.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    };
    signalOwned("SIGTERM");
    try { await until("all isolated KnowLoom processes exited", () => rows.every(row => !owned(row)), 5000); }
    catch {
      signalOwned("SIGKILL"); // Revalidate immediately before escalation as well.
      await until("all isolated KnowLoom processes killed", () => rows.every(row => !owned(row)), 3000);
    }
  };
  try {
    const info = await bounded(ready, "external supervisor readiness");
    expect(info.candidate).toBe(candidate);
    return { origin: `http://127.0.0.1:${info.port}`, stop };
  } catch (error) { await stop(); throw error; }
}

async function fixture() {
  const source = sourcePin();
  const cleanup: Array<() => unknown | Promise<unknown>> = [];
  const close = async () => {
    const errors: unknown[] = [];
    for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, "E2E cleanup failed");
  };
  // Clear inherited external-service configuration BEFORE any console starts.
  // Restore only after every console and fixture process has stopped.
  const keys = ["VOXLOOM_KNOWLOOM_SUPERVISE_URL", "VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN"] as const;
  const saved = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  cleanup.push(() => keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }));
  try {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-managed-e2e-")));
    cleanup.push(() => removeAccountTestRoot(root));
    const paths = resolvePaths(join(root, "platform"), {});
    const registry = Registry.open(paths.registryDb); cleanup.push(() => registry.close());
    const accounts = registry.accounts();
    const leaves = new Map<string, { origin: string; token: string }>();
    const stores = new Map<string, Registry>();
    const sessions: Session[] = [];
    const runtimeCalls: string[] = [];
    const qcaReadiness = async () => ({ kind: "qca" as const, status: "unused" as const, endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] });
    const runtimeConfig = async (method: string) => {
      runtimeCalls.push(method);
      if (method !== "runtime.config.get") throw new Error("E2E forbids runtime mutation/model invocation");
      return { config: { providers: { offline: { label: "Offline fixture" } }, catalog: { "offline:model": { provider: "offline" } } } };
    };
    for (const username of ["alice", "bobby"]) {
      const session = await accounts.register({ username, displayName: "Same account name", password: "Disposable-fixture-password-123" });
      sessions.push(session);
      const layout = prepareAccountTenant(paths, session.user.userId);
      const store = Registry.open(layout.paths.registryDb); stores.set(session.user.userId, store); cleanup.push(() => store.close());
      const leaf = await startAdminConsole({ paths: layout.paths, port: 0, accountWorker: true, token: randomBytes(32).toString("hex"), qcaReadiness, runtimeConfig });
      cleanup.push(() => leaf.stop()); leaves.set(session.user.userId, leaf);
    }
    const parent = await startAdminConsole({ paths, port: 0, token: randomBytes(32).toString("hex"), qcaReadiness, runtimeConfig,
      accountWorkers: { ensure: async id => { const leaf = leaves.get(id); if (!leaf) throw new Error("Unknown account"); return leaf; }, reconcile: async () => {}, close: async () => {} } });
    cleanup.push(() => parent.stop());
    const secret = randomBytes(32).toString("base64url");
    let service = await externalService(root, secret, source.path);
    cleanup.push(async () => { for (const key of keys) delete process.env[key]; await service.stop(); });
    cleanup.push(() => parent.stop()); // Cancel the root's reconciler before K teardown.
    const configure = () => { process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = service.origin; process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = secret; };
    configure();
    const restart = async () => {
      for (const key of keys) delete process.env[key];
      await service.stop(); service = await externalService(root, secret, source.path); configure();
    };
    const [alice, bob] = sessions as [Session, Session];
    const tenantRoot = (session: Session) => join(paths.root, "users", session.user.userId);
    const raw = (session: Session, path: string, options: RequestInit = {}, omit?: string) => {
      const headers = new Headers(options.headers);
      headers.set("cookie", `voxloom_session=${session.sessionToken}`); headers.set("origin", parent.origin);
      headers.set("x-voxloom-account-id", session.user.userId);
      if (omit) headers.delete(omit);
      return fetch(parent.origin + API + path, { ...options, headers, signal: AbortSignal.timeout(15_000) });
    };
    async function browser(session: Session) {
      const observations: Observation[] = [], pending = new Set<Promise<unknown>>();
      let current = true;
      const sessionResponse = await raw(session, "/session");
      expect(sessionResponse.status).toBe(200);
      const principal = await sessionResponse.json() as any;
      expect(principal.user.userId).toBe(session.user.userId);
      const api = createConsoleApi({
        capture: () => ({ principal: { kind: "account", userId: principal.user.userId }, assertCurrent: () => { if (!current) throw new DOMException("Disposed", "AbortError"); } }),
        onRejected: () => {},
        fetch: async (path, init) => {
          // Browser adapter supplies only cookie/Origin. Production core/api.ts
          // must supply the account header; the root authenticates AccountHttp.
          const headers = new Headers(init.headers);
          expect(headers.get("x-voxloom-account-id")).toBe(session.user.userId);
          headers.set("cookie", `voxloom_session=${session.sessionToken}`); headers.set("origin", parent.origin);
          const response = await fetch(parent.origin + path, { ...init, headers, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
          const payload = response.headers.get("content-type")?.includes("application/json") ? await response.clone().json() : null;
          observations.push({ path: path.slice(API.length), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, status: response.status, payload });
          return response; // Real, unmodified wire response, including recovery fields.
        },
      });
      const request = (path: string, options?: ApiOptions) => {
        const promise = api.request(path, options); pending.add(promise);
        void promise.finally(() => pending.delete(promise)).catch(() => {});
        return promise;
      };
      const h = await featureHarness("./features/managed-knowledge/index.ts", "createManagedKnowledgePage", request);
      h.context.session = { ...principal, status: "ready", busy: false };
      // Walk the shipped stepper to reach controls; hidden steps are not clickable.
      const visibleButton = h.button;
      h.button = (label: string) => {
        try { return visibleButton(label); } catch (error) {
          for (const step of h.page.node.querySelectorAll(".vl-step")) {
            step.click();
            try { return visibleButton(label); } catch { /* try the next step */ }
          }
          throw error;
        }
      };
      const selectedKb = () => h.page.node.querySelectorAll("tr")
        .find((row: TestNode) => row.getAttribute("aria-selected") === "true")?.dataset.rowId?.replace(/^kb:/u, "");
      const selectKb = async (id: string) => {
        const row = h.page.node.querySelectorAll("tr").find((row: TestNode) => row.dataset.rowId === "kb:" + id);
        expect(row, "knowledge library row").toBeDefined();
        row!.click(); await settle();
        expect(selectedKb()).toBe(id);
      };
      let disposed = false;
      const dispose = () => { if (!disposed) { disposed = true; h.dispose(); current = false; } };
      cleanup.push(dispose);
      const settle = () => bounded((async () => {
        await flush();
        while (pending.size) { await Promise.allSettled([...pending]); await flush(); }
      })(), "UI HTTP requests settle");
      const click = async (label: string) => { expect(h.button(label).disabled, label).toBe(false); h.button(label).click(); await settle(); };
      const confirm = async (label: string) => {
        await click(label);
        await until(`confirmation for ${label}`, () => !!h.document.body.querySelector("dialog"));
        await click("确认操作");
      };
      return { h, request, observations, settle, click, confirm, dispose, selectedKb, selectKb };
    }
    async function mcp(session: Session, tool: string, args: Record<string, unknown>) {
      const endpoint = readTenantKnowLoomEndpoint(tenantRoot(session));
      if (!endpoint.url || !endpoint.token) throw new Error("Tenant endpoint missing after real gateway readiness");
      const response = await fetch(endpoint.url, { method: "POST", signal: AbortSignal.timeout(10_000), headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": tool, Authorization: `Bearer ${endpoint.token}`,
      }, body: JSON.stringify({ jsonrpc: "2.0", id: "offline-e2e", method: "tools/call", params: { name: tool, arguments: args, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "offline-e2e", version: "1" },
      } } }) });
      expect(response.status).toBe(200);
      const value = await response.json() as any;
      expect(value.error).toBeUndefined();
      return (value.result.content as Array<{ text?: string }>).map(block => block.text ?? "").join("");
    }
    return { root, source, paths, parent, registry, stores, alice, bob, raw, browser, mcp, restart, close, runtimeCalls, tenantRoot };
  } catch (error) { await close(); throw error; }
}

test("cleanup rejects recycled PIDs, foreign roots, commands and inherited process groups", () => {
  const root = resolve(tmpdir(), "voxloom-managed-e2e-identity"), candidate = resolve(REPO_ROOT, "../knowloom");
  const identity = `34567 Mon Sep 28 20:00:00 2026 /usr/bin/python3 -B ${SERVICE} worker ${candidate} ${root} --job-id fixture`;
  const receipt: ProcessReceipt = { pid: 34567, mode: "worker", identity, root, candidate };
  expect(matchesFixtureProcess(receipt, identity, root, candidate)).toBe(true);
  for (const current of [null, identity.replace("20:00:00", "20:00:01"), identity.replace(root, root + "-other"), identity.replace(SERVICE, "/unrelated/worker.py")]) {
    expect(matchesFixtureProcess(receipt, current, root, candidate)).toBe(false);
  }
  const foreignGroup = identity.replace(/^34567/u, "98765");
  expect(matchesFixtureProcess({ ...receipt, identity: foreignGroup }, foreignGroup, root, candidate)).toBe(false);
  const differentRoot = identity.replace(root, root + "-other");
  expect(matchesFixtureProcess({ ...receipt, identity: differentRoot }, differentRoot, root, candidate)).toBe(false);
  const ownTestProcess = processIdentity(process.pid);
  expect(matchesFixtureProcess({ ...receipt, pid: process.pid, identity: ownTestProcess! }, ownTestProcess, root, candidate)).toBe(false);
});

test("offline bundled personal-KB workflow crosses real root account gateway, detached K jobs, publication and FTS", async () => {
  const f = await fixture();
  try {
    // These requests must fail at the real root, not a client-supplied authority.
    expect((await f.raw(f.alice, P + "/kbs", {}, "cookie")).status).toBe(401);
    expect((await f.raw(f.alice, P + "/kbs", {}, "x-voxloom-account-id")).status).toBe(409);
    const mismatch = await fetch(f.parent.origin + API + P + "/kbs", { headers: { cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.bob.user.userId } });
    expect(mismatch.status).toBe(409);
    expect(records(f.root).filter(r => r.mode === "child")).toHaveLength(0);

    async function workflow(session: Session, word: string, name = "Same personal KB") {
      const b = await f.browser(session), { h } = b;
      await h.page.refresh(); await b.settle();
      expect(b.observations.find(o => o.path === P + "/capabilities")?.status).toBe(200);
      expect(b.observations.find(o => o.path === P + "/kbs")?.status).toBe(200);
      // The primary action now opens the guided source wizard; this E2E
      // exercises the shipped manual upload/build controls through their public entry.
      await b.click("手动新建空知识库（高级）");
      h.input("managed-create-name", name); await b.click("创建知识库");
      const created = b.observations.find(o => o.path === P + "/kbs" && o.method === "POST")!;
      expect(created.status).toBe(200);
      expect(created.payload.name).toBe(name);
      const kb = created.payload.kb_id as string;
      expect(b.selectedKb()).toBe(kb);
      await b.confirm("创建上传暂存");
      const stage = b.observations.find(o => o.path === P + "/uploads" && o.method === "POST")!.payload.stage_id as string;
      const files = ["notes.md", "bundle.zip"].map(name => new File([readFileSync(join(f.root, "files", word, name))], name));
      expect(files[0]!.size).toBeGreaterThan(CHUNK);
      expect(files[0]!.size).toBeLessThan(2 * CHUNK);
      (h.byId("managed-files") as any).files = files; h.byId("managed-files").dispatch("change");
      await b.click("上传所选文件");
      expect(h.page.isBusy()).toBe(false);
      const begins = b.observations.filter(o => o.path.endsWith("/begin"));
      expect(begins).toHaveLength(2);
      const mdChunks = b.observations.filter(o => o.path.endsWith("/chunks/" + begins[0]!.payload.upload_id));
      expect(mdChunks.map(o => o.body.offset)).toEqual([0, CHUNK]);
      expect(mdChunks.map(o => Buffer.from(o.body.content_base64, "base64").length)).toEqual([CHUNK, files[0]!.size - CHUNK]);
      expect(mdChunks.every(o => o.status === 200)).toBe(true);
      expect(b.observations.some(o => o.path.endsWith("/import") || o.path.endsWith("/builds"))).toBe(false);
      await b.confirm("封存并检查");
      expect(h.page.node.textContent).toContain("nested/reference.md");
      await b.confirm("确认导入文档");
      const imported = b.observations.find(o => o.path.endsWith("/import") && o.method === "POST")!;
      expect(imported.status).toBe(200);
      expect(imported.payload.documents).toHaveLength(2);
      expect(imported.payload.documents.some((d: any) => d.archive_path === "nested/reference.md")).toBe(true);
      expect(h.page.node.textContent).toContain("已导入 nested/reference.md");
      await b.confirm("提交构建任务");
      const submitted = b.observations.find(o => o.path.endsWith("/builds"))!;
      expect(submitted.status).toBe(202);
      const job = submitted.payload.job.job_id as string;
      // The shipped page polls the real durable job; no run_job inline shortcut.
      await until(`real detached job ${job} terminal`, () => b.observations.some(o => o.path === P + "/jobs/" + job && ["succeeded", "failed", "interrupted", "cancelled"].includes(o.payload?.job?.state)), 30_000);
      await b.settle();
      const terminal = b.observations.filter(o => o.path === P + "/jobs/" + job).at(-1)!;
      const jobState: string = terminal.payload.job.state;
      expect(jobState, terminal.payload.job.error_code ?? "detached job").toBe("succeeded");
      expect(h.page.node.textContent).toContain("succeeded");
      const candidates = await b.request(P + "/kbs/" + kb + "/candidates") as any;
      expect(candidates.candidates).toHaveLength(1);
      const candidate = candidates.candidates[0];
      expect(candidate.status).toBe("ready");
      expect(candidate.owner_id).toBe(session.user.userId);
      expect(candidate.build_id).toBe(terminal.payload.job.result_build_id);
      const unpublished = await b.request(P + "/kbs/" + kb + "/publication") as any;
      expect(unpublished.publication_revision).toBe(0);
      expect(unpublished.build_id).toBeNull();
      expect(b.observations.some(o => o.path.endsWith("/activate"))).toBe(false);
      const unavailable = await f.mcp(session, "search", { kb, question: word });
      expect(unavailable).toMatch(/unavailable|not ready|not queryable|no active/i);
      expect(unavailable).not.toContain("calibration setting is 731");
      await b.click("审阅候选 " + candidate.candidate_id);
      expect(h.button("激活此候选").disabled).toBe(false);
      await b.confirm("激活此候选");
      expect(h.page.node.textContent).toContain("发布修订 1");
      const found = await f.mcp(session, "search", { kb, question: word });
      expect(found).toContain(word + " calibration setting is 731");
      expect(found).toContain(candidate.build_id);
      expect(found).toMatch(/via .*fts/i);
      const docId = /doc_id="([^"]+)"/.exec(found)?.[1];
      expect(docId).toBeTruthy();
      const nested = await f.mcp(session, "search", { kb, question: word + "zip" });
      expect(nested).toContain(word + "zip nested valve setting is 947");
      const read = await f.mcp(session, "get_document", { kb, doc_id: docId, snapshot_id: candidate.build_id });
      expect(read).toContain(word + " calibration setting is 731");
      expect(b.observations.some(o => o.path.startsWith("/agents") && o.method === "PATCH")).toBe(false);
      return { b, kb, stage, imported, job, candidate, docId, word, session };
    }
    const alice = await workflow(f.alice, "orionamber");
    const bob = await workflow(f.bob, "vegaindigo");
    const independent = await workflow(f.alice, "lyrasilver", "Independent reference");
    expect(alice.kb).not.toBe(bob.kb);
    expect(f.tenantRoot(f.alice)).not.toBe(f.tenantRoot(f.bob));

    for (const [own, other] of [[alice, bob], [bob, alice]]) {
      const listing = await own!.b.request(P + "/kbs") as any;
      expect(listing.kbs.some((kb: any) => kb.kb_id === own!.kb)).toBe(true);
      expect(listing.kbs.some((kb: any) => kb.kb_id === other!.kb)).toBe(false);
      const doc = other!.imported.payload.documents[0];
      for (const path of [
        `/kbs/${other!.kb}`, `/kbs/${other!.kb}/jobs`, `/jobs/${other!.job}`, `/jobs/${other!.job}/events`,
        `/uploads/${other!.stage}`, `/kbs/${other!.kb}/documents/${doc.document_id}/originals/${doc.version_id}`,
        // Same tenant's valid KB with another owner's IDs also fails closed.
        `/kbs/${own!.kb}/documents/${doc.document_id}/originals/${doc.version_id}`,
      ]) {
        const denied = await f.raw(own!.session, P + path);
        expect(denied.status, path).toBe(404);
        expect(await denied.text()).not.toContain(other!.word);
      }
      for (const [path, body] of [
        [`/uploads/${other!.stage}/import`, other!.imported.body],
        [`/jobs/${other!.job}/cancel`, {}],
      ] as const) {
        const denied = await f.raw(own!.session, P + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(denied.status, path).toBe(404);
      }
      const sameName = await f.mcp(own!.session, "search", { kb: "Same personal KB", question: own!.word });
      expect(sameName).toContain(own!.word + " calibration setting is 731");
      expect(sameName).not.toContain(other!.word);
      const foreignSearch = await f.mcp(own!.session, "search", { kb: other!.kb, question: other!.word });
      expect(foreignSearch).toContain("KB not found");
      expect(foreignSearch).not.toContain("calibration setting is 731");
      const noLeak = await f.mcp(own!.session, "search", { kb: own!.kb, question: other!.word });
      expect(noLeak).toContain("Hits: 0");
      expect(noLeak).not.toContain("calibration setting is 731");
    }

    // Actual Agent creation/association is local registry CAS, never RuntimeAgent.
    const agent = await alice.b.request("/agents", { method: "POST", body: { displayName: "Offline reader", modelId: "offline:model", knowloomKbs: [independent.kb] } }) as any;
    expect(agent.revision).toBe(1);
    await alice.b.click("读取可关联 Agent");
    alice.b.h.input("managed-agent", agent.agentId, "change");
    await alice.b.confirm("关联所选 Agent");
    const association = alice.b.observations.find(o => o.method === "PATCH" && o.path === "/agents/" + agent.agentId)!;
    expect(association.status).toBe(200);
    expect(association.body).toEqual({ expectedRevision: 1, knowloomKbs: [independent.kb, alice.kb] });
    expect(association.payload.revision).toBe(2);
    expect(alice.b.h.page.node.textContent).toContain("已关联");
    expect(f.stores.get(f.alice.user.userId)!.listAgents()[0]!.knowloomKbs).toEqual([independent.kb, alice.kb]);
    expect(f.stores.get(f.bob.user.userId)!.listAgents()).toHaveLength(0);
    expect(f.registry.listAgents()).toHaveLength(0);
    await expect(bob.b.request("/agents/" + agent.agentId, { method: "PATCH", body: { expectedRevision: 2, knowloomKbs: [bob.kb] } })).rejects.toMatchObject({ status: 404 });
    await expect(alice.b.request("/agents/" + agent.agentId, { method: "PATCH", body: { expectedRevision: 1, knowloomKbs: [] } })).rejects.toMatchObject({ status: 409 });

    // Reopen the service, children, control DBs and source constructors. No
    // cached DTO or in-memory candidate can satisfy these subsequent reads.
    for (const flow of [alice, bob, independent]) flow.b.dispose();
    await f.restart();
    for (const flow of [alice, bob, independent]) {
      const b = await f.browser(flow.session);
      await b.h.page.refresh(); await b.settle();
      await b.selectKb(flow.kb);
      b.h.input("managed-recover-stage", flow.stage); await b.click("恢复暂存");
      expect(b.h.page.node.textContent).toContain("已导入");
      const stage = await b.request(P + "/uploads/" + flow.stage) as any;
      expect(stage.state).toBe("imported");
      expect(stage.import_receipt).toEqual(flow.imported.payload);
      const job = await b.request(P + "/jobs/" + flow.job) as any;
      expect(job.job.state).toBe("succeeded");
      expect(job.job.result_build_id).toBe(flow.candidate.build_id);
      const publication = await b.request(P + "/kbs/" + flow.kb + "/publication") as any;
      expect(publication.build_id).toBe(flow.candidate.build_id);
      expect(publication.publication_revision).toBe(1);
      const found = await f.mcp(flow.session, "search", { kb: flow.kb, question: flow.word });
      expect(found).toContain(flow.word + " calibration setting is 731");
      flow.b = b;
    }
    const original = alice.imported.payload.documents.find((doc: any) => doc.filename === "notes.md");
    const originalPath = P + `/kbs/${alice.kb}/documents/${original.document_id}/originals/${original.version_id}`;
    const before = await alice.b.request(originalPath, { responseType: "bytes" }) as { bytes: Uint8Array };
    expect(Buffer.compare(Buffer.from(before.bytes), readFileSync(join(f.root, "files", alice.word, "notes.md")))).toBe(0);
    await alice.b.confirm("停用来源 " + original.source_id);
    const revoked = await f.raw(f.alice, originalPath);
    expect(revoked.status).toBe(403); expect(await revoked.text()).not.toContain(alice.word);
    const history = await alice.b.request(P + `/kbs/${alice.kb}/documents/${original.document_id}/history`) as any;
    expect(history.versions).toHaveLength(1);
    for (const args of [{ kb: alice.kb, doc_id: alice.docId }, { kb: alice.kb, doc_id: alice.docId, snapshot_id: alice.candidate.build_id }]) {
      const denied = await f.mcp(f.alice, "get_document", args);
      expect(denied).toContain("Snapshot unavailable");
      expect(denied).not.toContain("calibration setting is 731");
    }
    const invalidated = await f.mcp(f.alice, "search", { kb: alice.kb, question: alice.word });
    expect(invalidated).toContain("unavailable");
    expect(invalidated).not.toContain("calibration setting is 731");
    for (const flow of [independent, bob]) {
      const found = await f.mcp(flow.session, "search", { kb: flow.kb, question: flow.word });
      expect(found).toContain(flow.word + " calibration setting is 731");
      const body = await f.mcp(flow.session, "get_document", { kb: flow.kb, doc_id: flow.docId, snapshot_id: flow.candidate.build_id });
      expect(body).toContain(flow.word + " calibration setting is 731");
    }
    const provenance = records(f.root);
    expect(provenance.filter(r => r.event === "import" && r.mode === "worker")).toHaveLength(3);
    expect(provenance.filter(r => r.event === "import" && r.mode === "child")).toHaveLength(4);
    expect(provenance.every(r => r.candidate === f.source.path && r.root === f.root)).toBe(true);
    expect(provenance.filter(r => r.event === "import" && r.mode === "child"
      && matchesFixtureProcess(r, processIdentity(r.pid), f.root, f.source.path))).toHaveLength(2);
    const queries = provenance.filter(r => r.event === "query");
    expect(queries.length).toBeGreaterThanOrEqual(10);
    expect(queries.every(r => r.retrieval_only === true && r.llm_calls === 0)).toBe(true);
    expect(queries.some(r => r.hits > 0 && r.snapshot_id === alice.candidate.build_id)).toBe(true);
    expect(f.runtimeCalls.every(method => method === "runtime.config.get")).toBe(true);
  } finally { await f.close(); }
}, 150_000);
