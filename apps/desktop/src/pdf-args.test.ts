import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfArguments } from './pdf-args.ts';

test('pdf arguments keep existing pdf paths', () => {
  const found = pdfArguments(['electron', '--spike', 'C:\\Drawings\\A-101.pdf', 'missing.pdf', 'notes.txt'], (p) => p.endsWith('A-101.pdf'));
  assert.deepEqual(found, ['C:\\Drawings\\A-101.pdf']);
});

test('drawings on the command line open too', () => {
  const found = pdfArguments(['electron', 'C:\\Drawings\\site.DWG', 'C:\\Drawings\\survey.dxf', 'C:\\Drawings\\notes.dwt'], () => true);
  assert.deepEqual(found, ['C:\\Drawings\\site.DWG', 'C:\\Drawings\\survey.dxf']);
});

test('TIFF scans on the command line open too, in any case', () => {
  const found = pdfArguments(['electron', 'C:\Scans\a.tif', 'C:\Scans\b.TIFF', 'C:\Scans\c.tiff', 'C:\Scans\d.tif.txt'], () => true);
  assert.deepEqual(found, ['C:\Scans\a.tif', 'C:\Scans\b.TIFF', 'C:\Scans\c.tiff']);
});
