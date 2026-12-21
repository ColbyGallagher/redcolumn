#!/usr/bin/env node
// Fails when a tracked source file holds a raw bidirectional control character (U+061C, U+200E,
// U+200F, U+202A-U+202E, U+2066-U+2069). Such a character reorders how the code after it is shown
// in a diff or editor (the "Trojan Source" attack, CVE-2021-42574), so a security check can read as
// something it is not. Write it as a \uXXXX escape instead.
//
//   pnpm check:bidi
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export const BIDI = /[؜‎‏‪-‮⁦-⁩]/;
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|html|json|md|yml|yaml)$/;

/** The 1-based lines of `text` that hold a bidirectional control character. */
export function bidiLines(text) {
  return text.split('\n').flatMap((line, i) => (BIDI.test(line) ? [i + 1] : []));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter((f) => SOURCE.test(f));
  let bad = 0;
  for (const f of files) {
    let text;
    try {
      text = readFileSync(join(root, f), 'utf8');
    } catch {
      continue; // Deleted in the working tree.
    }
    for (const line of bidiLines(text)) {
      console.error(`${f}:${line}: raw bidirectional control character; write it as a \\uXXXX escape`);
      bad++;
    }
  }
  if (bad) process.exit(1);
  console.log(`No raw bidirectional control characters in ${files.length} files.`);
}
