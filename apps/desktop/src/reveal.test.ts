import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PathAllowlist } from './allowlist.ts';
import { copyPathByToken, revealFileByToken } from './reveal.ts';

test('revealFileByToken resolves a registered token for an existing file and reveals it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-reveal-'));
  const file = path.join(dir, 'A-101.pdf');
  try {
    await fs.writeFile(file, '%PDF-1.4\n');
    const allowlist = new PathAllowlist();
    const token = allowlist.add(file);
    const revealed: string[] = [];
    const ok = await revealFileByToken(allowlist, token, (p) => revealed.push(p));
    assert.equal(ok, true);
    assert.deepEqual(revealed, [path.resolve(file)]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('revealFileByToken refuses unknown tokens, raw paths, and non-strings', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-reveal-'));
  const file = path.join(dir, 'secret.pdf');
  try {
    await fs.writeFile(file, '%PDF-1.4\n');
    const allowlist = new PathAllowlist();
    const revealed: string[] = [];
    const show = (p: string) => revealed.push(p);

    // Unknown token
    assert.equal(await revealFileByToken(allowlist, '0'.repeat(64), show), false);
    // Raw file path (even though the file exists on disk)
    assert.equal(await revealFileByToken(allowlist, file, show), false);
    // Empty or non-string inputs
    assert.equal(await revealFileByToken(allowlist, '', show), false);
    assert.equal(await revealFileByToken(allowlist, null, show), false);
    assert.equal(await revealFileByToken(allowlist, undefined, show), false);
    assert.equal(await revealFileByToken(allowlist, 123, show), false);
    assert.deepEqual(revealed, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('revealFileByToken returns false when the allowlisted file no longer exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-reveal-'));
  const file = path.join(dir, 'gone.pdf');
  try {
    const allowlist = new PathAllowlist();
    const token = allowlist.add(file);
    const revealed: string[] = [];
    const ok = await revealFileByToken(allowlist, token, (p) => revealed.push(p));
    assert.equal(ok, false);
    assert.deepEqual(revealed, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('copyPathByToken writes the full path of a registered file, and nothing else', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-copy-path-'));
  // A space and an accent stay as they are: the text is the path itself, with no quotes or escapes.
  const file = path.join(dir, 'Plan é 01.pdf');
  try {
    await fs.writeFile(file, '%PDF-1.4\n');
    const allowlist = new PathAllowlist();
    const token = allowlist.add(file);
    const copied: string[] = [];
    assert.equal(await copyPathByToken(allowlist, token, async (text) => void copied.push(text)), true);
    assert.deepEqual(copied, [path.resolve(file)]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('copyPathByToken leaves the clipboard alone for unknown tokens, raw paths, non-strings and missing files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'redcolumn-copy-path-'));
  const file = path.join(dir, 'secret.pdf');
  try {
    await fs.writeFile(file, '%PDF-1.4\n');
    const allowlist = new PathAllowlist();
    const gone = allowlist.add(path.join(dir, 'gone.pdf'));
    const copied: string[] = [];
    for (const token of ['0'.repeat(64), file, '', null, undefined, 123, gone]) {
      assert.equal(await copyPathByToken(allowlist, token, async (text) => void copied.push(text)), false);
    }
    assert.deepEqual(copied, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('copyPathByToken rejects when the clipboard cannot be written, so the page can say so', async () => {
  const allowlist = new PathAllowlist();
  const token = allowlist.add(path.join(os.tmpdir(), 'A-101.pdf'));
  const refuse = () => Promise.reject(new Error('clipboard unavailable'));
  await assert.rejects(copyPathByToken(allowlist, token, refuse, async () => true), /clipboard unavailable/);
});
