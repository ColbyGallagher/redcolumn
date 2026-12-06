import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isCombinable, isWritable, type PathAllowlist } from './allowlist';
import { saveError, writeAtomic } from './atomic';
import type { StaplerMode } from './pdf-args';

export interface StaplerFileItem {
  token: string;
  name: string;
  mtimeMs: number;
  size: number;
}

export interface StaplerLaunchBatch {
  mode: StaplerMode;
  files: StaplerFileItem[];
}

export type StaplerOutputTarget =
  | { kind: 'source'; sourceToken: string }
  | { kind: 'dir'; dirToken: string };

const sameKey = (filePath: string, platform: NodeJS.Platform) => (platform === 'win32' ? filePath.toLowerCase() : filePath);

/**
 * Output directories explicitly picked by the user in a native folder dialog.
 * The renderer only ever receives the opaque token and folder basename.
 */
export class OutputDirAllowlist {
  private dirs = new Map<string, string>();
  private platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  add(dirPath: string): string {
    const resolved = path.resolve(dirPath);
    const key = sameKey(resolved, this.platform);
    for (const [token, existing] of this.dirs) {
      if (sameKey(existing, this.platform) === key) return token;
    }
    const token = randomBytes(32).toString('hex');
    this.dirs.set(token, resolved);
    return token;
  }

  get(token: string): string | null {
    return this.dirs.get(token) ?? null;
  }
}

/** Registers existing combinable files in the allowlist and returns their metadata without exposing paths. */
export async function statStaplerFiles(allowlist: PathAllowlist, filePaths: readonly string[]): Promise<StaplerFileItem[]> {
  const out: StaplerFileItem[] = [];
  for (const filePath of filePaths) {
    if (!isCombinable(filePath)) continue;
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) continue;
      out.push({
        token: allowlist.add(filePath),
        name: path.basename(filePath),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
      // Unreadable or vanished file is skipped.
    }
  }
  return out;
}

const compareNames = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/**
 * Walks a user-picked folder (optionally including subfolders) for combinable files,
 * registers them in the allowlist, and returns opaque tokens + metadata.
 */
export async function scanStaplerFolder(
  allowlist: PathAllowlist,
  dirPath: string,
  includeSubfolders: boolean,
  maxFiles = 2000,
): Promise<StaplerFileItem[]> {
  const found: string[] = [];
  const queue: string[] = [path.resolve(dirPath)];
  const visited = new Set<string>();

  while (queue.length > 0 && found.length < maxFiles) {
    const current = queue.shift()!;
    const key = sameKey(current, process.platform);
    if (visited.has(key)) continue;
    visited.add(key);

    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (includeSubfolders) queue.push(full);
      } else if (entry.isFile() && isCombinable(full)) {
        found.push(full);
      }
    }
  }

  return statStaplerFiles(allowlist, found);
}

/** Sanitizes a PDF file name and resolves it strictly inside `dirPath` (no traversal). */
export function safePdfOutputPath(dirPath: string, rawFileName: string): string {
  const leaf = path.posix.basename(rawFileName.trim().replace(/\\/g, '/'));
  const cleaned = leaf
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+(\.pdf)$/i, '$1')
    .trim();
  const base = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'Combined.pdf';
  const pdfName = /\.pdf$/i.test(base) ? base : `${base}.pdf`;
  const resolvedDir = path.resolve(dirPath);
  const resolvedOut = path.resolve(resolvedDir, pdfName);
  if (path.dirname(resolvedOut) !== resolvedDir) {
    throw new Error('Invalid output file name.');
  }
  if (!isWritable(resolvedOut)) {
    throw new Error('Output file cannot be written.');
  }
  return resolvedOut;
}

/**
 * Writes a Stapler output PDF into either the source file's folder or a user-picked output folder,
 * registers the written PDF in the allowlist, and returns its token + name.
 */
export async function writeStaplerOutput(
  allowlist: PathAllowlist,
  outputDirs: OutputDirAllowlist,
  target: StaplerOutputTarget,
  fileName: string,
  bytes: Uint8Array,
): Promise<{ token: string; name: string }> {
  let dirPath: string | null = null;
  if (target.kind === 'dir') {
    dirPath = outputDirs.get(target.dirToken);
  } else if (target.kind === 'source') {
    const sourcePath = allowlist.get(target.sourceToken);
    if (sourcePath) dirPath = path.dirname(sourcePath);
  }
  if (!dirPath) throw new Error('The chosen output folder is not available.');
  const outPath = safePdfOutputPath(dirPath, fileName);
  try {
    await writeAtomic(outPath, bytes);
  } catch (err) {
    throw saveError(err, outPath);
  }
  return { token: allowlist.add(outPath), name: path.basename(outPath) };
}

/**
 * Coalesces rapid `--combine` / `--convert` invocations from Windows Explorer multi-select.
 * Explorer spawns one process per selected file; Electron's single-instance lock delivers each
 * extra invocation to `second-instance` within milliseconds. This batcher collects them into
 * a single batch before handing them to the window.
 */
export class StaplerBatcher {
  private mode: StaplerMode | null = null;
  private files: string[] = [];
  private seen = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onBatch: (mode: StaplerMode, files: string[]) => void;
  private delayMs: number;
  private platform: NodeJS.Platform;

  constructor(
    onBatch: (mode: StaplerMode, files: string[]) => void,
    delayMs = 300,
    platform: NodeJS.Platform = process.platform,
  ) {
    this.onBatch = onBatch;
    this.delayMs = delayMs;
    this.platform = platform;
  }

  note(mode: StaplerMode, filePaths: readonly string[]) {
    if (this.mode && this.mode !== mode) this.flush();
    this.mode = mode;
    for (const filePath of filePaths) {
      const resolved = path.resolve(filePath);
      const key = sameKey(resolved, this.platform);
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.files.push(resolved);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.mode) return;
    const mode = this.mode;
    const files = this.files.splice(0);
    this.mode = null;
    this.seen.clear();
    if (files.length > 0) this.onBatch(mode, files);
  }

  dispose() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.mode = null;
    this.files = [];
    this.seen.clear();
  }
}
