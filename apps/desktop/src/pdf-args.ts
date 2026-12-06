import fs from 'node:fs';
import { isCombinable } from './allowlist';

export type StaplerMode = 'combine' | 'convert';

export interface StaplerLaunchArgs {
  mode: StaplerMode;
  files: string[];
}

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
