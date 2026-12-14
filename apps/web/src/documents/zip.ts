import { msg } from '@nb/i18n';
import { InflateBudget, InflateLimitError, inflateBounded } from '@nb/markup/inflate';

/** CRC-32 (IEEE) for zip entries. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A zip archive of files stored without compression (PDFs are already compressed), for downloading
 * several documents at once.
 */
export function zipFiles(files: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint32(14, crc, true);
    local.setUint32(18, f.data.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, f.data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, f.data.length, true);
    dir.setUint32(24, f.data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const dirSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** A zip that cannot be read, with a message fit to show. */
export class ZipReadError extends Error {}

/** More entries than this and an archive is refused before anything is unpacked. */
export const MAX_ZIP_ENTRIES = 10_000;
/** Deflate cannot expand more than 1032 times (258 bytes from each 2-bit code); an entry claiming more is not a real one. */
export const MAX_DEFLATE_RATIO = 1032;

/**
 * The files in a zip (stored or deflated), for archives people bring in: sizes are capped before
 * and while unpacking, as the sizes a zip declares are not to be trusted. Folders are skipped.
 * Every entry must unpack to exactly the size it declares, within what Deflate can expand to.
 */
export async function unzipFiles(zip: Uint8Array, maxTotal = 200 * 1024 * 1024): Promise<{ name: string; data: Uint8Array }[]> {
  const bad = () => new ZipReadError(msg('That file is not a zip archive.'));
  const damaged = () => new ZipReadError(msg('That archive is damaged.'));
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  if (count === 0xffff || p === 0xffffffff || count > MAX_ZIP_ENTRIES) throw new ZipReadError(msg('That archive is too large.'));
  const dec = new TextDecoder();
  const out: { name: string; data: Uint8Array }[] = [];
  const budget = new InflateBudget(maxTotal);
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || view.getUint32(p, true) !== 0x02014b50) throw bad();
    const nameLen = view.getUint16(p + 28, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    const encrypted = view.getUint16(p + 8, true) & 1;
    const method = view.getUint16(p + 10, true);
    const packed = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const local = view.getUint32(p + 42, true);
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
    if (name.endsWith('/')) continue;
    if (encrypted) throw new ZipReadError(msg('That archive is password-protected.'));
    if (local + 30 > zip.length || view.getUint32(local, true) !== 0x04034b50) throw bad();
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + packed > zip.length) throw bad();
    const raw = zip.subarray(start, start + packed);
    if (size > budget.left) throw new ZipReadError(msg('That archive is too large.'));
    let data: Uint8Array;
    if (method === 0) {
      if (packed !== size) throw damaged();
      data = raw.slice();
      budget.left -= size;
    } else if (method === 8) {
      if (size > packed * MAX_DEFLATE_RATIO) throw damaged();
      data = await inflateBounded(raw, { format: 'deflate-raw', limit: size, budget }).catch((err: unknown) => {
        throw err instanceof InflateLimitError && budget.left < 0 ? new ZipReadError(msg('That archive is too large.')) : damaged();
      });
      if (data.length !== size) throw damaged();
    } else throw new ZipReadError(msg('That archive uses a compression this app cannot read.'));
    out.push({ name, data });
  }
  return out;
}
