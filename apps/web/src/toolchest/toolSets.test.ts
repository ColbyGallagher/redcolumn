import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup, ToolSet as RevuToolSet } from '@nb/markup';
import { fromRevu } from './toolSets.ts';

const part = (type: Markup['type'], subject?: string): Markup => ({
  id: '',
  type,
  pageIndex: 0,
  points: [
    [0, 0],
    [10, 10],
  ],
  style: { stroke: '#000000', fill: null, width: 1, opacity: 1 },
  ...(subject ? { subject } : {}),
  status: 'none',
  author: '',
  createdAt: 0,
  modifiedAt: 0,
});

test("an imported Revu tool keeps its layer, and a group's parts keep their own subjects", () => {
  const set: RevuToolSet = {
    id: 's',
    title: 'Grilles',
    importedAt: 0,
    items: [
      {
        id: 't',
        name: 'Supply grille',
        subject: 'Supply grille',
        type: 'rect',
        style: { stroke: '#000000', fill: '#0080ff', width: 0.5, opacity: 1 },
        revuType: 'Bluebeam.PDF.Annotations.AnnotationSquare',
        layer: 'Supply air',
        template: [part('rect', 'Supply grille'), part('ellipse', 'Swirl diffuser'), part('line')],
      },
    ],
  };
  const [tool] = fromRevu(set).set.items;
  assert.equal(tool!.layer, 'Supply air');
  // The swirl keeps the subject Revu gave it; the line, which has none, takes the tool's.
  assert.deepEqual(tool!.markups!.map((m) => m.subject), ['Supply grille', 'Swirl diffuser', 'Supply grille']);
});
