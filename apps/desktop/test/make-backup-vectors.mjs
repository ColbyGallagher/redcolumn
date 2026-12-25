// Makes the test vectors of the encrypted backup format, and restores a backup, from
// docs/host-backup-format.md alone: only Node's own modules, none of the app's code.
// backup-format.test.ts checks the app against the vectors, backup-read.test.ts against the reader.
//
//   node apps/desktop/test/make-backup-vectors.mjs > apps/desktop/test/backup-vectors.json
//   node apps/desktop/test/make-backup-vectors.mjs read <repository> <recovery key> <new folder>
//
// The "random" values are fixed bytes counting up from a different start each, so anyone can redo this.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const count = (start, length) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff));
const sha256 = (data) => createHash('sha256').update(data).digest();
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const hkdf = (ikm, salt, label) => Buffer.from(hkdfSync('sha256', ikm, salt, `redcolumn-backup v1 ${label}`, 32));
const be = (value, bytes) => {
  const out = Buffer.alloc(bytes);
  for (let i = bytes - 1, v = BigInt(value); i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
};

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const base32 = (bytes, chars) => {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: chars }, (_, i) => alphabet[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
};

function gcm(key, nonce, aad, plain) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

// The reader.

/** Base32 characters of the recovery key back to its 20 bytes, with the check group compared. */
function readRecoveryKey(typed) {
  const chars = [...typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')];
  const bits = chars.slice(0, 32).map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(Array.from({ length: 20 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2)));
  const check = base32(sha256(Buffer.concat([Buffer.from('redcolumn recovery key check v1'), key])), 4);
  if (chars.length !== 36 || chars.slice(32).join('') !== check) throw new Error('mistyped recovery key');
  return key;
}

function ungcm(key, nonce, aad, sealed) {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

function openSealed(backupKey, repoId, type, name, file) {
  const header = file.subarray(0, 38);
  if (header.toString('latin1', 0, 4) !== 'RCBK' || header[4] !== 1 || header[5] !== type) throw new Error('not a sealed file');
  const key = hkdf(backupKey, Buffer.concat([repoId, header.subarray(6)]), 'file');
  const out = [];
  let at = 38;
  for (let i = 0; i === 0 || at < file.length; i++) {
    const next = Math.min(file.length, at + 1048576 + 16);
    const aad = Buffer.concat([header, be(name.length, 2), Buffer.from(name), be(i, 8), Buffer.from([next === file.length ? 1 : 0])]);
    out.push(ungcm(key, Buffer.concat([Buffer.alloc(4), be(i, 8)]), aad, file.subarray(at, next)));
    at = next;
  }
  return Buffer.concat(out);
}

/** The backup key and repository id that the intact copies of repo.json give. */
function openRepo(folder, recoveryKey) {
  const found = [];
  for (const path of [join(folder, 'repo.json'), join(folder, 'snapshots', 'repo.json')]) {
    try {
      const file = JSON.parse(readFileSync(path, 'utf8'));
      if (file.version !== 1) continue;
      const signed = `1:${file.repoId}:${file.kdf}:${file.wrapSalt}:${file.wrappedKey}`;
      if (sha256(signed).toString('hex') !== file.sha256) continue;
      const repoId = Buffer.from(file.repoId, 'hex');
      const wrapped = Buffer.from(file.wrappedKey, 'hex');
      const aad = Buffer.from(`redcolumn-backup:1:${file.repoId}:hkdf-sha256`);
      const backupKey = ungcm(hkdf(recoveryKey, Buffer.from(file.wrapSalt, 'hex'), 'wrap'), wrapped.subarray(0, 12), aad, wrapped.subarray(12));
      if (hmac(hkdf(backupKey, repoId, 'repo'), signed).toString('hex') === file.mac) found.push({ backupKey, repoId });
    } catch {
      // A damaged or absent copy.
    }
  }
  if (!found.length) throw new Error('neither copy of repo.json opens');
  const [first] = found;
  if (found.some((other) => !other.backupKey.equals(first.backupKey) || !other.repoId.equals(first.repoId))) {
    throw new Error('the copies of repo.json are of two repositories');
  }
  return first;
}

/** Restores the newest snapshot. */
function restore(folder, typed, out) {
  const snapshots = readdirSync(join(folder, 'snapshots')).filter((n) => /^\d{8}T\d{6}Z-[0-9a-f]{16}$/.test(n)).sort().reverse();
  const { backupKey, repoId } = openRepo(folder, readRecoveryKey(typed));
  const open = (type, name, path) => openSealed(backupKey, repoId, type, name, readFileSync(path));
  const snapshot = JSON.parse(open(2, snapshots[0], join(folder, 'snapshots', snapshots[0])).toString('utf8'));
  const manifest = JSON.parse(snapshot.manifest);
  if (snapshot.version !== 1 || manifest.version !== 1) throw new Error('not version 1');
  const nameKey = hkdf(backupKey, repoId, 'name');
  const write = (path, data) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: 'wx' });
  };
  const files = [[manifest.database.file, manifest.database], ...manifest.blobs.map((b) => [`blobs/${b.path}`, b])];
  for (const [path, entry] of files) {
    if (path.split('/').some((part) => part === '..' || part === '' || part.includes('\\'))) throw new Error('unsafe path');
    const content = Buffer.concat(snapshot.parts[entry.sha256].map(({ object }) => {
      const part = open(1, object, join(folder, 'objects', object.slice(0, 2), object));
      if (hmac(nameKey, sha256(part)).toString('hex') !== object) throw new Error('other content than its name');
      return part;
    }));
    if (content.length !== entry.sizeBytes || sha256(content).toString('hex') !== entry.sha256) throw new Error('not the file');
    write(join(out, path), content);
  }
  write(join(out, 'manifest.json'), snapshot.manifest);
}

