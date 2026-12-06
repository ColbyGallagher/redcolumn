/**
 * Stapler job model and pure helpers: sorting, output naming, and building combine/convert jobs.
 * Kept free of DOM/React/Electron so it can be unit-tested directly.
 */

/** A document fed into Combine / Stapler: an open tab, a browser File, or a desktop PathAllowlist token. */
export type StaplerSource =
  | { kind: 'open'; id: string; name: string; mtimeMs?: number; size?: number }
  | { kind: 'disk'; file: File; name: string; mtimeMs?: number; size?: number }
  | { kind: 'token'; token: string; name: string; mtimeMs?: number; size?: number; hasSourceDir?: boolean };

export type StaplerSort = 'name-asc' | 'name-desc' | 'type-asc' | 'mtime-desc' | 'mtime-asc';

export type StaplerOutputMode = 'single' | 'per-document';

/** Where a Stapler job writes its resulting PDF: next to the source file, a chosen folder, or only as a tab in memory. */
export type StaplerOutputFolder =
  | { kind: 'source' }
  | { kind: 'dir'; token: string; name: string }
  | { kind: 'tabs' };

export interface StaplerJob {
  id: string;
  /** Output PDF file name (always ends with .pdf). */
  outputName: string;
  sources: StaplerSource[];
  outputFolder: StaplerOutputFolder;
}

const COMBINABLE_RE = /\.(pdf|png|jpe?g|gif|bmp|webp|tiff?|dwg|dxf)$/i;

/** True when a file name has an extension redcolumn can combine or convert to PDF. */
export function isCombinableFileName(name: string): boolean {
  return COMBINABLE_RE.test(name);
}

/** Strips directory separators/invalid characters and ensures a `.pdf` suffix. */
export function ensurePdfName(raw: string, fallback = 'Combined.pdf'): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+(\.pdf)$/i, '$1')
    .trim();
  const base = cleaned || fallback;
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

/** Output PDF name derived from a source file name (`plan.dwg` -> `plan.pdf`). */
export function pdfNameForSource(sourceName: string): string {
  const base = sourceName.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return ensurePdfName(stem, 'Document.pdf');
}

/** Avoids duplicate output PDF names within a batch (`plan.pdf`, `plan (2).pdf`, ...). */
export function dedupeOutputName(desired: string, used: Set<string>): string {
  const normalized = ensurePdfName(desired);
  const key = (s: string) => s.toLowerCase();
  if (!used.has(key(normalized))) {
    used.add(key(normalized));
    return normalized;
  }
  const stem = normalized.slice(0, -4);
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n}).pdf`;
    if (!used.has(key(candidate))) {
      used.add(key(candidate));
      return candidate;
    }
  }
}

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

const compareNames = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** Returns a new array sorted by the chosen criterion (stable tie-break by natural file name). */
export function sortStaplerSources(sources: readonly StaplerSource[], order: StaplerSort): StaplerSource[] {
  const copy = [...sources];
  copy.sort((a, b) => {
    switch (order) {
      case 'name-asc':
        return compareNames(a.name, b.name);
      case 'name-desc':
        return compareNames(b.name, a.name);
      case 'type-asc': {
        const extCmp = compareNames(extOf(a.name), extOf(b.name));
        return extCmp !== 0 ? extCmp : compareNames(a.name, b.name);
      }
      case 'mtime-desc': {
        const diff = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
        return diff !== 0 ? diff : compareNames(a.name, b.name);
      }
      case 'mtime-asc': {
        const diff = (a.mtimeMs ?? 0) - (b.mtimeMs ?? 0);
        return diff !== 0 ? diff : compareNames(a.name, b.name);
      }
    }
  });
  return copy;
}

/**
 * Turns a list of sources and output settings into one combined job (`single`)
 * or one conversion job per source (`per-document`).
 */
export function buildStaplerJobs(options: {
  sources: readonly StaplerSource[];
  mode: StaplerOutputMode;
  singleName: string;
  outputFolder: StaplerOutputFolder;
  nextId: () => string;
  existingNames?: Iterable<string>;
}): StaplerJob[] {
  const { sources, mode, singleName, outputFolder, nextId, existingNames } = options;
  if (!sources.length) return [];
  const used = new Set<string>();
  if (existingNames) {
    for (const n of existingNames) used.add(n.toLowerCase());
  }
  if (mode === 'single') {
    return [
      {
        id: nextId(),
        outputName: dedupeOutputName(ensurePdfName(singleName, 'Combined.pdf'), used),
        sources: [...sources],
        outputFolder,
      },
    ];
  }
  return sources.map((source) => ({
    id: nextId(),
    outputName: dedupeOutputName(pdfNameForSource(source.name), used),
    sources: [source],
    outputFolder,
  }));
}

/** First desktop token in a job's sources (used to resolve "Use source file folder" in the main process). */
export function sourceTokenForOutput(sources: readonly StaplerSource[]): string | null {
  for (const src of sources) {
    if (src.kind === 'token' && src.token && src.hasSourceDir !== false) return src.token;
  }
  return null;
}

/** Filters files from a folder picker by supported extension and optional subfolder inclusion. */
export function filterFolderFiles<T extends { name: string; relativePath?: string }>(files: readonly T[], includeSubfolders: boolean): T[] {
  return files.filter((file) => {
    if (!isCombinableFileName(file.name)) return false;
    if (includeSubfolders || !file.relativePath) return true;
    // webkitRelativePath is "<rootFolder>/<file>" for top-level entries, or "<rootFolder>/<sub>/<file>" for subfolders.
    const parts = file.relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.length <= 2;
  });
}
