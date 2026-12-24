// Makes the test vectors of the encrypted backup format, from docs/host-backup-format.md alone:
// only node:crypto, none of the app's code. backup-format.test.ts checks the app against them.
//
//   node apps/desktop/test/make-backup-vectors.mjs > apps/desktop/test/backup-vectors.json
//
// The "random" values are fixed bytes counting up from a different start each, so anyone can redo this.
import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';

const count = (start, length) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff));
const sha256 = (data) => createHash('sha256').update(data).digest();
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const hkdf = (ikm, salt, label) => Buffer.from(hkdfSync('sha256', ikm, salt, `redcolumn-backup v1 ${label}`, 32));
const be = (value, bytes) => {
  const out = Buffer.alloc(bytes);
  for (let i = bytes - 1, v = BigInt(value); i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
};

function gcm(key, nonce, aad, plain) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

const backupKey = count(0x00, 32);
const recoveryKey = count(0x40, 20);
const repoId = count(0x60, 16);
const wrapSalt = count(0x80, 32);
const wrapNonce = count(0xa0, 12);
const fileSalt = count(0xc0, 32);
const nameKey = hkdf(backupKey, repoId, 'name');

// Recovery key: Crockford base32 of the bits, then 20 bits of a hash as the check group.
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const base32 = (bytes, chars) => {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: chars }, (_, i) => alphabet[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
};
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
