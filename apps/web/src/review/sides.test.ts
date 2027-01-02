import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatDraftVisibilityWidened } from './accessPreview.ts';
import { assignAdminConfirmText } from './assignProjectAdmin.ts';
import { issueText, partyVisibilityLabel, presetSummary } from './processSettings.ts';
import { SIDES_IN_BUILD, offeredPresets, showsSides, sidesOffered } from './sides.ts';

const ALL = ['one_side', 'two_sides', 'three_sides'] as const;

test('sides are not offered', () => {
  assert.equal(SIDES_IN_BUILD, false);
  assert.equal(sidesOffered(), false);
});

test('only a project that has several sides is shown them, and is offered no other set of them', () => {
  assert.deepEqual(offeredPresets(ALL, 'one_side', false), ['one_side']);
  assert.deepEqual(offeredPresets(ALL, 'custom', false), ['one_side']);
  assert.deepEqual(offeredPresets(ALL, 'two_sides', false), ['one_side', 'two_sides']);
  assert.deepEqual(offeredPresets(ALL, 'three_sides', false), ['one_side', 'three_sides']);
  assert.deepEqual(offeredPresets(ALL, 'one_side', true), ALL);
  assert.equal(showsSides(false, 1), false);
  assert.equal(showsSides(false, 2), true);
  // Not yet known counts as one side.
  assert.equal(showsSides(false, undefined), false);
  assert.equal(showsSides(true, 1), true);
});

test('the review help describes a project with one side', () => {
  const page = readFileSync(new URL('../../public/help/pages/review-projects.md', import.meta.url), 'utf8');
  // "Open side by side" is the split view, not this.
  assert.doesNotMatch(page.replace(/side by side/gi, ''), /\bsides?\b|\broutes?\b|releas/i);
});

test('what a project with one side is told names none', () => {
  const nameOf = () => 'Alex';
  const said = [
    formatDraftVisibilityWidened('Team', false),
    partyVisibilityLabel('open', false),
    presetSummary('one_side', false),
    assignAdminConfirmText('Quay Offices', 'Alex', false),
    assignAdminConfirmText('Quay Offices', null, false),
    ...(['empty_lane', 'member_without_side', 'unknown_member'] as const).map((code) => issueText({ code, severity: 'warning', message: '' }, nameOf, false)),
  ];
  for (const text of said) assert.doesNotMatch(text, /releas|\bsides?\b/i);
});
