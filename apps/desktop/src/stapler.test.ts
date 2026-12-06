import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PathAllowlist } from './allowlist.ts';
import { OutputDirAllowlist, safePdfOutputPath, scanStaplerFolder, StaplerBatcher, writeStaplerOutput } from './stapler.ts';

test('OutputDirAllowlist hands out stable opaque tokens per directory', () => {
  const dirs = new OutputDirAllowlist('win32');
  const a = dirs.add('C:\\Projects\\SetA');
  const b = dirs.add('c:\\projects\\seta');
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(dirs.get(a), path.resolve('C:\\Projects\\SetA'));
  assert.equal(dirs.get('missing'), null);
});

test('safePdfOutputPath strips traversal and enforces .pdf', () => {
  const dir = path.resolve(os.tmpdir(), 'stapler-test-dir');
  assert.equal(safePdfOutputPath(dir, 'Combined'), path.join(dir, 'Combined.pdf'));
  assert.equal(safePdfOutputPath(dir, '..\\..\\evil.pdf'), path.join(dir, 'evil.pdf'));
  assert.equal(safePdfOutputPath(dir, '../../evil.pdf'), path.join(dir, 'evil.pdf'));
  assert.equal(safePdfOutputPath(dir, '   '), path.join(dir, 'Combined.pdf'));
});

test('scanStaplerFolder filters extensions and respects includeSubfolders', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-stapler-scan-'));
  try {
    await fs.writeFile(path.join(root, 'A-101.pdf'), '%PDF-1.4');
    await fs.writeFile(path.join(root, 'notes.txt'), 'ignore');
    await fs.writeFile(path.join(root, 'photo.png'), 'png');
    const sub = path.join(root, 'Sub');
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 'detail.dwg'), 'dwg');

    const allowlist = new PathAllowlist();
    const shallow = await scanStaplerFolder(allowlist, root, false);
    assert.deepEqual(
      shallow.map((f) => f.name),
      ['A-101.pdf', 'photo.png'],
    );
    for (const f of shallow) assert.ok(allowlist.get(f.token));

    const deep = await scanStaplerFolder(allowlist, root, true);
    assert.deepEqual(
      deep.map((f) => f.name),
      ['A-101.pdf', 'photo.png', 'detail.dwg'],
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('writeStaplerOutput writes into source folder or picked folder and allowlists output', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-stapler-out-'));
  const custom = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-stapler-custom-'));
  try {
    const srcFile = path.join(root, 'input.png');
    await fs.writeFile(srcFile, 'img');
    const allowlist = new PathAllowlist();
    const outputDirs = new OutputDirAllowlist();
    const srcToken = allowlist.add(srcFile);
    const dirToken = outputDirs.add(custom);

    const inSource = await writeStaplerOutput(allowlist, outputDirs, { kind: 'source', sourceToken: srcToken }, 'Merged', new Uint8Array([1, 2, 3]));
    assert.equal(inSource.name, 'Merged.pdf');
    assert.equal(allowlist.get(inSource.token), path.join(root, 'Merged.pdf'));
    assert.deepEqual(new Uint8Array(await fs.readFile(path.join(root, 'Merged.pdf'))), new Uint8Array([1, 2, 3]));

    const inCustom = await writeStaplerOutput(allowlist, outputDirs, { kind: 'dir', dirToken }, 'Custom.pdf', new Uint8Array([4, 5]));
    assert.equal(inCustom.name, 'Custom.pdf');
    assert.equal(allowlist.get(inCustom.token), path.join(custom, 'Custom.pdf'));
    assert.deepEqual(new Uint8Array(await fs.readFile(path.join(custom, 'Custom.pdf'))), new Uint8Array([4, 5]));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(custom, { recursive: true, force: true });
  }
});

test('StaplerBatcher coalesces rapid multi-select launches and separates modes', async () => {
  const batches: { mode: string; files: string[] }[] = [];
  const batcher = new StaplerBatcher((mode, files) => batches.push({ mode, files }), 30, 'win32');

  batcher.note('combine', ['C:\\A\\1.pdf']);
  batcher.note('combine', ['C:\\A\\2.png']);
  batcher.note('combine', ['c:\\a\\1.pdf']); // duplicate ignored
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.mode, 'combine');
  assert.deepEqual(batches[0]!.files, [path.resolve('C:\\A\\1.pdf'), path.resolve('C:\\A\\2.png')]);

  // Switching modes flushes the previous mode immediately.
  batcher.note('combine', ['C:\\A\\3.pdf']);
  batcher.note('convert', ['C:\\A\\4.dwg']);
  batcher.flush();
  assert.equal(batches.length, 3);
  assert.equal(batches[1]!.mode, 'combine');
  assert.equal(batches[2]!.mode, 'convert');
  batcher.dispose();
});
