import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStaplerJobs,
  dedupeOutputName,
  ensurePdfName,
  filterFolderFiles,
  isCombinableFileName,
  pdfNameForSource,
  sortStaplerSources,
  sourceTokenForOutput,
  type StaplerSource,
} from './stapler.ts';

test('isCombinableFileName accepts PDF, images and CAD drawings only', () => {
  for (const name of ['A101.pdf', 'photo.PNG', 'scan.jpeg', 'site.DWG', 'plan.dxf', 'img.webp', 'scan.bmp', 'anim.gif', 'sheet.tif', 'scan.TIFF']) {
    assert.equal(isCombinableFileName(name), true, name);
  }
  for (const name of ['model.ifc', 'notes.txt', 'spec.docx', 'archive.zip', 'scan.tif.txt', 'noext']) {
    assert.equal(isCombinableFileName(name), false, name);
  }
});

test('ensurePdfName cleans invalid characters and enforces .pdf suffix', () => {
  assert.equal(ensurePdfName('Set A'), 'Set A.pdf');
  assert.equal(ensurePdfName('Set A.PDF'), 'Set A.PDF');
  assert.equal(ensurePdfName('  /bad:name*?.pdf  '), 'bad name.pdf');
  assert.equal(ensurePdfName('   ', 'Fallback.pdf'), 'Fallback.pdf');
});

test('pdfNameForSource swaps source extension for .pdf', () => {
  assert.equal(pdfNameForSource('detail.dwg'), 'detail.pdf');
  assert.equal(pdfNameForSource('photo.jpeg'), 'photo.pdf');
  assert.equal(pdfNameForSource('A-101.pdf'), 'A-101.pdf');
  assert.equal(pdfNameForSource('drawing'), 'drawing.pdf');
});

test('dedupeOutputName numbers colliding names case-insensitively', () => {
  const used = new Set<string>();
  assert.equal(dedupeOutputName('plan.pdf', used), 'plan.pdf');
  assert.equal(dedupeOutputName('Plan.pdf', used), 'Plan (2).pdf');
  assert.equal(dedupeOutputName('plan.pdf', used), 'plan (3).pdf');
});

test('sortStaplerSources sorts naturally by name, type and modified time', () => {
  const items: StaplerSource[] = [
    { kind: 'token', token: '1', name: 'Sheet 10.pdf', mtimeMs: 200 },
    { kind: 'token', token: '2', name: 'Sheet 2.png', mtimeMs: 300 },
    { kind: 'token', token: '3', name: 'Sheet 1.dwg', mtimeMs: 100 },
  ];
  assert.deepEqual(
    sortStaplerSources(items, 'name-asc').map((s) => s.name),
    ['Sheet 1.dwg', 'Sheet 2.png', 'Sheet 10.pdf'],
  );
  assert.deepEqual(
    sortStaplerSources(items, 'name-desc').map((s) => s.name),
    ['Sheet 10.pdf', 'Sheet 2.png', 'Sheet 1.dwg'],
  );
  assert.deepEqual(
    sortStaplerSources(items, 'type-asc').map((s) => s.name),
    ['Sheet 1.dwg', 'Sheet 10.pdf', 'Sheet 2.png'],
  );
  assert.deepEqual(
    sortStaplerSources(items, 'mtime-desc').map((s) => s.name),
    ['Sheet 2.png', 'Sheet 10.pdf', 'Sheet 1.dwg'],
  );
  assert.deepEqual(
    sortStaplerSources(items, 'mtime-asc').map((s) => s.name),
    ['Sheet 1.dwg', 'Sheet 10.pdf', 'Sheet 2.png'],
  );
});

test('buildStaplerJobs creates one combined job or deduplicated per-document jobs', () => {
  const sources: StaplerSource[] = [
    { kind: 'token', token: 'a', name: 'plan.png' },
    { kind: 'token', token: 'b', name: 'plan.jpg' },
    { kind: 'token', token: 'c', name: 'site.dwg' },
  ];
  let id = 0;
  const single = buildStaplerJobs({
    sources,
    mode: 'single',
    singleName: 'Package',
    outputFolder: { kind: 'source' },
    nextId: () => `j${++id}`,
  });
  assert.equal(single.length, 1);
  assert.equal(single[0]!.outputName, 'Package.pdf');
  assert.equal(single[0]!.sources.length, 3);

  const perDoc = buildStaplerJobs({
    sources,
    mode: 'per-document',
    singleName: 'Ignored',
    outputFolder: { kind: 'source' },
    nextId: () => `j${++id}`,
  });
  assert.deepEqual(
    perDoc.map((j) => [j.outputName, j.sources.map((s) => s.name)]),
    [
      ['plan.pdf', ['plan.png']],
      ['plan (2).pdf', ['plan.jpg']],
      ['site.pdf', ['site.dwg']],
    ],
  );
});

test('sourceTokenForOutput returns the first desktop source token with a source folder', () => {
  assert.equal(sourceTokenForOutput([{ kind: 'open', id: '1', name: 'a.pdf' }]), null);
  assert.equal(
    sourceTokenForOutput([
      { kind: 'open', id: '1', name: 'a.pdf' },
      { kind: 'token', token: 'tok-1', name: 'b.pdf' },
      { kind: 'token', token: 'tok-2', name: 'c.pdf' },
    ]),
    'tok-1',
  );
});

test('filterFolderFiles respects supported extensions and includeSubfolders', () => {
  const entries = [
    { name: 'a.pdf', relativePath: 'Root/a.pdf' },
    { name: 'readme.txt', relativePath: 'Root/readme.txt' },
    { name: 'b.png', relativePath: 'Root/Sub/b.png' },
    { name: 'c.dwg', relativePath: 'Root/Sub/Deep/c.dwg' },
  ];
  assert.deepEqual(
    filterFolderFiles(entries, false).map((f) => f.name),
    ['a.pdf'],
  );
  assert.deepEqual(
    filterFolderFiles(entries, true).map((f) => f.name),
    ['a.pdf', 'b.png', 'c.dwg'],
  );
});