if (process.argv[2] === 'read') {
  restore(process.argv[3], process.argv[4], process.argv[5]);
  process.exit(0);
}

// The vectors.

const backupKey = count(0x00, 32);
const recoveryKey = count(0x40, 20);
const repoId = count(0x60, 16);
const wrapSalt = count(0x80, 32);
const wrapNonce = count(0xa0, 12);
const fileSalt = count(0xc0, 32);
const nameKey = hkdf(backupKey, repoId, 'name');

// Recovery key: Crockford base32 of the bits, then 20 bits of a hash as the check group.
const shown = base32(recoveryKey, 32) + base32(sha256(Buffer.concat([Buffer.from('redcolumn recovery key check v1'), recoveryKey])), 4);

// repo.json
const wrappedKey = Buffer.concat([wrapNonce, gcm(hkdf(recoveryKey, wrapSalt, 'wrap'), wrapNonce, Buffer.from(`redcolumn-backup:1:${repoId.toString('hex')}:hkdf-sha256`), backupKey)]);
const repo = {
  version: 1,
  repoId: repoId.toString('hex'),
  kdf: 'hkdf-sha256',
  wrapSalt: wrapSalt.toString('hex'),
  wrappedKey: wrappedKey.toString('hex'),
};
const signed = `1:${repo.repoId}:${repo.kdf}:${repo.wrapSalt}:${repo.wrappedKey}`;
repo.mac = hmac(hkdf(backupKey, repoId, 'repo'), signed).toString('hex');
repo.sha256 = sha256(signed).toString('hex');

// Sealed files
function seal(type, name, content) {
  const header = Buffer.concat([Buffer.from('RCBK'), Buffer.from([1, type]), fileSalt]);
  const key = hkdf(backupKey, Buffer.concat([repoId, fileSalt]), 'file');
  const chunks = Math.max(1, Math.ceil(content.length / 1048576));
  const out = [header];
  for (let i = 0; i < chunks; i++) {
    const aad = Buffer.concat([header, be(name.length, 2), Buffer.from(name), be(i, 8), Buffer.from([i === chunks - 1 ? 1 : 0])]);
    out.push(gcm(key, Buffer.concat([Buffer.alloc(4), be(i, 8)]), aad, content.subarray(i * 1048576, (i + 1) * 1048576)));
  }
  return Buffer.concat(out);
}

const object = (content) => {
  const name = hmac(nameKey, sha256(content)).toString('hex');
  return { name, sealed: seal(1, name, content) };
};
const text = Buffer.from('Fictional drawing: Plan A-101\n');
// Two full chunks and three bytes; byte i is i mod 251, so no two chunks are alike.
const long = Buffer.from(Array.from({ length: 2 * 1048576 + 3 }, (_, i) => i % 251));
const snapshotName = '20300102T030405Z-0123456789abcdef';
const snapshotText = JSON.stringify({ version: 1, note: 'the bytes of a snapshot, not a whole one' });

const small = object(text);
const empty = object(Buffer.alloc(0));
const three = object(long);
process.stdout.write(
  `${JSON.stringify(
    {
      backupKey: backupKey.toString('hex'),
      recoveryKey: recoveryKey.toString('hex'),
      recoveryKeyShown: shown.match(/.{4}/g).join('-'),
      repoId: repoId.toString('hex'),
      wrapSalt: wrapSalt.toString('hex'),
      wrapNonce: wrapNonce.toString('hex'),
      fileSalt: fileSalt.toString('hex'),
      repoFile: `${JSON.stringify(repo, null, 2)}\n`,
      objects: {
        text: { content: text.toString('hex'), name: small.name, sealed: small.sealed.toString('hex') },
        empty: { name: empty.name, sealed: empty.sealed.toString('hex') },
        threeChunks: { length: long.length, name: three.name, sealedLength: three.sealed.length, sealedSha256: sha256(three.sealed).toString('hex') },
      },
      snapshot: { name: snapshotName, content: snapshotText, sealed: seal(2, snapshotName, Buffer.from(snapshotText)).toString('hex') },
    },
    null,
    2,
  )}\n`,
);
