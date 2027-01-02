import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerProjectSummary } from '../connect/client.ts';
import { needsSideNotice } from './serverText.ts';

const project = (role: ServerProjectSummary['role'], oneSide?: true) => ({ role, needsSide: true, oneSide }) as ServerProjectSummary;

test('a member without access to a project with one side is told so without naming a side', () => {
  for (const role of ['project_admin', 'reviewer'] as const) {
    assert.doesNotMatch(needsSideNotice(project(role, true)), /\bsides?\b/i, role);
    assert.match(needsSideNotice(project(role)), /\bside\b/i, role);
  }
});
