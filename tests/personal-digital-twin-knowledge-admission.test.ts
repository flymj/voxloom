import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { PersonalToolsService } from '../src/accounts/personal-tools/service.ts';
import { resolvePaths } from '../src/config/paths.ts';
import { installBuiltinFixture, removeBuiltinFixture } from './helpers/plugin-builtins.ts';
import {
  createTwinKnowledgeAdmissionSnapshot,
  isTwinKnowledgeAdmissionCurrent,
  parseTwinInstanceScopeFingerprint,
  twinInstanceScopeFingerprint,
} from '../src/accounts/personal-tools/digital-twin/knowledge-admission.ts';
import { twinKnowledgeContextView, type TwinKnowledgeContextView } from '../src/accounts/personal-tools/digital-twin/knowledge-context.ts';
import { resolveTwinKnowledgeSelection } from '../src/accounts/personal-tools/digital-twin/knowledge-selection.ts';
import type { TwinDraft, TwinGroupKnowledgeGrant, TwinKnowledgeSelection } from '../src/accounts/personal-tools/digital-twin/model.ts';
import { TwinDelivery } from '../src/accounts/personal-tools/digital-twin/delivery.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const kb = (ref: string) => {
  const slash = ref.indexOf('/');
  return { ref, source: slash < 0 ? 'self' as const : 'provisioned' as const, sourceId: slash < 0 ? 'self' : ref.slice(0, slash),
    label: ref, kbId: slash < 0 ? ref : ref.slice(slash + 1), name: ref, queryable: true, docs: 1 };
};
const context = (refs: readonly string[], selection: TwinKnowledgeSelection = { mode: 'inherit' }): TwinKnowledgeContextView => ({
  agentRevision: 1, agentRefs: ['kb_agent', 'p:team/shared'], selection,
  selectedRefs: selection.mode === 'inherit' ? ['kb_agent', 'p:team/shared'] : selection.kbRefs,
  catalog: { status: 'ready', kbs: [...new Set([...refs, 'kb_agent', 'p:team/shared'])].map(kb),
    sourceVersions: Object.fromEntries([...new Set([...refs, 'kb_agent', 'p:team/shared'])].map(ref => {
      const item = kb(ref); return [item.sourceId, digest(`${item.sourceId}:v1`)];
    })) },
});

function snapshot(selection: TwinKnowledgeSelection, grant?: TwinGroupKnowledgeGrant, value = context([], selection)) {
  return createTwinKnowledgeAdmissionSnapshot({ context: value, selection, grant, agentRevision: 1 });
}

