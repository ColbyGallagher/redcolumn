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

test('a step that fails making its output after the last file fails every file it had reported as done', async () => {
  for (const step of [{ kind: 'download' }, { kind: 'summary', format: 'pdf' }, { kind: 'print', content: 'all' }, { kind: 'split', by: 'count', count: 1, maxMb: 10, naming: { mode: 'suffix', pattern: 'Part-#' } }] as BatchCommand[]) {
    const calls: string[] = [];
    const run: StepRunner = async (s, ids, onResult) => {
      calls.push(s.kind);
      for (const id of ids) onResult({ fileId: id, name: id, ok: true, message: 'ok' });
      if (s.kind === step.kind) throw new Error('Out of memory');
    };
    const log = await runSequence([step, { kind: 'repair' }], FILES.slice(0, 2), run, ctx());
    assert.deepEqual(
      log.files.map((f) => [f.outcome, f.steps]),
      [0, 1].map(() => ['failed', [{ step: 0, ok: false, message: 'Out of memory' }]]),
      step.kind,
    );
    // Nothing is left to run the next step on.
    assert.deepEqual(calls, [step.kind]);
  }
});

test('Cancel before an output step ends leaves none of its files marked done', async () => {
  const run: StepRunner = async (_s, ids, onResult) => {
    onResult({ fileId: ids[0]!, name: '', ok: true, message: 'ok' });
    throw new DOMException('Cancelled', 'AbortError');
  };
  const log = await runSequence([{ kind: 'download' }], FILES.slice(0, 2), run, ctx());
  assert.deepEqual(
    log.files.map((f) => [f.outcome, f.steps]),
    [
      ['stopped', []],
      ['stopped', []],
    ],
  );
});

