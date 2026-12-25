import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BackupError } from './backup-error';
import {
  backupKeys, buildRepoFile, CHUNK_BYTES, fileHeader, HEADER_BYTES, opener, parseRepoFile, repoFileMatches,
  sealedSize, sealer, unwrapBackupKey, type BackupKeys, type FileType,
} from './backup-format';
import { recoveryKeyGroups } from './recovery-key';

const testDir = fileURLToPath(new URL('../../test/', import.meta.url));
const vectorText = readFileSync(join(testDir, 'backup-vectors.json'), 'utf8').replace(/\r\n/g, '\n');
const v = JSON.parse(vectorText);
const hex = (s: string) => Buffer.from(s, 'hex');
const sha = (b: Buffer) => createHash('sha256').update(b).digest();
const keys = backupKeys(hex(v.backupKey), hex(v.repoId));
const code = (want: string) => (err: unknown) => err instanceof BackupError && err.code === want && err.message === want;

/** A whole sealed file from content. */
function seal(k: BackupKeys, type: FileType, name: string, content: Buffer, salt = hex(v.fileSalt)): Buffer {
  const s = sealer(k, type, name, salt);
  const count = Math.max(1, Math.ceil(content.length / CHUNK_BYTES));
  const chunks = Array.from({ length: count }, (_, i) => s.seal(content.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES), i, i === count - 1));
  return Buffer.concat([s.header, ...chunks]);
}

/** Opens a whole sealed file, taking the last chunk to be the one that ends it. */
function open(k: BackupKeys, type: FileType, name: string, file: Buffer): Buffer {
  const o = opener(k, type, name, file.subarray(0, HEADER_BYTES));
  const out: Buffer[] = [];
  let at = HEADER_BYTES;
  for (let i = 0; i === 0 || at < file.length; i++) {
    const next = Math.min(file.length, at + CHUNK_BYTES + 16);
    out.push(o(file.subarray(at, next), i, next === file.length));
    at = next;
  }
  return Buffer.concat(out);
}

const long = Buffer.from(Array.from({ length: 2 * CHUNK_BYTES + 3 }, (_, i) => i % 251));
const longName = v.objects.threeChunks.name;
const sealedLong = seal(keys, 'object', longName, long);
const STORED = CHUNK_BYTES + 16;
const chunk = (file: Buffer, i: number) => file.subarray(HEADER_BYTES + i * STORED, HEADER_BYTES + (i + 1) * STORED);

test('the vectors are what the independent script makes', () => {
  const made = execFileSync(process.execPath, [join(testDir, 'make-backup-vectors.mjs')], { encoding: 'utf8', maxBuffer: 1 << 20 });
  assert.equal(made, vectorText);
});

test('object names and sealed files match the vectors', () => {
  const content = hex(v.objects.text.content);
  assert.equal(keys.objectName(sha(content)), v.objects.text.name);
  assert.equal(seal(keys, 'object', v.objects.text.name, content).toString('hex'), v.objects.text.sealed);
  assert.equal(keys.objectName(sha(Buffer.alloc(0))), v.objects.empty.name);
  assert.equal(seal(keys, 'object', v.objects.empty.name, Buffer.alloc(0)).toString('hex'), v.objects.empty.sealed);
  assert.equal(keys.objectName(sha(long)), longName);
  assert.equal(sealedLong.length, v.objects.threeChunks.sealedLength);
  assert.equal(sha(sealedLong).toString('hex'), v.objects.threeChunks.sealedSha256);
  assert.equal(seal(keys, 'snapshot', v.snapshot.name, Buffer.from(v.snapshot.content)).toString('hex'), v.snapshot.sealed);

  assert.equal(open(keys, 'object', v.objects.text.name, hex(v.objects.text.sealed)).toString('hex'), v.objects.text.content);
  assert.equal(open(keys, 'object', v.objects.empty.name, hex(v.objects.empty.sealed)).length, 0);
  assert.ok(open(keys, 'object', longName, sealedLong).equals(long));
});

test('sealedSize is the exact length, with one chunk for empty content', () => {
  for (const [plain, chunks] of [[0, 1], [1, 1], [CHUNK_BYTES, 1], [CHUNK_BYTES + 1, 2], [2 * CHUNK_BYTES, 2]] as const) {
    assert.equal(sealedSize(plain), HEADER_BYTES + plain + 16 * chunks);
  }
});

test('repo.json matches the vectors, and either key opens it', () => {
  const randoms = [hex(v.wrapSalt), hex(v.wrapNonce)];
  const text = buildRepoFile(hex(v.backupKey), hex(v.recoveryKey), hex(v.repoId), () => randoms.shift()!);
  assert.equal(text, v.repoFile);
  const file = parseRepoFile(v.repoFile);
  assert.ok(repoFileMatches(file, hex(v.backupKey)));
  assert.equal(unwrapBackupKey(file, hex(v.recoveryKey)).toString('hex'), v.backupKey);
  assert.equal(recoveryKeyGroups(hex(v.recoveryKey)).join('-'), v.recoveryKeyShown);
});

