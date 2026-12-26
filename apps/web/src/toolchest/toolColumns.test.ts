import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanToolDetailColumns,
  isDefaultToolColumns,
  isToolColumnVisible,
  MAX_TOOL_COL_WIDTH,
  MIN_TOOL_COL_WIDTH,
  resetToolColumnWidth,
  setToolColumnWidth,
  toggleToolColumn,
  toolDetailGridStyle,
  visibleToolColumns,
} from './toolColumns.ts';

test('toggling Comment and Label updates visible columns while keeping Subject always shown', () => {
  assert.deepEqual(visibleToolColumns(undefined), ['subject', 'comment', 'label']);
  assert.equal(isDefaultToolColumns(undefined), true);

  const noComment = toggleToolColumn(undefined, 'comment');
  assert.deepEqual(noComment, { hidden: ['comment'] });
  assert.equal(isToolColumnVisible(noComment, 'comment'), false);
  assert.equal(isToolColumnVisible(noComment, 'label'), true);
  assert.deepEqual(visibleToolColumns(noComment), ['subject', 'label']);
  assert.equal(isDefaultToolColumns(noComment), false);

  const subjectOnly = toggleToolColumn(noComment, 'label');
  assert.deepEqual(subjectOnly, { hidden: ['comment', 'label'] });
  assert.deepEqual(visibleToolColumns(subjectOnly), ['subject']);

  const backToDefault = toggleToolColumn(noComment, 'comment');
  assert.equal(backToDefault, undefined);
  assert.equal(isDefaultToolColumns(backToDefault), true);
});

test('column widths clamp to bounds, persist across hide/show, and reset cleanly', () => {
  const wide = setToolColumnWidth(undefined, 'subject', 180.4);
  assert.deepEqual(wide, { widths: { subject: 180 } });

  const tooSmall = setToolColumnWidth(undefined, 'subject', 10);
  assert.deepEqual(tooSmall, { widths: { subject: MIN_TOOL_COL_WIDTH.subject } });

  const tooBig = setToolColumnWidth(undefined, 'comment', 9999);
  assert.deepEqual(tooBig, { widths: { comment: MAX_TOOL_COL_WIDTH } });

  const hidden = toggleToolColumn({ widths: { comment: 90 } }, 'comment');
  assert.deepEqual(hidden, { hidden: ['comment'], widths: { comment: 90 } });
  assert.deepEqual(toggleToolColumn(hidden, 'comment'), { widths: { comment: 90 } });

  const two = setToolColumnWidth(wide, 'comment', 95);
  assert.deepEqual(resetToolColumnWidth(two, 'subject'), { widths: { comment: 95 } });
  assert.equal(resetToolColumnWidth(wide, 'subject'), undefined);
});

test('toolDetailGridStyle gives hidden column space to remaining columns and computes pixel tracks when resized', () => {
  assert.deepEqual(toolDetailGridStyle(undefined), { columns: '1.3fr 1fr 1fr', minWidth: null });
  assert.deepEqual(toolDetailGridStyle({ hidden: ['comment'] }), { columns: '1.3fr 1fr', minWidth: null });
  assert.deepEqual(toolDetailGridStyle({ hidden: ['comment', 'label'] }), { columns: '1fr', minWidth: null });

  // A saved width on a hidden column does not force fixed tracks while that column is hidden.
  assert.deepEqual(toolDetailGridStyle({ hidden: ['comment'], widths: { comment: 90 } }), {
    columns: '1.3fr 1fr',
    minWidth: null,
  });

  // Resizing Subject keeps Comment and Label flexible down to their minimum widths.
  assert.deepEqual(toolDetailGridStyle({ widths: { subject: 200 } }), {
    columns: '200px minmax(40px, 1fr) minmax(40px, 1fr)',
    minWidth: 342,
  });

  // Resizing Subject when it is the only visible column uses its dragged pixel width.
  assert.deepEqual(toolDetailGridStyle({ hidden: ['comment', 'label'], widths: { subject: 240 } }), {
    columns: '240px',
    minWidth: 290,
  });
});

test('cleanToolDetailColumns drops invalid entries and clamps saved widths', () => {
  assert.equal(cleanToolDetailColumns(null), undefined);
  assert.equal(cleanToolDetailColumns({ hidden: ['subject', 'unknown'], widths: { subject: -5, comment: Number.NaN } }), undefined);
  assert.deepEqual(
    cleanToolDetailColumns({
      hidden: ['comment', 'comment', 'bogus'],
      widths: { subject: 30, label: 150.6, bogus: 99 },
    }),
    {
      hidden: ['comment'],
      widths: { subject: MIN_TOOL_COL_WIDTH.subject, label: 151 },
    },
  );
});