test('describeStep shows the host a Sign & Seal step takes its time stamps from', () => {
  const sign = (SIGN as Extract<BatchCommand, { kind: 'sign' }>).sign;
  assert.equal(describeStep({ kind: 'sign', sign: { ...sign, timestampUrl: 'https://tsa.example:8080/ts' } }), 'Sign & Seal · time stamp from tsa.example:8080');
  assert.equal(describeStep(SIGN), 'Sign & Seal');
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

test('readStep colour replace: colours must be #rrggbb and tolerance is 0 to 1', () => {
  const mode = (m: unknown) => (readStep({ kind: 'colour', mode: m }) as Extract<BatchCommand, { kind: 'colour' }>).mode;
  assert.deepEqual(mode({ replace: '#FF0000', with: '#0000ff', tolerance: 0.2 }), { replace: '#FF0000', with: '#0000ff', tolerance: 0.2 });
  // A tolerance of 10 would replace every colour: clamped to 1; negative to 0; not a number to 0.
  assert.deepEqual(mode({ replace: '#ff0000', with: '#0000ff', tolerance: 10 }), { replace: '#ff0000', with: '#0000ff', tolerance: 1 });
  assert.deepEqual(mode({ replace: '#ff0000', with: '#0000ff', tolerance: -3 }), { replace: '#ff0000', with: '#0000ff', tolerance: 0 });
  assert.deepEqual(mode({ replace: '#ff0000', with: '#0000ff', tolerance: 'x' }), { replace: '#ff0000', with: '#0000ff', tolerance: 0 });
  // Anything that is not a hex colour would read as black: back to greyscale.
  for (const bad of ['', 'red', '#fff', '#gggggg', 'ff0000']) {
    assert.equal(mode({ replace: bad, with: '#0000ff', tolerance: 0 }), 'grayscale');
    assert.equal(mode({ replace: '#ff0000', with: bad, tolerance: 0 }), 'grayscale');
  }
  assert.equal(mode('black'), 'black');
  assert.equal(mode(undefined), 'grayscale');
});

test('readStep pageSetup: finite sizes within 1 to 14400 pt only', () => {
  assert.deepEqual(readStep({ kind: 'pageSetup', size: { width: 595, height: 842 } }), { kind: 'pageSetup', size: { width: 595, height: 842 }, fit: true });
  assert.deepEqual(readStep({ kind: 'pageSetup', size: { width: 1, height: 14400 }, fit: false }), { kind: 'pageSetup', size: { width: 1, height: 14400 }, fit: false });
  for (const [width, height] of [[1e308, 10], [10, 1e308], [Infinity, 10], [10, NaN], [0.5, 10], [10, 14401], [0, 10]]) {
    assert.equal(readStep({ kind: 'pageSetup', size: { width, height } }), null, `${width} x ${height}`);
  }
});

test('readStep headerFooter, crop and split keep good options and default the rest', () => {
  assert.deepEqual(readStep({ kind: 'headerFooter', spec: { text: { footerCenter: 'Page', headerLeft: 5 }, fontSize: 500, color: 'red', font: 'Comic', margin: { top: -4 }, bates: { start: 2.6, digits: 99 }, startPage: 3 } }), {
    kind: 'headerFooter',
    spec: {
      text: { footerCenter: 'Page' },
      fontSize: 72,
      color: '#000000',
      font: 'Helvetica',
      margin: { top: 0, bottom: 36, left: 36, right: 36 },
      bates: { start: 3, digits: 12, prefix: '', suffix: '' },
      startPage: 3,
    },
  });
  assert.deepEqual(readStep({ kind: 'crop', margins: { top: 10, right: -1, bottom: 'x', left: 1e9 } }), { kind: 'crop', margins: { top: 10, right: 0, bottom: 36, left: 1e4 } });
  assert.deepEqual(readStep({ kind: 'crop' }), { kind: 'crop', margins: { top: 36, right: 36, bottom: 36, left: 36 } });
  assert.deepEqual(readStep({ kind: 'split', by: 'size', count: 0, maxMb: 0, naming: { mode: 'prefix', pattern: 5 } }), { kind: 'split', by: 'size', count: 1, maxMb: 0.1, naming: { mode: 'prefix', pattern: 'Part-#' } });
  assert.deepEqual(readStep({ kind: 'split', by: 'nonsense' }), { kind: 'split', by: 'count', count: 1, maxMb: 10, naming: { mode: 'suffix', pattern: 'Part-#' } });
});

test('readStep sign: a timestamp URL must be http(s), and LTV needs one', () => {
  const sign = (extra: Record<string, unknown>) => (readStep({ kind: 'sign', sign: { idId: 'me', ...extra } }) as Extract<BatchCommand, { kind: 'sign' }>).sign;
  assert.deepEqual([sign({ timestampUrl: 'https://tsa.example/ts', ltv: true }).timestampUrl, sign({ timestampUrl: 'https://tsa.example/ts', ltv: true }).ltv], ['https://tsa.example/ts', true]);
  assert.equal(sign({ timestampUrl: 'https://tsa.example/ts' }).ltv, false);
  assert.deepEqual([sign({ timestampUrl: 'file:///etc/passwd', ltv: true }).timestampUrl, sign({ timestampUrl: 'file:///etc/passwd', ltv: true }).ltv], [null, false]);
  assert.equal(sign({ ltv: true }).ltv, false);
});

test('an AbortError from a step counts as Cancel even when the outer signal was not aborted', async () => {
  const run: StepRunner = async (step, ids, onResult) => {
    onResult({ fileId: ids[0]!, name: '', ok: true, message: `${step.kind} done` });
    if (step.kind === 'ocr') throw new DOMException('Cancelled', 'AbortError');
  };
  const calls: string[] = [];
  const log = await runSequence([{ kind: 'ocr', dpi: 200 }, { kind: 'flatten', recovery: true }], FILES, async (s, ids, r, c) => (calls.push(s.kind), run(s, ids, r, c)), ctx());
  assert.deepEqual(calls, ['ocr']);
  assert.equal(log.cancelled, true);
  assert.deepEqual(log.files.map((f) => f.outcome), ['stopped', 'stopped', 'stopped']);
});
