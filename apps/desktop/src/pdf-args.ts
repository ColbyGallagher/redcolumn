import fs from 'node:fs';
import { isCombinable } from './allowlist';

export type StaplerMode = 'combine' | 'convert';

export interface StaplerLaunchArgs {
  mode: StaplerMode;
  files: string[];
}

export interface PrintLaunchArgs {
  /** Target printer name from `--print-to <printer>`; null means use the system default printer (`--print`). */
  printer: string | null;
  files: string[];
}

/**
 * For a launch: every argument that names a file, there or not, so that the page can say which one
 * could not be read. A link (`name:`, two letters or more, unlike a drive) is not a file.
 */
export const namesFile = (arg: string) => !/^[a-z][a-z0-9+.-]+:/i.test(arg);

/** PDF (and TIFF scan, DWG/DXF drawing and IFC model) paths on a command line. Flags and missing paths are ignored. */
export function pdfArguments(argv: readonly string[], exists: (filePath: string) => boolean = fs.existsSync): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith('-')) continue;
    if (!/\.(pdf|tiff?|dwg|dxf|ifc)$/i.test(arg)) continue;
    if (!exists(arg)) continue;
    out.push(arg);
  }
  return out;
}

/**
 * Recognises Windows Explorer context-menu launches (`--combine` / `--convert`).
 * Returns null for ordinary launches; otherwise returns the mode and every existing combinable file on the command line.
 */
export function staplerArguments(argv: readonly string[], exists: (filePath: string) => boolean = fs.existsSync): StaplerLaunchArgs | null {
  let mode: StaplerMode | null = null;
  for (const arg of argv) {
    if (arg === '--combine') mode = 'combine';
    else if (arg === '--convert') mode = 'convert';
  }
  if (!mode) return null;
  const files: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith('-')) continue;
    if (!isCombinable(arg)) continue;
    if (!exists(arg)) continue;
    files.push(arg);
  }
  return { mode, files };
}

/**
 * Recognises Windows Explorer `print` / `printto` shell-verb launches (`--print` / `--print-to <printer>`).
 * Returns null for ordinary launches; otherwise returns the optional printer name and every existing PDF on the command line.
 */
export function printArguments(argv: readonly string[], exists: (filePath: string) => boolean = fs.existsSync): PrintLaunchArgs | null {
  let isPrint = false;
  let printer: string | null = null;
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--print') {
      isPrint = true;
      continue;
    }
    if (arg === '--print-to') {
      isPrint = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        printer = next.trim() || null;
        i++;
      }
      continue;
    }
    if (arg.startsWith('--print-to=')) {
      isPrint = true;
      printer = arg.slice('--print-to='.length).trim() || null;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (!/\.pdf$/i.test(arg)) continue;
    if (!exists(arg)) continue;
    files.push(arg);
  }
  return isPrint ? { printer, files } : null;
}
