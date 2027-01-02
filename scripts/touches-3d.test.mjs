import assert from 'node:assert/strict';
import { test } from 'node:test';
import { touches3d } from './touches-3d.mjs';

test('a change to 3D code runs the 3D specs', () => {
  for (const file of ['packages/model3d/src/u3d.ts', 'apps/web/src/model3d/ModelStage.tsx', 'apps/web/src/commands/model3dCommands.ts', 'e2e/specs/model3d-leak.spec.ts', 'pnpm-lock.yaml'])
    assert.equal(touches3d(['README.md', file]), true, file);
});

test('a change elsewhere does not', () => {
  assert.equal(touches3d(['README.md', 'apps/web/src/markup/MarkupTools.ts', 'docs/model3d-plan.md']), false);
});

test('a change that cannot be worked out runs them', () => {
  assert.equal(touches3d([]), true);
});
