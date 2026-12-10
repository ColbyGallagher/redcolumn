import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planAddRevision, scopeDocumentRevisions, type ScopeCandidateRevision } from './scopeRevisionRules.ts';

const rev = (id: string, createdAt: number, over: Partial<ScopeCandidateRevision> = {}): ScopeCandidateRevision => ({
  id,
  label: id.toUpperCase(),
  createdAt,
  processingStatus: 'ready',
  sheetMatch: null,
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
    assert.deepEqual(ids(scopeDocumentRevisions([c, a, b], new Set())), {
      included: ['a'],
      newer: [
        ['b', null],
        ['c', 'sheets_not_confirmed'],
      ],
    });
  });

  it('is what the scope names, and only revisions after the newest of those are newer', () => {
    assert.deepEqual(ids(scopeDocumentRevisions([a, b, c], new Set(['b']))), { included: ['b'], newer: [['c', 'sheets_not_confirmed']] });
    assert.deepEqual(ids(scopeDocumentRevisions([a, b], new Set(['a', 'b', 'elsewhere']))), { included: ['a', 'b'], newer: [] });
  });

  it('passes over a revision that failed, and says one still being read is not ready', () => {
    const failed = rev('f', 1, { processingStatus: 'failed' });
    const reading = rev('r', 4, { processingStatus: 'processing' });
    const broken = rev('x', 5, { processingStatus: 'failed' });
    assert.deepEqual(ids(scopeDocumentRevisions([failed, b, reading, broken], new Set())), {
      included: ['b'],
      newer: [['r', 'revision_not_ready']],
    });
    assert.deepEqual(ids(scopeDocumentRevisions([failed], new Set())), { included: [], newer: [] });
  });
});

describe('adding a revision', () => {
  const a = rev('a', 1);
  const b = rev('b', 2, { sheetMatch: 'confirmed' });
  const c = rev('c', 3, { sheetMatch: 'confirmed' });

  it('records the first revision along with the new one, so neither is replaced', () => {
    assert.deepEqual(planAddRevision([a, b], new Set(), 'b'), { kind: 'add', revisionIds: ['a', 'b'] });
  });

  it('records only the new one when the earlier ones are named already', () => {
    assert.deepEqual(planAddRevision([a, b, c], new Set(['a', 'b']), 'c'), { kind: 'add', revisionIds: ['c'] });
  });

  it('does nothing for a revision already included, named or not', () => {
    assert.deepEqual(planAddRevision([a, b], new Set(), 'a'), { kind: 'already_included' });
    assert.deepEqual(planAddRevision([a, b], new Set(['b']), 'b'), { kind: 'already_included' });
  });

  it('refuses one that is not newer, not read, or whose sheets are not confirmed', () => {
    assert.deepEqual(planAddRevision([a, b, c], new Set(['a', 'c']), 'b'), { kind: 'refused', code: 'revision_not_newer' });
    for (const processingStatus of ['pending', 'processing', 'failed'] as const) {
      assert.deepEqual(planAddRevision([a, rev('d', 4, { processingStatus })], new Set(), 'd'), { kind: 'refused', code: 'revision_not_ready' });
    }
    assert.deepEqual(planAddRevision([a, rev('d', 4, { sheetMatch: 'proposed' })], new Set(), 'd'), {
      kind: 'refused',
      code: 'sheets_not_confirmed',
    });
  });
});
