import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { MAX_ZIP_ENTRIES, unzipFiles, ZipReadError, zipFiles } from './zip';

const MB = 1024 * 1024;

interface Entry {
  name: string;
  /** Bytes as stored in the archive. */
  packed: Uint8Array;
  /** The uncompressed size the archive declares. */
  size: number;
  method: 0 | 8;
  /** Local header offset to point at; by default the entry's own. */
  local?: number;
}

/** A zip whose central directory says whatever the test wants it to (crc is not read). */
function craftZip(entries: Entry[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, e.method, true);
    local.setUint32(18, e.packed.length, true);
    local.setUint32(22, e.size, true);
    local.setUint16(26, name.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(10, e.method, true);
    dir.setUint32(20, e.packed.length, true);
    dir.setUint32(24, e.size, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, e.local ?? offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    if (e.local === undefined) {
      parts.push(new Uint8Array(local.buffer), name, e.packed);
      offset += 30 + name.length + e.packed.length;
    }
  }
  const dirSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  all.reduce((at, c) => (out.set(c, at), at + c.length), 0);
  return out;
}

const deflated = (name: string, data: Uint8Array, size = data.length): Entry => ({ name, packed: deflateRawSync(data), size, method: 8 });
const fails = (zip: Uint8Array, message: RegExp, maxTotal?: number) => assert.rejects(unzipFiles(zip, maxTotal), (err: Error) => err instanceof ZipReadError && message.test(err.message));

test('deflated and stored entries unpack to their bytes', async () => {
  const text = new TextEncoder().encode('hello '.repeat(1000));
  const files = await unzipFiles(craftZip([deflated('a.txt', text), { name: 'b.bin', packed: new Uint8Array([1, 2, 3]), size: 3, method: 0 }]));
  assert.deepEqual(files.map((f) => [f.name, f.data.length]), [['a.txt', 6000], ['b.bin', 3]]);
  assert.deepEqual(files[0]!.data, text);
  assert.deepEqual((await unzipFiles(zipFiles([{ name: 'c.pdf', data: text }])))[0]!.data, text);
});

test('a zip bomb is stopped: past the total, or past the size its entry declares', async () => {
  const zeros = new Uint8Array(4 * MB);
  // Honest about its size, but larger than the archive may unpack to: refused before unpacking.
  await fails(craftZip([deflated('big.bin', zeros)]), /too large/, MB);
  // Declares 10 bytes and expands to 4 MB: stopped at byte 11.
  await fails(craftZip([deflated('liar.bin', zeros, 10)]), /damaged/);
});

test('entries that share one bomb count against one total', async () => {
  const bomb = deflated('0.bin', new Uint8Array(4 * MB));
  // Ten directory entries pointing at the same 4 MB of data: 40 MB from a few kilobytes.
  const many = craftZip([bomb, ...Array.from({ length: 9 }, (_, k) => ({ ...bomb, name: `${k + 1}.bin`, local: 0 }))]);
  assert.equal((await unzipFiles(many, 40 * MB)).length, 10);
  await fails(many, /too large/, 16 * MB);
});

test('a size Deflate cannot reach is refused without unpacking', async () => {
  // 1032 bytes out for each byte in is Deflate's ceiling.
  const packed = deflateRawSync(new Uint8Array(1000));
  await fails(craftZip([{ name: 'x.bin', packed, size: packed.length * 1032 + 1, method: 8 }]), /damaged/);
});

test(`an archive of more than ${MAX_ZIP_ENTRIES} entries is refused`, async () => {
  const empty = (k: number): Entry => ({ name: `${k}.txt`, packed: new Uint8Array(), size: 0, method: 0 });
  assert.equal((await unzipFiles(craftZip(Array.from({ length: MAX_ZIP_ENTRIES }, (_, k) => empty(k))))).length, MAX_ZIP_ENTRIES);
  await fails(craftZip(Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, k) => empty(k))), /too large/);
});
