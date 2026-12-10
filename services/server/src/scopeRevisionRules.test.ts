import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planAddRevision, scopeDocumentRevisions, type ScopeCandidateRevision } from './scopeRevisionRules.ts';

const rev = (id: string, createdAt: number, over: Partial<ScopeCandidateRevision> = {}): ScopeCandidateRevision => ({
  id,
  label: id.toUpperCase(),
  createdAt,
  processingStatus: 'ready',
  sheetMatch: null,
  // Confirmed the moment it was made, unless a test says otherwise.
  sheetsConfirmedAt: over.sheetMatch === 'confirmed' ? createdAt : null,
  ...over,
});

const ids = (found: ReturnType<typeof scopeDocumentRevisions>) => ({
  included: found.included.map((r) => r.id),
  newer: found.newer.map((n) => [n.revision.id, n.blocker]),
});

describe('the revisions a review or session includes', () => {
  const a = rev('a', 1);
  const b = rev('b', 2, { sheetMatch: 'confirmed' });
  const c = rev('c', 3, { sheetMatch: 'proposed' });

  it('is the first revision when none is named, and the later ones are newer', () => {
    assert.deepEqual(ids(scopeDocumentRevisions([c, a, b], new Set(), 0)), {
      included: ['a'],
      newer: [
        ['b', null],
        ['c', 'sheets_not_confirmed'],
      ],
    });
  });

  it('is the newest ready revision made by the time the scope was, when none is named', () => {
    // The scope was made at 2, after `a` and `b` and before `c`.
    assert.deepEqual(ids(scopeDocumentRevisions([a, b, c], new Set(), 2)), { included: ['b'], newer: [['c', 'sheets_not_confirmed']] });
    // One not yet read, or that failed, is not a base: the ready one before it is.
    for (const processingStatus of ['pending', 'processing', 'failed'] as const) {
      assert.deepEqual(scopeDocumentRevisions([a, rev('d', 2, { processingStatus })], new Set(), 3).included, [a]);
    }
    assert.deepEqual(planAddRevision([a, b, c], new Set(), 2, 'a'), { kind: 'refused', code: 'revision_not_newer' });
    assert.deepEqual(planAddRevision([a, b, rev('d', 4)], new Set(), 2, 'd'), { kind: 'add', revisionIds: ['b', 'd'] });
  });

  it('does not take a revision whose sheets were not confirmed by the time the scope was made', () => {
    // The scope was made at 3, after both. `b`'s sheets are still only proposed, or confirmed at 4.
    for (const over of [{ sheetMatch: 'proposed' }, { sheetMatch: 'confirmed', sheetsConfirmedAt: 4 }] as const) {
      const later = rev('b', 2, over);
      assert.deepEqual(ids(scopeDocumentRevisions([a, later], new Set(), 3)), {
        included: ['a'],
        newer: [['b', over.sheetMatch === 'proposed' ? 'sheets_not_confirmed' : null]],
      });
    }
    // Confirmed at 3, it was settled in time.
    assert.deepEqual(ids(scopeDocumentRevisions([a, rev('b', 2, { sheetMatch: 'confirmed', sheetsConfirmedAt: 3 })], new Set(), 3)).included, ['b']);
  });

  it('keeps the same base while a revision made before the scope is read and confirmed', () => {
    // `b` was uploaded at 2 and the scope made at 3, before `b` had been read.
    const stages = [
      { processingStatus: 'pending' },
      { processingStatus: 'processing' },
      { sheetMatch: 'proposed' },
      { sheetMatch: 'confirmed', sheetsConfirmedAt: 4 },
    ] as const;
    for (const over of stages) assert.deepEqual(ids(scopeDocumentRevisions([a, rev('b', 2, over)], new Set(), 3)).included, ['a']);
  });

  it('is a first revision still being read, even when a later one is ready', () => {
    const reading = rev('a', 1, { processingStatus: 'processing' });
    assert.deepEqual(ids(scopeDocumentRevisions([reading, rev('b', 2, { sheetMatch: 'proposed' })], new Set(), 3)), {
      included: ['a'],
      newer: [['b', 'base_not_ready']],
    });
    // With the one before it failed, a revision not yet read is the first.
    const failed = rev('a', 1, { processingStatus: 'failed' });
    assert.deepEqual(ids(scopeDocumentRevisions([failed, rev('b', 2, { processingStatus: 'pending' })], new Set(), 3)).included, ['b']);
  });

  it('orders revisions made at the same moment by their labels, not their ids', () => {
    const tied = [rev('x', 1, { label: '10' }), rev('y', 1, { label: '2' }), rev('z', 1, { label: '1' })];
    assert.deepEqual(ids(scopeDocumentRevisions(tied, new Set(), 0)), {
      included: ['z'],
      newer: [
        ['y', null],
        ['x', null],
      ],
    });
  });

  it('is what the scope names, and only revisions after the newest of those are newer', () => {
    assert.deepEqual(ids(scopeDocumentRevisions([a, b, c], new Set(['b']), 0)), { included: ['b'], newer: [['c', 'sheets_not_confirmed']] });
    assert.deepEqual(ids(scopeDocumentRevisions([a, b], new Set(['a', 'b', 'elsewhere']), 0)), { included: ['a', 'b'], newer: [] });
  });

  it('passes over a revision that failed, and says one still being read is not ready', () => {
    const failed = rev('f', 1, { processingStatus: 'failed' });
    const reading = rev('r', 4, { processingStatus: 'processing' });
    const broken = rev('x', 5, { processingStatus: 'failed' });
    assert.deepEqual(ids(scopeDocumentRevisions([failed, b, reading, broken], new Set(), 0)), {
      included: ['b'],
      newer: [['r', 'revision_not_ready']],
    });
    assert.deepEqual(ids(scopeDocumentRevisions([failed], new Set(), 0)), { included: [], newer: [] });
  });
});

