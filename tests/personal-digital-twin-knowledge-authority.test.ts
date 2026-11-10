import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  createTwinKnowledgeSnapshot,
  isTwinKnowledgeSnapshotCurrent,
  normalizeTwinKnowledgeSnapshot,
  twinKnowledgeSnapshotsEqual,
  type TwinKnowledgeSnapshotInput,
} from '../src/accounts/personal-tools/digital-twin/knowledge-authority.ts';
import { parseKbRef } from '../src/knowledge/kb-ref.ts';
import type {
  TwinGroupKnowledgeGrant,
  TwinKnowledgeSelection,
} from '../src/accounts/personal-tools/digital-twin/model.ts';

const inherit = (): TwinKnowledgeSelection => ({ mode: 'inherit' });
const custom = (...kbRefs: string[]): TwinKnowledgeSelection => ({ mode: 'custom', kbRefs });
const follow = (): TwinGroupKnowledgeGrant => ({ items: [], mode: 'follow_twin' });
const subset = (...items: string[]): TwinGroupKnowledgeGrant => ({ items, mode: 'subset' });

const nonDigestSourceVersions = [
  'https:example.test',
  'mailto:user@example.test',
  'C:private',
  '..',
  '%2e%2e%2fprivate',
  'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.',
  'sk-live-secret',
  'Bearer\u00a0secret',
  '20261115T010203Z',
  '1735689600.123',
];

