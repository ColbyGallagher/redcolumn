import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentSummary } from './documentsApi.ts';
import { forgetDrawings, loadDrawings, nextDrawings, planDrawing, saveDrawings } from './serverDrawings.ts';

function memory() {
  const held = new Map<string, string>();
  return {
    held,
    get length() {
      return held.size;
    },
    key: (i: number) => [...held.keys()][i] ?? null,
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => void held.set(k, v),
    removeItem: (k: string) => void held.delete(k),
  };
}

const drawing = (n: number) => ({ projectId: 'p1', documentId: `d${n}` });
const kept = { drawings: [drawing(1), drawing(2), drawing(3)], front: 'd2' };

describe('the project drawings kept for the next start', () => {
  it('are read back only for the same person on the same server, as ids and nothing else', () => {
    const storage = memory();
    saveDrawings('https://a.test', 'ada', { drawings: [{ ...drawing(1), name: 'S-1 slab' } as never], front: 'd1' }, storage);
    assert.deepEqual(loadDrawings('https://a.test', 'ada', storage), { drawings: [drawing(1)], front: 'd1' });
    assert.equal(loadDrawings('https://a.test', 'bob', storage), null);
    assert.equal(loadDrawings('https://b.test', 'ada', storage), null);
    assert.doesNotMatch([...storage.held.values()].join(), /slab/);
  });

  it('ignores kept text that cannot be read', () => {
    const storage = memory();
    storage.setItem('redcolumn.serverDrawings:s:ada', '{"v":1,"drawings":[{"projectId":3}]}');
    assert.equal(loadDrawings('s', 'ada', storage), null);
    storage.setItem('redcolumn.serverDrawings:s:ada', 'nonsense');
    assert.equal(loadDrawings('s', 'ada', storage), null);
  });

  it('are forgotten for one person, one server or altogether, leaving other things alone', () => {
    const storage = memory();
    const fill = () => {
      for (const [server, user] of [['s', 'ada'], ['s', 'bob'], ['t', 'ada']] as const) saveDrawings(server, user, kept, storage);
      storage.setItem('nb.openTabs', 'x');
    };
    fill();
    forgetDrawings({ server: 's', userId: 'ada' }, storage);
    assert.deepEqual([...storage.held.keys()].sort(), ['nb.openTabs', 'redcolumn.serverDrawings:s:bob', 'redcolumn.serverDrawings:t:ada']);
    fill();
    forgetDrawings({ server: 's' }, storage);
    assert.deepEqual([...storage.held.keys()].sort(), ['nb.openTabs', 'redcolumn.serverDrawings:t:ada']);
    forgetDrawings({}, storage);
    assert.deepEqual([...storage.held.keys()], ['nb.openTabs']);
  });

  it('keeps those still to be opened in their places while others are opened and closed', () => {
    // Nothing opened yet: nothing is lost.
    assert.deepEqual(nextDrawings(kept, new Set(['d1', 'd2', 'd3']), [], null), kept);
    // d1 and d3 are open; d2 could not be reached, and stays between them and in front.
    assert.deepEqual(nextDrawings(kept, new Set(['d2']), [drawing(1), drawing(3)], null), kept);
    // d3 closed, d4 opened and brought to the front.
    assert.deepEqual(nextDrawings(kept, new Set(['d2']), [drawing(1), drawing(4)], 'd4'), { drawings: [drawing(1), drawing(2), drawing(4)], front: 'd4' });
    // Nothing waiting: the tabs as they are, in their order.
    assert.deepEqual(nextDrawings(kept, new Set(), [drawing(3), drawing(1)], null), { drawings: [drawing(3), drawing(1)], front: null });
    assert.equal(nextDrawings(kept, new Set(), [], null), null);
    // One document open twice, as when two revisions are compared, is kept once.
    assert.deepEqual(nextDrawings(null, new Set(), [drawing(1), drawing(1)], 'd1'), { drawings: [drawing(1)], front: 'd1' });
  });
});

describe('what becomes of a kept drawing', () => {
  const rev = (id: string, processingStatus: string) => ({ id, processingStatus }) as DocumentSummary['revisions'][number];
  const documents = [{ id: 'd1', revisions: [rev('r1', 'ready'), rev('r2', 'ready'), rev('r3', 'processing')] }] as unknown as DocumentSummary[];
  const projects = [{ id: 'p1', role: 'reviewer' }];

  it('opens the newest revision the server has read', () => {
    assert.deepEqual(planDrawing(drawing(1), projects, documents, false), { projectId: 'p1', documentId: 'd1', revisionId: 'r2' });
  });

  it('is gone once the server says the project or the document is not theirs, and waits when only a saved copy says so', () => {
    assert.equal(planDrawing(drawing(1), [], documents, false), 'gone');
    assert.equal(planDrawing(drawing(1), [{ id: 'p1', role: null }], documents, false), 'gone');
    assert.equal(planDrawing(drawing(9), projects, documents, false), 'gone');
    assert.equal(planDrawing(drawing(1), [], documents, true), 'wait');
    assert.equal(planDrawing(drawing(9), projects, documents, true), 'wait');
    assert.equal(planDrawing(drawing(1), projects, [{ id: 'd1', revisions: [] }] as unknown as DocumentSummary[], false), 'wait');
  });
});