describe('adding a revision', () => {
  const a = rev('a', 1);
  const b = rev('b', 2, { sheetMatch: 'confirmed' });
  const c = rev('c', 3, { sheetMatch: 'confirmed' });

  it('records the first revision along with the new one, so neither is replaced', () => {
    assert.deepEqual(planAddRevision([a, b], new Set(), 0, 'b'), { kind: 'add', revisionIds: ['a', 'b'] });
  });

  it('records only the new one when the earlier ones are named already', () => {
    assert.deepEqual(planAddRevision([a, b, c], new Set(['a', 'b']), 0, 'c'), { kind: 'add', revisionIds: ['c'] });
  });

  it('does nothing for a revision already included, named or not', () => {
    assert.deepEqual(planAddRevision([a, b], new Set(), 0, 'a'), { kind: 'already_included' });
    assert.deepEqual(planAddRevision([a, b], new Set(['b']), 0, 'b'), { kind: 'already_included' });
  });

  it('adds nothing while the unnamed base is still being read, and falls back if it fails', () => {
    for (const processingStatus of ['pending', 'processing'] as const) {
      const base = rev('a', 1, { processingStatus });
      assert.deepEqual(planAddRevision([base, b], new Set(), 0, 'b'), { kind: 'refused', code: 'base_not_ready' });
      // So it is not offered as one that can be added.
      assert.deepEqual(ids(scopeDocumentRevisions([base, b], new Set(), 0)), { included: ['a'], newer: [['b', 'base_not_ready']] });
    }
    const failed = rev('a', 1, { processingStatus: 'failed' });
    assert.deepEqual(planAddRevision([failed, b, c], new Set(), 0, 'c'), { kind: 'add', revisionIds: ['b', 'c'] });
  });

  it('refuses one that is not newer, not read, or whose sheets are not confirmed', () => {
    assert.deepEqual(planAddRevision([a, b, c], new Set(['a', 'c']), 0, 'b'), { kind: 'refused', code: 'revision_not_newer' });
    for (const processingStatus of ['pending', 'processing', 'failed'] as const) {
      assert.deepEqual(planAddRevision([a, rev('d', 4, { processingStatus })], new Set(), 0, 'd'), { kind: 'refused', code: 'revision_not_ready' });
    }
    assert.deepEqual(planAddRevision([a, rev('d', 4, { sheetMatch: 'proposed' })], new Set(), 0, 'd'), {
      kind: 'refused',
      code: 'sheets_not_confirmed',
    });
  });
});