function sourceVersion(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function versions(refs: readonly string[], suffix = 'content-v1'): Record<string, string> {
  return Object.fromEntries(refs.map((ref) => {
    const sourceId = parseKbRef(ref)?.sourceId;
    if (sourceId === undefined) throw new Error(`invalid test ref: ${ref}`);
    return [sourceId, sourceVersion(`${sourceId}-${suffix}`)];
  }));
}

function authority(overrides: Partial<TwinKnowledgeSnapshotInput> = {}): TwinKnowledgeSnapshotInput {
  const agentRefs = ['kb_agent', 'p:team/shared'];
  return {
    agentRefs,
    selection: inherit(),
    grant: follow(),
    sourceVersions: versions(agentRefs),
    ...overrides,
  };
}

describe('twin knowledge snapshot authority', () => {
  test('inherit follows the Agent selection while custom is independent', () => {
    const inherited = createTwinKnowledgeSnapshot(authority());
    expect(inherited).toMatchObject({
      version: 1,
      selectionMode: 'inherit',
      selectedRefs: ['kb_agent', 'p:team/shared'],
      effectiveRefs: ['kb_agent', 'p:team/shared'],
      sourceVersions: { self: sourceVersion('self-content-v1'), 'p:team': sourceVersion('p:team-content-v1') },
    });
    expect(inherited.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    const independent = createTwinKnowledgeSnapshot(authority({
      selection: custom('kb_private', 'u:elsewhere/shared'),
      sourceVersions: versions(['kb_private', 'u:elsewhere/shared']),
    }));
    expect(independent.selectionMode).toBe('custom');
    expect(independent.selectedRefs).toEqual(['kb_private', 'u:elsewhere/shared']);
    expect(independent.effectiveRefs).toEqual(['kb_private', 'u:elsewhere/shared']);
    expect(independent.fingerprint).not.toBe(inherited.fingerprint);
  });

  test('custom empty is an explicit empty selection and never inherits', () => {
    const snapshot = createTwinKnowledgeSnapshot(authority({
      selection: custom(),
      sourceVersions: {},
    }));
    expect(snapshot.selectedRefs).toEqual([]);
    expect(snapshot.effectiveRefs).toEqual([]);
    expect(snapshot.sourceVersions).toEqual({});
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, authority({
      selection: custom(),
      sourceVersions: {},
    }))).toBe(true);
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, authority())).toBe(false);
  });

  test('subset only intersects and never expands the twin selection', () => {
    const selection = custom('kb_one', 'p:team/shared');
    const snapshot = createTwinKnowledgeSnapshot(authority({
      selection,
      grant: subset('p:team/shared', 'kb_not_selected'),
      sourceVersions: versions(['p:team/shared']),
    }));
    expect(snapshot.selectedRefs).toEqual(['kb_one', 'p:team/shared']);
    expect(snapshot.effectiveRefs).toEqual(['p:team/shared']);
    expect(snapshot.effectiveRefs).not.toContain('kb_not_selected');
    expect(Object.keys(snapshot.sourceVersions).sort()).toEqual(['p:team']);
  });

  test('missing mode is legacy subset and missing grant never implies follow', () => {
    const legacy = createTwinKnowledgeSnapshot(authority({
      grant: { items: ['kb_agent'] },
      sourceVersions: versions(['kb_agent']),
    }));
    expect(legacy.effectiveRefs).toEqual(['kb_agent']);

    const absent = createTwinKnowledgeSnapshot(authority({ grant: undefined, sourceVersions: {} }));
    expect(absent.selectedRefs).toEqual(['kb_agent', 'p:team/shared']);
    expect(absent.effectiveRefs).toEqual([]);
    expect(absent.fingerprint).not.toBe(createTwinKnowledgeSnapshot(authority()).fingerprint);
    expect(() => createTwinKnowledgeSnapshot(authority({
      grant: { items: ['kb_agent'], mode: 'follow_twin' },
    }))).toThrow();
  });

  test('explicit follow tracks later Agent and instance selection changes', () => {
    const input = authority();
    const snapshot = createTwinKnowledgeSnapshot(input);
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, input)).toBe(true);

    const agentChanged = authority({
      agentRefs: ['kb_new_default'],
      sourceVersions: versions(['kb_new_default']),
    });
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, agentChanged)).toBe(false);

    const instanceChanged = authority({
      selection: custom('kb_instance'),
      sourceVersions: versions(['kb_instance']),
    });
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, instanceChanged)).toBe(false);
    const followed = createTwinKnowledgeSnapshot(instanceChanged);
    expect(followed.effectiveRefs).toEqual(['kb_instance']);
  });

  test('two twins on one Agent with different selections have different snapshots', () => {
    const first = createTwinKnowledgeSnapshot(authority({
      selection: custom('kb_first'),
      sourceVersions: versions(['kb_first']),
    }));
    const second = createTwinKnowledgeSnapshot(authority({
      selection: custom('kb_second'),
      sourceVersions: versions(['kb_second']),
    }));
    expect(first.fingerprint).not.toBe(second.fingerprint);
    expect(twinKnowledgeSnapshotsEqual(first, second)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent(first, authority({
      selection: custom('kb_second'),
      sourceVersions: versions(['kb_second']),
    }))).toBe(false);
  });

  test('replacing a source while retaining kbId changes the snapshot', () => {
    const beforeInput = authority({
      selection: custom('p:old/shared'),
      sourceVersions: versions(['p:old/shared']),
    });
    const before = createTwinKnowledgeSnapshot(beforeInput);
    const afterInput = authority({
      selection: custom('p:new/shared'),
      sourceVersions: versions(['p:new/shared']),
    });
    const after = createTwinKnowledgeSnapshot(afterInput);
    expect(parseKbRef(before.selectedRefs[0])?.kbId).toBe('shared');
    expect(parseKbRef(after.selectedRefs[0])?.kbId).toBe('shared');
    expect(before.fingerprint).not.toBe(after.fingerprint);
    expect(isTwinKnowledgeSnapshotCurrent(before, afterInput)).toBe(false);
  });

  test('sourceVersions must exactly cover effective sourceIds', () => {
    const selected = ['kb_one', 'p:team/shared'];
    const base = authority({ selection: custom(...selected) });
    expect(() => createTwinKnowledgeSnapshot({
      ...base,
      sourceVersions: { self: sourceVersion('self-content-v1') },
    })).toThrow();
    expect(() => createTwinKnowledgeSnapshot({
      ...base,
      sourceVersions: { ...versions(selected), 'p:extra': sourceVersion('extra-content-v1') },
    })).toThrow();
    expect(() => createTwinKnowledgeSnapshot({
      ...base,
      sourceVersions: { self: sourceVersion('self-content-v1'), 'p:other': sourceVersion('wrong-source-v1') },
    })).toThrow();

    const subsetSnapshot = createTwinKnowledgeSnapshot({
      ...base,
      grant: subset(),
      sourceVersions: {},
    });
    expect(subsetSnapshot.effectiveRefs).toEqual([]);
    expect(Object.keys(subsetSnapshot.sourceVersions)).toEqual([]);
  });

  test('source version changes invalidate current-equivalence even when refs stay fixed', () => {
    const before = createTwinKnowledgeSnapshot(authority());
    const afterInput = authority({ sourceVersions: versions(['kb_agent', 'p:team/shared'], 'content-v2') });
    const after = createTwinKnowledgeSnapshot(afterInput);
    expect(before.fingerprint).not.toBe(after.fingerprint);
    expect(isTwinKnowledgeSnapshotCurrent(before, afterInput)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent(after, afterInput)).toBe(true);
  });

  test('grant changes invalidate equivalence even when effective refs are unchanged', () => {
    const input = authority({ grant: subset('kb_agent', 'unused_old'), sourceVersions: versions(['kb_agent']) });
    const snapshot = createTwinKnowledgeSnapshot(input);
    const changed = authority({ grant: subset('kb_agent', 'unused_new'), sourceVersions: versions(['kb_agent']) });
    expect(snapshot.effectiveRefs).toEqual(['kb_agent']);
    expect(createTwinKnowledgeSnapshot(changed).effectiveRefs).toEqual(['kb_agent']);
    expect(snapshot.fingerprint).not.toBe(createTwinKnowledgeSnapshot(changed).fingerprint);
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, changed)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent(snapshot, authority({ grant: undefined }))).toBe(false);
  });

  test('all input refs are parsed, bounded and deduplicated', () => {
    const sixteen = Array.from({ length: 16 }, (_, index) => `kb_${index}`);
    expect(createTwinKnowledgeSnapshot(authority({
      agentRefs: sixteen,
      sourceVersions: { self: sourceVersion('self-content-v1') },
    })).selectedRefs).toEqual(sixteen);

    const invalidInputs: TwinKnowledgeSnapshotInput[] = [
      authority({ agentRefs: ['bad ref'] }),
      authority({ agentRefs: ['kb_a', 'kb_a'] }),
      authority({ agentRefs: [...sixteen, 'kb_16'] }),
      authority({ selection: custom('kb.bad'), sourceVersions: {} }),
      authority({ selection: custom('kb_a', 'kb_a'), sourceVersions: versions(['kb_a']) }),
      authority({ grant: subset('kb_a', 'kb_a') }),
      authority({ grant: subset('bad ref') }),
      authority({ grant: { items: ['kb_a'], mode: 'follow_twin' } }),
    ];
    for (const input of invalidInputs) expect(() => createTwinKnowledgeSnapshot(input)).toThrow();
  });

  test('versions reject empty, secret-shaped transport, URL, paths and directory timestamps', () => {
    const invalidVersions: unknown[] = [
      '',
      '   ',
      ' release-v1 ',
      ...nonDigestSourceVersions,
      'https://example.test/release',
      'file:///private/kb',
      '/private/var/kb',
      '../kb/release',
      '2026-11-15T01:02:03Z',
      '1735689600',
      '1735689600000',
      'Bearer secret-token',
      'line\nbreak',
      'x'.repeat(257),
      42,
      null,
    ];
    for (const version of invalidVersions) {
      expect(() => createTwinKnowledgeSnapshot(authority({
        sourceVersions: { self: version, 'p:team': sourceVersion('p:team-content-v1') } as Record<string, string>,
      }))).toThrow();
    }
  });

  test('normalization rejects non-digest source versions', () => {
    const snapshot = createTwinKnowledgeSnapshot(authority());
    for (const version of nonDigestSourceVersions) {
      expect(() => normalizeTwinKnowledgeSnapshot({
        ...snapshot,
        sourceVersions: { self: version, 'p:team': snapshot.sourceVersions['p:team']! },
      })).toThrow();
    }
  });

  test('canonical fingerprint ignores object key and set ordering but UI ref order is retained', () => {
    const first = createTwinKnowledgeSnapshot({
      agentRefs: [],
      selection: custom('kb_b', 'kb_a'),
      grant: subset('kb_b', 'kb_a'),
      sourceVersions: { self: sourceVersion('self-content-v1') },
    });
    const second = createTwinKnowledgeSnapshot({
      agentRefs: [],
      selection: custom('kb_a', 'kb_b'),
      grant: { mode: 'subset', items: ['kb_a', 'kb_b'] },
      sourceVersions: { self: sourceVersion('self-content-v1') },
    });
    expect(first.selectedRefs).toEqual(['kb_b', 'kb_a']);
    expect(first.effectiveRefs).toEqual(['kb_b', 'kb_a']);
    expect(second.selectedRefs).toEqual(['kb_a', 'kb_b']);
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(twinKnowledgeSnapshotsEqual(first, second)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent(first, {
      agentRefs: [],
      selection: custom('kb_a', 'kb_b'),
      grant: subset('kb_a', 'kb_b'),
      sourceVersions: { self: sourceVersion('self-content-v1') },
    })).toBe(false);

    const reorderedVersions = normalizeTwinKnowledgeSnapshot({
      effectiveRefs: first.effectiveRefs,
      fingerprint: first.fingerprint,
      sourceVersions: { self: sourceVersion('self-content-v1') },
      selectedRefs: first.selectedRefs,
      selectionMode: first.selectionMode,
      version: 1,
    });
    expect(twinKnowledgeSnapshotsEqual(first, reorderedVersions)).toBe(true);
  });

  test('constructor and normalizer defensively copy objects and arrays', () => {
    const agentRefs = ['kb_agent', 'p:team/shared'];
    const selection = custom('kb_custom');
    const grant = follow();
    const sourceVersions = { self: sourceVersion('self-content-v1') };
    const snapshot = createTwinKnowledgeSnapshot({ agentRefs, selection, grant, sourceVersions });
    agentRefs.push('kb_intruder');
    if (selection.mode !== 'custom') throw new Error('expected custom');
    selection.kbRefs.push('kb_intruder');
    grant.items.push('kb_intruder');
    sourceVersions.self = sourceVersion('changed-after-create');
    expect(snapshot).toMatchObject({
      selectedRefs: ['kb_custom'],
      effectiveRefs: ['kb_custom'],
      sourceVersions: { self: sourceVersion('self-content-v1') },
    });

    const normalized = normalizeTwinKnowledgeSnapshot(snapshot);
    snapshot.selectedRefs.push('kb_clone_intruder');
    snapshot.effectiveRefs.length = 0;
    snapshot.sourceVersions.self = sourceVersion('changed-clone');
    expect(normalized.selectedRefs).toEqual(['kb_custom']);
    expect(normalized.effectiveRefs).toEqual(['kb_custom']);
    expect(normalized.sourceVersions).toEqual({ self: sourceVersion('self-content-v1') });

    const copy = normalizeTwinKnowledgeSnapshot(normalized);
    copy.selectedRefs.push('kb_second_clone_intruder');
    expect(normalized.selectedRefs).toEqual(['kb_custom']);
  });

  test('snapshot normalization is strict about fields, refs, versions and subset invariants', () => {
    const snapshot = createTwinKnowledgeSnapshot(authority());
    const invalid: unknown[] = [
      { ...snapshot, extra: true },
      { ...snapshot, version: 2 },
      { ...snapshot, selectionMode: 'follow_twin' },
      { ...snapshot, selectedRefs: [...snapshot.selectedRefs, 'kb_agent'] },
      { ...snapshot, selectedRefs: ['bad ref', 'p:team/shared'] },
      { ...snapshot, effectiveRefs: ['kb_not_selected'] },
      { ...snapshot, sourceVersions: { self: sourceVersion('self-content-v1') } },
      { ...snapshot, sourceVersions: { ...snapshot.sourceVersions, 'p:extra': sourceVersion('extra-v1') } },
      { ...snapshot, fingerprint: 'not-a-fingerprint' },
      { ...snapshot, fingerprint: 'A'.repeat(64) },
    ];
    for (const input of invalid) expect(() => normalizeTwinKnowledgeSnapshot(input)).toThrow();
  });

  test('current-equivalence fails closed for forged effective refs and fingerprints', () => {
    const input = authority({ grant: subset(), sourceVersions: {} });
    const denied = createTwinKnowledgeSnapshot(input);
    expect(denied.effectiveRefs).toEqual([]);
    const followed = createTwinKnowledgeSnapshot(authority());
    const forged = {
      ...denied,
      effectiveRefs: [...followed.effectiveRefs],
      sourceVersions: { ...followed.sourceVersions },
      fingerprint: followed.fingerprint,
    };
    expect(normalizeTwinKnowledgeSnapshot(forged).effectiveRefs).toEqual(followed.effectiveRefs);
    expect(isTwinKnowledgeSnapshotCurrent(forged, input)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent({ ...denied, fingerprint: '0'.repeat(64) }, input)).toBe(false);
  });

  test('legacy missing snapshots never promote to custom or follow authority', () => {
    const customFollow = authority({
      selection: custom('kb_private'),
      sourceVersions: versions(['kb_private']),
    });
    expect(isTwinKnowledgeSnapshotCurrent(undefined, customFollow)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent(null, customFollow)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent({}, customFollow)).toBe(false);
    expect(isTwinKnowledgeSnapshotCurrent({ mode: 'custom', kbRefs: ['kb_private'] }, customFollow)).toBe(false);
    expect(() => createTwinKnowledgeSnapshot({
      ...customFollow,
      selection: undefined as unknown as TwinKnowledgeSelection,
    })).toThrow();
  });
});