describe('trusted knowledge admission snapshots', () => {
  test('inherit, custom, custom empty and follow preserve their complete authority', () => {
    expect(snapshot({ mode: 'inherit' }, { items: [], mode: 'follow_twin' })).toMatchObject({
      selectionMode: 'inherit', selectedRefs: ['kb_agent', 'p:team/shared'], effectiveRefs: ['kb_agent', 'p:team/shared'],
      sourceVersions: { self: digest('self:v1'), 'p:team': digest('p:team:v1') },
    });
    const custom = snapshot({ mode: 'custom', kbRefs: ['p:team/shared'] }, { items: ['p:team/shared'], mode: 'subset' });
    expect(custom.effectiveRefs).toEqual(['p:team/shared']);
    expect(custom.sourceVersions).toEqual({ 'p:team': digest('p:team:v1') });
    const empty = snapshot({ mode: 'custom', kbRefs: [] }, { items: [], mode: 'follow_twin' });
    expect(empty).toMatchObject({ selectedRefs: [], effectiveRefs: [], sourceVersions: {} });
    expect(empty.fingerprint).not.toBe(custom.fingerprint);
  });

  test('legacy subset cannot expand beyond selection and source replacement changes authority', () => {
    const selected = snapshot({ mode: 'custom', kbRefs: ['kb_agent'] }, { items: ['kb_agent', 'p:team/shared'] });
    expect(selected.effectiveRefs).toEqual(['kb_agent']);
    const old = context(['p:old/shared'], { mode: 'custom', kbRefs: ['p:old/shared'] });
    const replaced = context(['p:new/shared'], { mode: 'custom', kbRefs: ['p:new/shared'] });
    const before = snapshot({ mode: 'custom', kbRefs: ['p:old/shared'] }, { items: [], mode: 'follow_twin' }, old);
    const after = { context: replaced, selection: { mode: 'custom', kbRefs: ['p:new/shared'] } as TwinKnowledgeSelection,
      grant: { items: [], mode: 'follow_twin' } as TwinGroupKnowledgeGrant, agentRevision: 1 };
    expect(isTwinKnowledgeAdmissionCurrent(before, after)).toBe(false);
    expect(before.selectedRefs[0]!.split('/')[1]).toBe('shared');
  });

  test('empty effective selections need no catalog and never inherit a nonempty Agent default', () => {
    const custom: TwinKnowledgeSelection = { mode: 'custom', kbRefs: [] };
    const customContext = context([], custom);
    customContext.catalog = { status: 'unavailable', kbs: [], sourceVersions: {} };
    expect(snapshot(custom, { items: [], mode: 'follow_twin' }, customContext)).toMatchObject({
      selectedRefs: [], effectiveRefs: [], sourceVersions: {},
    });

    const inherit: TwinKnowledgeSelection = { mode: 'inherit' };
    const inheritContext = context([], inherit);
    inheritContext.agentRefs = [];
    inheritContext.selectedRefs = [];
    inheritContext.catalog = { status: 'unavailable', kbs: [], sourceVersions: {} };
    expect(snapshot(inherit, { items: [], mode: 'follow_twin' }, inheritContext)).toMatchObject({
      selectedRefs: [], effectiveRefs: [], sourceVersions: {},
    });

    const excluded = context([], { mode: 'inherit' });
    excluded.catalog = { status: 'unavailable', kbs: [], sourceVersions: {} };
    expect(snapshot({ mode: 'inherit' }, { items: [] }, excluded)).toMatchObject({
      selectedRefs: ['kb_agent', 'p:team/shared'], effectiveRefs: [], sourceVersions: {},
    });
  });

  test('missing entitlement, versions, revision and incomplete old snapshots fail closed', () => {
    const value = context(['kb_agent']);
    expect(() => snapshot({ mode: 'custom', kbRefs: ['kb_missing'] }, undefined, value)).toThrow();
    const noVersions = structuredClone(value); delete noVersions.catalog.sourceVersions;
    expect(() => snapshot({ mode: 'inherit' }, undefined, noVersions)).toThrow();
    expect(() => snapshot({ mode: 'inherit' }, undefined, { ...value, agentRevision: 2 })).toThrow();
    const current = snapshot({ mode: 'inherit' }, { items: [], mode: 'follow_twin' });
    expect(isTwinKnowledgeAdmissionCurrent({ ...current, sourceVersions: undefined }, {
      context: value, selection: { mode: 'inherit' }, grant: { items: [], mode: 'follow_twin' }, agentRevision: 1,
    })).toBe(false);
    expect(isTwinKnowledgeAdmissionCurrent({ ...current, effectiveRefs: [] }, {
      context: value, selection: { mode: 'inherit' }, grant: { items: [], mode: 'follow_twin' }, agentRevision: 1,
    })).toBe(false);
  });
});

describe('versioned queue scope fingerprints', () => {
  test('keeps legacy group fingerprints and round-trips the composite form', () => {
    const group = digest('group'), knowledge = digest('knowledge');
    expect(twinInstanceScopeFingerprint(group)).toBe(group);
    expect(parseTwinInstanceScopeFingerprint(group)).toEqual({ group, knowledge: null });
    const encoded = twinInstanceScopeFingerprint(group, knowledge);
    expect(parseTwinInstanceScopeFingerprint(encoded)).toEqual({ group, knowledge });
    expect(parseTwinInstanceScopeFingerprint(JSON.stringify({ version: 2, group }))).toBeNull();
    expect(parseTwinInstanceScopeFingerprint(JSON.stringify({ version: 2, group, knowledge, extra: true }))).toBeNull();
  });
});

