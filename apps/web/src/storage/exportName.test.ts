import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameApartFrom, summaryTitleFor } from './exportName.ts';

test('an export named like an open drawing gets "(copy)" before its extension', () => {
  assert.equal(nameApartFrom('plan.pdf', ['plan.pdf'], 'copy'), 'plan (copy).pdf');
  // Case does not matter on Windows or macOS file systems.
  assert.equal(nameApartFrom('Plan.PDF', ['plan.pdf'], 'copy'), 'Plan (copy).PDF');
});

test('a name no open drawing has is left alone', () => {
  assert.equal(nameApartFrom('plan markups.csv', ['plan.pdf'], 'copy'), 'plan markups.csv');
  assert.equal(nameApartFrom('plan.pdf', [], 'copy'), 'plan.pdf');
});

test('a copy that is also open gets a number', () => {
  assert.equal(nameApartFrom('plan.pdf', ['plan.pdf', 'plan (copy).pdf'], 'copy'), 'plan (copy 2).pdf');
});

test('the summary title is the drawing name followed by the summary name', () => {
  assert.equal(summaryTitleFor('A-101 Floor Plan.pdf', 'Markup Summary'), 'A-101 Floor Plan - Markup Summary');
  assert.equal(summaryTitleFor('', 'Markup Summary'), 'Markup Summary');
});
