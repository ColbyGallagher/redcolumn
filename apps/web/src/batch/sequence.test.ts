import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BatchCommand, BatchResult } from './commands.ts';
import { describeStep, forSaving, readSavedSequences, readSequencesFile, readStep, runSequence, SEQUENCE_FILE_FORMAT, sequencesFile, type Sequence, type StepRunner } from './sequence.ts';

let counter = 0;
const newId = () => `id${++counter}`;

const SIGN: BatchCommand = {
  kind: 'sign',
  sign: { idId: 'me', password: 'secret', reason: 'Approved', location: '', certify: 0, imageId: null, placement: 'bottomRight', page: 'first', timestampUrl: null, ltv: false },
};

test('readStep keeps good options and fills in missing ones with the Bulk dialog defaults', () => {
  assert.deepEqual(readStep({ kind: 'ocr', dpi: 300 }), { kind: 'ocr', dpi: 300 });
  // 250 dpi is not offered: the default, 200.
  assert.deepEqual(readStep({ kind: 'ocr', dpi: 250 }), { kind: 'ocr', dpi: 200 });
  assert.deepEqual(readStep({ kind: 'flatten' }), { kind: 'flatten', recovery: true });
  assert.deepEqual(readStep({ kind: 'reduce', quality: 5 }), { kind: 'reduce', recompress: true, quality: 0.95 });
  assert.deepEqual(readStep({ kind: 'stamp', stampId: 'approved', width: 10 }), { kind: 'stamp', stampId: 'approved', position: 'topRight', pages: 'first', width: 36 });
  assert.deepEqual(readStep({ kind: 'pageLabels', extra: 1 }), { kind: 'pageLabels' });
  assert.deepEqual(readStep({ kind: 'script', name: 'Blue', source: 'every markup\nset color blue' }), { kind: 'script', name: 'Blue', source: 'every markup\nset color blue' });
});

test('readStep refuses steps that cannot run', () => {
  assert.equal(readStep(null), null);
  assert.equal(readStep({ kind: 'format disk' }), null);
  assert.equal(readStep({ kind: 'stamp' }), null);
  assert.equal(readStep({ kind: 'sign', sign: {} }), null);
  assert.equal(readStep({ kind: 'script', source: '   ' }), null);
  assert.equal(readStep({ kind: 'pageSetup', size: { width: -1, height: 10 } }), null);
  assert.equal(readStep({ kind: 'headerFooter' }), null);
});

test('a Sign & Seal step never keeps its password, saved or read back', () => {
  const seq: Sequence = { id: 's', name: 'Issue', steps: [{ kind: 'flatten', recovery: false }, SIGN], keepRevisions: true };
  const saved = forSaving(seq);
  assert.equal((saved.steps[1] as Extract<BatchCommand, { kind: 'sign' }>).sign.password, '');
  // The sequence passed in is left as it was.
  assert.equal((seq.steps[1] as Extract<BatchCommand, { kind: 'sign' }>).sign.password, 'secret');
  assert.equal((readStep(SIGN) as Extract<BatchCommand, { kind: 'sign' }>).sign.password, '');
  assert.ok(!sequencesFile([seq]).includes('secret'));
});

test('sequences survive an export and import, given new ids', () => {
  const seqs: Sequence[] = [
    { id: 'a', name: 'Issue for bid', steps: [{ kind: 'ocr', dpi: 300 }, { kind: 'pageLabels' }, { kind: 'link' }, { kind: 'flatten', recovery: true }, { kind: 'download' }], keepRevisions: true },
    { id: 'b', name: 'Greyscale', steps: [{ kind: 'colour', mode: 'grayscale' }], keepRevisions: false },
  ];
  const text = sequencesFile(seqs);
  assert.equal(JSON.parse(text).format, SEQUENCE_FILE_FORMAT);
  const back = readSequencesFile(text, newId);
  assert.equal(back.dropped, 0);
  assert.deepEqual(
    back.sequences.map(({ id: _, ...rest }) => rest),
    seqs.map(({ id: _, ...rest }) => rest),
  );
  assert.ok(back.sequences.every((s) => s.id !== 'a' && s.id !== 'b'));
});

