import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ServerClientError } from '../connect/client.ts';
import { describeDerivedError, onlyAdminsIssue } from './derivedText.ts';

describe('what is said when an edited revision is refused', () => {
  it('names both who may: a project admin and a server admin', () => {
    assert.equal(onlyAdminsIssue(), 'Only a project admin or server admin can issue an edited revision.');
  });

  it('puts the server’s two codes for an edited revision in words', () => {
    for (const code of ['invalid_derived_from', 'invalid_derived_summary']) {
      const said = describeDerivedError(new ServerClientError(400, code));
      assert.ok(said, code);
      assert.doesNotMatch(said, /derived|request failed/i, code);
    }
  });

  it('leaves other errors to whoever asked', () => {
    assert.equal(describeDerivedError(new ServerClientError(409, 'revision_label_conflict')), null);
    assert.equal(describeDerivedError(new TypeError('offline')), null);
  });
});