const owner = '11111111-1111-4111-8111-111111111111';
const identity = { ownerAccountId: owner, organizationId: 'org', subjectId: 'subject', generation: 1 };

function connect(control: PersonalControlStore) {
  installBuiltinFixture(control, owner, 'dws');
  const claim = control.claimProvider(owner, 'dws', 'auth'), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
  control.activateCandidate(claim, attempt, candidate.generation, { subjectId: identity.subjectId, organizationId: identity.organizationId, displayName: 'Owner' }, [{ id: 'dws', ready: true, reason: null }]);
  control.releaseClaim(claim);
}

function serviceFixture(options: { selection?: TwinKnowledgeSelection; grant?: TwinGroupKnowledgeGrant; adapter?: boolean; agentRefs?: string[]; catalogError?: boolean } = {}) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'twin-knowledge-admission-')));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  let gateDeferred = false, gateModeReads = 0; const gateStarted = deferred(), gateRelease = deferred();
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => owner,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }),
    execution: { paths: resolvePaths(path), executor: { get mode(): 'local' | 'isolated' { if (!gateDeferred) return 'local'; gateModeReads++; return gateModeReads === 3 ? 'isolated' : 'local'; },
      link: () => ({ isLive: () => true } as never), boundaryVerified: async () => { if (gateDeferred) { gateStarted.resolve(); await gateRelease.promise; } return true; } },
      loadAgent: () => ({ enabled: true, kind: 'local', revision: state.agentRevision, knowloomKbs: [...state.agentRefs] } as never) } });
  connect(control);
  const selection = options.selection ?? { mode: 'custom', kbRefs: ['p:team/shared'] } as const;
  const state = context(['p:team/shared'], selection);
  if (options.agentRefs) { state.agentRefs = [...options.agentRefs]; if (selection.mode === 'inherit') state.selectedRefs = [...options.agentRefs]; }
  const agents = { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: state.agentRevision, kind: 'local' as const }],
    knowledge: () => state.agentRefs };
  const host = service.createTwinHost(agents, resolvePaths(path), { list: () => [], tools: async () => { throw new Error('not used'); } });
  host.resourcesCurrent = () => true;
  if (options.adapter !== false) (host as unknown as { knowledgeContext: unknown }).knowledgeContext = async () => {
    if (options.catalogError) throw new Error('catalog unavailable');
    return { agentRevision: state.agentRevision, agentRefs: [...state.agentRefs], catalog: structuredClone(state.catalog) };
  };
  const instances = control.twinInstances(() => true, () => true);
  const twin = instances.create(owner, { name: 'A', agentId: 'agent', identity, defaultAliases: ['a'] });
  const [candidate] = instances.saveCandidates(owner, twin.id, [{ conversationId: 'room', name: 'Room' }], 1);
  let [group] = instances.selectGroups(owner, twin.id, [candidate!.id], 2);
  group = instances.updateGroupRouting(owner, twin.id, group!.id, 1, { enabled: true, hostExecutionAuthorized: true });
  const { fingerprint: _fingerprint, ...share } = group.shareScope;
  group = instances.updateShareScope(owner, twin.id, group.id, group.revision, { ...share, knowledge: options.grant ?? { items: [], mode: 'follow_twin' } });
  instances.update(owner, twin.id, 1, { enabled: true, knowledge: selection });
  // The service registers this same bridge on its internal store; this independent test handle mirrors production composition.
  control.setTwinKnowledgePreparer(async (account, twinId, groupId, expected) => {
    const current = instances.get(account, twinId)!, currentGroup = instances.listGroups(account, twinId).find(item => item.id === groupId)!;
    if (current.revision !== expected.configRevision || currentGroup.revision !== expected.groupRevision) throw new Error('changed');
    if (options.adapter === false) {
      const resolved = resolveTwinKnowledgeSelection(state.agentRefs, current.knowledge, currentGroup.shareScope.knowledge);
      if (resolved.effectiveRefs.length > 0) throw new Error('catalog unavailable');
      const view: TwinKnowledgeContextView = {
        agentRevision: expected.agentRevision, agentRefs: [...state.agentRefs], selection: current.knowledge,
        selectedRefs: resolved.selectedRefs, catalog: { status: 'unavailable', kbs: [], sourceVersions: {} },
      };
      return createTwinKnowledgeAdmissionSnapshot({ context: view, selection: current.knowledge, grant: currentGroup.shareScope.knowledge, agentRevision: expected.agentRevision }).fingerprint;
    }
    const view = (await host.instanceHttp.catalog(account, twinId)).knowledge;
    return createTwinKnowledgeAdmissionSnapshot({ context: twinKnowledgeContextView.parse(view), selection: current.knowledge, grant: currentGroup.shareScope.knowledge, agentRevision: expected.agentRevision }).fingerprint;
  });
  const receipts = control.twinReceipts(() => state.agentRevision);
  const now = Date.now();
  async function claim(messageId = 'one') {
    receipts.ingest(identity, { type: 'message', conversationId: 'room', messageId, senderId: 'member', text: '@a run' }, 'self', now - 3000);
    const first = receipts.claimNext(owner, twin.id, now);
    if (first) return first;
    for (let index = 0; index < 100; index++) {
      await Bun.sleep(5);
      const claimed = receipts.claimNext(owner, twin.id, now);
      if (claimed) return claimed;
    }
    throw new Error('claim did not become ready');
  }
  const agent = { ownerAccountId: owner, agentId: 'agent', revision: 1 };
  return { path, control, service, host, instances, receipts, twin, state, now, agent, claim,
    admit: (claimed: Awaited<ReturnType<typeof claim>>) => service.admitDigitalTwinInstanceTask({ twinId: twin.id, claim: claimed, agent }),
    deferGate: () => { gateDeferred = true; gateModeReads = 0; }, gateStarted: gateStarted.promise,
    releaseGate: () => { gateDeferred = false; gateRelease.resolve(); },
    close: async () => { await host.stop(); host.close(); service.close(); removeBuiltinFixture(path); } };
}

