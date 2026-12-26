import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joinProblemText } from './joinWords.ts';

const PROBLEMS = [
  'bad-link', 'newer-link', 'not-allowed', 'address-in-use', 'wrong-computer', 'unreachable', 'used', 'expired', 'turned-off',
  'not-found', 'full', 'too-many', 'update-host', 'email-mismatch', 'account-exists', 'password-short', 'invalid-email', 'invalid-name',
  'credentials', 'code', 'code-expired', 'two-factor-unavailable', 'lane', 'no-project', 'account-changed', 'not-saved', 'failed',
] as const;

test('every problem has words of its own, with and without a computer to name', () => {
  const said = PROBLEMS.map((p) => joinProblemText(p, 'Studio PC'));
  assert.equal(new Set(said).size, PROBLEMS.length);
  for (const problem of PROBLEMS) {
    for (const computer of ['Studio PC', null]) {
      const text = joinProblemText(problem, computer);
      assert.ok(text.length > 10, problem);
      assert.doesNotMatch(text, /certificate|\bport\b|\{/i, problem);
    }
  }
});

test('the computer is named where it is the one to check', () => {
  assert.match(joinProblemText('unreachable', 'Studio PC'), /^Studio PC cannot be reached\./);
  assert.match(joinProblemText('unreachable', null), /^That computer cannot be reached\./);
});

test('a name from the other computer is put in as it is, not read as a placeholder', () => {
  assert.match(joinProblemText('unreachable', '{computer} $& <b>'), /^\{computer\} \$& <b> cannot be reached\./);
});
