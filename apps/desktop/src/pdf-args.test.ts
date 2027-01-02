import assert from 'node:assert/strict';
import test from 'node:test';
import { namesFile, pdfArguments, printArguments, staplerArguments } from './pdf-args.ts';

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

test('TIFF scans on the command line open too, in any case', () => {
  const found = pdfArguments(['electron', 'C:\\Scans\\a.tif', 'C:\\Scans\\b.TIFF', 'C:\\Scans\\c.tiff', 'C:\\Scans\\d.tif.txt'], () => true);
  assert.deepEqual(found, ['C:\\Scans\\a.tif', 'C:\\Scans\\b.TIFF', 'C:\\Scans\\c.tiff']);
});

test('a launch keeps a file that is not there, so the page can say so, but not a link', () => {
  const argv = ['redcolumn', '--flag', 'C:\\Gone\\A-101.pdf', '/Volumes/gone/b.pdf', 'redcolumn://markup?name=c.pdf', 'https://example.com/d.pdf'];
  assert.deepEqual(pdfArguments(argv, namesFile), ['C:\\Gone\\A-101.pdf', '/Volumes/gone/b.pdf']);
});

test('printArguments detects --print and --print-to with existing PDFs', () => {
  assert.equal(printArguments(['electron', 'C:\\Drawings\\A-101.pdf'], () => true), null);
  assert.equal(printArguments(['electron', '--print-to-pdf', 'C:\\Drawings\\A-101.pdf'], () => true), null);
  assert.deepEqual(
    printArguments(['redcolumn.exe', '--print', 'C:\\Drawings\\A-101.pdf', 'C:\\Drawings\\photo.png', 'C:\\Drawings\\missing.pdf'], (p) => !p.includes('missing')),
    { printer: null, files: ['C:\\Drawings\\A-101.pdf'] },
  );
  assert.deepEqual(
    printArguments(['redcolumn.exe', '--print-to', 'HP LaserJet Pro', 'C:\\Drawings\\A-101.pdf', 'C:\\Drawings\\A-102.PDF'], () => true),
    { printer: 'HP LaserJet Pro', files: ['C:\\Drawings\\A-101.pdf', 'C:\\Drawings\\A-102.PDF'] },
  );
  assert.deepEqual(
    printArguments(['redcolumn.exe', '--print-to=Microsoft Print to PDF', 'C:\\Drawings\\A-101.pdf'], () => true),
    { printer: 'Microsoft Print to PDF', files: ['C:\\Drawings\\A-101.pdf'] },
  );
  assert.deepEqual(
    printArguments(['redcolumn.exe', '--print-to', '', 'C:\\Drawings\\A-101.pdf'], () => true),
    { printer: null, files: ['C:\\Drawings\\A-101.pdf'] },
  );
  assert.deepEqual(
    printArguments(['redcolumn.exe', '--print', 'C:\\Drawings\\missing.pdf'], () => false),
    { printer: null, files: [] },
  );
});
