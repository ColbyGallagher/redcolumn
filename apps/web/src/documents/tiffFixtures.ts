/** Test helper: hand-builds TIFF files in either byte order, so tests can set any tag. */

export interface PageSpec {
  width: number;
  height: number;
  /** Tag values by number, as numbers; the type is chosen from `types` or defaults to SHORT. */
  tags?: Record<number, number[]>;
  /** TIFF field type per tag (3 SHORT, 4 LONG, 5 RATIONAL as numerator, denominator pairs). Default 3. */
  types?: Record<number, number>;
  /** Strip or tile contents, in order. */
  segments: Uint8Array[];
  tiled?: boolean;
}

const SIZE: Record<number, number> = { 1: 1, 3: 2, 4: 4, 5: 8 };

export function buildTiff(pages: PageSpec[], bigEndian = false): Uint8Array {
  const out: number[] = [];
  const le = !bigEndian;
  const put = (v: number, n: number, at = out.length) => {
    for (let i = 0; i < n; i++) out[at + (le ? i : n - 1 - i)] = Math.floor(v / 2 ** (8 * i)) & 0xff;
  };
  const even = () => {
    if (out.length % 2) out.push(0);
  };
  out.push(...(le ? [0x49, 0x49] : [0x4d, 0x4d]));
  put(42, 2, 2);
  put(0, 4, 4);
  let link = 4;
  for (const p of pages) {
    const at: number[] = [];
    const lens: number[] = [];
    for (const s of p.segments) {
      even();
      at.push(out.length);
      lens.push(s.length);
      out.push(...s);
    }
    const tags: Record<number, number[]> = { 256: [p.width], 257: [p.height], ...p.tags };
    const types: Record<number, number> = { 256: 4, 257: 4, 273: 4, 279: 4, 324: 4, 325: 4, ...p.types };
    tags[p.tiled ? 324 : 273] = at;
    tags[p.tiled ? 325 : 279] = lens;
    const entries = Object.keys(tags)
      .map(Number)
      .sort((a, b) => a - b)
      .map((tag) => {
        const type = types[tag] ?? 3;
        const vals = tags[tag]!;
        const count = type === 5 ? vals.length / 2 : vals.length;
        const bytes: number[] = [];
        const w = (v: number, n: number) => {
          for (let i = 0; i < n; i++) bytes.push(Math.floor(v / 2 ** (8 * (le ? i : n - 1 - i))) & 0xff);
        };
        for (const v of vals) w(v, type === 5 ? 4 : SIZE[type]!);
        let field: number | number[] = bytes;
        if (bytes.length > 4) {
          even();
          field = out.length;
          out.push(...bytes);
        } else while (bytes.length < 4) bytes.push(0);
        return { tag, type, count, field };
      });
    even();
    const ifd = out.length;
    put(ifd, 4, link);
    put(entries.length, 2, ifd);
    out.length = ifd + 2 + entries.length * 12 + 4;
    entries.forEach((e, i) => {
      const base = ifd + 2 + i * 12;
      put(e.tag, 2, base);
      put(e.type, 2, base + 2);
      put(e.count, 4, base + 4);
      if (typeof e.field === 'number') put(e.field, 4, base + 8);
      else e.field.forEach((b, k) => (out[base + 8 + k] = b));
    });
    link = ifd + 2 + entries.length * 12;
    put(0, 4, link);
  }
  return Uint8Array.from(out);
}

/** A string of 0s and 1s (spaces ignored) as bytes, padded with zero bits. */
export function bitsToBytes(s: string): Uint8Array {
  const bits = s.replace(/\s/g, '');
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i] === '1') out[i >> 3]! |= 0x80 >> (i & 7);
  return out;
}
