/**
 * Writes the 3D-in-PDF fixtures (run: pnpm --filter @nb/model3d fixtures, then commit the output):
 *
 * - test/fixtures/two-boxes.u3d: a 4 x 2 x 1 red slab and a 1 x 1 x 3 blue post standing on it,
 *   centred at (3, 1); 24 triangles, from (0, 0, 0) to (4, 2, 4).
 * - e2e/fixtures/model3d.pdf: one page with a 3D annotation whose U3D stream is that file, and a
 *   line of text saying so (the picture a viewer without 3D shows).
 *
 * Both are written from the format definitions (ECMA-363 for U3D, ISO 32000 for the 3D annotation),
 * not by any other 3D or PDF tool.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { box, writeU3d } from './u3dWriter.ts';

export function twoBoxesU3d(): Uint8Array {
  return writeU3d({
    meshes: [
      { name: 'Slab', color: [0.8, 0.1, 0.1, 1], ...box([0, 0, 0], [4, 2, 1]) },
      { name: 'Post', color: [0.1, 0.2, 0.9, 1], ...box([2.5, 0.5, 1], [3.5, 1.5, 4]) },
    ],
  });
}

/** A PDF with one page and a 3D annotation holding `u3d`, written object by object. */
export function pdfWith3d(u3d: Uint8Array): Uint8Array {
  const enc = new TextEncoder();
  const content = enc.encode('BT /F1 18 Tf 72 700 Td (3D model: a slab and a post) Tj ET');
  const objects: Uint8Array[][] = [
    [enc.encode('<< /Type /Catalog /Pages 2 0 R >>')],
    [enc.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')],
    [enc.encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>')],
    [enc.encode(`<< /Length ${content.length} >>\nstream\n`), content, enc.encode('\nendstream')],
    [enc.encode('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')],
    [enc.encode('<< /Type /Annot /Subtype /3D /Rect [72 300 540 660] /T (Slab and post) /3DD 7 0 R /3DA << /A /PO /D /PC >> >>')],
    [enc.encode(`<< /Type /3D /Subtype /U3D /Length ${u3d.length} >>\nstream\n`), u3d, enc.encode('\nendstream')],
  ];
  const parts: Uint8Array[] = [enc.encode('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let offset = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const chunk = [enc.encode(`${i + 1} 0 obj\n`), ...body, enc.encode('\nendobj\n')];
    for (const c of chunk) {
      parts.push(c);
      offset += c.length;
    }
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(enc.encode(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const u3d = twoBoxesU3d();
  mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
  writeFileSync(new URL('./fixtures/two-boxes.u3d', import.meta.url), u3d);
  writeFileSync(new URL('../../../e2e/fixtures/model3d.pdf', import.meta.url), pdfWith3d(u3d));
}
