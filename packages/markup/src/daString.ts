/**
 * Reading a PDF default-appearance string (/DA, such as `0 0 1 rg /Helv 12 Tf`) and Revu's /DS style
 * (`font: Arial 12pt; color:#FF0000`) by splitting them into words, not with patterns that can be
 * slow on long or damaged strings.
 */

/** The words of a /DA string: names (`/Helv`) and the runs between spaces. */
export function daTokens(da: string): string[] {
  return da.match(/\/[^\s/]*|[^\s/]+/g) ?? [];
}

const isNumber = (t: string) => /^[\d.]+$/.test(t);

/** The `count` numbers just before the first `op` that has them (`rg` → r g b), or null. */
export function daOperands(da: string, op: string, count: number): number[] | null {
  const t = daTokens(da);
  for (let i = count; i < t.length; i++) {
    if (t[i] !== op) continue;
    const args = t.slice(i - count, i);
    if (args.every(isNumber)) return args.map(Number);
  }
  return null;
}

/** The point size in Revu's /DS (`font: Arial 12pt`, `font-size:9.5pt`), or null. */
export function dsFontSize(ds: string): number | null {
  for (const decl of ds.matchAll(/font(?:-size)?:/gi)) {
    const start = decl.index + decl[0].length;
    const end = ds.indexOf(';', start);
    const value = ds.slice(start, end < 0 ? ds.length : end);
    for (const n of value.matchAll(/[\d.]+/g)) {
      if (value.slice(n.index + n[0].length, n.index + n[0].length + 2).toLowerCase() === 'pt') return Number(n[0]);
    }
  }
  return null;
}
