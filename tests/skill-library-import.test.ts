import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSkillLibraryHandler } from '../src/skills/skill-library-http.ts';
import { resolvePaths } from '../src/config/paths.ts';
import { importLibraryLink } from '../src/skills/skill-library-import.ts';
import { SkillLibrary } from '../src/skills/skill-library.ts';
import { removeAccountTestRoot } from './helpers/plugin-account.ts';
import { buildZip, SKILL_MD } from './helpers/archive-builders.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeAccountTestRoot(root); });
const endpoint = 'http://console.test/api/admin/v1/skill-library';
function fixture(worker = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vox-skill-link-'))); roots.push(base);
  const root = join(base, 'data'); mkdirSync(root); const source = join(base, 'source'); mkdirSync(source);
  for (const name of ['alpha', 'beta']) { mkdirSync(join(source, name)); writeFileSync(join(source, name, 'SKILL.md'), SKILL_MD(name)); }
  const calls: any[] = []; let cleaned = 0;
  const sourceResolver = { listRemoteRefs: async () => ['main', 'release/1.2'], resolve: async (input: any) => { calls.push(input); return { path: source, provenance: { kind: 'git' as const, source: input.source, commit: 'a'.repeat(40) }, cleanup: () => { cleaned++; } }; } };
  const handler = createSkillLibraryHandler(worker ? { kind: 'worker', root, accountId: 'alice', sourceResolver } : { kind: 'root', paths: resolvePaths(root), accountExists: () => false, sourceResolver });
  const post = (body: unknown, query = '') => handler(new Request(endpoint + '/import' + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return { root, source, calls, handler, post, cleaned: () => cleaned };
}
test('imports a repository link with pasted punctuation as multiple skills and records provenance', async () => {
  const f = fixture(); const response = await f.post({ source: 'https://code.alibaba-inc.com/ai-committee/skills/,', force: false });
  expect(response!.status).toBe(201);
  const body = await response!.json() as any;
  expect(body.entries.map((item: any) => item.name)).toEqual(['alpha', 'beta']);
  expect(f.calls[0].source).toBe('https://code.alibaba-inc.com/ai-committee/skills.git');
  expect(f.cleaned()).toBe(1);
  expect(SkillLibrary.open(f.root).list().map(entry => entry.name)).toEqual(['alpha', 'beta']);
  expect(body.entries[0].source).toContain('git:https://code.alibaba-inc.com/ai-committee/skills.git');
});
test('imports a repository tree link with its branch and subdirectory', async () => {
  const f = fixture(); const response = await f.post({ source: 'https://code.alibaba-inc.com/ai-committee/skills/tree/main/reports' });
  expect(response!.status).toBe(201);
  expect(f.calls[0]).toMatchObject({ source: 'https://code.alibaba-inc.com/ai-committee/skills.git', ref: 'main', subdirectory: 'reports' });
});
test('ordinary accounts cannot select another owner and local/private sources never reach the resolver', async () => {
  const f = fixture(true);
  expect((await f.post({ source: 'https://code.alibaba-inc.com/ai-committee/skills/' }, '?owner=account:bob'))!.status).toBe(403);
  expect((await f.post({ source: '/etc/passwd' }))!.status).toBe(400);
  for (const source of ['file:///etc/passwd', 'http://localhost/a.zip', 'https://user:secret@host/repo']) expect((await f.post({ source }))!.status).toBe(403);
  expect(f.calls).toEqual([]);
});
test('collection archives upload through the same endpoint as single skill archives', async () => {
  const f = fixture(); const archive = buildZip(['alpha', 'beta'].map(name => ({ name: `skills-main/${name}/SKILL.md`, data: SKILL_MD(name) })));
  const form = new FormData(); form.append('archive', new File([archive], 'skills.zip'));
  const response = await f.handler(new Request(endpoint + '/upload', { method: 'POST', body: form }));
  expect(response!.status).toBe(201);
  expect((await response!.json() as any).entries.map((entry: any) => entry.name)).toEqual(['alpha', 'beta']);
});
test('a conflict in a collection is reported as partial success, never a complete success', async () => {
  const f = fixture(); SkillLibrary.open(f.root).install({ kind: 'path', path: join(f.source, 'alpha') }, { actor: 'fixture' });
  const response = await f.post({ source: 'https://code.alibaba-inc.com/ai-committee/skills/' });
  expect(response!.status).toBe(207);
  const body = await response!.json() as any;
  expect(body.entries.map((entry: any) => entry.name)).toEqual(['beta']);
  expect(body.failures).toHaveLength(1);
  expect(f.cleaned()).toBe(1);
});

test('revoked authorization after download prevents every install and cleans the downloaded source', async () => {
  const f = fixture(); let cleaned = 0;
  const resolver = { resolve: async () => ({ path: f.source, provenance: { kind: 'git' as const, source: 'https://example.test/org/repo.git', commit: 'a'.repeat(40) }, cleanup: () => { cleaned++; } }) };
  await expect(importLibraryLink(SkillLibrary.open(f.root), resolver, { source: 'https://example.test/org/repo.git' }, { actor: 'fixture', signal: new AbortController().signal, beforeInstall: () => { throw new Error('revoked'); } })).rejects.toThrow('revoked');
  expect(SkillLibrary.open(f.root).list()).toEqual([]);
  expect(cleaned).toBe(1);
});
test('cancelled downloads cannot install and downloaded files are cleaned', async () => {
  const f = fixture(); const controller = new AbortController(); let cleaned = 0;
  const resolver = { resolve: async () => { controller.abort(); return { path: f.source, provenance: { kind: 'git' as const, source: 'https://example.test/org/repo.git', commit: 'a'.repeat(40) }, cleanup: () => { cleaned++; } }; } };
  await expect(importLibraryLink(SkillLibrary.open(f.root), resolver, { source: 'https://example.test/org/repo.git' }, { actor: 'fixture', signal: controller.signal })).rejects.toThrow();
  expect(SkillLibrary.open(f.root).list()).toEqual([]); expect(cleaned).toBe(1);
});

test('link imports reject malformed, oversized and non-JSON bodies before contacting a repository', async () => {
  const f = fixture();
  for (const [body, type, status] of [['{', 'application/json', 400], ['x', 'text/plain', 415], [JSON.stringify({ source: 'x'.repeat(9000) }), 'application/json', 413]] as const) {
    const response = await f.handler(new Request(endpoint + '/import', { method: 'POST', headers: { 'content-type': type }, body }));
    expect(response!.status).toBe(status);
  }
  expect(f.calls).toEqual([]);
});

test('invalid metadata is reported per skill in clear language while valid packages still import', async () => {
  const f = fixture();
  writeFileSync(join(f.source, 'alpha', 'SKILL.md'), '---\ndescription: example\n---\nGuidance');
  const response = await f.post({ source: 'https://example.test/org/repo.git' });
  expect(response!.status).toBe(207);
  const body = await response!.json() as any;
  expect(body.entries.map((entry:any)=>entry.name)).toEqual(['beta']);
  expect(body.failures[0].message).toBe('SKILL.md 缺少 name，请补全技能名称。');
});
