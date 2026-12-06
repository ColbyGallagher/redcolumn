import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfArguments, staplerArguments } from './pdf-args.ts';

test('pdf arguments keep existing pdf paths', () => {
  const found = pdfArguments(['electron', '--spike', 'C:\\Drawings\\A-101.pdf', 'missing.pdf', 'notes.txt'], (p) => p.endsWith('A-101.pdf'));
  assert.deepEqual(found, ['C:\\Drawings\\A-101.pdf']);
});

test('drawings on the command line open too', () => {
  const found = pdfArguments(['electron', 'C:\\Drawings\\site.DWG', 'C:\\Drawings\\survey.dxf', 'C:\\Drawings\\notes.dwt'], () => true);
  assert.deepEqual(found, ['C:\\Drawings\\site.DWG', 'C:\\Drawings\\survey.dxf']);
});

test('staplerArguments detects --combine and --convert with combinable files', () => {
  assert.equal(staplerArguments(['electron', 'C:\\Drawings\\A-101.pdf'], () => true), null);
  assert.deepEqual(
    staplerArguments(['electron', '--combine', 'C:\\Drawings\\A-101.pdf', 'C:\\Drawings\\photo.png', 'C:\\Drawings\\model.ifc', 'C:\\Drawings\\notes.txt'], () => true),
    { mode: 'combine', files: ['C:\\Drawings\\A-101.pdf', 'C:\\Drawings\\photo.png'] },
  );
  assert.deepEqual(
    staplerArguments(['electron', '--convert', 'C:\\Drawings\\site.dwg', 'C:\\Drawings\\missing.pdf'], (p) => !p.includes('missing')),
    { mode: 'convert', files: ['C:\\Drawings\\site.dwg'] },
  );
});
