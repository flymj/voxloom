import type { A2aArtifact, A2aPart, A2aTask } from './a2a-wire.ts';
import { isRecord } from './a2a-wire.ts';
import { AgentApiError } from './errors.ts';
import type { RunArtifact, RunFile } from './types.ts';

export interface A2aArtifactCache {
  get(runId: string, revisionId: string): Promise<Uint8Array | null>;
  put(runId: string, revisionId: string, bytes: Uint8Array): Promise<void>;
}
const limit = 8 * 1024 * 1024;
const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), n => n.toString(16).padStart(2, '0')).join('');
const decode = (raw: string) => Uint8Array.from(atob(raw), c => c.charCodeAt(0));
export function fileParts(files: RunFile[] = []): A2aPart[] {
  let total = 0;
  return files.map(file => {
    if (files.length > 8 || file.contentBase64.length > Math.ceil(limit / 3) * 4 || (total += atob(file.contentBase64).length) > limit)
      throw new AgentApiError('invalid_request', 'A2A accepts up to 8 files weighing at most 8 MiB in total.', 400);
    return { raw: file.contentBase64, filename: file.name, mediaType: file.mediaType };
  });
}

export function a2aFiles(origin: string, request: (url: string, init: RequestInit) => Promise<Response>, cache?: A2aArtifactCache) {
  const memory = new Map<string, Uint8Array>();
  let used = 0;
  const get = async (run: string, id: string) => memory.get(JSON.stringify([run, id])) ?? await cache?.get(run, id) ?? null;
  async function put(run: string, id: string, data: Uint8Array) {
    const key = JSON.stringify([run, id]);
    used += data.length - (memory.get(key)?.length ?? 0);
    memory.set(key, data);
    while (used > 32 * 1024 * 1024 || memory.size > 512) {
      const first = memory.keys().next().value!;
      used -= memory.get(first)!.length;
      memory.delete(first);
    }
    await cache?.put(run, id, data);
  }
  async function download(raw: string) {
    const url = new URL(raw);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash || !/^\/a2a\/artifacts\/[\w-]+$/u.test(url.pathname)) throw Error();
    const response = await request(url.href, { method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) });
    if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > limit) throw Error();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if ((size += value.length) > limit) { await reader.cancel(); throw Error(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }
  async function collect(task: A2aTask, sent?: A2aPart[]) {
    const run = task.id;
    const files = new Map<string, RunArtifact>();
    const manifest = 'a2a-index-v1';
    try {
      const index = await get(run, manifest);
      if (index) for (const item of JSON.parse(new TextDecoder().decode(index)) as RunArtifact[]) files.set(item.revisionId, item);
    } catch { /* A damaged local index can be rebuilt from the task. */ }
    let changed = false;
    async function add(parts: A2aPart[], artifact?: A2aArtifact, position = 0) {
      for (const [i, part] of parts.entries()) {
        if (!part || (typeof part.raw !== 'string' && typeof part.url !== 'string')) continue;
        if (!artifact && typeof part.raw !== 'string') continue;
        const meta = isRecord(artifact?.metadata) && isRecord(artifact.metadata.voxloom) ? artifact.metadata.voxloom : {};
        const id = artifact ? `recv-${await digest(new TextEncoder().encode(JSON.stringify([artifact.artifactId || position, i])))}` : `sent-${i}`;
        const old = files.get(id);
        if (old && !old.source?.unavailable && await get(run, id).catch(() => null)) continue;
        if (files.size >= 64 && !old) break;
        const name = String(part.filename || artifact?.name || 'attachment').replace(/[\\/\u0000-\u001f]/gu, '_').slice(0, 200);
        const mediaType = typeof part.mediaType === 'string' ? part.mediaType : 'application/octet-stream';
        const source = { direction: artifact ? 'received' : 'sent' };
        const entry: RunArtifact = { artifactId: id, revisionId: id, name, mediaType, kind: 'file', createdAt: Date.now(), sizeBytes: 0, sha256: '', source };
        try {
          if (typeof part.raw === 'string' && part.raw.length > Math.ceil(limit / 3) * 4) throw Error();
          const bytes = typeof part.raw === 'string' ? decode(part.raw) : await download(String(part.url));
          const hash = await digest(bytes);
          if (bytes.length > limit || (typeof meta.sha256 === 'string' && meta.sha256 !== hash) || (typeof meta.size_bytes === 'number' && meta.size_bytes !== bytes.length)) throw Error();
          entry.sizeBytes = bytes.length; entry.sha256 = hash;
          await put(run, id, bytes);
        } catch { entry.source = { ...source, unavailable: true }; }
        files.set(id, entry); changed = true;
      }
    }
    await add(sent ?? task.history?.find(m => /^(ROLE_)?USER$/iu.test(String(m.role)))?.parts ?? []);
    for (const [index, artifact] of (task.artifacts ?? []).entries()) await add(artifact.parts ?? [], artifact, index);
    if (task.status?.message?.parts) await add(task.status.message.parts, { artifactId: 'status' });
    const artifacts = [...files.values()];
    if (changed) await put(run, manifest, new TextEncoder().encode(JSON.stringify(artifacts))).catch(() => {});
    return artifacts.length ? { artifacts } : {};
  }
  async function content(run: string, id: string) {
    const index = await get(run, 'a2a-index-v1');
    const entry = index && (JSON.parse(new TextDecoder().decode(index)) as RunArtifact[]).find(item => item.revisionId === id);
    const bytes = entry && await get(run, id);
    if (!bytes || !entry || await digest(bytes) !== entry.sha256) throw new AgentApiError('not_found', 'Attachment unavailable or expired. Request a new copy.', 404);
    return { bytes: bytes.slice(), mediaType: entry.mediaType };
  }
  return { collect, content };
}
