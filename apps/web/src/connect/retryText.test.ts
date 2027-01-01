import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureText } from './retryText.ts';

const at = new Date(2026, 0, 5, 10, 30, 15).getTime();

test('each way a try can fail says its own thing, with when it was tried', () => {
  assert.match(failureText('unreached', 'Studio PC', at), /^Still can’t connect to Studio PC\. Last tried .*30.*on the network, then try again\.$/);
  assert.match(failureText('error', 'Studio PC', at), /^Studio PC answered, but with an error\. Last tried .*30.*Try again in a moment, or ask whoever hosts it\.$/);
  assert.equal(failureText('signed-out', 'Studio PC', at), 'You are signed out of Studio PC. Sign in again.');
});

test('where the page explains why a server is not reached, that stands in the same message', () => {
  const text = failureText('unreached', 'Studio PC', at, 'It may be that the computer is off.');
  assert.match(text, /^Still can’t connect to Studio PC\. Last tried [^.]*\.? It may be that the computer is off\.$/);
  // An answered error is not explained by it.
  assert.doesNotMatch(failureText('error', 'Studio PC', at, 'It may be that the computer is off.'), /computer is off/);
});
