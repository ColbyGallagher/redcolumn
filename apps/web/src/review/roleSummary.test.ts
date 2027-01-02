import assert from 'node:assert/strict';
import test from 'node:test';
import { onlyAuthorMayEditIn, projectRoleSummary, reviewerSetting, reviewersMayEditAnyIn } from './roleSummary.ts';

test("what a Reviewer is said to do with other people's comments follows the project's setting", () => {
  assert.match(projectRoleSummary('reviewer', true), /Can also change and delete the comments of other people\./);
  assert.match(projectRoleSummary('reviewer', false), /Cannot change the comments of other people/);
  const unknown = projectRoleSummary('reviewer', undefined);
  assert.match(unknown, /only if the Process settings allow it/);
  assert.doesNotMatch(unknown, /Cannot change the comments/);
  // The other roles do not turn on it.
  for (const role of ['project_admin', 'viewer'] as const) {
    assert.equal(projectRoleSummary(role, true), projectRoleSummary(role, false));
  }
});

test('a Reviewer is said to change the comments of other people only where the server lets them', () => {
  const shown = (lanes: number, setting: boolean) => reviewersMayEditAnyIn(reviewerSetting('one', { reviewersMayEditAny: setting, lanes: new Array(lanes).fill({}) }), 'one');
  assert.equal(shown(1, true), true);
  assert.equal(shown(1, false), false);
  // With more than one side the setting does not apply.
  assert.equal(shown(2, true), false);
});

test("one project's setting is not shown for another", () => {
  const known = reviewerSetting('one', { reviewersMayEditAny: true, lanes: [{}] });
  assert.equal(reviewersMayEditAnyIn(known, 'two'), undefined);
  assert.equal(reviewersMayEditAnyIn(undefined, 'two'), undefined);
});

test('with "Only the author", neither an Admin nor a Reviewer is said to change the comments of other people', () => {
  const known = reviewerSetting('one', { onlyAuthorMayEdit: true, reviewersMayEditAny: false, lanes: [{}] });
  assert.equal(onlyAuthorMayEditIn(known, 'one'), true);
  assert.equal(onlyAuthorMayEditIn(known, 'two'), false);
  assert.match(projectRoleSummary('project_admin', false, true), /Cannot change or delete the comments of other people\./);
  assert.match(projectRoleSummary('reviewer', false, true), /Cannot change the comments of other people/);
  assert.doesNotMatch(projectRoleSummary('project_admin', false), /Cannot change or delete/);
});
