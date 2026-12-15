/**
 * Parses one TypeScript or TSX source text into a syntax tree.
 *
 * TypeScript 7 has no in-process parser: its API asks the native compiler, running as a child
 * process, so the text is handed to it through a virtual file system. The `unstable/*` entry
 * points may change in any release; this file and its two callers are what an upgrade touches.
 */
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { API, type Snapshot } from 'typescript/unstable/sync';
import type { SourceFile } from 'typescript/unstable/ast';

const DIR = '/nb-i18n-parse';
const CONFIG = `${DIR}/tsconfig.json`;

const fs = createVirtualFileSystem({
  [CONFIG]: JSON.stringify({ compilerOptions: { noLib: true, noResolve: true, types: [] }, files: ['source.ts', 'source.tsx'] }),
  [`${DIR}/source.ts`]: '',
  [`${DIR}/source.tsx`]: '',
});

// Started on first use and kept for later files. It does not keep the process alive.
let api: API | undefined;
// The last snapshot is released only after the next one is taken: releasing it first leaves the
// client returning the earlier file's tree.
let previous: Snapshot | undefined;

export function parseSource(ref: string, text: string): SourceFile {
  // The compiler drops a byte-order mark, so drop it here too and the check below still holds.
  const content = text.replace(/^﻿/, '');
  const file = `${DIR}/source.${ref.endsWith('x') ? 'tsx' : 'ts'}`;
  fs.writeFile!(file, content);
  api ??= new API({ cwd: DIR, fs });
  const snapshot = api.updateSnapshot(previous ? { fileChanges: { changed: [file] } } : { openProjects: [CONFIG] });
  previous?.dispose();
  previous = snapshot;
  const source = snapshot.getProject(CONFIG)?.program.getSourceFile(file);
  if (!source || source.text !== content) throw new Error(`could not parse ${ref}`);
  return source;
}