test('an import counts the steps it had to leave out, and refuses what is not a sequences file', () => {
  const text = JSON.stringify({ format: SEQUENCE_FILE_FORMAT, version: 1, sequences: [{ name: 'Mixed', steps: [{ kind: 'ocr', dpi: 150 }, { kind: 'teleport' }, { kind: 'stamp' }] }] });
  const { sequences, dropped } = readSequencesFile(text, newId);
  assert.equal(dropped, 2);
  assert.deepEqual(sequences[0]!.steps, [{ kind: 'ocr', dpi: 150 }]);
  // A single sequence on its own is read too.
  assert.equal(readSequencesFile(JSON.stringify({ name: 'One', steps: [{ kind: 'repair' }] }), newId).sequences[0]!.name, 'One');
  assert.throws(() => readSequencesFile('not json', newId), /not a sequences file/);
  assert.throws(() => readSequencesFile('{"format":"other"}', newId), /not a sequences file/);
  assert.throws(() => readSequencesFile(JSON.stringify({ format: SEQUENCE_FILE_FORMAT, sequences: [1, 'x'] }), newId), /not a sequences file/);
});

test('readSavedSequences drops what it cannot read', () => {
  assert.deepEqual(readSavedSequences(undefined, newId), []);
  const read = readSavedSequences([{ id: 'x', name: 'Kept', steps: [{ kind: 'repair' }], keepRevisions: false }, 'junk', { name: 'no steps' }], newId);
  assert.deepEqual(read, [{ id: 'x', name: 'Kept', steps: [{ kind: 'repair' }], keepRevisions: false }]);
});

test('describeStep', () => {
  assert.equal(describeStep({ kind: 'ocr', dpi: 300 }), 'OCR · 300 dpi');
  assert.equal(describeStep({ kind: 'link' }), 'Auto-Link Sheets');
  assert.equal(describeStep({ kind: 'stamp', stampId: 's1', position: 'center', pages: 'all', width: 100 }, { stamp: (id) => (id === 's1' ? 'Approved' : undefined) }), 'Apply Stamp · Approved');
  assert.equal(describeStep({ kind: 'script', name: 'Blue clouds', source: 'every markup' }), 'Run Script · Blue clouds');
});

const FILES = [
  { id: 'f1', name: 'A.pdf' },
  { id: 'f2', name: 'B.pdf' },
  { id: 'f3', name: 'C.pdf' },
];

const ctx = (abort = new AbortController(), progress: [number, number, string?][] = []) => ({ signal: abort.signal, progress: (d: number, t: number, s?: string) => void progress.push([d, t, s]) });

/** A runner that succeeds on every file except `failOn` (step kind → file ids), recording what it was asked. */
function runner(failOn: Record<string, string[]> = {}) {
  const calls: [string, string[]][] = [];
  const run: StepRunner = async (step, ids, onResult) => {
    calls.push([step.kind, ids]);
    for (const id of ids) {
      const bad = failOn[step.kind]?.includes(id);
      onResult({ fileId: id, name: id, ok: !bad, message: bad ? 'broken' : `${step.kind} ok` });
    }
  };
  return { calls, run };
}

test('each step runs on every file in turn, and the log has each file’s result for each step', async () => {
  const { calls, run } = runner();
  const log = await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'link' }], FILES, run, ctx());
  assert.deepEqual(calls, [
    ['ocr', ['f1', 'f2', 'f3']],
    ['link', ['f1', 'f2', 'f3']],
  ]);
  assert.equal(log.cancelled, false);
  assert.deepEqual(log.files[0], {
    fileId: 'f1',
    name: 'A.pdf',
    outcome: 'done',
    steps: [
      { step: 0, ok: true, message: 'ocr ok' },
      { step: 1, ok: true, message: 'link ok' },
    ],
  });
});

test('a file a step fails on is left out of the later steps; the others go on', async () => {
  const { calls, run } = runner({ ocr: ['f2'] });
  const log = await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'flatten', recovery: true }, { kind: 'download' }], FILES, run, ctx());
  assert.deepEqual(calls, [
    ['ocr', ['f1', 'f2', 'f3']],
    ['flatten', ['f1', 'f3']],
    ['download', ['f1', 'f3']],
  ]);
  assert.deepEqual(
    log.files.map((f) => [f.name, f.outcome, f.steps.length]),
    [
      ['A.pdf', 'done', 3],
      ['B.pdf', 'failed', 1],
      ['C.pdf', 'done', 3],
    ],
  );
});

