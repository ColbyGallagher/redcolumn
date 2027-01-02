#!/usr/bin/env node
// Whether a change touches the 3D code, so CI knows to run the 3D end-to-end specs
// (e2e/specs/model3d*.spec.ts), which take longer than any other area's.
//
//   git diff --name-only --no-renames <base> HEAD | node scripts/touches-3d.mjs
//
// Prints true or false. The release workflow runs those specs whatever changed.
import { fileURLToPath } from 'node:url';

/** Folders (ending in /) and file-name starts that count as 3D code. */
export const PATHS_3D = [
  'packages/model3d/',
  'apps/web/src/model3d/',
  'apps/web/src/geospatial/',
  'apps/web/src/components/GeospatialPanel.',
  'apps/web/src/commands/model3d',
  'e2e/specs/model3d',
  'docs/demo-sets/kestrel-road',
  // A dependency upgrade can break the viewer without touching its code.
  'pnpm-lock.yaml',
  // The rule itself, and what acts on it.
  'scripts/touches-3d.',
  'e2e/playwright.config.ts',
  '.github/workflows/ci.yml',
];

/** An empty list means the change could not be worked out, so the specs run. */
export function touches3d(files) {
  return files.length === 0 || files.some((file) => PATHS_3D.some((path) => file.startsWith(path)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  console.log(touches3d(input.split(/\r?\n/).filter(Boolean)));
}
