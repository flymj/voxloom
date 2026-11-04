import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedClient, ManagedError } from "../../src/knowledge/kb-create/managed-client.ts";
import { KbCreateService, type KbCreateOptions } from "../../src/knowledge/kb-create/service.ts";
import { startFakeKnowLoom } from "./fake-knowloom.ts";

export type Crash = { when: "before" | "after"; method: string; path: RegExp; nth?: number; abort: AbortController };

/** A ManagedClient that "kills the process" (aborts the run's signal) around a chosen call. */
export class CrashingClient extends ManagedClient {
  static crash: Crash | null = null;
  static seen = 0;
  override async call(method: string, path: string, body?: unknown, options: Parameters<ManagedClient["call"]>[3] = {}) {
    const crash = CrashingClient.crash;
    const hit = crash !== null && crash.method === method && crash.path.test(path) && ++CrashingClient.seen === (crash.nth ?? 1);
    if (hit && crash.when === "before") { CrashingClient.crash = null; crash.abort.abort(); throw new ManagedError("aborted"); }
    const result = await super.call(method, path, body, options);
    if (hit && crash.when === "after") { CrashingClient.crash = null; crash.abort.abort(); throw new ManagedError("aborted"); }
    return result;
  }
}

export interface Fixture {
  root: string;
  accountId: string;
  fake: ReturnType<typeof startFakeKnowLoom>;
  service: KbCreateService;
  /** Creates a service sharing this root and fake; the worker is disabled when `manual` (runs are driven by the test). */
  makeService(extra?: Partial<KbCreateOptions>, manual?: boolean): KbCreateService;
  uploadJob(files: Array<{ relPath: string; data: Uint8Array | number }>, name?: string, targetKbId?: string): string;
  waitFor(jobId: string, states?: string[], ms?: number): Promise<any>;
  close(): Promise<void>;
}

export function sha256(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex"); }

export function fixture(options: { manual?: boolean; service?: Partial<KbCreateOptions>; accounts?: number } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "kb-create-"));
  const accountId = randomUUID();
  const fake = startFakeKnowLoom([accountId]);
  const services: KbCreateService[] = [];
  const makeService = (extra: Partial<KbCreateOptions> = {}, manual = false) => {
    const service = new KbCreateService({
      dataRoot: root, pollMs: 5, stallMs: 600_000, tickMs: 20, freeBytes: () => 2 ** 40,
      client: id => new CrashingClient(id, { supervisor: fake.supervisorOptions, retryDelayMs: 1 }),
      ...(manual ? { globalLimit: 0 } : {}), ...options.service, ...extra,
    });
    services.push(service);
    return service;
  };
  const service = makeService({}, options.manual);
  const self: Fixture = {
    root, accountId, fake, service, makeService,
    uploadJob(files, name = "测试 KB", targetKbId?: string) {
      const entries = files.map(file => ({ relPath: file.relPath, data: typeof file.data === "number" ? new Uint8Array(file.data).fill(65) : file.data }));
      const view = service.create(accountId, { name, targetKbId, source: { kind: "upload", files: entries.map(entry => ({ relPath: entry.relPath, size: entry.data.length })) } });
      for (const file of view.files!) {
        const entry = entries.find(item => item.relPath === file.relPath)!;
        for (let offset = 0; offset < entry.data.length; offset += 1 << 20) {
          const chunk = entry.data.subarray(offset, Math.min(entry.data.length, offset + (1 << 20)));
          service.uploadChunk(accountId, view.jobId, file.fileId, offset, chunk, sha256(chunk));
        }
      }
      return view.jobId;
    },
    async waitFor(jobId, states = ["succeeded", "failed", "cancelled"], ms = 30_000) {
      const end = Date.now() + ms;
      for (;;) {
        const view = service.get(accountId, jobId);
        if (states.includes(view.state)) return view;
        if (Date.now() > end) throw new Error(`timeout in ${view.state} ${JSON.stringify(view.phases)}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    async close() {
      CrashingClient.crash = null; CrashingClient.seen = 0;
      for (const item of services) await item.stop();
      await fake.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return self;
}