test('a chunk that was changed, moved, repeated, removed or added does not open', () => {
  const header = sealedLong.subarray(0, HEADER_BYTES);
  const tail = sealedLong.subarray(HEADER_BYTES + 2 * STORED);
  const flipped = Buffer.from(sealedLong);
  flipped[HEADER_BYTES + STORED + 7]! ^= 1;
  const cases: Record<string, Buffer> = {
    flipped,
    swapped: Buffer.concat([header, chunk(sealedLong, 1), chunk(sealedLong, 0), tail]),
    repeated: Buffer.concat([header, chunk(sealedLong, 0), chunk(sealedLong, 0), tail]),
    'middle removed': Buffer.concat([header, chunk(sealedLong, 0), tail]),
    'last removed': sealedLong.subarray(0, HEADER_BYTES + 2 * STORED),
    'cut inside': sealedLong.subarray(0, sealedLong.length - 1),
    'byte added': Buffer.concat([sealedLong, Buffer.from([0])]),
    'chunk added': Buffer.concat([sealedLong, chunk(sealedLong, 0)]),
    'header only': header,
  };
  for (const [name, file] of Object.entries(cases)) {
    assert.throws(() => open(keys, 'object', longName, file), code('damaged'), name);
  }
});

test('the last-chunk flag alone tells a file cut at a chunk boundary', () => {
  const o = opener(keys, 'object', longName, sealedLong.subarray(0, HEADER_BYTES));
  assert.throws(() => o(chunk(sealedLong, 1), 1, true), code('damaged'));
  assert.equal(o(chunk(sealedLong, 1), 1, false).length, CHUNK_BYTES);
});

test('a file does not open under another name, type, repository or key', () => {
  const file = hex(v.objects.text.sealed);
  const name = v.objects.text.name;
  assert.throws(() => open(keys, 'object', v.objects.empty.name, file), code('damaged'));
  assert.throws(() => open(keys, 'snapshot', name, file), code('damaged'));
  assert.throws(() => open(backupKeys(hex(v.backupKey), Buffer.alloc(16, 9)), 'object', name, file), code('damaged'));
  assert.throws(() => open(backupKeys(Buffer.alloc(32, 9), hex(v.repoId)), 'object', name, file), code('damaged'));
  // The type byte is authenticated, not only compared.
  const retyped = Buffer.from(file);
  retyped[5] = 2;
  assert.throws(() => open(keys, 'snapshot', name, retyped), code('damaged'));
});

test('a changed version is refused: higher as newer, lower as damaged', () => {
  const file = hex(v.objects.text.sealed);
  const at = (version: number) => {
    const copy = Buffer.from(file);
    copy[4] = version;
    return () => open(keys, 'object', v.objects.text.name, copy);
  };
  assert.throws(at(2), code('newer_version'));
  assert.throws(at(0), code('damaged'));
  assert.deepEqual(fileHeader('object', hex(v.fileSalt)).subarray(0, 6), Buffer.from('RCBK\x01\x01'));
  const repo = JSON.parse(v.repoFile);
  assert.throws(() => parseRepoFile(JSON.stringify({ ...repo, version: 2 })), code('newer_version'));
  assert.throws(() => parseRepoFile(JSON.stringify({ ...repo, version: 0 })), code('damaged'));
});

test('a changed, short or foreign repo.json is refused', () => {
  const repo = JSON.parse(v.repoFile);
  const other = (value: string) => (value[0] === '0' ? '1' : '0') + value.slice(1);
  // With the checksum made to fit, as only someone who meant to change it would.
  const resigned = (file: typeof repo) => {
    const signed = `1:${file.repoId}:${file.kdf}:${file.wrapSalt}:${file.wrappedKey}`;
    return JSON.stringify({ ...file, sha256: createHash('sha256').update(signed).digest('hex') });
  };
  assert.equal(resigned(repo), JSON.stringify(repo));
  for (const field of ['repoId', 'wrapSalt', 'wrappedKey', 'mac', 'sha256']) {
    // Damage: told by the checksum (the MAC is not under it, and is told by the key).
    if (field !== 'mac') {
      assert.throws(() => parseRepoFile(JSON.stringify({ ...repo, [field]: other(repo[field]) })), code('damaged'), field);
    }
    if (field === 'sha256') continue;
    const changed = parseRepoFile(resigned({ ...repo, [field]: other(repo[field]) }));
    assert.equal(repoFileMatches(changed, hex(v.backupKey)), false, field);
    assert.throws(() => unwrapBackupKey(changed, hex(v.recoveryKey)), BackupError, field);
    assert.throws(() => parseRepoFile(JSON.stringify({ ...repo, [field]: repo[field].slice(2) })), code('damaged'), field);
  }
  for (const text of ['', 'null', '[]', '{}', '{"version":1', JSON.stringify({ ...repo, kdf: 'none' })]) {
    assert.throws(() => parseRepoFile(text), code('damaged'), text);
  }
  assert.equal(repoFileMatches(parseRepoFile(v.repoFile), Buffer.alloc(32, 9)), false);
  assert.throws(() => unwrapBackupKey(parseRepoFile(v.repoFile), Buffer.alloc(20, 9)), code('wrong_recovery_key'));
});

test('keys of the wrong length are refused', () => {
  for (const bytes of [0, 16, 19, 21, 32]) {
    assert.throws(
      () => buildRepoFile(hex(v.backupKey), Buffer.alloc(bytes, 1), hex(v.repoId), (n) => Buffer.alloc(n)),
      code('wrong_recovery_key'),
      `a recovery key of ${bytes} bytes`,
    );
  }
  assert.throws(() => backupKeys(Buffer.alloc(16), hex(v.repoId)), code('wrong_key'));
  assert.throws(() => buildRepoFile(Buffer.alloc(16), hex(v.recoveryKey), hex(v.repoId), (n) => Buffer.alloc(n)), code('wrong_key'));
});
