/**
 * A file name for an export that is not the name of a document that is open, so accepting the
 * suggested name in the Save As dialog cannot replace the drawing itself. `label` is the word put in
 * brackets ("copy"); a second clash gets a number ("copy 2").
 */
export function nameApartFrom(name: string, open: readonly string[], label: string): string {
  const taken = new Set(open.map((n) => n.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n === 1 ? label : `${label} ${n}`})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** The Markup Summary's default title (also its file name): never the drawing's own name. */
export function summaryTitleFor(docName: string, suffix: string): string {
  const stem = docName.replace(/\.pdf$/i, '').trim();
  return stem ? `${stem} - ${suffix}` : suffix;
}