describe('service admission and replay', () => {
  test('persists the complete snapshot and replays stored input and authority', async () => {
    const f = serviceFixture();
    try {
      expect((await f.host.instanceHttp.catalog(owner, f.twin.id)).knowledge.selectedRefs).toEqual(['p:team/shared']);
      const claim = await f.claim();
      expect(claim.knowledgeFingerprint).toMatch(/^[a-f0-9]{64}$/);
      const first = await f.admit(claim), stored = f.control.authoritativeRequest(owner, first.request.requestId);
      expect(stored.source.digitalTwin?.scopeFingerprint).toBe(f.instances.listGroups(owner, f.twin.id)[0]!.shareScope.fingerprint);
      expect(stored.source.digitalTwin?.knowledge).toMatchObject({
        version: 1, selectionMode: 'custom', selectedRefs: ['p:team/shared'], effectiveRefs: ['p:team/shared'],
        sourceVersions: { 'p:team': digest('p:team:v1') }, fingerprint: claim.knowledgeFingerprint,
      });
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'), { readonly: true });
      const json = raw.query<{ source_json: string }, [string]>('SELECT source_json FROM personal_requests WHERE request_id=?').get(first.request.requestId)!;
      raw.close();
      expect(JSON.parse(json.source_json).digitalTwin.knowledge.sourceVersions).toEqual({ 'p:team': digest('p:team:v1') });
      f.receipts.ingest(identity, { type: 'message', conversationId: 'room', messageId: 'later', senderId: 'member', text: 'new context' }, 'self', f.now + 1);
      const replay = await f.admit(claim);
      expect(replay.request.requestId).toBe(first.request.requestId);
      expect(replay.input).toBe(stored.input);
      expect(f.control.readRequest(owner, first.request.requestId).source.digitalTwin?.knowledge).toEqual(stored.source.digitalTwin!.knowledge);
    } finally { await f.close(); }
  });

  test('source or selection changes after queue capture cannot execute under new authority', async () => {
    const f = serviceFixture();
    try {
      const sourceClaim = await f.claim('source');
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:v2');
      await expect(f.admit(sourceClaim)).rejects.toThrow();
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'), { readonly: true });
      expect(raw.query<{ n: number }, []>('SELECT count(*) AS n FROM personal_requests').get()!.n).toBe(0);
      raw.close();
      f.receipts.releaseClaim(owner, f.twin.id, sourceClaim.token);
      const selectionClaim = await f.claim('selection');
      f.instances.update(owner, f.twin.id, 2, { knowledge: { mode: 'custom', kbRefs: ['kb_agent'] } });
      await expect(f.admit(selectionClaim)).rejects.toThrow();
    } finally { await f.close(); }
  });

  test('a forged or incomplete stored snapshot cannot use the active-task shortcut', async () => {
    const f = serviceFixture();
    try {
      const claim = await f.claim(), first = await f.admit(claim), stored = f.control.readRequest(owner, first.request.requestId);
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'));
      for (const knowledge of [
        { ...stored.source.digitalTwin!.knowledge, effectiveRefs: [] },
        { ...stored.source.digitalTwin!.knowledge, sourceVersions: undefined },
        { ...stored.source.digitalTwin!.knowledge, selectedRefs: undefined },
      ]) {
        raw.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify({ ...stored.source,
          digitalTwin: { ...stored.source.digitalTwin, knowledge } }), first.request.requestId);
        await expect(f.admit(claim)).rejects.toThrow();
      }
      raw.close();
    } finally { await f.close(); }
  });

  test('inherit and explicit custom-empty selections persist through real admission', async () => {
    const cases: Array<[TwinKnowledgeSelection, string[]]> = [
      [{ mode: 'inherit' }, ['kb_agent', 'p:team/shared']],
      [{ mode: 'custom', kbRefs: [] }, []],
    ];
    for (const [selection, effectiveRefs] of cases) {
      const f = serviceFixture({ selection });
      try {
        const claim = await f.claim(), view = await f.admit(claim), stored = f.control.readRequest(owner, view.request.requestId);
        expect(stored.source.digitalTwin?.knowledge).toMatchObject({ selectionMode: selection.mode, effectiveRefs });
        expect((await f.admit(claim)).request.requestId).toBe(view.request.requestId);
      } finally { await f.close(); }
    }
  });

  test('missing source versions fence the queue and losing context cannot revive a stored snapshot', async () => {
    const missing = serviceFixture();
    try {
      missing.state.catalog.sourceVersions = undefined as never;
      missing.receipts.ingest(identity, { type: 'message', conversationId: 'room', messageId: 'missing', senderId: 'member', text: '@a run' }, 'self', missing.now - 3000);
      expect(missing.receipts.claimNext(owner, missing.twin.id, missing.now)).toBeNull();
      await Bun.sleep(25);
      expect(missing.receipts.claimNext(owner, missing.twin.id, missing.now)).toBeNull();
    } finally { await missing.close(); }

    const f = serviceFixture();
    try {
      const claim = await f.claim(), first = await f.admit(claim);
      expect(f.control.readRequest(owner, first.request.requestId).revokedAt).toBeNull();
      const reader = (f.host as unknown as { knowledgeContext?: unknown }).knowledgeContext;
      delete (f.host as unknown as { knowledgeContext?: unknown }).knowledgeContext;
      await expect(f.admit(claim)).rejects.toThrow();
      (f.host as unknown as { knowledgeContext?: unknown }).knowledgeContext = reader;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      expect(port.isCurrent?.(first.request.requestId)).toBe(true);
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:changed-again');
      expect(await port.refresh?.(first.request.requestId)).toBe(false);
      expect(port.isCurrent?.(first.request.requestId)).toBe(false);
      expect(await port.result(first.request.requestId)).toMatchObject({ status: 'cancelling', reason: 'authority_changed' });
    } finally { await f.close(); }
  });

  test('an older refresh cannot restore proof after a newer refresh rejects changed source authority', async () => {
    const f = serviceFixture();
    try {
      const taskId = (await f.admit(await f.claim())).request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      const reader = (f.host as unknown as { knowledgeContext: (owner: string, ref: { ownerAccountId: string; agentId: string }) => Promise<unknown> }).knowledgeContext;
      const started = deferred(), release = deferred();
      let reads = 0;
      (f.host as unknown as { knowledgeContext: unknown }).knowledgeContext = async (account: string, ref: { ownerAccountId: string; agentId: string }) => {
        if (++reads !== 1) return reader(account, ref);
        const captured = await reader(account, ref);
        started.resolve(); await release.promise;
        return captured;
      };
      const stale = port.refresh!(taskId); await started.promise;
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:newer-denial');
      expect(await port.refresh!(taskId)).toBe(false);
      release.resolve();
      expect(await stale).toBe(false);
      expect(port.isCurrent!(taskId)).toBe(false);
    } finally { await f.close(); }
  });

  test('a delayed replay cannot rewrite proof after a newer refresh rejects its authority', async () => {
    const f = serviceFixture();
    try {
      const claim = await f.claim(), taskId = (await f.admit(claim)).request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      f.deferGate(); const replay = f.admit(claim); await f.gateStarted;
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:changed-while-replay-gated');
      expect(await port.refresh!(taskId)).toBe(false);
      f.releaseGate(); await expect(replay).rejects.toThrow();
      expect(port.isCurrent!(taskId)).toBe(false);
    } finally { f.releaseGate(); await f.close(); }
  });

  test('a delayed first admission cannot reserve runtime after its authority changes at the gate', async () => {
    const f = serviceFixture();
    try {
      const claim = await f.claim(); f.deferGate();
      const admitting = f.admit(claim); await f.gateStarted;
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:changed-during-first-admission');
      f.releaseGate(); await expect(admitting).rejects.toThrow();
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'), { readonly: true });
      expect(raw.query<{ n: number }, []>('SELECT count(*) AS n FROM personal_requests').get()!.n).toBe(0);
      raw.close();
    } finally { f.releaseGate(); await f.close(); }
  });

  test('restart refreshes unchanged authority before recovery and rejects changed authority', async () => {
    for (const changed of [false, true]) {
      const f = serviceFixture();
      let restarted: { service: PersonalToolsService; host: ReturnType<PersonalToolsService['createTwinHost']> } | null = null;
      try {
        const taskId = (await f.admit(await f.claim())).request.requestId;
        await f.host.stop(); f.host.close(); f.service.close();
        const service = new PersonalToolsService({ platformRoot: f.path, isUserEnabled: () => true, nativeCliOwner: () => owner,
          resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }),
          execution: { paths: resolvePaths(f.path), executor: { mode: 'local', link: () => ({ isLive: () => true } as never), boundaryVerified: () => true },
            loadAgent: () => ({ enabled: true, kind: 'local', revision: f.state.agentRevision, knowloomKbs: [...f.state.agentRefs] } as never) } });
        const agents = { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: f.state.agentRevision, kind: 'local' as const }],
          knowledge: () => f.state.agentRefs };
        const host = service.createTwinHost(agents, resolvePaths(f.path), { list: () => [], tools: async () => { throw new Error('not used'); } });
        restarted = { service, host };
        host.resourcesCurrent = () => true;
        (host as unknown as { knowledgeContext: unknown }).knowledgeContext = async () => ({
          agentRevision: f.state.agentRevision, agentRefs: [...f.state.agentRefs], catalog: structuredClone(f.state.catalog),
        });
        const port = service.twinAdmissionPort(owner, agents);
        expect(port.isCurrent!(taskId)).toBe(false);
        if (changed) f.state.catalog.sourceVersions!['p:team'] = digest('p:team:changed-during-restart');
        expect(await port.refresh!(taskId)).toBe(!changed);
        expect(port.isCurrent!(taskId)).toBe(!changed);
        if (changed) {
          await port.cancel(taskId, 'authority_changed');
          expect(f.control.readRequest(owner, taskId).revokedAt).not.toBeNull();
        }
      } finally {
        if (restarted) { await restarted.host.stop(); restarted.host.close(); restarted.service.close(); }
        await f.close();
      }
    }
  });

  test('a nonempty new admission without the trusted adapter stays queued instead of downgrading to legacy', async () => {
    const f = serviceFixture({ adapter: false, selection: { mode: 'custom', kbRefs: ['p:team/shared'] }, grant: { items: [], mode: 'follow_twin' } });
    try {
      f.receipts.ingest(identity, { type: 'message', conversationId: 'room', messageId: 'no-adapter', senderId: 'member', text: '@a run' }, 'self', f.now - 3000);
      expect(f.receipts.claimNext(owner, f.twin.id, f.now)).toBeNull();
      await Bun.sleep(25);
      expect(f.receipts.claimNext(owner, f.twin.id, f.now)).toBeNull();
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'), { readonly: true });
      expect(raw.query<{ n: number }, []>('SELECT count(*) AS n FROM personal_requests').get()!.n).toBe(0);
      raw.close();
    } finally { await f.close(); }
  });

  test('empty effective selections need no adapter and still persist complete snapshots', async () => {
    const selections: TwinKnowledgeSelection[] = [{ mode: 'custom', kbRefs: [] }, { mode: 'inherit' }];
    for (const selection of selections) {
      const f = serviceFixture({ adapter: false, selection, grant: { items: [], mode: 'follow_twin' } });
      try {
        if (selection.mode === 'inherit') f.state.agentRefs = [];
        const claim = await f.claim();
        expect(claim.knowledgeFingerprint).toMatch(/^[a-f0-9]{64}$/u);
        const view = await f.admit(claim), stored = f.control.readRequest(owner, view.request.requestId);
        expect(stored.source.digitalTwin?.knowledge).toMatchObject({ selectedRefs: [], effectiveRefs: [], sourceVersions: {} });
      } finally { await f.close(); }
    }
  });

  test('an available adapter snapshots inherit with a legacy subset without expanding the grant', async () => {
    const f = serviceFixture({ selection: { mode: 'inherit' }, grant: { items: ['kb_agent'] } });
    try {
      const claim = await f.claim();
      expect(claim.knowledgeFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      const view = await f.admit(claim), stored = f.control.readRequest(owner, view.request.requestId);
      expect(stored.source.digitalTwin?.knowledge).toMatchObject({
        selectionMode: 'inherit', selectedRefs: ['kb_agent', 'p:team/shared'], effectiveRefs: ['kb_agent'],
        sourceVersions: { self: digest('self:v1') },
      });
      expect((await f.admit(claim)).request.requestId).toBe(view.request.requestId);
    } finally { await f.close(); }
  });

  test.each(['pending', 'awaiting_approval', 'sending'] as const)('proof is retained for active work and a live %s draft, then reclaimed at terminal delivery', async status => {
    const f = serviceFixture();
    try {
      const taskId = (await f.admit(await f.claim())).request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(true);
      const draft: TwinDraft = {
        id: 'cleanup-draft', taskId, authority: port.snapshot!(taskId), text: 'answer', digest: digest('answer'), revision: 1,
        status, createdAt: f.now, updatedAt: f.now, expiresAt: f.now + 10_000, idempotencyKey: 'cleanup-draft',
      };
      const store = f.control.digitalTwins(); store.insertDelivery(draft);
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(true);
      store.recordTwinResult(taskId, 'completed', null, f.now);
      f.control.twinReceipts(() => 1).complete(owner, f.twin.id, taskId);
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(true);
      const current = store.deliveryDraft(draft.id)!;
      store.transitionDelivery(current.id, current.revision, status, 'accepted', f.now);
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(false);
    } finally { await f.close(); }
  });

  test('proof is reclaimed for an expired pre-launch draft once the active receipt is gone', async () => {
    const f = serviceFixture();
    try {
      const taskId = (await f.admit(await f.claim())).request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      const store = f.control.digitalTwins();
      store.insertDelivery({ id: 'expired-cleanup', taskId, authority: port.snapshot!(taskId), text: 'answer', digest: digest('answer'), revision: 1,
        status: 'pending', createdAt: f.now - 20_000, updatedAt: f.now - 20_000, expiresAt: f.now - 1, idempotencyKey: 'expired-cleanup' });
      store.recordTwinResult(taskId, 'completed', null, f.now);
      f.control.twinReceipts(() => 1).complete(owner, f.twin.id, taskId);
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(false);
    } finally { await f.close(); }
  });

  test('a replay without its active receipt is rejected before it can reseed released proof', async () => {
    const f = serviceFixture();
    try {
      const claim = await f.claim(), taskId = (await f.admit(claim)).request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      f.control.digitalTwins().recordTwinResult(taskId, 'completed', null, f.now);
      f.control.twinReceipts(() => 1).complete(owner, f.twin.id, taskId);
      port.release!(taskId);
      expect(port.isCurrent!(taskId)).toBe(false);
      await expect(f.admit(claim)).rejects.toThrow();
      expect(port.isCurrent!(taskId)).toBe(false);
    } finally { await f.close(); }
  });

  test('a source-only change cancels a resumed pending draft before any sender call', async () => {
    const f = serviceFixture();
    try {
      const first = await f.admit(await f.claim()), taskId = first.request.requestId;
      const port = f.service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1 }] });
      const text = 'stale answer', draft: TwinDraft = {
        id: 'stale-draft', taskId, authority: port.snapshot!(taskId), text, digest: digest(text), revision: 1,
        status: 'pending', createdAt: f.now, updatedAt: f.now, expiresAt: f.now + 10_000, idempotencyKey: 'stale-draft',
      };
      const store = f.control.digitalTwins(); store.insertDelivery(draft);
      let sends = 0;
      const delivery = new TwinDelivery(store, {
        recoverActive: () => [], result: async () => { throw new Error('not used'); }, complete: async () => {},
      }, {
        snapshot: id => port.snapshot!(id), refresh: async id => await port.refresh!(id),
        isCurrent: () => true, isResultCurrent: () => true,
      }, () => ({ send: async () => { sends++; return { status: 'sent' as const, via: 'card' as const }; } }));
      f.state.catalog.sourceVersions!['p:team'] = digest('p:team:draft-source-change');
      const result = await delivery.resumePending(owner, draft.id);
      expect(result.status).toBe('cancelled');
      expect(sends).toBe(0);
      await delivery.drain();
    } finally { await f.close(); }
  });

  test('only a historical stored replay without a snapshot retains legacy authority', async () => {
    const f = serviceFixture();
    try {
      const claim = await f.claim(), first = await f.admit(claim), stored = f.control.readRequest(owner, first.request.requestId);
      const raw = new Database(join(f.path, 'control/personal-tools.sqlite'));
      const { knowledge: _removed, ...legacyTwin } = stored.source.digitalTwin!;
      raw.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify({ ...stored.source, digitalTwin: legacyTwin }), first.request.requestId);
      const groupFingerprint = f.instances.listGroups(owner, f.twin.id)[0]!.shareScope.fingerprint;
      raw.query('UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE twin_id=? AND message_id=?').run(groupFingerprint, f.twin.id, claim.record.messageId);
      raw.close();
      delete (f.host as unknown as { knowledgeContext?: unknown }).knowledgeContext;
      const legacyClaim = { ...claim }; delete legacyClaim.knowledgeFingerprint;
      const replay = await f.admit(legacyClaim);
      expect(replay.request.requestId).toBe(first.request.requestId);
      expect(f.control.readRequest(owner, first.request.requestId).source.digitalTwin?.knowledge).toBeUndefined();
    } finally { await f.close(); }
  });
});
