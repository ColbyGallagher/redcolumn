import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { LocalDiskBlobStore } from './blobStore.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const PDF = Buffer.from('%PDF-1.7 fictional sheet uploaded again\n');
const SHA = createHash('sha256').update(PDF).digest('hex');

/** A store that already has a file at the PDF's place, which a rename over it is refused `times` times. */
async function held(t: TestContext, existing: Buffer | string, times = Infinity) {
  const root = makeTempDir('rc-blob-');
  t.after(() => removeTempDir(root));
  let left = times;
  const store = new LocalDiskBlobStore(root, {
    rename: async (from, to) => {
      if (left-- > 0) throw Object.assign(new Error('held open'), { code: 'EPERM' });
      return rename(from, to);
    },
  });
  const path = join(root, 'projects', 'proj', SHA);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, existing);
  const uploads = () => readdir(join(root, 'uploads', 'proj'));
  return { store, path, uploads };
}

describe('putting a file where one already is, and cannot be replaced', () => {
  it('takes the one there when it is the same file', async (t) => {
    const { store, path, uploads } = await held(t, PDF);
    assert.equal((await store.put('proj', PDF)).sha256, SHA);
    assert.deepEqual(await readFile(path), PDF);
    assert.deepEqual(await uploads(), []);
  });

  it('replaces a damaged one once it is let go', async (t) => {
    const { store, path, uploads } = await held(t, 'damaged', 2);
    await store.put('proj', PDF);
    assert.deepEqual(await readFile(path), PDF);
    assert.deepEqual(await uploads(), []);
  });

  it('fails, and does not say a damaged one is the upload', async (t) => {
    const { store, path, uploads } = await held(t, 'damaged');
    await assert.rejects(store.put('proj', PDF), { code: 'EPERM' });
    assert.equal(await readFile(path, 'utf8'), 'damaged');
    assert.deepEqual(await uploads(), []);
  });

  it('keeps what was uploaded in parts, so that finishing it can be tried again', async (t) => {
    const { store, uploads } = await held(t, 'damaged');
    const uploadId = 'upload-one';
    await store.createUpload('proj', uploadId);
    await store.appendChunk('proj', uploadId, 0, PDF);
    await assert.rejects(store.finalizeUpload('proj', uploadId, SHA, PDF.length), { code: 'EPERM' });
    assert.deepEqual(await uploads(), [`${uploadId}.part`]);
  });
});