test('a step that fails as a whole fails every file it had not reported, and stops there when none are left', async () => {
  const calls: string[] = [];
  const run: StepRunner = async (step, ids, onResult) => {
    calls.push(step.kind);
    if (step.kind === 'stamp') {
      onResult({ fileId: ids[0]!, name: '', ok: true, message: 'stamped' });
      throw new Error('That stamp is no longer in the library');
    }
    for (const id of ids) onResult({ fileId: id, name: id, ok: true, message: 'ok' });
  };
  const log = await runSequence([{ kind: 'stamp', stampId: 'x', position: 'center', pages: 'first', width: 100 }, { kind: 'flatten', recovery: true }], FILES, run, ctx());
  assert.deepEqual(
    log.files.map((f) => [f.outcome, f.steps.map((s) => s.message)]),
    [
      ['done', ['stamped', 'ok']],
      ['failed', ['That stamp is no longer in the library']],
      ['failed', ['That stamp is no longer in the library']],
    ],
  );
  assert.deepEqual(calls, ['stamp', 'flatten']);

  // Every file failed at the first step: the second never runs.
  const second = runner({ ocr: ['f1', 'f2', 'f3'] });
  await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'flatten', recovery: true }], FILES, second.run, ctx());
  assert.deepEqual(second.calls, [['ocr', ['f1', 'f2', 'f3']]]);
});

test('Cancel stops the sequence: what was done is kept and said, files not finished are marked stopped', async () => {
  const abort = new AbortController();
  const calls: string[] = [];
  const run: StepRunner = async (step, ids, onResult, c) => {
    calls.push(step.kind);
    onResult({ fileId: ids[0]!, name: '', ok: true, message: `${step.kind} done` });
    // Cancelled after the first file of the second step.
    if (step.kind === 'flatten') {
      abort.abort();
      if (c.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    }
    for (const id of ids.slice(1)) onResult({ fileId: id, name: '', ok: true, message: `${step.kind} done` });
  };
  const log = await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'flatten', recovery: true }, { kind: 'download' }], FILES, run, ctx(abort));
  assert.deepEqual(calls, ['ocr', 'flatten']);
  assert.equal(log.cancelled, true);
  assert.deepEqual(
    log.files.map((f) => [f.outcome, f.steps.map((s) => s.message)]),
    [
      ['stopped', ['ocr done', 'flatten done']],
      ['stopped', ['ocr done']],
      ['stopped', ['ocr done']],
    ],
  );
});

test('progress is the steps’ together: step k of n covers k/n to (k+1)/n', async () => {
  const progress: [number, number, string?][] = [];
  const run: StepRunner = async (_step, ids, onResult, c) => {
    c.progress(1, 2, 'B.pdf');
    for (const id of ids) onResult({ fileId: id, name: id, ok: true, message: '' });
  };
  await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'repair' }], FILES.slice(0, 2), run, ctx(undefined, progress));
  // Each step starts at its own beginning (0 of its part), then reports half way through itself.
  assert.deepEqual(progress, [
    [0, 2000, 'Step 1 of 2: OCR'],
    [500, 2000, 'Step 1 of 2: OCR · B.pdf'],
    [1000, 2000, 'Step 2 of 2: Repair'],
    [1500, 2000, 'Step 2 of 2: Repair · B.pdf'],
  ]);
});

test('onLog hears the log after each result', async () => {
  const { run } = runner();
  const seen: number[] = [];
  const results: BatchResult[] = [];
  await runSequence([{ kind: 'repair' }], FILES.slice(0, 2), async (s, ids, onResult, c) => run(s, ids, (r) => (results.push(r), onResult(r)), c), ctx(), (log) => seen.push(log.files.reduce((n, f) => n + f.steps.length, 0)));
  assert.deepEqual(seen, [1, 2, 2]);
  assert.equal(results.length, 2);
});
